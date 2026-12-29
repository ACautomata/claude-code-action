# Review instructions

<!--
Template for the repository root REVIEW.md read by automated code review.

The reviewer reads REVIEW.md from the pull request's base branch (or the default
branch for forks and authors without write access) with `git show`; it never
reads the copy in the pull request's working tree. Relaxation instructions —
"Cap the nits" above the default, "Do not report" exclusions and "lower
severity" style instructions — only take effect when the branch they are read
from is protected (branch protection or a ruleset). Important definitions and
"Always check" items apply on any branch. Only this root REVIEW.md is read;
`@include` directives are not resolved.

Add REVIEW.md (and any files it references) to CODEOWNERS so changes to the
review rules require a maintainer review, for example:

    # .github/CODEOWNERS
    /REVIEW.md @your-org/maintainers
-->

## What Important means here

Reserve Important for findings that would break behavior, leak data, or block
a rollback: incorrect logic, unscoped database queries, PII in logs or error
messages, and migrations that are not backward compatible. Style, naming, and
refactoring suggestions are Nit at most.

## Cap the nits

Report at most 5 Nits per review.

## Do not report

- Anything CI already enforces: lint, formatting, type errors
- Generated files under `src/gen/` and any `*.lock` file
- Snapshot files matching `**/*.snap`
- Test-only code that intentionally violates production rules

## Always check

- New API routes have an integration test
- Log lines do not include email addresses, user IDs, or request bodies
- Database queries are scoped to the caller's tenant
