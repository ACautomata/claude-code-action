# Git Flow 与运行环境门禁实测约束（2026-12-30）

以下为 2026-12-30 在 `ACautomata/claude-code-action` 与本机环境实测的事实，供后续维护者理解流程取舍原因：

- **ruleset `protect-main-develop`**：`bypass_actors` 为空（管理员不能绕过）；要求 PR 及 `git-flow` check 通过、合并前解决 review conversations、禁止直推与强推。
- **ruleset `restrict-branch-creation`**：远端新建分支只允许 `main`、`develop`、`feature/*`、`release/*`、`hotfix/*`、`support/*`。
- **GF201 与上游同步**：`pr_lint` 仅对 `main → develop` 跳过 commit message 检查。上游含非 Conventional Commits 标题的提交（如 `Add repository context...`），走 `feature/...` 合并上游会触发 20+ 条 GF201 失败，因此上游同步需采用「基线 SHA 记录 + 单提交快照」方案（R1 方案 A）。
- **GF301 拦截现象**：拦截手动删除 `feature/*` 分支，实测也拦截本地 `git branch -D`（即使报错提示文案称本地 `-D` 允许），且 `cli.py init` 不能引导完全空的远端仓库（报 HTTP 409 Git Repository is empty）。新仓库初始化前先通过 `--add-readme` 建好远端 `main` 初始提交，再运行官方 `init` CLI。
- **Auto mode 环境限制**：File Write Roots 只允许写当前 git 仓库、linked worktrees 与 `/tmp`；`gh repo create --public` 会被 `[Create Public Surface]` 拦截，须用户本人用 `!` 执行或配置 `permissions.allow`。Sagittarius PreToolUse hook 全局作用于所有本地仓库，禁止直接在 `main`/`develop` 分支 commit 或 push。
