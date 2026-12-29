# 只让 Important 驱动闭环并设 3 轮上限

2026-12-30 决定：只有 `Important` 进入阻塞与复评闭环；Nit 限默认 5 条只进汇总，Pre-existing 默认只计数；第 2–3 轮采用封闭集修复验证加机械锚点门，第 3 轮后仍有未关闭 Important 时退订自动重审并输出升级总结交还人类。

## Considered Options

- 开放式 `while True` 或「没有进一步建议才 PASS」：官方与社区实证均会导致 50+ 轮不收敛与 intent drift。
- 不设机械锚点门、只靠 prompt 要求只看 fix diff：社区实证 reviewer 会在 fixer 刚改的新代码上不断提出新边界问题直至顶到上限。

## Consequences

极端情况下会放弃少量「位于未改动行的真实旧 bug」，这是用收敛性和意图稳定换取的明确取舍；漏掉的真实模式应通过 `REVIEW.md` 或测试沉淀，而不是放宽单轮循环。
