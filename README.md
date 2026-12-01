# alans-harness

一个手搓的最小 agent harness：**单文件、无依赖、约 750 行**。
它的目的不是好用，是让你把 agent 到底在循环什么看透。

```
harness.ts   # 全部代码：模型接入 / 循环 / 工具 / 权限 / 载体
```

## 先跑起来（不需要 API key）

```sh
node harness.ts --mock "随便说点什么"
```

mock 模式用一个脚本化的假模型，会依次演示四件事：

1. 越界读 workspace 外的文件 → 被沙箱拒绝
2. 错误作为工具结果喂回模型，而不是让程序崩溃
3. 换用 `bash` 在 workspace 内执行 → 成功
4. 写文件前过一次审批 → 完成，循环结束

全程的每一步都记在 `.harness-sessions/<时间戳>.jsonl` 里，可以直接打开看模型看到了什么。

## 接真模型

```sh
export DEEPSEEK_API_KEY=sk-...
node harness.ts                    # 交互模式
node harness.ts "总结这个仓库"      # 一次性执行
```

换任何 OpenAI 兼容端点：

```sh
export HARNESS_BASE_URL=https://api.deepseek.com
export HARNESS_MODEL=deepseek-chat
```

## 流式输出

默认走 SSE：模型吐几个字，终端就显示几个字。

```ts
for await (const chunk of readSSE(res.body)) {
  const delta = chunk?.choices?.[0]?.delta
  if (delta?.content) emit(delta.content)
}
```

看起来简单，但有三个坑，每一个都在代码里：

1. **SSE 是字节流，不是消息流。** 一次 `read()` 可能只拿到半行，
   所以要自己按 `\n` 切、把残余留在缓冲里，等下一批字节补齐。
2. **工具参数也是流式的。** `arguments` 会被切成好几段 JSON 碎片
   （`{"comm` / `and": "ls` / ` -1"}`），必须按 `index` 累积拼完再 `JSON.parse`。
   拼错的表现是 `参数不是合法的 JSON 对象`。
3. **渲染要和循环解耦。** `callModel()` 只负责回调 `emit(text)`，
   什么时候换行、什么时候接工具输出，是 `runTurn()` 的事。

想对比"没有流式"是什么体验——两条命令的唯一差别就是那个 flag：

```sh
node harness.ts --mock "x"                # 一个字一个字冒出来（约 1.2s）
node harness.ts --mock --no-stream "x"    # 等完整回复，一次性出现（约 0.1s）
```

## 本地假模型（不花钱测流式）

`scripts/fake-llm.mjs` 是一个只实现 `/chat/completions` 的 SSE 服务器，
它会**故意**把工具参数切成三段发出来：

```sh
node scripts/fake-llm.mjs &
HARNESS_BASE_URL=http://127.0.0.1:8787 DEEPSEEK_API_KEY=fake node harness.ts --yes "看看目录"
```

一次跑完同时验证三件事：流式解析、碎片拼接、工具结果回喂。
没有 API key、不花一分钱。

## 看得见每一步

工具执行不再是一个黑盒：每次调用后终端会多出一段摘要。

```
  → bash seq 1 20000
  ← 20002 行 · 106.4 KB · 0.0s
  │ 1
  │ 2
  │ 3
  │ … 还有 19999 行
  ⚠ 已截断：原始 106.4 KB，模型只收到 29.3 KB

  · 上下文 ≈ 8.8k / 128.0k (7%)
```

四个信息各自解决一个问题：

| 显示 | 回答的问题 |
|---|---|
| `20002 行 · 106.4 KB · 0.0s` | 它跑了多大、多久 |
| 前三行预览 | 它到底输出了什么 |
| `⚠ 已截断` | 我看到的和模型看到的是不是同一份 |
| `上下文 ≈ …` | 我还能聊多久 |

**截断必须可见**，这是这一层最重要的设计。之前超长输出被悄悄砍到 30k 字符，
模型收到一句"已截断"的提示，而人完全不知道——于是你会在信息不完整的前提下做判断。

上下文占用超过 50% 会变黄；到 70% 会自动压缩（见下一节），到 100% 变红。
预算可以用 `HARNESS_CONTEXT_BUDGET` 调，默认 128k。

> `estimateTokens()` 只是粗估：中文按 1 字 ≈ 0.9 token，其余按 3.5 字符 ≈ 1 token。
> 数字和代码会低估，它够用来触发警告，不够用来做计费。

## 上下文压缩

聊久了上下文会满。超过预算的 70% 时，程序会把最老的几轮对话压成一段摘要：

```
  ⟳ 压缩上下文：443 → 272，折叠 12 条早期消息
```

摘要不是丢掉，而是**写进 system prompt**：

```
## 历史摘要（更早的对话已压缩）
用户查看过目录，确认项目由 harness.ts、docs、scripts 组成；已执行过 ls，未决问题：无。
```

### 一个必须遵守的约束

**切口只能落在 user 消息上。**

因为一条带 `tool_calls` 的 assistant 消息，后面必须紧跟对应 id 的 tool 消息。
从中间切开会留下"孤儿调用"，下一次请求会被 provider 直接拒绝：

