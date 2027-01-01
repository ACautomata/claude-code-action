# Code Review Convergence

面向 PR 的自动代码评审与跨轮收敛治理领域词汇表，供本 Action 的使用者与实现者统一语言。

## Language

**Review Round（评审轮次）**:
针对一个 PR 的一次完整自动评审运行，从第 1 轮开始递增，上限由 Round Cap 约束。
_Avoid_: iteration, pass（容易与验证通过混淆）

**Finding（评审发现）**:
评审器产出的一个候选问题项，包含位置、类别、严重度、证据与指纹；只有通过验证且满足发布规则的部分才会展示给作者。
_Avoid_: comment, issue（comment 指已发布到 GitHub 的评论载体）

**Severity（严重度）**:
Finding 的三档分级：`Important`（合并前应修掉的新增或变糟缺陷）、`Nit`（小改进建议）、`Pre-existing`（PR 前已存在且未因本 PR 恶化的旧问题）。
_Avoid_: normal, minor, critical 混用

**Review Ledger（评审台账）**:
记录某个 PR 当前评审轮次、上次评审提交与变更哈希、所有已知 Finding 状态与统计的结构化记录，跨 workflow run 传递事实。
_Avoid_: memory, history log

**Fingerprint（发现指纹）**:
由规范化的文件与类别加稳定代码锚点计算出的标识，用于跨轮识别同一个 Finding 而不受行号位移影响。
_Avoid_: line number key

**Closed-set Verification（封闭集验证）**:
后续轮次只对台账中仍 open 的 Important Finding 逐条判定已修复、未修复或因作者回复而关闭的核验方式。
_Avoid_: open-ended re-review

**Mechanical Anchor Gate（机械锚点门）**:
由确定性脚本执行的范围检查：复评新发现的位置必须落在允许的新增改动行范围内，否则降级为延后记录而非正式发布。
_Avoid_: diff-only prompt

**Round Cap（轮次上限）**:
允许自动评审运行的最大轮次数（默认 3），达到后停止自动重审并升级交还人类。
_Avoid_: timeout

**Provider Rate Limit（供应商限流）**:
模型供应商以 HTTP 429 或配额耗尽拒绝一次评审运行的状态；它是可自愈的外部窗口，不是评审结论。命中时输出 `rate_limited` 判定与 `review_rate_limit` 信号，不写 GitHub、不改 Review Ledger、不消耗 Round Cap、不升级。
_Avoid_: review error, retry failure

**Base Rules（基线规则）**:
从受保护的 base/default 分支读取的评审规则（如 `REVIEW.md`），定义 Important 标准、Nit 上限与检查范围，不信任 PR 工作区内的同名副本。
_Avoid_: custom prompt

**Subscription Label（订阅标签）**:
标记某个 PR 是否订阅了 push 后自动增量复评的 GitHub 标签；单次手动评审不隐含订阅。
_Avoid_: follow flag

**Observe / Enforce（运行模式）**:
Action 对合并阻塞的态度：Observe 只报告不阻塞，Enforce 仅对未关闭的 Important 阻塞合并。
_Avoid_: dry-run / hard-mode
