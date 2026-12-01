#!/usr/bin/env node
/**
 * alans-harness —— 手搓的最小 agent harness（约 450 行）
 *
 * 五层结构，自上而下：
 *   1. 模型接入  callModel()  —— 流式/非流式/mock 三个入口，共用一套渲染
 *   2. 循环      runTurn()    —— 模型请求 → 工具调用 → 再请求，直到没有工具调用
 *   3. 工具      TOOLS[]      —— 加能力就是往数组里加一项
 *   4. 权限      approve()    —— 写文件和执行命令前先问人
 *   5. 载体      main()       —— 现在是 REPL，也支持一次性执行
 *
 * 用法：
 *   node harness.ts              交互模式（默认流式）
 *   node harness.ts "你的问题"    一次性执行后退出
 *   node harness.ts "问题1" "问题2"  连续跑多轮（用来观察上下文压缩）
 *   node harness.ts --mock       不调模型，用脚本化的假模型验证循环
 *   node harness.ts --no-stream  关掉流式，对照"等完整回复"的体验
 *   node harness.ts --yes        跳过审批（脚本/CI 用，等于放弃保护）
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY        必填（--mock 模式除外）
 *   HARNESS_BASE_URL        默认 https://api.deepseek.com
 *   HARNESS_MODEL           默认 deepseek-chat
 *   HARNESS_CONTEXT_BUDGET  上下文预算，默认 128000
 *   HARNESS_COMPACT_AT      超过预算的多少比例就压缩，默认 0.7
 *   HARNESS_KEEP_TURNS      压缩时保留最近几轮，默认 2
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
/** 默认流式；--no-stream 走一次性返回，用来对照两者差别 */
const STREAM = !argv.includes('--no-stream')
/** 所有非 flag 参数都是提示词，可以给多条：依次跑多轮 */
const PROMPTS = argv.filter((a) => !a.startsWith('--'))
const ONE_SHOT = PROMPTS.length > 0

const CONFIG = {
  apiKey: process.env.DEEPSEEK_API_KEY ?? '',
  baseUrl: process.env.HARNESS_BASE_URL ?? 'https://api.deepseek.com',
  model: process.env.HARNESS_MODEL ?? 'deepseek-chat',
  /** 工具只能在这个目录里读写；默认就是你启动时的当前目录 */
  workspace: process.cwd(),
  /** 一次输入最多允许多少步（防止模型死循环烧钱） */
  maxSteps: 25,
  bashTimeoutMs: 60_000,
  /** 上下文预算，用来算"用掉多少"；不参与截断，只是仪表盘 */
  contextBudget: Number(process.env.HARNESS_CONTEXT_BUDGET ?? 128_000),
  /** 超过预算的这个比例就触发压缩 */
  compactAt: Number(process.env.HARNESS_COMPACT_AT ?? 0.7),
  /** 压缩时保留最近几轮完整对话，更早的折叠成摘要 */
  keepTurns: Number(process.env.HARNESS_KEEP_TURNS ?? 2),
  /** 会话日志目录：模型看到的一切都必须能在这里重放 */
  sessionDir: join(process.cwd(), '.harness-sessions'),
}

const BASE_PROMPT = `你是一个能动手的编程助手，运行在用户的机器上。

规则：
- 先用工具获取事实，不要猜文件内容。
- 改文件前先读文件；改动要小、要可回滚。
- 每次只做一件能验证的事，做完用工具验证结果。
- 工具返回错误时，读错误信息再调整，不要重复同样的失败调用。
- 回答用中文，简洁，不要复述工具输出。`

/** 压缩产生的摘要，会拼进 system prompt；空字符串表示还没压缩过 */
let historySummary = ''

/** 同一轮里"压不动"只提示一次，避免每一步都刷屏 */
let compactWarnedThisTurn = false

function buildSystemPrompt(): string {
  return historySummary ? `${BASE_PROMPT}\n\n## 历史摘要（更早的对话已压缩）\n${historySummary}` : BASE_PROMPT
}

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

/**
 * 交给模型之前先截断。
 * 返回 text（模型看到的）和 originalChars（终端用来提示"你只看到了一部分"）。
 */
