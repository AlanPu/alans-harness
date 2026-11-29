#!/usr/bin/env node
/**
 * alans-harness —— 手搓的最小 agent harness（约 450 行）
 *
 * 五层结构，自上而下：
 *   1. 模型接入  callModel()  —— 换 provider 只改这一个函数
 *   2. 循环      runTurn()    —— 模型请求 → 工具调用 → 再请求，直到没有工具调用
 *   3. 工具      TOOLS[]      —— 加能力就是往数组里加一项
 *   4. 权限      approve()    —— 写文件和执行命令前先问人
 *   5. 载体      main()       —— 现在是 REPL，也支持一次性执行
 *
 * 用法：
 *   node harness.ts              交互模式
 *   node harness.ts "你的问题"    一次性执行后退出
 *   node harness.ts --mock       不调模型，用脚本化的假模型验证循环
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY   必填（--mock 模式除外）
 *   HARNESS_BASE_URL   默认 https://api.deepseek.com
 *   HARNESS_MODEL      默认 deepseek-chat
 */

import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { stdin as input, stdout as output } from 'node:process'
import { createInterface } from 'node:readline/promises'

// ─────────────────────────────────────────────────────────────
// 1. 配置
// ─────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const MOCK = argv.includes('--mock')
const AUTO_YES = argv.includes('--yes')
const ONE_SHOT = argv.find((a) => !a.startsWith('--'))

const CONFIG = {
  apiKey: process.env.DEEPSEEK_API_KEY ?? '',
  baseUrl: process.env.HARNESS_BASE_URL ?? 'https://api.deepseek.com',
  model: process.env.HARNESS_MODEL ?? 'deepseek-chat',
  /** 工具只能在这个目录里读写；默认就是你启动时的当前目录 */
  workspace: process.cwd(),
  /** 一次输入最多允许多少步（防止模型死循环烧钱） */
  maxSteps: 25,
  bashTimeoutMs: 60_000,
  /** 会话日志目录：模型看到的一切都必须能在这里重放 */
  sessionDir: join(process.cwd(), '.harness-sessions'),
}

const SYSTEM_PROMPT = `你是一个能动手的编程助手，运行在用户的机器上。

规则：
- 先用工具获取事实，不要猜文件内容。
- 改文件前先读文件；改动要小、要可回滚。
- 每次只做一件能验证的事，做完用工具验证结果。
- 工具返回错误时，读错误信息再调整，不要重复同样的失败调用。
- 回答用中文，简洁，不要复述工具输出。`

// ─────────────────────────────────────────────────────────────
// 2. 类型
// ─────────────────────────────────────────────────────────────

type ToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type AssistantMessage = {
  role: 'assistant'
  content: string | null
  tool_calls?: ToolCall[]
}

type Message =
  | { role: 'system' | 'user'; content: string }
  | AssistantMessage
  | { role: 'tool'; tool_call_id: string; content: string }

type ToolDef = {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 有副作用的工具需要用户批准 */
  mutating?: boolean
  run: (args: Record<string, any>) => Promise<string>
}

// ─────────────────────────────────────────────────────────────
// 3. 沙箱：工具只能碰 workspace 里的路径
// ─────────────────────────────────────────────────────────────

