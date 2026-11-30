# stage 02：流式输出

- 日期：2026-11-29
- 标签：`stage-02`

## 一句话

把 `callModel()` 从"等完整响应再打印"改成 SSE 流式：文字边收边显示，
工具调用的 JSON 参数按碎片拼接，同时保留 `--no-stream` 做对照。

## 为什么做这个

stage-01 的遗留清单里写得很直白：**"现在是等完整回复，体感会很慢（下一个阶段的首选）"**。

一次回答动辄十几秒，期间终端一片空白，用起来像卡住了。
这不是性能问题，是反馈问题——同样的延迟，能看到字在往外冒，体感完全不同。

顺带，流式是理解 agent 的一个好切口：它逼你把"一次模型调用"拆成"一串增量事件"，
之后做实时工具展示、推理过程渲染、中断取消，都是基于这个结构。

## 做了什么

| 文件 | 改动 | 规模 |
|---|---|---|
| `harness.ts` | `callModel` 拆成三个入口；新增 `readSSE()`；`runTurn` 接渲染回调 | +161 / −71，净 +90 行 |
| `scripts/fake-llm.mjs` | 本地 SSE 假模型，故意把参数切三段 | 新增 107 行 |
| `README.md` | 新增"流式输出"和"本地假模型"两节 | +49 行 |
| `.gitignore` | 忽略 `.DS_Store` | +1 行 |

## 怎么实现的

### 一、把渲染从循环里摘出来

改之前：`callModel` 返回完整消息，`runTurn` 负责打印。
改之后：`callModel(messages, tools, emit)` 收到一块就 `emit` 一块，
`runTurn` 只决定**什么时候换行**。

```ts
type StreamSink = (text: string) => void

async function callModel(messages, tools, emit): Promise<AssistantMessage> {
  if (MOCK) return mockModel(emit)
  return STREAM ? streamRequest(messages, tools, emit) : plainRequest(messages, tools, emit)
}
```

三个入口（流式 / 非流式 / mock）共用同一个 `emit`，
所以"渲染"只有一处，"怎么拿到文字"才有三种。非流式就是把整段 `emit` 一次。

### 二、SSE 是字节流，不是消息流

这是最容易写错的地方。一次 `read()` 拿到的可能是半行：

```
data: {"choices":[{"delta":{"content":"你
```

所以要有缓冲区，只处理完整的行，剩下的留给下一批字节：

```ts
buffer += decoder.decode(value, { stream: true })
let cut: number
while ((cut = buffer.indexOf('\n')) >= 0) {
  const line = buffer.slice(0, cut).trim()
  buffer = buffer.slice(cut + 1)
  if (!line.startsWith('data:')) continue   // 跳过 `: keepalive` 之类的注释行
  if (payload === '[DONE]') return
  yield JSON.parse(payload)
}
```

`decoder.decode(value, { stream: true })` 的 `stream: true` 也是必须的——
中文 UTF-8 是多字节，一个汉字可能被切在两个网络包里。

### 三、工具参数也是流式的

文字是 `delta.content`，工具调用是 `delta.tool_calls[]`，按 `index` 区分第几个调用：

| 帧 | 内容 |
|---|---|
| 第 1 帧 | `{index:0, id:"call_x", function:{name:"bash", arguments:""}}` |
| 第 2 帧 | `{index:0, function:{arguments:"{\"comm"}}` |
| 第 3 帧 | `{index:0, function:{arguments:"and\": \"ls"}}` |
| 第 4 帧 | `{index:0, function:{arguments:" -1\"}"}}` |

`id` 和 `name` 通常只在第一帧出现，`arguments` 要一路累加。
所以用 `Map<number, {id, name, args}>` 攒着，流结束才 `JSON.parse`：

```ts
const entry = calls.get(index) ?? { id: '', name: '', args: '' }
if (piece.id) entry.id = piece.id
if (piece.function?.name) entry.name += piece.function.name
if (piece.function?.arguments) entry.args += piece.function.arguments
```

拼接错的表现很具体：`runTool` 里 `JSON.parse` 失败，返回 `参数不是合法的 JSON 对象`。
这条错误路径本身也是验证手段。

### 四、换行是循环的责任

流式之后，"什么时候换行"变得需要设计：

- 第 1 步的文字紧接 `you>` 提示符，不额外换行
- 第 2 步以后（前面有工具输出），文字要先换行，否则会和 `→ bash` 黏在一起
- 一轮结束时补一个换行，让下一句 `you>` 从行首开始

