# REVIEW.md 从 base 分支读取且放宽规则需分支受保护

2026-12-30 决定：`REVIEW.md` 一律通过 `git show` 从 base/default 分支读取，不读 PR checkout 里的副本；其中排除路径、降低严重度、提高 Nit 上限等放松类规则仅在 base 分支受保护时采纳。

## Considered Options

- 直接读工作区 `REVIEW.md`：底层 `claude-code-action` 不会自动从 base 恢复 `REVIEW.md`（2026-12-16 官方博客确认），PR 可通过修改该文件给自己的问题放水。
- 完全禁止放松类规则：会丧失团队按子目录定制规则的价值，对齐官方「仅受保护分支生效」语义后兼顾灵活与安全。

## Consequences

前置准备步骤需要查询 base 分支保护状态并显式调用 git 读取指定 ref；文档需引导维护者把 `REVIEW.md` 放进 `CODEOWNERS`。