function resolveInWorkspace(p: string): string {
  const abs = isAbsolute(p) ? resolve(p) : resolve(CONFIG.workspace, p)
  const rel = relative(CONFIG.workspace, abs)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径越界：${p} 不在 workspace (${CONFIG.workspace}) 内`)
  }
  return abs
}

// ─────────────────────────────────────────────────────────────
// 4. 工具：模型能做的全部事情都在这里
// ─────────────────────────────────────────────────────────────

const MAX_TOOL_OUTPUT = 30_000

function truncate(s: string): string {
  return s.length <= MAX_TOOL_OUTPUT
    ? s
    : `${s.slice(0, MAX_TOOL_OUTPUT)}\n\n[输出被截断，原长 ${s.length} 字符]`
}

function runShell(command: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((done) => {
    execFile(
      'bash',
      ['-c', command],
      { cwd: CONFIG.workspace, timeout: CONFIG.bashTimeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        done({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        })
      },
    )
  })
}

const TOOLS: ToolDef[] = [
  {
    name: 'read_file',
    description: '读取 workspace 内的文本文件。默认返回前 2000 行；文件很大时用 offset/limit 分段读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对 workspace 的路径' },
        offset: { type: 'number', description: '从第几行开始（1 起）' },
        limit: { type: 'number', description: '最多读多少行' },
      },
      required: ['path'],
    },
    async run({ path, offset = 1, limit = 2000 }) {
      const abs = resolveInWorkspace(String(path))
      const lines = (await readFile(abs, 'utf8')).split('\n')
      const slice = lines.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + limit)
      return slice.map((l, i) => `${offset + i}\t${l}`).join('\n')
    },
  },
  {
    name: 'write_file',
    description: '写入或覆盖 workspace 内的文件，自动创建父目录。',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对 workspace 的路径' },
        content: { type: 'string', description: '完整的文件内容' },
      },
      required: ['path', 'content'],
    },
    async run({ path, content }) {
      const abs = resolveInWorkspace(String(path))
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, String(content), 'utf8')
      return `已写入 ${abs}（${String(content).length} 字符）`
    },
  },
  {
    name: 'bash',
    description: '在 workspace 里执行一条 bash 命令，返回 stdout、stderr 和退出码。适合 ls、grep、git、跑测试。',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令，会在 bash -c 里运行' },
      },
      required: ['command'],
    },
    async run({ command }) {
      const { stdout, stderr, code } = await runShell(String(command))
      const parts: string[] = []
      if (stdout) parts.push(stdout)
      if (stderr) parts.push(`[stderr]\n${stderr}`)
      parts.push(`[exit ${code}]`)
      return truncate(parts.join('\n'))
    },
  },
]

// ─────────────────────────────────────────────────────────────
// 5. 权限：写操作和命令必须过这一关
// ─────────────────────────────────────────────────────────────

const alwaysAllow = new Set<string>()
let rl: ReturnType<typeof createInterface>

async function approve(tool: ToolDef, args: Record<string, any>): Promise<boolean> {
  if (!tool.mutating) return true
  if (alwaysAllow.has(tool.name)) return true
  // 自动放行：适合脚本/CI，但也意味着失去最后一层保护
  if (AUTO_YES) return true
  // 非交互环境（管道、CI）自动放行，保证 --mock 演示能跑完；
  // 交互终端里仍然弹窗，方便你不配 key 也能体验权限层
  if (MOCK && !input.isTTY) return true
  if (!input.isTTY) {
    console.error(`\n[拒绝] ${tool.name} 需要人工批准，但当前不是交互终端。`)
    return false
  }

  const preview = JSON.stringify(args)
  const shown = preview.length > 300 ? `${preview.slice(0, 300)}…` : preview
  console.log(`\n\x1b[33m⚠  ${tool.name} ${shown}\x1b[0m`)
  const answer = (await rl.question('   批准？[y] 是 / [a] 本次会话总是允许 / 其他键 拒绝 > ')).trim().toLowerCase()
  if (answer === 'a') {
    alwaysAllow.add(tool.name)
    return true
  }
  return answer === 'y' || answer === 'yes'
}

// ─────────────────────────────────────────────────────────────
// 6. 会话日志：模型可见即已记录
// ─────────────────────────────────────────────────────────────

const sessionId = new Date().toISOString().replace(/[:.]/g, '-')
const sessionPath = join(CONFIG.sessionDir, `${sessionId}.jsonl`)

async function log(event: Record<string, unknown>): Promise<void> {
  try {
    await appendFile(sessionPath, `${JSON.stringify({ t: Date.now(), ...event })}\n`, 'utf8')
  } catch (err) {
    console.error(`[日志写入失败] ${(err as Error).message}`)
  }
}

// ─────────────────────────────────────────────────────────────
// 7. 模型接入：OpenAI 兼容的 chat/completions
//     想换 provider（Anthropic、本地 vLLM）只需要改这个函数
// ─────────────────────────────────────────────────────────────

let mockStep = 0

function mockModel(): AssistantMessage {
  mockStep += 1
  if (mockStep === 1) {
    // 故意越界：演示沙箱会拒绝，而错误会作为工具结果喂回模型
    return {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_mock_1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: '../../etc/passwd' }) },
        },
      ],
    }
  }
  if (mockStep === 2) {
    return {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_mock_2',
          type: 'function',
          function: { name: 'bash', arguments: JSON.stringify({ command: 'echo "hello from alans-harness"; ls -1a' }) },
        },
      ],
    }
  }
  if (mockStep === 3) {
    // 有副作用的工具：交互终端里会真实触发审批弹窗
    return {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_mock_3',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: '.harness-sessions/mock-demo.txt',
              content: '这个文件是 mock 演示写下的。\n',
            }),
          },
        },
      ],
    }
  }
  return {
    role: 'assistant',
    content:
      '✅ 循环跑通了。刚才发生了四件事：\n' +
      '  1. 我想读 workspace 外的文件，沙箱拒绝了 —— 工具失败不是崩溃，错误被当成结果喂回给我；\n' +
      '  2. 我换用 bash 在 workspace 内执行，成功拿到输出；\n' +
      '  3. 写文件这类有副作用的操作先过了审批；\n' +
      '  4. 没有工具调用了，循环结束。\n' +
      '把 DEEPSEEK_API_KEY 配上，接上真模型就是同一个循环。',
  }
}

async function callModel(messages: Message[], tools: ToolDef[]): Promise<AssistantMessage> {
  if (MOCK) return mockModel()

  const res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${CONFIG.apiKey}`,
    },
    body: JSON.stringify({
      model: CONFIG.model,
      messages,
      tools: tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      tool_choice: 'auto',
    }),
  })

  if (!res.ok) {
    throw new Error(`模型请求失败 ${res.status}：${(await res.text()).slice(0, 500)}`)
  }

  const data = (await res.json()) as { choices: { message: AssistantMessage }[] }
  const message = data.choices?.[0]?.message
  if (!message) throw new Error('模型返回里没有 choices[0].message')
  return message
}

