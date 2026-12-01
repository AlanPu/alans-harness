# stage 04：上下文压缩

- 日期：2026-12-01
- 标签：`stage-04`

## 一句话

上下文超过预算 70% 时，把最老的整轮对话折叠成一段摘要写进 system prompt；压不动就降级到只留当前轮。

## 为什么做这个

stage 03 装上了仪表盘，第一件看到的事就是：**数字只会往上走**。

单条工具结果上限 30k 字符（约 8–10k token），几轮重度使用就能把 128k 的预算吃掉一半。
而且上下文爆掉不是"变慢"，是**直接报错**——整轮对话作废，还得手动清掉重来。

所以这一阶段要解决的是"能不能长期用"，不是"好不好用"。

## 做了什么

| 文件 | 改动 | 规模 |
|---|---|---|
| `harness.ts` | `maybeCompact` / `summarize` / `renderTranscript`、两级降级、多提示词入口、占用色阶 | +144 / −13 |
| `scripts/fake-llm.mjs` | 摘要请求分支；工具判断改为"按当前轮" | +24 / −1 |
| `README.md` | "上下文压缩"一节 | +57 |

## 怎么实现的

### 一、切口只能落在 user 消息上

这是整件事里最容易翻车的地方。

消息序列长这样：

```
user → assistant(tool_calls) → tool → tool → assistant → user → ...
```

一条带 `tool_calls` 的 assistant，后面必须紧跟**每个 call id 对应**的 tool 消息。
从中间切一刀，剩下的 tool 消息就成了"孤儿"，下一次请求直接被 provider 拒绝：

```
messages with role 'tool' must be a response to a preceding message with 'tool_calls'
```

所以压缩的单位是**整轮**，从不晚于倒数第 N 条的 user 消息处下刀：

```ts
const turnStarts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []))
const cut = turnStarts[turnStarts.length - keepTurns]
const dropped = messages.slice(1, cut)      // 整轮，不会切开 tool 配对
messages.splice(1, cut - 1)
```

### 二、摘要写进 system prompt，而不是插一条 user 消息

最直觉的做法是 `messages.splice(1, 0, { role: 'user', content: '摘要：…' })`。
问题是它会制造**连续两条 user 消息**（摘要 + 当前提问），
有些 OpenAI 兼容端点对此不客气；换成 system 消息又会有"多个 system 是否允许"的差异。

最终选择是重建第一条 system 消息：

```ts
function buildSystemPrompt(): string {
  return historySummary ? `${BASE_PROMPT}\n\n## 历史摘要（更早的对话已压缩）\n${historySummary}` : BASE_PROMPT
}
```

好处是位置永远合法：一条 system 打头，后面全是 user/assistant/tool。
而且语义也对——摘要就是"常驻背景"，本来就该待在 system 里。

### 三、触发点是每个 step，不是每轮

压缩检查放在 `runTurn` 的每一步开头，而不是每轮开头：

```ts
for (let step = 1; step <= CONFIG.maxSteps; step++) {
  await maybeCompact(messages)   // 上一条工具结果可能刚好把上下文撑过阈值
  ...
}
```

因为真正的大头是**工具输出**，它在一轮之内就进来了。
只在每轮开始时检查，等于等到下一次用户提问才补救，中间那次请求可能已经超了。

### 四、压不动就降级

第一版只保留最近 2 轮，压完可能仍然超预算——尤其是当前轮自己就很大。
所以压完还超就退一档：

```ts
for (const keepTurns of [...new Set([CONFIG.keepTurns, 1])]) { ... }
```

2 轮 → 1 轮（只留当前轮），把所有历史都折进摘要。
再压不动就明说，而且**同一轮只提示一次**：

```
  ⚠ 压缩后仍有 199，已只剩当前轮可保留
```

### 五、摘要请求不复用 `callModel()`

摘要走独立的 `fetch`：不带 tools、非流式、单独的 system prompt。

复用 `callModel` 会顺手把工具定义发过去（模型可能又想调工具），
而且流式渲染回调在这里毫无意义。**不同用途的请求就该分开写**，哪怕有几行重复。

摘要失败也不影响主流程，退化成一句占位继续跑：

```ts
catch (err) {
  summary = `（摘要失败：${(err as Error).message}）已丢弃 ${dropped.length} 条早期消息。`
}
```

## 验证

| 验证项 | 命令 | 结果 |
|---|---|---|
| mock 压缩 | `HARNESS_CONTEXT_BUDGET=600 node harness.ts --mock "一" "二" "三"` | `493 → 263`，折叠 8 条 |
| 真实摘要链路 | 假模型 + 5 轮 | `443 → 272`，折叠 12 条；日志里 summary 是假模型返回的文本 |
| 摘要落点 | 查看日志 `compact` 事件 | `{before, after, dropped, summary}` 齐全 |
| 压后继续对话 | 同上 | 压缩后下一轮正常，上下文停在 51% |
| 压不动 | 预算调到 250 | 只提示一次，不刷屏 |

## 踩到的坑

**1. 假服务器的工具判断用错了范围。**

原来判断"这轮用过工具没有"用的是全局 `messages.some(m => m.role === 'tool')`。
压缩一删掉旧轮次，全局就没有 tool 消息了，假模型于是每轮都重新跑一遍 `ls`——
表现为"压缩之后模型行为突然变了"。改成只看当前轮：

```js
const lastUser = body.messages.map((m) => m.role).lastIndexOf('user')
const hasToolResult = body.messages.slice(lastUser + 1).some((m) => m.role === 'tool')
```

这提醒一件事：**测试替身的启发式规则，本身也会引入 bug**。

**2. 每步都刷"压不动"。**

检查在 step 里，压不动就在每一步喊一次。加了个 `compactWarnedThisTurn` 标志，每轮只喊一次。

**3. 改完功能忘了改文案。**

仪表盘那句"过半了，下一个阶段该做压缩"在压缩做完之后就变成了误导。
现在改成动态读取阈值：`—— 过半了，到 70% 就会自动压缩`。

## 遗留

- **摘要不可逆**：上下文里再没有原始消息，只有日志里有。想做"可回溯"得引用会话日志
- **摘要会累积**：每次压缩都往 `historySummary` 后面拼，越滚越长；理想做法是"摘要的摘要"
- **压缩时机是硬阈值**：没有考虑"这一轮正在做关键操作"，可能把还没用上的线索压掉
- **没有开关**：想临时关掉压缩只能调大预算（`HARNESS_COMPACT_AT=1.1`）
- **估算误差会传导**：`estimateTokens()` 对数字/代码偏低，实际触发可能晚于预期

## 下一步

两个方向，不冲突：

1. **更便宜的第一次压缩**：先把旧工具结果替换成占位符（不调用模型），
   还超再走摘要。大部分场景下光这一步就够，且零成本、零信息损失风险。
2. **真实 API 长对话实测**：现在的数据都来自假模型和小预算，
   真实 endpoint 对"多轮 + 压缩后"的行为（尤其是 system 变更）还需要验证。