```
Error: messages with role 'tool' must be a response to a preceding message with 'tool_calls'
```

所以压缩的单位是**整轮**：从第二条 user 消息往前砍，保留最近 2 轮。

### 压不动就降级

压完还超预算，就退一档：从"保留最近 2 轮"降到"只保留当前轮"，
把中间所有历史都折进摘要。再压不动就直说：

```
  ⚠ 压缩后仍有 199，已只剩当前轮可保留
```

### 试一下

用很小的预算能马上看到效果：

```sh
HARNESS_CONTEXT_BUDGET=600 node harness.ts --mock "一" "二" "三" "四" "五"
```

### 可调参数

| 变量 | 默认 | 作用 |
|---|---|---|
| `HARNESS_CONTEXT_BUDGET` | 128000 | 预算总额 |
| `HARNESS_COMPACT_AT` | 0.7 | 超过预算的多少比例就压 |
| `HARNESS_KEEP_TURNS` | 2 | 压缩时保留最近几轮 |

## 五层分别在哪

| 层 | 代码位置 | 你现在能怎么改 |
|---|---|---|
| 1. 模型接入 | `callModel()` → `streamRequest()` / `plainRequest()` | 换 provider、接新端点、单独渲染 `reasoning_content` |
| 2. 循环 | `runTurn()` → `maybeCompact()` | 并行工具调用、重试、更聪明的压缩策略 |
| 3. 工具 | `TOOLS[]` | 往数组里加一项就多一个能力 |
| 4. 权限 | `approve()` + `resolveInWorkspace()` | 白名单、路径沙箱、按工具分级 |
| 5. 载体 | `main()` | 换成 HTTP 服务、TUI、或嵌进别的程序 |

### 循环总共就这三行逻辑

```ts
const assistant = await callModel(messages, tools, emit)
messages.push(assistant)
if (!assistant.tool_calls?.length) return        // 没有工具调用 = 这一轮结束
for (const call of assistant.tool_calls) {       // 有就执行，把结果塞回 messages
  messages.push({ role: 'tool', tool_call_id: call.id, content: await runTool(call) })
}
```

所有"高级 harness"——子 agent、并行工具、上下文压缩、计划模式、审批策略——
都是在扩写这几行，没有魔法。

## 加一个工具（3 分钟）

在 `TOOLS` 数组里加：

```ts
{
  name: 'git_diff',
  description: '查看当前工作区未提交的改动',
  parameters: { type: 'object', properties: {}, required: [] },
  async run() {
    const { stdout } = await runShell('git diff --stat && git diff')
    return truncate(stdout || '没有未提交的改动')
  },
}
```

模型下一轮就会自动看到这个工具，不需要改别的。

## 权限模型

- 只读工具（`read_file`）直接放行
- 有副作用的工具（`write_file`、`bash`）在交互终端里弹窗：`y` 批准 / `a` 本次会话总是允许 / 其他键拒绝
- 非交互环境（管道、CI）默认**拒绝**有副作用的调用
- `--yes` 全部放行（给脚本用，但等于放弃最后一层保护）

路径约束在 `resolveInWorkspace()`：所有文件操作只能落在启动目录内。这是最弱但有意义的一层沙箱。

## 故意没做的事

这份代码刻意留白，因为每一条都是你接下来要亲手加的东西：

- 工具输出没有折叠/翻页，超过 3 行就只能看摘要
- 推理过程（`reasoning_content`）没有单独渲染
- 压缩只保留最近若干轮，更早的信息只剩摘要
- 失败重试与超时
- 并行工具调用
- 子 agent / 任务委派
- MCP 接入
- 真正的进程沙箱（macOS `sandbox-exec`、Linux namespace）
- 会话恢复（现在只能读日志，不能续跑）

## 和 DSH 的关系

你刚写的这五层，在 DSH 里各自由插件承担，一棵插件树就是整个 harness：

| 你写的 | DSH 里对应的东西 |
|---|---|
| `callModel()` | `ctx.llm` 上的模型适配器 |
| `runTurn()` | `@deepseek-ai/dsh-agent-loop` |
| `TOOLS[]` + `ctx.tools.register` | 工具注册表 + `dsh-tool-*` 包 |
| `approve()` | 沙箱与审批策略插件 |
| `main()` | profile + 启动器（`dsh web` / `headless` / `acp` / `sdk`） |
| `.harness-sessions/*.jsonl` | 会话日志 + 投影 |

等你自己写到"想要一个 Web 界面 / 想要接三个模型做路由 / 想要多会话并发"的时候，
就会明白为什么它是插件树而不是一个大文件——那时候再回到路线 A，你会看得懂每层在干什么。

## 演进记录

每个阶段做了什么、为什么做、怎么实现的、验证过什么，都记在 [`docs/evolution/`](./docs/evolution/README.md)。

```sh
git log --oneline --decorate --graph --all   # 时间线
git show stage-01                            # 某一阶段的完整改动
git diff stage-01 stage-02                   # 两个阶段之间改了什么
```

