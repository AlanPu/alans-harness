# stage 01：最小可用 harness

- 日期：2026-11-29
- 标签：`stage-01`（`git rev-parse stage-01` 查看它指向的提交）

## 一句话

从空仓库到一个能跑通的单文件 harness：模型接入、循环、三个工具、审批与路径沙箱、JSONL 会话日志，外加一个不依赖 API key 的 mock 演示模式。

## 为什么做这个

出发点不是"缺一个工具"，而是"想拥有自己的 harness，但不知道它该以什么形式存在"。

先厘清了一件事：harness 的形态（app / CLI / 桌面 / 编辑器插件）由**载体层**决定，
而真正要写的是上面四层——模型接入、循环、工具、权限。同一个内核可以挂任意载体。

然后是路线选择：

| 路线 | 内容 | 为什么没选 / 选了 |
|---|---|---|
| A. 组合式 | 在 DSH 上做自己的 profile + bundle | 更快，但会跳过"循环"这一层，学不到东西 |
| **B. 从零写** | 自己写 loop + tools + 审批 | **选了**：不亲手写一遍，就看不懂以后要用的插件树里每层在干什么 |
| C. SDK 嵌入 | 调现成 SDK | 目标是理解，不是交付 |

结论：先写一个"最小但完整"的实现，五层都亲手碰一遍，再决定往哪个方向长。

## 做了什么

| 文件 | 改动 | 规模 |
|---|---|---|
| `harness.ts` | 全部核心逻辑：五层实现 | 457 行 |
| `README.md` | 五层代码地图、扩展指南、刻意留白清单 | 90 行 |
| `package.json` | ESM + `start` / `mock` 两个脚本 | 16 行 |
| `.env.example` | API key 与端点配置示例 | 6 行 |
| `.gitignore` | 排除 `node_modules` / `.env` / 会话日志 | 3 行 |
| `docs/evolution/*` | 本演进记录体系 | 3 个文件 |

## 怎么实现的

### 五层的位置

| 层 | 函数 | 说明 |
|---|---|---|
| 模型接入 | `callModel()` | 一个 `fetch` 打 `/chat/completions`，没有 SDK |
| 循环 | `runTurn()` | 模型请求 → 执行工具 → 再请求，直到没有 `tool_calls` |
| 工具 | `TOOLS[]` | 三个工具：`read_file` / `write_file` / `bash` |
| 权限 | `approve()` + `resolveInWorkspace()` | 副作用操作弹窗，路径锁在 workspace 内 |
| 载体 | `main()` | REPL + 一次性执行两种模式 |

### 循环的全部逻辑

```ts
const assistant = await callModel(messages, tools)
messages.push(assistant)
if (!assistant.tool_calls?.length) return
for (const call of assistant.tool_calls) {
  messages.push({ role: 'tool', tool_call_id: call.id, content: await runTool(call) })
}
```

后面所有"高级特性"都是在这上面加东西，所以这十几行值得逐字读懂。

### 关键决策

**单文件，不拆模块。**
这个阶段的读者是作者本人，价值在"从上到下十分钟读完"。拆分留到文件撑不住的时候——
一个不能一口气读完的教学实现，教学价值会打对折。

**零依赖。**
用 Node 26 的类型剥离直接跑 `.ts`，用内置 `fetch` 发请求，不引 provider SDK、不引构建工具。
代价是类型检查要另外跑；收益是"模型调用"这件事以 20 行 HTTP 的形式暴露在读者面前，
而不是藏在一层 SDK 里。

**mock 模式优先于真模型。**
没有 API key 也能验证整条链路，这是能当场交付的前提。
`mockModel()` 用脚本化的假响应依次返回：越界读 → bash → 写文件 → 收尾。
它同时兼作**可执行的文档**：跑一遍就能看到循环长什么样。

**工具失败返回结果，不抛异常。**
`runTool()` 内部 `catch`，把错误字符串作为 `tool` 消息回喂。
模型看到 `工具执行失败：路径越界…` 之后会自己换策略——这是 agent 能自我纠正的机制，
也是它比"脚本"更像"agent"的地方。

**路径沙箱用字符串判断，不用进程隔离。**
`resolveInWorkspace()` 把相对路径解析成绝对路径，再 `relative()` 出去看是否以 `..` 开头。
这是最弱但零成本的一层约束；它能防手滑和模型走偏，防不住恶意代码——
真正的沙箱是后续阶段的事，这里不能假装有。

**审批分四档。**

| 情况 | 行为 |
|---|---|
| 只读工具 | 直接放行 |
| 有副作用工具 + 交互终端 | 弹窗：`y` 批准 / `a` 本会话总是允许 / 其他键拒绝 |
| 有副作用工具 + 非交互（管道、CI） | 默认**拒绝** |
| 显式 `--yes` | 全部放行（给脚本用，等于放弃保护） |

默认值选择的原则：**没人看着的时候，宁可少做。** 这样把它挂进定时任务也不会出事。

**会话日志放 workspace 内（`.harness-sessions/`）。**
原设计放 `~/.alans-harness/`，但那样调试时要跳到另一个目录、还会被文件沙箱拦。
放项目里可以 `cat` 一眼看到，顺带被 `.gitignore` 排除，代价是污染工作目录——
对这个项目是划算的。

**用演进文档而不是 CHANGELOG。**
CHANGELOG 记"改了什么"，演进文档记"为什么改、怎么实现的"。前者 git log 就能给，
后者只有人愿意写的时候才存在。

### 踩到的坑

1. **审批需要 readline，但一次性执行模式没有创建它。**
   最初 `approve()` 直接调 `rl.question()`，非 REPL 模式下 `rl` 未定义。
   修法：把 `createInterface` 提到分支之前，只在 TTY 时创建，一次性模式用完即关。

2. **会话目录选在 home 下会被文件策略拦住。**
   改为 workspace 内的 `.harness-sessions/`，顺带解决了"日志不好找"的问题。

## 验证

| 验证项 | 命令 | 结果 |
|---|---|---|
| mock 端到端 | `node harness.ts --mock "…"` | 四步走完，退出码 0 |
| 越界读被拒 | mock 第一步读 `../../etc/passwd` | 返回 `路径越界`，循环继续 |
| 写文件过审批 | mock 第三步写 `.harness-sessions/mock-demo.txt` | 非交互自动放行，文件内容正确 |
| 日志完整性 | `cat .harness-sessions/*.jsonl` | 逐条记录 user/assistant/tool/stop |
| 缺 key 保护 | `node harness.ts` | 提示缺 `DEEPSEEK_API_KEY` 并退出 1 |
| 非交互保护 | `echo hi \| node harness.ts` | 提示改用一次性命令并退出 1 |

**未验证**：交互终端里的审批弹窗。当前环境无法分配 pty（`script: openpty: Operation not permitted`），
需要在本机终端手动跑一次 `node harness.ts --mock` 确认。

## 遗留

这一阶段故意没做的事，按优先级：

- **流式输出**——现在等完整回复，体感很慢（下一个阶段的首选）
- **上下文压缩**——聊久了会撞上限，没有任何处理
- **重试与错误恢复**——模型调用失败就直接冒到顶层
- **并行工具调用**——现在是串行 `for`
- **真正的进程沙箱**——路径约束不等于权限隔离
- **会话恢复**——日志只能读，不能续跑
- **多模型路由**——单 provider 单 model

## 下一步

三条都合理：先补流式（体验）、先加自定义工具（能力）、先做压缩（寿命）。
哪个先来取决于下一次真正用起来时最先被什么卡住。
