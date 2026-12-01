#!/usr/bin/env node
/**
 * 本地假模型：一个最小的 OpenAI 兼容 SSE 服务器，用来在没有 API key、
 * 不花钱的情况下验证 harness 的流式解析、工具调用碎片拼接和循环。
 *
 *   node scripts/fake-llm.mjs
 *   HARNESS_BASE_URL=http://127.0.0.1:8787 DEEPSEEK_API_KEY=fake node harness.ts --yes "看看"
 *
 * 行为由请求里的 messages 决定：
 *   - 还没有 tool 消息  → 吐一句话 + 一个 bash 工具调用（参数故意切成 3 段）
 *   - 已经有 tool 消息  → 吐一段最终回答
 */

import { createServer } from 'node:http'

const PORT = Number(process.env.PORT ?? 8787)
/** 假模型会调用这条命令；换成 `seq 1 20000` 可以测超长输出的截断 */
const TOOL_COMMAND = process.env.FAKE_TOOL_COMMAND ?? 'ls -1'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`

function readBody(req) {
  return new Promise((done, fail) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', fail)
  })
}

/** 一段文字切成小块吐出去，制造真实的流式节奏 */
async function streamText(res, text, size = 6, delay = 18) {
  for (let i = 0; i < text.length; i += size) {
    res.write(frame({ choices: [{ index: 0, delta: { content: text.slice(i, i + size) } }] }))
    await sleep(delay)
  }
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end('not found')
    return
  }

  const body = JSON.parse(await readBody(req))

  // 摘要请求：harness 用固定的 system prompt 调压缩，这里回一段假的摘要
  const isSummary = (body.messages?.[0]?.content ?? '').includes('对话摘要器')
  if (isSummary) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '（假模型摘要）用户查看过目录，确认项目由 harness.ts、docs、scripts 组成；已执行过 ls，未决问题：无。',
            },
          },
        ],
      }),
    )
    return
  }

  // 只看"当前这轮"有没有用过工具：压缩会删掉旧轮次的 tool 消息，
  // 用全局 some() 判断会误以为每轮都没用过，从而无限重跑
  const lastUser = body.messages.map((m) => m.role).lastIndexOf('user')
  const hasToolResult = body.messages.slice(lastUser + 1).some((m) => m.role === 'tool')

  // 非流式路径：一次性返回，用来对照 --no-stream
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: `（假模型·非流式）收到 ${body.messages.length} 条消息，这条是整段返回的。`,
            },
          },
        ],
      }),
    )
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  res.write(frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }))

  if (!hasToolResult) {
    await streamText(res, '我先执行一条命令看看目录里有什么。')

    // 工具调用的三个碎片：id/name 第一帧就给全，arguments 分三段到达
    res.write(
      frame({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_fake_1', type: 'function', function: { name: 'bash', arguments: '' } },
              ],
            },
          },
        ],
      }),
    )
    await sleep(15)
    // 参数切成三段发出，模拟真实 SSE 里 arguments 的碎片化
    const args = JSON.stringify({ command: TOOL_COMMAND })
    const cut = Math.ceil(args.length / 3)
    for (const piece of [args.slice(0, cut), args.slice(cut, cut * 2), args.slice(cut * 2)]) {
      res.write(frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: piece } }] } }] }))
      await sleep(15)
    }
    res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }))
  } else {
    await streamText(res, '命令跑完了，工具结果已经回到上下文里。整条链路：流式文字 → 工具调用 → 再请求 → 流式收尾。')
    res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  }

  res.write('data: [DONE]\n\n')
  res.end()
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake-llm listening on http://127.0.0.1:${PORT}`)
})