function fitForModel(raw: string): { text: string; originalChars: number | null } {
  if (raw.length <= MAX_TOOL_OUTPUT) return { text: raw, originalChars: null }
  return {
    text: `${raw.slice(0, MAX_TOOL_OUTPUT)}\n\n[输出被截断：模型只收到前 ${MAX_TOOL_OUTPUT} 字符，原始 ${raw.length} 字符]`,
    originalChars: raw.length,
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTokens(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`
}

/** 粗估 token：中文按 1 字 ≈ 0.9 token，其余按 3.5 字符 ≈ 1 token */
function estimateTokens(messages: Message[]): number {
  let chars = 0
  let cjk = 0
  for (const message of messages) {
    const text = typeof message.content === 'string' ? message.content : ''
    chars += text.length
    cjk += (text.match(/[\u4e00-\u9fff]/g) ?? []).length
    if ('tool_calls' in message && message.tool_calls) {
      for (const call of message.tool_calls) chars += call.function.arguments.length
    }
  }
  return Math.ceil(cjk * 0.9 + (chars - cjk) / 3.5)
}

/** 每轮结束报一次上下文占用；过半就变黄，提醒该做压缩了 */
function reportContext(messages: Message[]): void {
  const tokens = estimateTokens(messages)
  const percent = Math.round((tokens / CONFIG.contextBudget) * 100)
  const line = `  · 上下文 ≈ ${formatTokens(tokens)} / ${formatTokens(CONFIG.contextBudget)} (${percent}%)`
  if (percent >= 100) {
    console.log(`\x1b[31m${line} —— 已超预算，模型可能直接拒绝请求\x1b[0m`)
  } else if (percent >= 50) {
    console.log(`\x1b[33m${line} —— 过半了，到 ${Math.round(CONFIG.compactAt * 100)}% 就会自动压缩\x1b[0m`)
  } else {
    console.log(`\x1b[2m${line}\x1b[0m`)
  }
}

/** 终端里展示一次工具执行：耗时、体积、前几行预览、被截断就明说 */
function renderToolResult(raw: string, elapsedMs: number, originalChars: number | null): void {
  const lines = raw.split('\n')
  const meta = `${lines.length} 行 · ${formatBytes(Buffer.byteLength(raw, 'utf8'))} · ${(elapsedMs / 1000).toFixed(1)}s`
  console.log(`\x1b[2m  ← ${meta}\x1b[0m`)

  for (const line of lines.slice(0, 3)) {
    const clipped = line.length > 120 ? `${line.slice(0, 120)}…` : line
    console.log(`\x1b[2m  │ ${clipped}\x1b[0m`)
  }
  if (lines.length > 3) console.log(`\x1b[2m  │ … 还有 ${lines.length - 3} 行\x1b[0m`)

  if (originalChars !== null) {
    const sentBytes = Buffer.byteLength(raw.slice(0, MAX_TOOL_OUTPUT), 'utf8')
    console.log(
      `\x1b[33m  ⚠ 已截断：原始 ${formatBytes(Buffer.byteLength(raw, 'utf8'))}，模型只收到 ${formatBytes(sentBytes)}\x1b[0m`,
    )
  }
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
      // 不在这里截断：交给 runTool 统一处理，终端才知道原样有多大
      return parts.join('\n')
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
//     三个入口共用一套渲染：流式 / 非流式 / mock
//     想换 provider（Anthropic、本地 vLLM）只需要改这一段
// ─────────────────────────────────────────────────────────────

/** 渲染层回调：模型吐出多少文字，就调用多少次 */
type StreamSink = (text: string) => void

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

let mockStep = 0

async function mockModel(emit: StreamSink): Promise<AssistantMessage> {
  mockStep += 1
  const call = (id: string, name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  })

  if (mockStep === 1) {
    // 故意越界：演示沙箱会拒绝，而错误会作为工具结果喂回模型
    return call('call_mock_1', 'read_file', { path: '../../etc/passwd' })
  }
  if (mockStep === 2) {
    return call('call_mock_2', 'bash', { command: 'echo "hello from alans-harness"; ls -1a' })
  }
  if (mockStep === 3) {
    // 有副作用的工具：交互终端里会真实触发审批弹窗
    return call('call_mock_3', 'write_file', {
      path: '.harness-sessions/mock-demo.txt',
      content: '这个文件是 mock 演示写下的。\n',
    })
  }

  const answer =
    '✅ 循环跑通了。刚才发生了四件事：\n' +
    '  1. 我想读 workspace 外的文件，沙箱拒绝了 —— 工具失败不是崩溃，错误被当成结果喂回给我；\n' +
    '  2. 我换用 bash 在 workspace 内执行，成功拿到输出；\n' +
    '  3. 写文件这类有副作用的操作先过了审批；\n' +
    '  4. 没有工具调用了，循环结束。\n' +
    '把 DEEPSEEK_API_KEY 配上，接上真模型就是同一个循环。'

  // 和真模型对齐：--no-stream 就一次性给，流式才按块吐
  if (!STREAM) {
    emit(answer)
    return { role: 'assistant', content: answer }
  }

  // 5 个字符 30ms ≈ 每秒 167 字，比真模型慢一点，刚好能看清是"一个字一个字出现"
  for (let i = 0; i < answer.length; i += 5) {
    emit(answer.slice(i, i + 5))
    await sleep(30)
  }
  return { role: 'assistant', content: answer }
}

async function callModel(messages: Message[], tools: ToolDef[], emit: StreamSink): Promise<AssistantMessage> {
  if (MOCK) return mockModel(emit)
  return STREAM ? streamRequest(messages, tools, emit) : plainRequest(messages, tools, emit)
}

function requestBody(messages: Message[], tools: ToolDef[], stream: boolean): string {
  return JSON.stringify({
    model: CONFIG.model,
    messages,
    tools: tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    })),
    tool_choice: 'auto',
    stream,
  })
}

/** 非流式：等完整响应，再把文字一次性交给渲染层 */
async function plainRequest(messages: Message[], tools: ToolDef[], emit: StreamSink): Promise<AssistantMessage> {
  const res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.apiKey}` },
    body: requestBody(messages, tools, false),
  })

  if (!res.ok) throw new Error(`模型请求失败 ${res.status}：${(await res.text()).slice(0, 500)}`)

  const data = (await res.json()) as { choices: { message: AssistantMessage }[] }
  const message = data.choices?.[0]?.message
  if (!message) throw new Error('模型返回里没有 choices[0].message')
  if (message.content) emit(message.content)
  return message
}

/** 流式：逐块解析 SSE，边收边吐；工具参数同样是碎片，要拼起来 */
async function streamRequest(messages: Message[], tools: ToolDef[], emit: StreamSink): Promise<AssistantMessage> {
  const res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${CONFIG.apiKey}`,
      accept: 'text/event-stream',
    },
    body: requestBody(messages, tools, true),
  })

  if (!res.ok) throw new Error(`模型请求失败 ${res.status}：${(await res.text()).slice(0, 500)}`)
  if (!res.body) throw new Error('响应没有 body，无法流式读取')

  const message: AssistantMessage = { role: 'assistant', content: null }
  // 工具调用在流里是碎片：id/name 通常第一帧就给全，arguments 会被切成很多段
  const calls = new Map<number, { id: string; name: string; args: string }>()

  for await (const chunk of readSSE(res.body)) {
    const delta = chunk?.choices?.[0]?.delta
    if (!delta) continue

    if (delta.content) {
      message.content = (message.content ?? '') + delta.content
      emit(delta.content)
    }

    for (const piece of delta.tool_calls ?? []) {
      const index = piece.index ?? 0
      const entry = calls.get(index) ?? { id: '', name: '', args: '' }
      if (piece.id) entry.id = piece.id
      if (piece.function?.name) entry.name += piece.function.name
      if (piece.function?.arguments) entry.args += piece.function.arguments
      calls.set(index, entry)
    }
  }

  if (calls.size > 0) {
    message.tool_calls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, entry]) => ({
        id: entry.id || `call_${index}`,
        type: 'function' as const,
        function: { name: entry.name, arguments: entry.args },
      }))
  }

  return message
}

/** 把字节流切成一条条 `data: {...}`，遇到 [DONE] 结束 */
async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let cut: number
      while ((cut = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, cut).trim()
        buffer = buffer.slice(cut + 1)
        if (!line.startsWith('data:')) continue

        const payload = line.slice(5).trim()
        if (payload === '[DONE]') return
        if (!payload) continue

        try {
          yield JSON.parse(payload)
        } catch {
          // 不完整或非 JSON 的帧直接跳过，不要中断整条流
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

// ─────────────────────────────────────────────────────────────
// 8. 上下文压缩：把旧轮次折叠成一段摘要
//     只在 user 消息处下刀，保证 tool_call 和它的结果永远成对
// ─────────────────────────────────────────────────────────────

const SUMMARY_INSTRUCTION = `你是对话摘要器。把下面的对话历史压缩成一段不超过 300 字的中文摘要，供后续对话接着用。

必须保留：用户的目标、已做出的关键决定、读过或改过的文件、已确认的结论、尚未解决的问题。
不要保留：工具输出的原文、重复的中间步骤、寒暄。
直接输出摘要正文，不要标题、不要解释。`

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/** 把一段消息渲染成"给摘要器看的"文本：工具结果只留开头 */
function renderTranscript(messages: Message[]): string {
  const lines: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      lines.push(`用户：${clip(message.content, 500)}`)
    } else if (message.role === 'assistant') {
      if (message.content) lines.push(`助手：${clip(message.content, 500)}`)
      for (const call of message.tool_calls ?? []) {
        lines.push(`助手调用 ${call.function.name}(${clip(call.function.arguments, 200)})`)
      }
    } else if (message.role === 'tool') {
      lines.push(`工具结果：${clip(message.content, 300)}`)
    }
  }
  return lines.join('\n')
}

async function summarize(transcript: string): Promise<string> {
  if (MOCK) return `（mock 摘要）已折叠 ${transcript.length} 字符的早期对话，未调用模型。`

  const res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.apiKey}` },
    body: JSON.stringify({
      model: CONFIG.model,
      messages: [
        { role: 'system', content: SUMMARY_INSTRUCTION },
        { role: 'user', content: transcript },
      ],
      stream: false,
    }),
  })

  if (!res.ok) throw new Error(`摘要请求失败 ${res.status}`)
  const data = (await res.json()) as { choices: { message: { content?: string } }[] }
  const text = data.choices?.[0]?.message?.content?.trim()
  if (!text) throw new Error('摘要返回为空')
  return text
}

/**
 * 超过阈值就把最老的若干整轮折叠成摘要，写进 system prompt。
 *
 * 切口必须落在 user 消息上。一条带 tool_calls 的 assistant 后面紧跟的 tool 消息，
 * 一旦被切开，下一次请求就会因为"工具结果对不上调用"被 provider 拒绝——
 * 这是压缩最容易踩的坑。
 *
 * 压完还超预算，就退一档：从"保留最近 N 轮"降到"只保留当前轮"。
 */
async function maybeCompact(messages: Message[]): Promise<void> {
  const threshold = CONFIG.contextBudget * CONFIG.compactAt
  if (estimateTokens(messages) < threshold) return

  for (const keepTurns of [...new Set([CONFIG.keepTurns, 1])]) {
    const before = estimateTokens(messages)
    if (before < threshold) break

    const turnStarts = messages.flatMap((message, index) => (message.role === 'user' ? [index] : []))
    const cut = turnStarts[turnStarts.length - keepTurns]
    if (cut === undefined || cut <= 1) continue

    const dropped = messages.slice(1, cut)
    let summary: string
    try {
      summary = await summarize(renderTranscript(dropped))
    } catch (err) {
      // 压缩失败不能拖垮对话：退化成一句占位，继续跑
      summary = `（摘要失败：${(err as Error).message}）已丢弃 ${dropped.length} 条早期消息。`
    }

    messages.splice(1, cut - 1)
    historySummary = historySummary ? `${historySummary}\n${summary}` : summary
    messages[0] = { role: 'system', content: buildSystemPrompt() }

    console.log(
      `\x1b[36m  ⟳ 压缩上下文：${formatTokens(before)} → ${formatTokens(estimateTokens(messages))}，折叠 ${dropped.length} 条早期消息\x1b[0m`,
    )
    await log({ type: 'compact', before, after: estimateTokens(messages), dropped: dropped.length, summary })
  }

  const after = estimateTokens(messages)
  if (after >= threshold && !compactWarnedThisTurn) {
    compactWarnedThisTurn = true
    console.log(`\x1b[33m  ⚠ 压缩后仍有 ${formatTokens(after)}，已只剩当前轮可保留\x1b[0m`)
  }
}

// ─────────────────────────────────────────────────────────────
// 9. 循环：一个 step = 一次模型请求 + 它调用的工具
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

  const started = Date.now()
  let raw: string
  try {
    raw = await tool.run(args)
  } catch (err) {
    // 工具失败不是崩溃：把错误当结果喂回模型，让它自己调整
    raw = `工具执行失败：${(err as Error).message}`
  }
  const elapsedMs = Date.now() - started

  // 同一份结果，两种投影：给人看的（终端摘要）和给模型看的（可能被截断）
  const { text, originalChars } = fitForModel(raw)
  renderToolResult(raw, elapsedMs, originalChars)
  return text
}

async function runTurn(messages: Message[], userText: string): Promise<void> {
  compactWarnedThisTurn = false
  messages.push({ role: 'user', content: userText })
  await log({ type: 'user', content: userText })

  for (let step = 1; step <= CONFIG.maxSteps; step++) {
    // 每一步都检查一次：上一条工具结果可能刚好把上下文撑过阈值
    await maybeCompact(messages)

    let wrote = false
    const assistant = await callModel(messages, TOOLS, (text) => {
      // 第一步的文字紧接提示符，之后每一轮都另起一行，和上一轮的工具输出分开
      if (!wrote && step > 1) process.stdout.write('\n')
      wrote = true
      process.stdout.write(text)
    })
    messages.push(assistant)
    await log({ type: 'assistant', content: assistant.content, tool_calls: assistant.tool_calls ?? [] })

    if (!assistant.tool_calls?.length) {
      if (!wrote) console.log(assistant.content ?? '(空回复)')
      console.log('\n')
      reportContext(messages)
      return
    }
    if (wrote) console.log()

    for (const call of assistant.tool_calls) {
      const result = await runTool(call)
      messages.push({ role: 'tool', tool_call_id: call.id, content: result })
      await log({ type: 'tool', name: call.function.name, args: call.function.arguments, result })
    }
  }

  console.log(`\n[已停止] 达到最大步数 ${CONFIG.maxSteps}，可能陷入了循环。\n`)
  reportContext(messages)
  await log({ type: 'stop', reason: 'max-steps' })
}

// ─────────────────────────────────────────────────────────────
// 10. 载体：REPL / 一次性执行
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (!MOCK && !CONFIG.apiKey) {
    console.error('缺少 DEEPSEEK_API_KEY。用 `--mock` 可以先不配 key 跑通循环。')
    process.exit(1)
  }

  await mkdir(CONFIG.sessionDir, { recursive: true })

  const messages: Message[] = [{ role: 'system', content: buildSystemPrompt() }]
  await log({ type: 'start', model: MOCK ? 'mock' : CONFIG.model, workspace: CONFIG.workspace, sessionId })

  console.log(`\x1b[1malans-harness\x1b[0m  模型 ${MOCK ? 'mock' : CONFIG.model} · workspace ${CONFIG.workspace}`)
  console.log(`会话日志：${sessionPath}`)

  if (!input.isTTY) {
    if (ONE_SHOT) {
      // 非交互 + 一次性：可以跑，但有副作用的工具默认会被拒绝
      for (const prompt of PROMPTS) await runTurn(messages, prompt)
      return
    }
    console.error('非交互环境请用 `node harness.ts "你的问题"` 一次性执行。')
    process.exit(1)
  }

  rl = createInterface({ input, output })

  if (ONE_SHOT) {
    try {
      for (const prompt of PROMPTS) await runTurn(messages, prompt)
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
        historySummary = ''
        messages.length = 0
        messages.push({ role: 'system', content: buildSystemPrompt() })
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
