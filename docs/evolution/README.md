# 演进记录

这个目录回答一个问题：**这个 harness 是怎么一步步长成现在这样的。**

每个阶段一份文档，记录"做了什么、为什么做、怎么实现的、验证过什么、还缺什么"。
代码告诉你"是什么"，这里告诉你"为什么"和"当时怎么想的"——半年后回头看，这部分才是真正值钱的。

## 三个视图

| 想看什么 | 怎么看 |
|---|---|
| 全景（每阶段一行） | 下面的[阶段总览](#阶段总览) |
| 时间线（提交与标签） | `git log --oneline --decorate --graph --all` |
| 某阶段的完整改动 | `git show stage-01` |
| 某阶段的来龙去脉 | 点开对应文档，如 [stage-01](./stage-01-minimal-loop.md) |

## 阶段总览

| # | 日期 | 主题 | 一句话 | 标签 |
|---|---|---|---|---|
| 01 | 2026-11-29 | [最小可用 harness](./stage-01-minimal-loop.md) | 五层单文件实现，`--mock` 可无 key 端到端演示 | `stage-01` |
| 02 | 2026-11-29 | [流式输出](./stage-02-streaming.md) | SSE 边收边显示，工具参数按碎片拼接，附本地假模型 | `stage-02` |
| 03 | 2026-11-30 | [可观测性](./stage-03-observability.md) | 工具结果摘要、截断可见、上下文占用仪表盘 | `stage-03` |
| 04 | 2026-12-01 | [上下文压缩](./stage-04-compaction.md) | 超阈值折叠旧轮次为摘要，两级降级 | `stage-04` |

> 用标签而不是提交号做锚点：提交号会被 `amend` / `rebase` 改写，标签不会。
> 想知道某个标签指向哪次提交，`git rev-parse stage-01`。

## 记录约定

- **一个阶段 = 一次提交 + 一个 `stage-NN` 标签**，编号从 01 连续递增。
- 提交信息以 `stage NN:` 开头，正文写清改动和验证，便于 `git log` 直接读。
- 文档从 [TEMPLATE.md](./TEMPLATE.md) 复制，**"验证"和"遗留"两节必须写**——
  没有验证的改动不算完成，没有遗留的阶段说明你想得不够远。
- 文档里的代码引用用函数名，不要写行号：行号会漂，函数名不会。

## 新增一个阶段

```sh
# 1. 先改代码，跑通验证
# 2. 建文档（编号取上一个 +1）
cp docs/evolution/TEMPLATE.md docs/evolution/stage-02-<slug>.md
# 3. 填文档，并在上面的总览表加一行
# 4. 提交 + 打标签 + 推送
git add -A
git commit -m "stage 02: <一句话主题>"
git tag -a stage-02 -m "stage 02: <一句话主题>"
git push origin main --tags
```

标签让"演进"变成一条可 checkout 的时间线：

```sh
git tag -l                    # 所有阶段
git diff stage-01 stage-02    # 两个阶段之间到底改了什么
git checkout stage-01         # 回到那个阶段跑一遍
```
