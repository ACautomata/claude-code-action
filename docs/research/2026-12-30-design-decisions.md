# 自动 Code Review Action 关键设计决策记录（2026-12-30）

本文件记录 2026-12-30 `grill-with-docs` 会话中的决策历史（写历史不写现状，后确认的结论标注取代关系）。

- **交付形态（2026-12-30 定稿）**：在本 fork 仓库 `ACautomata/claude-code-action` 内改，扩展根 `action.yml` composite 条件步骤，外部通过 `uses: ACautomata/claude-code-action@v2`（传 `review: true`）调用。移动大版本 **tag 用 `v2`**（避开已被上游占用的 `v1` tag），配 `v2.0.0` 固定 release tag，在 Git Flow `release` 合入 `main` 后打 tag。`run.ts` 核心与 `base-action/` 公共 API 不改。
  - _Superseded_：同日的早前版本中，曾把「外部可以调用 github action」误解为另建独立公开仓库（曾误建 `ACautomata/claude-code-review-action`）；用户随后明确纠正「在本仓库改」，该另建仓库方案作废。
- **收敛目标**：PR 跨轮次「review → 修改 → 再 review」3 轮以上不收敛，融合单次评审内 finder + 独立对抗 verifier 过滤误报。
- **收敛机制**：外部确定性 reducer + sticky 评论 HTML 注释内嵌 JSON Review Ledger；去重键 `(file, category)` 加归一化锚点哈希；第 2–3 轮封闭集修复验证 + 机械锚点门；只让 `Important` 阻塞；3 轮上限达到后退订阅 label 并升级总结。不用 Stop hook 收敛。
- **评论与触发**：后置脚本统一发评论（Important inline、`suggestion` 仅在完整修复时给、Nit 默认汇总限 5 条、Pre-existing 默认只计数）；`@claude review` 单次全量不订阅、`@claude review always`/`stop` 通过 label 管订阅；默认 `review_mode: observe` 不阻塞，可切 `enforce`。
- **安全规则**：`REVIEW.md` 从 base/default 分支读取；放松类规则仅在 base 分支受保护时生效；reviewer 只读工具权限 + `--permission-mode auto`。
- **不在范围**：Action 不自动 push 代码、不 approve/request changes；上游 `upstream/main` 合入 `develop` 另行执行（R1 方案 A：基线 SHA 台账单提交快照同步，避开 GF201）。