用一个 `wrote` 标志记录这步到底吐过字没有，三种情况都好处理：

```ts
let wrote = false
const assistant = await callModel(messages, TOOLS, (text) => {
  if (!wrote && step > 1) process.stdout.write('\n')
  wrote = true
  process.stdout.write(text)
})
```

### 五、mock 也走流式

`mockModel` 改成异步，把最终回答按 6 个字符一块吐出来，每块间隔 12ms。

这样做的好处不是"假模型更真"，而是**不配 key 的人看到的渲染路径和真模型完全一致**。
如果 mock 走的是另一条打印逻辑，那这个演示就是在骗人。

### 六、保留 `--no-stream`

非流式路径没有删掉，而是留成显式开关。理由有两个：

1. 对照实验——同一条命令加个 flag，就能感受差别，这比文字描述有效
2. 逃生口——某些代理/网关对 SSE 支持不好，还能退回去

### 七、假模型服务器（`scripts/fake-llm.mjs`）

没有 API key 就验证不了 `readSSE`，这是 stage-01 留下的测试盲区。
补法：写一个只实现 `/chat/completions` 的 HTTP 服务器，用真实的 SSE 帧序列回应。

场景由请求里的 `messages` 决定：

- 还没有 `role: "tool"` 的消息 → 吐一句话，再发一个 `bash` 工具调用（参数切 3 段）
- 已经有 `tool` 消息 → 吐最终回答

这样一次运行就同时覆盖：流式文字、碎片拼接、工具执行、结果回喂、第二轮请求。

## 验证

| 验证项 | 命令 | 结果 |
|---|---|---|
| 流式端到端 | 假模型 + `node harness.ts --yes "看看目录"` | 文字分段到达；工具调用拼成 `{"command": "ls -1"}`；bash 执行成功；第二轮回答流式输出 |
| 碎片拼接 | 假模型故意把 `arguments` 切 3 段 | 拼回完整 JSON，未触发"参数不是合法的 JSON" |
| 工具结果回喂 | `grep '"name":"bash"' .harness-sessions/*.jsonl` | 日志中 result 含 `docs / harness.ts / package.json …` |
| 非流式对照 | `node harness.ts --no-stream --yes "看看"` | 整段一次打印，退出码 0 |
| mock 流式 | `node harness.ts --mock "演示"` | 答案分块吐出，四步演示不变 |
| 缺 key / 非交互保护 | 上一阶段的两条 | 行为未变 |

**未验证**：真实 DeepSeek 端点的流式行为（环境里没有 key）。
假模型覆盖的是协议形态，不是 provider 实现差异——接真 key 后应重新跑一次。

## 遗留

- **工具结果在终端里看不见**：只有 `→ bash ls -1` 一行，`ls` 的输出只回给模型。
  流式之后这个缺口更明显了——现在能看见模型在说话，却看不见它看到了什么。
- **`reasoning_content` 没渲染**：DeepSeek reasoner 的思考过程目前被丢弃。
- **SSE 中断没处理**：连接中途断开时，已经收到的文字会留在屏幕上，但这一轮算失败。
- **没有 `finish_reason` 判断**：收到 `length`（被截断）和 `stop` 一样对待。
- **多工具调用串行执行**：`for` 循环逐个跑，没有并发。

## 下一步

按"最影响使用"排序，下一个应该是**工具结果可见**：现在模型看得见我、我看不见模型。
把那行 `→ bash ls -1` 换成带结果预览的输出，改动小，收益直接。

## 后续修订

**2026-11-30**：`--mock` 忽略了 `--no-stream`，两条路径从未真正分开。

`callModel()` 里 mock 分支写在 `STREAM` 判断之前：

```ts
if (MOCK) return mockModel(emit)                     // 永远走流式实现
return STREAM ? streamRequest(...) : plainRequest(...)
```

而 `mockModel` 内部又固定按块吐字。结果 `--mock` 和 `--mock --no-stream`
跑的是同一段代码，耗时都是 ~0.5s——**演示看起来完全一样**。

修复：mock 内部也按 `STREAM` 分支，流式 5 字 / 30ms，非流式一次性 `emit`。
修复后流式 ~1.26s、非流式 ~0.08s，差别才真的成立。

教训：**演示路径必须和真实路径共用一个开关**。否则演示不会暴露 bug，
反而会掩盖它——这次是作者自己都被骗过去了。