// ─────────────────────────────────────────────────────────────
// 8. 循环：一个 step = 一次模型请求 + 它调用的工具
// ─────────────────────────────────────────────────────────────

async function runTool(call: ToolCall): Promise<string> {
  const tool = TOOLS.find((t) => t.name === call.function.name)
  if (!tool) return `错误：未知工具 "${call.function.name}"，可用工具：${TOOLS.map((t) => t.name).join(', ')}`

  let args: Record<string, any>
  try {
    args = JSON.parse(call.function.arguments || '{}')
  } catch {
    return '错误：参数不是合法的 JSON 对象'
  }

  const shown = tool.name === 'bash' ? args.command : (args.path ?? '')
  console.log(`\x1b[36m  → ${tool.name} ${String(shown).slice(0, 120)}\x1b[0m`)

  if (!(await approve(tool, args))) {
    return '用户拒绝了这次工具调用。不要重试同样的调用，换一种方式或直接问用户。'
  }

  try {
    return await tool.run(args)
  } catch (err) {
    // 工具失败不是崩溃：把错误当结果喂回模型，让它自己调整
    return `工具执行失败：${(err as Error).message}`
  }
}

async function runTurn(messages: Message[], userText: string): Promise<void> {
  messages.push({ role: 'user', content: userText })
  await log({ type: 'user', content: userText })

  for (let step = 1; step <= CONFIG.maxSteps; step++) {
    const assistant = await callModel(messages, TOOLS)
    messages.push(assistant)
    await log({ type: 'assistant', content: assistant.content, tool_calls: assistant.tool_calls ?? [] })

    if (!assistant.tool_calls?.length) {
      console.log(`\n${assistant.content ?? '(空回复)'}\n`)
      return
    }

    for (const call of assistant.tool_calls) {
      const result = await runTool(call)
      messages.push({ role: 'tool', tool_call_id: call.id, content: result })
      await log({ type: 'tool', name: call.function.name, args: call.function.arguments, result })
    }
  }

  console.log(`\n[已停止] 达到最大步数 ${CONFIG.maxSteps}，可能陷入了循环。\n`)
  await log({ type: 'stop', reason: 'max-steps' })
}

// ─────────────────────────────────────────────────────────────
// 9. 载体：REPL / 一次性执行
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (!MOCK && !CONFIG.apiKey) {
    console.error('缺少 DEEPSEEK_API_KEY。用 `--mock` 可以先不配 key 跑通循环。')
    process.exit(1)
  }

  await mkdir(CONFIG.sessionDir, { recursive: true })

  const messages: Message[] = [{ role: 'system', content: SYSTEM_PROMPT }]
  await log({ type: 'start', model: MOCK ? 'mock' : CONFIG.model, workspace: CONFIG.workspace, sessionId })

  console.log(`\x1b[1malans-harness\x1b[0m  模型 ${MOCK ? 'mock' : CONFIG.model} · workspace ${CONFIG.workspace}`)
  console.log(`会话日志：${sessionPath}`)

  if (!input.isTTY) {
    if (ONE_SHOT) {
      // 非交互 + 一次性：可以跑，但有副作用的工具默认会被拒绝
      await runTurn(messages, ONE_SHOT)
      return
    }
    console.error('非交互环境请用 `node harness.ts "你的问题"` 一次性执行。')
    process.exit(1)
  }

  rl = createInterface({ input, output })

  if (ONE_SHOT) {
    try {
      await runTurn(messages, ONE_SHOT)
    } finally {
      rl.close()
    }
    return
  }

  console.log('输入问题开始，/clear 清空上下文，/exit 退出。\n')

  try {
    for (;;) {
      const line = (await rl.question('\x1b[1myou>\x1b[0m ')).trim()
      if (!line) continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/clear') {
        messages.length = 1
        console.log('[上下文已清空]\n')
        continue
      }
      try {
        await runTurn(messages, line)
      } catch (err) {
        console.error(`\n[出错] ${(err as Error).message}\n`)
      }
    }
  } finally {
    rl.close()
  }
}

main().catch((err) => {
  console.error(`\n[致命错误] ${(err as Error).message}`)
  process.exit(1)
})
