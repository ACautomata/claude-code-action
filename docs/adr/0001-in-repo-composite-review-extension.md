# 在根 action.yml 上以条件步骤扩展 review，并通过结构化输出发布

2026-12-30 决定：自动 code review 就在 fork 仓库 `ACautomata/claude-code-action` 内实现，外部通过 `uses: ACautomata/claude-code-action@v2` 加 `review: true` 调用。扩展根 `action.yml` 的 composite 条件前置/后置步骤包裹既有 `run` 步骤（非 review 模式行为完全不变），reviewer 不直接调用 inline-comment MCP 或 `gh pr comment`，而是通过 `--json-schema` 输出结构化 findings，由确定性后置脚本去重、过滤并发布。

## Considered Options

- 另建独立公开仓库或子目录 Action（如 `/review@v2`）：2026-12-30 用户明确纠正不需要另建仓库，要求在本仓库改并用本仓库 `v2` tag 对外提供（上游 `v1` tag 已存在）。
- 新增 `src/modes/` review mode 深度嵌入 `run.ts`：与上游同步代码冲突面大，不符合「不动核心 `run.ts`」的共识。
- 继续用 inline-comment MCP 缓冲 + Haiku 分类作为 review 主通道：跨轮 resolve、指纹去重依赖模型自觉，超时/取消时缓冲会丢。

## Consequences

外部入口简洁且 `v1` 语义不受干扰；上游同步冲突主要局限在根 `action.yml` 新增的条件段落与输入/输出声明（好解）；我们需自行维护 GitHub REST/GraphQL 发布适配器并确保后置步骤在 token 吊销前执行。
