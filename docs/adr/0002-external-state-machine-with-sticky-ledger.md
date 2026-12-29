# 外部确定性状态机与 sticky 评论内嵌 JSON 台账

2026-12-30 决定：跨轮收敛状态机放在 GitHub Actions 外部脚本中实现，状态以版本化 JSON 存于专属 sticky 评论的 HTML 注释中，并与 GitHub 原生 review thread 状态交叉核对；去重键采用 `(file, category)` 加归一化锚点哈希，不单用行号或代码原文。

## Considered Options

- 依赖 Stop hook 或 prompt 让模型自己决定停止：官方 hooks 文档确认返回结构化输出时 Stop hook block 仍可结束 turn，且长会话 resume 会让 reviewer 记住自己找过茬而加剧目标漂移。
- 用 `actions/cache` 或 artifact 存状态：缓存有淘汰与分支可见性规则，artifact 跨 run 拉取繁琐，sticky 评论天然跟 PR 同生命周期且可观测。

## Consequences

每次 run 都是无状态 fresh context 评审加外部台账，天然避开 Stop hook 与 `--json-schema` 的互斥坑，也不依赖跨 run 缓存命中率。
