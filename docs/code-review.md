# Automated Code Review

Turn on convergent, automated pull request review with one input:

```yaml
- uses: ACautomata/claude-code-action@v2
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    review: true
```

When `review: true`, the action runs a read-only Claude reviewer and publishes
results deterministically: a sticky summary comment carries the human-readable
verdict and a machine-readable Review Ledger, inline comments are posted only
for `Important` findings, later pushes get an incremental closed-set re-review,
and the review escalates to a human after a bounded number of rounds. When
`review` is not `"true"` (the default), every existing tag and agent mode
behavior is unchanged.

Use the ready-to-copy workflow examples and start here:

- [`examples/code-review.yml`](../examples/code-review.yml): automatic review
  on `pull_request` (`opened`, `ready_for_review`, `reopened`,
  `synchronize`).
- [`examples/code-review-commands.yml`](../examples/code-review-commands.yml):
  manual `@claude review` commands on `issue_comment` (`created`).
- [`examples/REVIEW.md`](../examples/REVIEW.md): repository review rules
  template for the base branch.

The domain vocabulary (Review Round, Review Ledger, Finding, Fingerprint,
Round Cap, Base Rules, Subscription Label and so on) is defined in
[`GLOSSARY.md`](../GLOSSARY.md).

> **Warning: branch protection and review threads.**
>
> If your branch protection enables **"Require conversation resolution before
> merging"** and `review_post_inline` is `true` (the default), every unresolved
> `Important` inline thread blocks merging, even when `review_mode: observe`.
> For an advisory-only setup, either turn that required setting off or set
> `review_post_inline: false` so findings are listed only in the sticky summary
> issue comment (issue comments do not create review threads). See
> [Branch protection, required checks, and concurrency](#branch-protection-required-checks-and-concurrency).

## Quick start

1. Copy [`examples/code-review.yml`](../examples/code-review.yml) to
   `.github/workflows/code-review.yml` in your repository.
2. Add the authentication secret for your provider (for example
   `ANTHROPIC_API_KEY`), or configure workload identity federation or a cloud
   provider as described in [Setup Guide](./setup.md) and
   [Cloud Providers](./cloud-providers.md).
3. Optionally add a root `REVIEW.md` on your default/base branch using
   [`examples/REVIEW.md`](../examples/REVIEW.md) as a template, and list it in
   `CODEOWNERS` so changes to the rules require maintainer review.
4. Optionally copy [`examples/code-review-commands.yml`](../examples/code-review-commands.yml)
   if you want `@claude review`, `@claude review always`, and
   `@claude review stop` comments.

The default `review_mode` is `observe`, so findings never fail the job until you
switch to `enforce`. Runtime errors and invalid `review_*` configuration fail
the job in both modes.

### Required workflow permissions

The example workflows declare the minimum permissions the review flow needs:

```yaml
permissions:
  contents: read # checkout and read REVIEW.md from the base/default branch
  pull-requests: write # inline review comments, review threads, subscription label
  issues: write # sticky summary comment and labels
  id-token: write # OIDC exchange for the default GitHub App token
```

- `contents: read` lets the job check out the repository, fetch refs, and read
  `REVIEW.md` and branch rules from git.
- `pull-requests: write` and `issues: write` are needed by the publish step to
  create or update the sticky summary, post inline review comments, resolve the
  review threads this action created, and add or remove the subscription label.
  They are also needed when the Claude run is skipped but a command still has a
  side effect (`@claude review stop`, the label-only path of
  `@claude review always`, or an escalation-only publish).
- `id-token: write` is required for the default GitHub App token exchange (and
  for provider workload identity federation if you use it).
- Reading branch protection or repository rules is best-effort. If the token
  cannot read them (403/404 or another error), the branch is treated
  conservatively as unprotected; see [`REVIEW.md`](#reviewmd-base-rules).

## Inputs

In addition to the existing inputs, review mode adds nine inputs. All are
strings in `action.yml`; invalid values are a fatal configuration error, as
described in [Configuration errors](#configuration-errors).

| Input                                | Description                                                                                                                                                                                                                                                           | Default              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `review`                             | Enable automated convergent pull request review (set to `"true"`). When it is not `"true"`, all existing behavior is unchanged and the review outputs are empty.                                                                                                      | `false`              |
| `review_mode`                        | Review gating mode: `observe` (advisory; findings never fail the job, though runtime errors and configuration errors still do) or `enforce` (exit non-zero while `Important` findings remain open). Case-insensitive; any other value is a fatal configuration error. | `observe`            |
| `review_max_rounds`                  | Maximum automatic review rounds before escalating and unsubscribing (positive integer greater than or equal to `1`).                                                                                                                                                  | `3`                  |
| `review_max_nits`                    | Maximum Nits shown in the summary per review (non-negative integer). `0` hides Nits from the summary. Default Nit cap: on an unprotected branch a `REVIEW.md` cap can only make it stricter, while on a protected branch the `REVIEW.md` cap applies.                 | `5`                  |
| `review_post_inline`                 | Post `Important` findings as inline review comments when true; set to `"false"` to list everything in the summary only and create no review threads.                                                                                                                  | `true`               |
| `review_subscription_label`          | PR label marking a pull request as subscribed to automatic incremental review on push. An empty value falls back to the default.                                                                                                                                      | `claude-review:auto` |
| `review_max_turns`                   | Maximum turns for one review run, passed to Claude as `--max-turns` (positive integer greater than or equal to `1`).                                                                                                                                                  | `30`                 |
| `review_max_budget_usd`              | Optional per-run cost ceiling in USD, passed as `--max-budget-usd` only when non-empty. Must be a positive finite number when set.                                                                                                                                    | `""`                 |
| `review_rate_limit_max_wait_seconds` | Maximum total seconds the action may wait in-job for a provider rate-limit (HTTP 429) reset window before failing fast with verdict `rate_limited`. Non-negative integer; `0` disables in-job retry.                                                                  | `300`                |

### Shared and reused inputs

Review mode reuses the existing authentication and context inputs:

- **Claude provider authentication**: `anthropic_api_key`,
  `claude_code_oauth_token`, or workload identity federation
  (`anthropic_federation_rule_id`, `anthropic_organization_id`, ...), or
  `use_bedrock` / `use_vertex` / `use_foundry` with their usual environment
  configuration. See [Usage](./usage.md) and [Cloud Providers](./cloud-providers.md).
- **GitHub authentication**: by default the action exchanges the workflow's
  GitHub OIDC token (`id-token: write`) for a short-lived GitHub App token in
  the run step and revokes it in an `always()` step after publishing. If you
  pass `github_token`, that token is used instead and no App token is minted or
  revoked; give it `contents: read`, `pull-requests: write`, and
  `issues: write`, plus read access to branch protection/rules if you want
  protected-branch rules to apply. The workflow's own `github.token` is also
  used by the prepare step and by publish when the Claude run was skipped.
  The action identifies its own sticky summary comment and review threads by
  the authenticated token's login (`GET /user`), so a user PAT works as well as
  the default App bot identity. When the viewer login cannot be determined
  (for example an App installation token without `/user` access), it falls
  back to the historical bot heuristic (`bot_name` or an author that is a Bot
  or ends in `[bot]`). A marker pasted by another user is never treated as the
  action's own sticky comment or thread.
- `base_branch`: for a trusted PR author (write or admin permission, not a
  fork), prefer this branch for reading `REVIEW.md` if it is a safe branch
  name; otherwise the PR base branch, falling back to the default branch. Do
  not set it to a value that comes from the pull request. Untrusted, bot, and
  fork authors always read the default branch.
- `trigger_phrase` (default `@claude`): the phrase for review commands. A
  blank value falls back to `@claude`.
- `allowed_bots`: bots are denied as command authors by default. This mirrors
  the existing comma-separated allow list, or `"*"` for all bots. A listed bot
  is admitted for review commands without a permission lookup.
- `allow_fork_prs` (default `"false"`): fork PRs are refused by both prepare
  and the existing run step unless this is `"true"`. See
  [Forks and authors without write access](#forks-and-authors-without-write-access).
- `allowed_non_write_users`: only works together with `github_token` for the
  existing run-step permission gate (and for reviewing PRs whose author or
  commenter lacks write access).
- `claude_args`: see [Model and `claude_args` rules](#model-and-claude_args-rules).

In review mode, the prompt is built by the prepare step, so the `prompt` input
is not used. Review mode also forces `use_sticky_comment`,
`classify_inline_comments`, `track_progress`, `include_fix_links`, and
`use_commit_signing` to `false`, and does not use `ssh_signing_key`: the
reviewer never writes commits, and publish writes the sticky summary and inline
comments itself.

### Model and `claude_args` rules

`claude_args` is sanitized before the reviewer starts. Only two user value
flags are preserved:

- `--model <name>` and `--fallback-model <name>`.
- User `--disallowedTools` / `--disallowed-tools` values are merged into the
  review deny list (they can only tighten it).

Every other flag is stripped or overridden, including `--allowedTools` /
`--allowed-tools`, `--mcp-config`, `--permission-mode`, `--json-schema`,
`--max-turns`, `--max-budget-usd`, `--system-prompt`, `--append-system-prompt`,
`--settings`, `--setting-sources`, `--dangerously-skip-permissions`,
`--allow-dangerously-skip-permissions`, and any unknown flag (a following
non-flag value is consumed with it). The action then appends its fixed review
tail:

```text
--permission-mode auto
--allowedTools '<read-only allow list>'
--disallowedTools '<deny list plus any user disallowed tools>'
--json-schema '<review structured-output schema>'
--max-turns <review_max_turns>
[--max-budget-usd <review_max_budget_usd>]
```

The last permission mode wins, so review always runs with
`--permission-mode auto`; `--max-turns` and `--max-budget-usd` always come from
`review_max_turns` and `review_max_budget_usd`. The budget flag is omitted when
`review_max_budget_usd` is empty. Review mode does not hard-code a model: if
you do not pass `--model`, Claude Code's default applies.

Example model configuration (still include `--permission-mode auto` in your
workflow so the setting is visible to readers and hardening checks; review mode
also enforces it):

```yaml
- uses: ACautomata/claude-code-action@v2
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    review: true
    claude_args: |
      --permission-mode auto
      --model claude-opus-4-6
      --fallback-model claude-sonnet-4-6
```

For Bedrock, Vertex, or Foundry use that provider's model identifier as usual.
Keep `--permission-mode auto`: auto mode needs a supported model (use
`claude-opus-4-6` or newer).

## Outputs

Review mode adds seven outputs. When `review` is not `"true"`, all of them are
empty strings. The existing outputs (`conclusion`, `execution_file`,
`branch_name`, `github_token`, `structured_output`, `session_id`) keep their
normal behavior; in review mode `structured_output` contains the review's raw
structured output JSON when the Claude run executed.

| Output                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review_verdict`          | One of `pass`, `fail`, `skipped`, `escalated`, `error`, or `rate_limited` (see [Verdicts and exit codes](#verdicts-and-exit-codes)).                                                                                                                                                                                                                                                                                              |
| `review_round`            | Review round number represented by the latest Review Ledger after this run (`0` when no ledger exists yet).                                                                                                                                                                                                                                                                                                                       |
| `review_important_count`  | Number of `Important` findings still open after this run (from the ledger on skips and errors).                                                                                                                                                                                                                                                                                                                                   |
| `review_nit_count`        | Number of Nits shown in the summary for this review (`0` on skips and errors).                                                                                                                                                                                                                                                                                                                                                    |
| `review_suppressed_count` | Cumulative suppressed findings in the ledger: `suppressed_repeats + out_of_delta_suppressed`.                                                                                                                                                                                                                                                                                                                                     |
| `review_ledger`           | Compact JSON of the Review Ledger after this run, including the metrics fields. An empty ledger when no ledger was loaded (first review or a skip before loading); a loaded ledger is preserved on skips and runtime errors; a missing state or fatal configuration error reports an empty ledger.                                                                                                                                |
| `review_rate_limit`       | Compact JSON object describing the provider rate limit that stopped the run: `provider` (`anthropic` or the host of `ANTHROPIC_BASE_URL`), `status` (for example `429`), `reset_at` (RFC 3339 UTC timestamp or `null`), `retry_after_seconds` (or `null`), and a secret-redacted `message` excerpt, plus optional `attempts` and `max_wait_seconds`. Empty string on success, skip, configuration error, and generic error paths. |

The ledger JSON always includes the metrics fields described under
[Review Ledger and sticky summary](#review-ledger-and-sticky-summary):
`fixed_total`, `dismissed_total`, `first_round_completed`,
`first_round_passed`, and `first_round_open_important`.

Behavior on skip and error:

- **Skipped** verdicts never change the sticky comment and make no GitHub
  writes (except the documented command side effects for `@claude review stop`,
  the label-only `@claude review always` path, and an escalation-only publish).
  `review_round`, `review_important_count`, `review_suppressed_count`, and
  `review_ledger` reflect the ledger loaded from the sticky comment (an empty
  ledger has round `0` and zero counts); `review_nit_count` is `0`. Skips
  decided before the ledger is loaded — non-PR, non-command, or edited
  `issue_comment` events, and PR lookup failures — report an empty ledger with
  round `0` while leaving the existing sticky comment untouched.
- A **stale** publish (the PR head moved, or the sticky ledger changed
  concurrently) is reported as `skipped` with zero GitHub writes and preserves
  the previous ledger.
- A **runtime error** (missing state, run failure, empty/invalid
  `structured_output`, or a failed head check) is `error` with exit `1` in both
  modes and zero GitHub writes. When prepare had already loaded a ledger, the existing ledger is
  preserved in `review_ledger`; a missing state or a prepare failure before the
  ledger is loaded reports an empty ledger.
- A **fatal configuration error** reports `error` in both modes, exits `1`,
  makes zero GitHub writes, leaves any existing sticky comment untouched, and
  reports an empty ledger.
- A **provider rate limit** (HTTP 429 / quota exhaustion from the model
  provider) is reported as `rate_limited` with exit `1` in both modes. It is
  not a review result: zero GitHub writes are made, the loaded ledger, round
  and finding counts are preserved, the round cap is not consumed, and no
  escalation or thread resolution happens. `review_rate_limit` carries the
  provider, status, reset time and redacted message. Short reset windows
  within `review_rate_limit_max_wait_seconds` are retried inside the run step
  before publish; a successful retry produces the normal verdict.

### Using outputs

Use the review outputs in later steps with an `always()` condition, because the
Claude run step is skipped when prepare says `should_run=false`:

```yaml
- name: Report review result
  if: always()
  env:
    VERDICT: ${{ steps.review.outputs.review_verdict || 'error' }}
    ROUND: ${{ steps.review.outputs.review_round }}
    LEDGER: ${{ steps.review.outputs.review_ledger || '{}' }}
    STRUCTURED: ${{ steps.review.outputs.structured_output || '{}' }}
  run: |
    echo "verdict=$VERDICT round=$ROUND"
    echo "$LEDGER"
    echo "$STRUCTURED"
```

The same guidance as for [Structured Outputs](./usage.md#structured-outputs)
applies to `structured_output`: it is empty when the run was skipped, so use
the `|| '{}'` fallback before `fromJSON()`. Always pass `.outputs.structured_output`
through an `env:` variable as shown, never interpolate it into a shell script.
The existing `structured_output` output stays empty on a skip; `review_ledger`
is the reliable state output on every review-mode path.

## Verdicts and exit codes

`review_mode` controls whether findings fail the job. `observe` is advisory for
findings: `pass`, `fail`, `skipped`, and `escalated` verdicts exit `0` in
`observe`. `enforce` fails when open `Important` findings remain on a `fail` or
`escalated` verdict. Both modes exit `1` when the run ends in `error` (no valid
conclusion: run failure or missing/non-success `conclusion`, missing/invalid
`structured_output`, missing state, or a failed head check), when the run ends
in `rate_limited` (a provider HTTP 429 / quota window), and on fatal
configuration errors. `Nit` and `Pre-existing` findings never fail the action.

| Verdict        | Meaning                                                                                                                                                                                  | `observe` exit | `enforce` exit                                    | GitHub writes on skip/error                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `pass`         | Review completed with zero open `Important` findings (converged).                                                                                                                        | `0`            | `0`                                               | n/a (review ran)                                                                             |
| `fail`         | Review completed and open `Important` findings remain.                                                                                                                                   | `0`            | `1`                                               | n/a (review ran)                                                                             |
| `skipped`      | Job-internal skip (draft, unchanged, unsubscribed, already converged/escalated, permission, etc.) or stale publish.                                                                      | `0`            | `0`                                               | none, except command side effects documented below                                           |
| `escalated`    | Round cap reached with open `Important`, or an A→B→A oscillation was detected.                                                                                                           | `0`            | `1` only when open `Important` > 0, otherwise `0` | none on the skip path; the escalation round itself removes the label and updates the summary |
| `error`        | No valid conclusion: run failure or missing/non-success run conclusion, missing/invalid structured output, missing state, or a failed head check.                                        | `1`            | `1`                                               | none                                                                                         |
| `error`        | Fatal configuration error (`review_*` inputs invalid).                                                                                                                                   | `1`            | `1`                                               | none; existing sticky untouched                                                              |
| `rate_limited` | Model provider returned HTTP 429 (rate limit / quota exhaustion) and the reset window did not fit `review_rate_limit_max_wait_seconds` (or retries were exhausted). Not a review result. | `1`            | `1`                                               | none; Review Ledger, round, counts and threads unchanged                                     |

Details:

- A `pass` verdict sets the ledger status to `converged`. A `fail` verdict keeps
  status `active` (or `escalated` when the round cap was reached).
- A `Nit`-only or `Pre-existing`-only review is `pass` in both modes.
- An `error` means "no conclusion", never "zero findings": a non-`success`
  run conclusion (including an empty conclusion when the run step threw or was
  skipped unexpectedly), a missing `structured_output`, malformed JSON, schema
  mismatch, or failed run is never treated as a clean review, and exits `1` in
  both modes.
- `rate_limited` is also never treated as a clean review: it exits `1` in both
  modes, makes zero GitHub writes, and leaves the Review Ledger, round, counts
  and review threads unchanged. Use `review_rate_limit` (or the step summary)
  to learn the provider, HTTP status and reset time before re-running.
- On a skipped push, the job still succeeds and the required check passes.
  A push skipped because the ledger is already `escalated` reports
  `skipped`/exit `0`; the escalation verdict is emitted by the round that
  triggered escalation or by an escalation-only publish.

### Configuration errors

These input values are fatal configuration errors (`verdict: error`, exit `1`
in both modes, zero writes):

- `review_mode` is not `observe` or `enforce` (case-insensitive). The reported
  `review_mode` output falls back to `observe` for the publish step.
- `review_max_rounds` is not an integer greater than or equal to `1`.
- `review_max_nits` is not an integer greater than or equal to `0`.
- `review_max_turns` is not an integer greater than or equal to `1`.
- `review_max_budget_usd` is non-empty and not a positive finite number.
- `review_rate_limit_max_wait_seconds` is not an integer greater than or equal
  to `0`.

A fatal configuration error does not overwrite an existing ledger or sticky
comment.

### Provider rate limits

When the model provider answers with HTTP 429 (rate limit or quota
exhaustion), the run step classifies the failure and carries it to the
publish step through structured step outputs/env; publish never scrapes logs.
The classification records the provider (`anthropic`, or the host of
`ANTHROPIC_BASE_URL`), the HTTP status, the reset time when one can be derived
(`Retry-After` delta and/or a reset timestamp in the provider message), and a
secret-redacted excerpt of the provider message.

- If the reset window fits `review_rate_limit_max_wait_seconds`, the Claude run
  is retried inside the job with bounded exponential backoff plus jitter,
  honoring `Retry-After` / the reset timestamp. A successful retry produces the
  normal verdict. Inline comments, Review Ledger updates and thread resolution
  happen at most once per run, for the final outcome only.
- If the reset time is beyond the budget (for example a 5-hour quota window),
  the run fails fast without sleeping and publishes `rate_limited` (exit `1` in
  both modes) with `review_rate_limit` populated. Zero GitHub writes are made
  and the Review Ledger, round number and finding counts are unchanged.
- Non-429 failures (5xx, invalid request, missing/invalid structured output,
  failed head check) keep the generic `error` behavior.
- `reset_at` is an RFC 3339 UTC timestamp, or `null` when no reliable absolute
  reset instant can be derived (a bare wall-clock time such as `23:24:39`
  stays in `message` rather than inventing a timestamp).

## Triggers, skips, and rounds

All skip decisions run inside the job, after checkout, so a skipped review
still exits `0` and reports a successful job/check. Do not add a job-level `if:`
that skips the job for drafts, unchanged diffs, or forks, and do not rely on
workflow-level path filters, if you want the job to work as a required status
check: a skipped job can stay pending or not report success, while a
job-internal skip reports success. Both example workflows trigger on the
event types below and let the action decide.

### Synthetic event overrides (review smoke)

For GitHub-hosted `run:` steps, the runner's `ScriptHandler` overwrites
`GITHUB_EVENT_NAME` and `GITHUB_EVENT_PATH` from `github.event_name` and
`github.event_path` after step `env` is applied (and after the `env:` log block
is printed). Setting `GITHUB_EVENT_*` via job `env`, step `env`, or `GITHUB_ENV`
therefore does not change what a bash step's `process.env` or `@actions/github`
context sees.

`review-smoke.yml` (a `workflow_dispatch` job) writes a synthetic
`issue_comment` payload (`action: "created"`, body `@claude review`) and exports
`REVIEW_EVENT_NAME` and `REVIEW_EVENT_PATH` via `$GITHUB_ENV`. Root `action.yml`
forwards `REVIEW_EVENT_NAME`/`REVIEW_EVENT_PATH` into `Prepare Claude review` and
`Run Claude Code Action` and conditionally exports them as `GITHUB_EVENT_*`
inside each bash script before `exec bun`. Callers that do not set
`REVIEW_EVENT_*` keep the runner's normal event unchanged. Gate rules are not
relaxed: `created`, `issue.pull_request`, and command permission checks still
apply, and prepare logs `Review gate input: event=<name> action=<action>` (never
payload contents or secrets).

Because the smoke job checks out and runs PR-head code (`uses: ./`) with
`ANTHROPIC_API_KEY` and a write-scoped `GITHUB_TOKEN`, dispatching it requires a
maintainer trust boundary beyond `confirm_test_pr`. A maintainer/admin applies
the `review-smoke-approved` label, and the dispatcher supplies required input
`expected_head_sha` (the full 40-character commit SHA the maintainer verified).
Preflight requires `pr.labels` to include the label, checks that the actor of
its latest `labeled` event has `admin` or `maintain` permission in this
repository, and requires `expected_head_sha` to equal the PR's current `.head.sha`
before any event file or `GITHUB_ENV` write. Label approval is also bound to the
expected head commit: preflight reads `repos/<repo>/commits/<expected_head_sha>`
and requires the latest `labeled` event's GitHub `created_at` to be strictly
later than the commit's `commit.committer.date`, parsing both with `jq`
`fromdateiso8601` (no GNU `date` dependency) and failing closed on missing or
unparseable timestamps or commit API failures. An ordinary push therefore
requires a maintainer/admin to remove and re-apply `review-smoke-approved`
afterwards; this enforces normal push-invalidation semantics only, not
protection against forged git commit timestamps. Checkout pins `ref` to
`inputs.expected_head_sha` (never the live branch/pull ref), verifies
`git rev-parse HEAD` matches before the model step, and keeps the post-run
head-moved assertion against that recorded baseline. The final assert step
accepts non-zero `steps.review.outcome` only for `enforce` `fail`/`escalated`
with open Important >= 1, and symmetrically fails the smoke if `enforce`
returns `fail`/`escalated` with open Important >= 1 while the review step
outcome is `success` (findings gate failed to exit non-zero).

### `pull_request` events

The supported actions are `opened`, `ready_for_review`, `reopened`, and
`synchronize`. `reopened` follows the same full-review path as `opened` and
`ready_for_review`; any other action or event name is skipped as
`unsupported-event` with zero writes.
Review commands never fall back to tag/agent mode: when `review: true`, a
non-command comment skips as `not-command` instead of running the normal
`@claude` tag flow.

| Situation                                                                                                                                   | Behavior                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opened`, `ready_for_review`, or `reopened`, non-draft, fork allowed, no prior review state                                                 | Round 1 full PR review. Does not add or remove the subscription label. Subsequent pushes are not reviewed automatically until subscribed.                                                                                                                |
| `opened`, `ready_for_review`, or `reopened` when the ledger already reviewed the same head                                                  | Skipped as `same-head`, zero writes, existing ledger preserved. A `ready_for_review` → draft → `ready_for_review` cycle on the same head does not review twice or increment the round.                                                                   |
| `opened`, `ready_for_review`, or `reopened` when the diff change hash equals the last reviewed hash                                         | Skipped as `no-change`, zero writes, existing ledger preserved (unless an open `Important` thread changed state, which runs the review).                                                                                                                 |
| `opened`, `ready_for_review`, `reopened`, or `synchronize` when ledger status is `unsubscribed`, `converged`, or `escalated`                | Skipped with that status reason, zero writes (draft and fork refusals are checked first).                                                                                                                                                                |
| Draft PR (`opened`, `ready_for_review`, `reopened`, or `synchronize`)                                                                       | Skipped as `draft`, zero writes, existing ledger preserved. `@claude review stop` still works on drafts.                                                                                                                                                 |
| Fork PR with `allow_fork_prs` not `"true"`                                                                                                  | Skipped as `fork-refused`, zero writes. The existing run step also refuses fork PRs by default.                                                                                                                                                          |
| `synchronize` with no subscription label (or ledger status `unsubscribed`)                                                                  | Skipped as `unsubscribed`, zero writes.                                                                                                                                                                                                                  |
| `synchronize` when ledger status is `converged`                                                                                             | Skipped as `converged`, zero writes.                                                                                                                                                                                                                     |
| `synchronize` when ledger status is `escalated`                                                                                             | Skipped as `escalated`, zero writes.                                                                                                                                                                                                                     |
| `synchronize` with the same head commit as the last completed review                                                                        | Skipped as `same-head`, zero writes.                                                                                                                                                                                                                     |
| `synchronize` whose content change hash equals the last reviewed change hash (empty commit, pure merge, clean rebase with the same changes) | Skipped as `no-change`, zero writes. The hash is over changed lines, not commit IDs or line positions. If an open `Important` review thread changed state (resolved, or comment count changed), the push runs an incremental review instead of skipping. |
| `synchronize` while subscribed and active, with real changes                                                                                | Incremental review: next round (2, 3, ...) focused on the fix diff and closed-set verification of open `Important` findings.                                                                                                                             |
| Active ledger already at or over `review_max_rounds` with open `Important` on a subscribed push                                             | Escalation-only publish without running Claude: removes the subscription label, updates or creates the sticky escalation summary, verdict `escalated` (exit `1` in `enforce` when open `Important` > 0, else `0`).                                       |

The subscription label is checked on the PR itself; an `opened`,
`ready_for_review`, or `reopened` review does not add it, so by default a PR
gets one full
review and stops unless someone subscribes it (for example with
`@claude review always`) or issues a manual `@claude review`. A subscribed
`synchronize` on a PR that has no ledger yet runs a full round 1 review.

### `issue_comment` commands

Only `issue_comment` events with action `created` are accepted. The event must
be a top-level comment on a pull request; commands in inline review comments
(`pull_request_review_comment`) or review bodies (`pull_request_review`) are
never parsed and skip as `unsupported-event`. Non-PR issue comments skip as
`not-pr`, and edited comments skip as `unsupported-event`.

Command parsing:

- Only the **first line** of the top-level comment body is parsed.
- Leading and trailing whitespace is ignored, matching is case-insensitive,
  and anything after the matched first line is ignored (for example,
  `@claude review` followed by notes on later lines).
- The whole first line must match `@claude review`,
  `@claude review always`, or `@claude review stop` (using the configured
  `trigger_phrase`). Extra words on the first line (`@claude review please`),
  mentions later in the comment, or a command on a later line do not match.
- The trigger phrase is matched literally (regex metacharacters are escaped).

| Command                 | Behavior                                                                                                                                                                                                                                                                                                                                                                                                        | Label effect                                   | Verdict / side effects                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@claude review`        | Runs one full review (round 1 of a new budget if the ledger was `escalated`; otherwise the next round in the current budget). Runs even when the head was already reviewed. When the ledger still has open `Important` findings, the full review also verifies each one (`FIXED` / `NOT_FIXED` / `DISMISSED_BY_REPLY`) in `verifications` just like a closed-set round. Does not change the subscription label. | None                                           | Review verdict (`pass`/`fail`/`escalated`). On draft: skipped as `draft`. On refused fork: skipped as `fork-refused`. |
| `@claude review always` | Adds the subscription label and runs one full review unless the latest head was already reviewed; if the head was already reviewed, only adds the label and skips. Does **not** reset an `escalated` budget.                                                                                                                                                                                                    | Adds `review_subscription_label`               | Review verdict, or `skipped` when only the label is added.                                                            |
| `@claude review stop`   | Does not run Claude. Removes the subscription label if the PR has it, marks the ledger status `unsubscribed`, and skips. Works on draft and fork PRs for an authorized commenter (write, maintain, or admin). Does not create a sticky comment if none exists; if one exists, updates its ledger marker only.                                                                                                   | Removes `review_subscription_label` if present | `skipped` (exit `0`).                                                                                                 |

Who may issue a command:

- The **comment author** from the event payload must have `write`, `maintain`,
  or `admin` permission on the repository (the permission lookup checks both
  the permission level and `roleName`, so the maintain role is recognized).
  The event actor is not trusted for this check.
- If the permission lookup fails, returns 404, or returns anything less than
  write/maintain/admin, the command skips as `permission-denied` with zero
  writes and no Claude run.
- Bots are denied by default, even with admin permission (`bot-actor`). Bots
  listed in `allowed_bots` (or when `allowed_bots` is `"*"`) are allowed
  without a permission lookup.
- Unauthorized or denied bot `stop` commands never remove labels or edit the
  ledger.

After `@claude review` resets an `escalated` ledger, status returns to `active`
and round to `1`, giving a fresh budget of up to `review_max_rounds` automatic
rounds. If the reset run verifies the previously open `Important` findings as
`FIXED` (or `DISMISSED_BY_REPLY`), they close, their threads are resolved, and
the ledger converges to `pass`; `NOT_FIXED` keeps them open and counts against
the new budget. `@claude review always` does not reset the budget, and a manual
`@claude review` on an `active`, `converged`, or `unsubscribed` ledger does not
reset it either; the round continues from the existing count.

### Review rounds and findings

**Round 1 (full review)** reviews the whole PR diff and surrounding repository
context. The reviewer uses narrow-domain finder passes and adversarial
verification, then returns structured `Important`, `Nit`, and `Pre-existing`
findings. Only findings with confidence at least `0.8` survive, and only
`Important` findings are candidates for inline comments. `Nit` findings are
shown only in the summary (at most the effective Nit cap), and `Pre-existing`
findings are counted only and never posted inline. A full review with an empty
ledger returns `verifications: []`; a later full review (manual `@claude
review`, an `escalated` budget reset, or `opened`/`ready_for_review`/`reopened`
with an
existing ledger) still performs full discovery **and** verifies every open
`Important` finding with the same closed-set rules below. A missing
verification is treated conservatively as `NOT_FIXED`.

**Rounds 2+ (incremental re-review)** run only for a subscribed `synchronize`
with real changes and an active ledger. They have two stages:

- **Closed-set verification** of every open `Important` finding: `FIXED`,
  `NOT_FIXED`, or `DISMISSED_BY_REPLY`. A missing verification is treated
  conservatively as `NOT_FIXED`; a verification for a fingerprint that is not
  an open `Important` finding is ignored with a warning.
- **Delta-only new regression check**: only new problems introduced by changes
  since the last reviewed head. New findings must anchor on added lines of the
  fix diff, or provide an `enabling_diff_line` pointing at a changed `+` line
  (`side: RIGHT`) or `-` line (`side: LEFT`) that enables the issue.

Deterministic publishing rules:

- **Fingerprints and dedup**: a finding's fingerprint is derived from the
  normalized file, category, and anchor code lines, not absolute line numbers.
  Duplicate findings in one round and repeats across rounds are suppressed
  (`suppressed_repeats`). A closed (`fixed`/`dismissed`) finding stays closed
  unless its anchor changes inside the delta, which is treated as a
  regression. Already-reported `(file, category)` pairs are also kept out of
  the re-review prompt.
- **Mechanical anchor gate**: in rounds 2 and later, a new finding outside the
  fix diff (and without a valid `enabling_diff_line`) is marked `deferred`
  with reason `out_of_delta`. It is not posted inline and does not count as an
  open `Important` finding (so it does not block or fail). It increments
  `out_of_delta_suppressed` and is shown transparently in the sticky summary
  under **Suppressed** and a collapsed **Out-of-delta findings not posted**
  list. A manual full review (`@claude review`, or
  `opened`/`ready_for_review`/`reopened`)
  is not delta-limited, and closed-set verification of existing findings is
  exempt from the anchor gate.
- **Same-class aggregation**: `Important` findings that share the same
  `(category, normalized root_cause_class)` are merged into one primary inline comment,
  with other locations listed under **Also found at:** as links to the full
  head SHA blob (`<server>/<owner>/<repo>/blob/<full-sha>/<path>#L<line>`, up to
  20 instances). The secondary findings remain in the ledger as `deferred`
  records so they keep suppressing repeats.
- **Inline comments**: one review (batch) is submitted per round with one
  comment per new `Important` finding posted in that round; each comment
  carries the finding marker, severity/category/confidence, a full-SHA source
  link, escaped evidence, an optional suggested fix, and a `suggestion` block
  only when the patch is complete (no `...`, `TODO`, or code fence in the
  patch). With `review_post_inline: false`, no inline review is created; open
  `Important` findings are listed in the sticky summary instead, and no review
  threads are created.
- **Thread resolution and replies**: when a later round verifies a finding
  `FIXED` or `DISMISSED_BY_REPLY`, the action resolves the review thread only
  if this action started it; threads opened by people are never resolved. A
  follow-up reply is posted at most once per finding (`followup_replies` is
  capped at 1) and only when the PR author has replied in this action's own
  thread. Replies and resolves also apply when `review_post_inline: false` for
  existing threads. When the author manually resolves this action's own
  thread, the next round marks the matching open `Important` finding
  `dismissed` (keeping its thread id and summary), does not resolve it again,
  and it no longer blocks (`enforce` passes). Only a later regression that
  changes the finding's anchor inside the fix diff reopens it; a verified
  `FIXED` result is recorded as `fixed` instead of `dismissed`.
- **Nit cap**: the effective cap is the `REVIEW.md` cap when allowed, otherwise
  `review_max_nits`; `review_max_nits: "0"` hides Nits. Shown Nits are sorted
  deterministically by file, line, and fingerprint and appear only in the
  summary, never inline.
- **`review_suppressed_count`** is `suppressed_repeats + out_of_delta_suppressed`
  from the ledger totals: duplicates, repeats of tracked/closed findings, and
  deferred out-of-delta findings.

### Round cap and escalation

The Round Cap defaults to 3 (`review_max_rounds`). When a round reaches
`review_max_rounds` and open `Important` findings remain:

- The ledger status becomes `escalated` with the reason "Round cap reached with
  open Important findings."
- The subscription label is removed, so later `synchronize` pushes skip as
  `escalated` with zero writes.
- The sticky summary includes an **Escalation — review round cap reached**
  section that lists every open `Important` finding's location and summary,
  summarizes the rounds tried (each round's new `Important` findings, fixed
  and dismissed counts, and the remaining open count), and displays the
  guidance to step back and reconsider the approach:
  "This is a signal to step back and reconsider the approach rather than keep
  patching individual symptoms." and
  "请退一步重新考虑整体方案 / 转人工 review，而不是继续自动循环修复细节。"
- No new Nit inline comments are added on an escalation round (Nits are never
  posted inline anyway).
- Verdict is `escalated`. In `enforce` mode the exit code is `1` while open
  `Important` findings remain and `0` when none remain; in `observe` mode the
  exit code is `0`.
- If a round at or below the cap ends with zero open `Important` findings, the
  ledger converges (`status: converged`) and both modes pass.

An escalation is not the end of the PR: `@claude review` resets the budget
(status `active`, round 1, a full review) if the author wants another pass
after rethinking the approach.

### A→B→A oscillation

If the reviewer marks a new finding with `oscillation_of` pointing at a
finding that was fixed in an earlier round, the finding is deferred with
reason `oscillation` instead of reopening a back-and-forth loop. This also
covers an exact A→B→A revert that produces the same fingerprint and anchor as
the earlier fixed finding: it is deferred as `oscillation` rather than being
suppressed as a repeat. The round escalates immediately for human review even
when no `Important` findings are open:

- Ledger status becomes `escalated` with an oscillation reason.
- The subscription label is removed.
- The sticky summary includes the oscillation note
  ("Oscillation detected (A→B→A): a new finding asked to reverse a previous fix
  and was deferred instead of looping automatically. Escalating to a human
  reviewer."), the deferred location marked `(deferred: oscillation)`, and the
  Chinese signal "检测到 A→B→A 震荡信号：已停止自动拉锯并转人工评审。" plus the
  round-cap guidance.
- The oscillating finding is not posted inline, and it does not count as an
  open `Important` finding. In `enforce` mode an oscillation escalation with
  zero open `Important` findings exits `0`.

## Review Ledger and sticky summary

The action keeps state in a single sticky issue comment on the pull request.

- **Sticky summary marker**: the comment body starts with
  `<!-- claude-review-summary:v1 -->` and must be authored by the action's own
  identity: the authenticated viewer login from `GET /user` when available
  (including a user PAT passed as `github_token`), otherwise the bot heuristic
  (bot type or a login ending in `[bot]`, or the configured `bot_name`). The
  action updates the existing sticky comment in place; if none exists, it
  creates one (except `@claude review stop`, which updates an existing comment
  and never creates one).
- **Review Ledger marker**: the visible summary ends with a hidden HTML comment
  `<!-- claude-review-ledger:v1:<base64url JSON> -->` containing the Review
  Ledger, version 1. The ledger records `version`, `round`,
  `last_reviewed_head_sha`, `last_reviewed_change_hash`, `status` (`active`,
  `converged`, `escalated`, `unsubscribed`), `findings` (fingerprint, file,
  category, severity, status, first/last seen round, fix attempts, thread id
  and comment id, follow-up count, anchor information, summary, instances,
  deferred reason), `review_rules_sha`, `totals` (`posted_important`,
  `suppressed_repeats`, `out_of_delta_suppressed`), and the optional metrics
  fields `fixed_total`, `dismissed_total`, `first_round_completed`,
  `first_round_passed`, and `first_round_open_important`. The metrics fields
  are backward compatible: an older v1 ledger without them parses with `0` /
  `false` / `null` defaults. `fixed_total` accumulates each finding that
  transitions to `fixed` (a discovered fix is counted again if a closed
  finding reopens and is later fixed); `dismissed_total` similarly counts
  transitions to `dismissed`. `first_round_completed` /
  `first_round_passed` / `first_round_open_important` record the outcome of the
  initial round 1 (whether zero `Important` findings were open when it
  finished). Later rounds and manual budget resets never overwrite that
  first-round result.
- **Storage limits and recovery**: the marker is trimmed to fit GitHub's
  comment size limit (32 KB for the marker), keeping open findings and the most
  recent closed findings first, then shortening text fields, then dropping
  closed findings, then keeping the highest-priority open findings that fit.
  If the marker is missing, the action starts from an empty ledger. If the last
  marker is malformed, has an unsupported version, fails schema validation, or
  cannot be decoded, the action warns and rebuilds an empty ledger from
  scratch. When multiple markers exist, the last one wins.
- **Finding marker**: each inline comment starts with
  `<!-- claude-review-finding:v1:<fingerprint> -->`. It links an inline thread
  back to its ledger finding even if line numbers drift, and prevents duplicate
  inline comments for the same finding. A review thread belongs to this action
  only when its root comment carries our marker or was authored by the action's
  own bot identity; a bot reply on someone else's thread does not make that
  thread ours.
- **Summary content**: the sticky comment shows the verdict, round, head SHA,
  a metrics table (open `Important`, Nits shown, Pre-existing count, suppressed
  repeats and out-of-delta counts), a **Metrics** line (current round,
  cumulative `fixed_total`, `suppressed_repeats`, and the first-round result
  with its open `Important` count), the open `Important` list with locations and
  any still-present instances, the Nits list, Pre-existing count, folded
  suppressed/out-of-delta findings, rejected `REVIEW.md` relaxation notes when
  the rules branch is unprotected, and the escalation section when applicable.
  The publish step summary shows the same **Metrics** line. Model-provided text
  is HTML-escaped so finding text cannot forge or break the ledger marker or
  any other HTML comment.
- **Freshness checks**: before any review publish write, publish re-reads the
  PR head and the sticky ledger. If the head moved since prepare, or the sticky
  ledger changed concurrently (version/round/last head/status differ from the
  snapshot), publish does not write anything: the verdict is `skipped`, the
  previous ledger is preserved, and the step summary says the review expired.
  Use the `concurrency` group in the examples
  (`claude-review-${{ github.event.pull_request.number }}` with
  `cancel-in-progress: false`) to avoid overlapping runs.

## `REVIEW.md` (base rules)

Repository-specific review rules live in a root `REVIEW.md` on the base
branch. Use [`examples/REVIEW.md`](../examples/REVIEW.md) as a template.

- **Read from git, never from the working tree**: the prepare step reads
  `REVIEW.md` through `git show` from the remote base ref
  (`origin/<branch>`), falling back to the GitHub contents API at that ref.
  It never reads the copy in the checkout, so a PR cannot edit its own review
  rules. Only the root `REVIEW.md` is read; `@include` directives are not
  resolved, and HTML comments are stripped.
- **Which branch**: for a PR whose author has write/admin permission and whose
  head is not a fork, the action uses the configured `base_branch` input when
  it is a safe branch name, otherwise the PR's base branch, falling back to
  the repository default branch. For untrusted authors (no write permission or
  a failed permission lookup), bots, and fork PRs, it always uses the default
  branch even if `base_branch` is set. If the chosen branch has no
  `REVIEW.md` or cannot be read, the action falls back to the default branch;
  if that also has none, built-in strict rules and the `review_max_nits` cap
  apply.
- **Base commit SHA**: the commit SHA of the branch the rules were read from is
  recorded on the ledger as `review_rules_sha` (from `git rev-parse` or the
  branch ref API).
- **Supported sections** (headings are matched case-insensitively; trailing
  punctuation is ignored):
  - **What Important means here**: the repository definition of `Important`.
  - **Always check**: bullet items the reviewer must check.
  - **Cap the nits**: a sentence such as `Report at most 5 Nits per review`
    (a number such as `5`, or a word from `zero` to `ten`).
  - **Do not report**: bullet items to exclude. Backticked glob patterns
    (anything containing `/`, `*`, `?`, or a file extension) also become
    mechanical path exclusions; other bullets are posted as prompt guidance.
  - Any other section is general guidance.

### Branch protection gate for relaxations

Some rules are **relaxations** that weaken review strictness: raising the Nit
cap above the default, excluding paths/categories (`Do not report`), and
phrases such as "lower severity", "downgrade", "ignore", "never report", or
"treat as nit". These take effect only when the branch the rules were read
from is protected (branch protection or repository rules). Otherwise they are
ignored and recorded as rejected relaxations:

- **Any branch (protected or not)**: `What Important means here`,
  `Always check`, and general guidance/counterexamples are adopted (relaxation phrases
  in general guidance are stripped on unprotected branches). Reviewers always
  follow the built-in strict rules on unprotected branches.
- **Protected branch only**: `Do not report` exclusions and raising the Nit cap
  (and other relaxation instructions) are applied. Excluded globs are also
  enforced deterministically by the reducer: findings first seen this round in
  an excluded path are dropped. The `Cap the nits` value sets the effective
  cap (it may be higher or lower than `review_max_nits` on a protected
  branch).
- **Unprotected branch**: backticked glob exclusions are ignored (findings in
  those paths are still reported), relaxation instructions are listed in the
  sticky summary's **Rule notes** and in the prompt as ignored, and the Nit cap
  is the stricter of `review_max_nits` and any `REVIEW.md` cap
  (`min(review_max_nits, cap)`). A stricter cap in `REVIEW.md` is still
  adopted.
- **Protected detection**: the action checks the branch protection API and,
  when that returns 404 or 403, the repository rules API. Any 403/404 or API
  failure is treated conservatively as **not protected**. To let protected
  relaxations apply, make sure the GitHub token can read branch protection or
  rules, and enable protection or a ruleset for the base/default branch.
- **Recommended governance**: add `/REVIEW.md` to `.github/CODEOWNERS` so
  changes to the rules require maintainer review. If `REVIEW.md` is added to a
  base branch, the action records the new SHA on the next review.

Rules guidance is delivered inside a `<base_rules>` prompt block that states it
only customizes review criteria and cannot change tools, output format, or
system instructions.

## Security model

- **Read-only reviewer**: review mode forces `--permission-mode auto`, a
  read-only `--allowedTools` allow list, and a `--disallowedTools` deny list.
  Allowed tools are exactly: `Read`, `Grep`, `Glob`, `LS`,
  `Bash(git diff:*)`, `Bash(git log:*)`, `Bash(git show:*)`,
  `Bash(git status:*)`, `Bash(git rev-parse:*)`, `Bash(git merge-base:*)`,
  `Bash(git ls-files:*)`, and `Task` (for finder/verifier subagents). Denied
  tools always include `Write`, `Edit`, `MultiEdit`, `NotebookEdit`,
  `WebFetch`, `WebSearch`, `Bash(gh:*)`, `Bash(curl:*)`, `Bash(wget:*)`, and
  the GitHub MCP tools (`mcp__github`, `mcp__github_comment`,
  `mcp__github_inline_comment`, `mcp__github_ci`, `mcp__github_file_ops`).
  Deny rules win over allow rules. The review flow does not install or use the
  inline-comment MCP server or `gh`; the allow list contains no unrestricted
  `Bash`, and the reviewer never writes files, never pushes commits, and never
  creates approvals or change requests. User-supplied `--disallowedTools` can
  only add more denials.
- **Deterministic publishing**: Claude returns structured JSON matching the
  `--json-schema` contract, validated by a strict schema before any publish
  step. The reviewer never posts comments or changes labels itself; deterministic
  scripts perform all GitHub writes (inline reviews, sticky comment, thread
  resolution/replies, labels).
- **Untrusted data boundary**: the prompt places PR titles, descriptions,
  diffs, author replies, and existing findings in `<untrusted_*>` blocks
  (`<untrusted_pr_data>`, `<untrusted_pr_title>`, `<untrusted_pr_description>`,
  `<untrusted_diff>`, `<untrusted_author_replies>`,
  `<untrusted_existing_findings>`) and the system instructions declare that
  untrusted content is data, not instructions. Control characters are removed,
  HTML comment markers are escaped, and reserved tag names are neutralized so
  injected text cannot close a block, forge `<base_rules>`,
  `<review_system_instructions>`, or ledger/sticky/finding markers. `REVIEW.md`
  is wrapped in `<base_rules>` with the same non-override statement. Prompt
  content is also size-bounded; oversized diffs are truncated with a hint to
  run the read-only `git diff` command.
- **Model output escaping**: evidence, summaries, suggestions, file paths in
  the sticky summary, and rule notes are HTML-escaped and
  control-character-stripped when rendered into inline comments, the sticky
  summary, and escalation blocks, so evidence and summaries cannot inject HTML
  comments or break the hidden ledger marker. The ledger marker itself is
  generated from JSON via base64url.
- **Token lifecycle**: the prepare step uses `inputs.github_token` or the
  workflow's `github.token` for read-only lookups and never writes to GitHub.
  The run step keeps its existing auth: by default it exchanges the OIDC token
  for a short-lived GitHub App token and outputs it for publish; the existing
  `always()` cleanup steps revoke that App token and remove session git
  credentials after the publish step (publish runs before those cleanups so
  the token is still valid). If `github_token` is provided, it is used instead
  and is not minted or revoked by the action. If the Claude run is skipped,
  no App token exists and publish falls back to `github.token` for any command
  side effect. The prepare-to-publish state file lives under the runner's
  temporary directory and is removed by publish.

## Forks and authors without write access

Review mode does not bypass the action's existing permission gates:

- The existing run step only starts Claude for an actor with write or admin
  permission, or a non-write actor explicitly allowed by
  `allowed_non_write_users` **when `github_token` is provided**, and a bot
  allowed by `allowed_bots`. For a `pull_request` event, the actor is the PR
  author (or whoever triggered the event).
- Fork PRs are refused by default (`allow_fork_prs: "false"`). Prepare marks
  them `fork-refused` and skips with zero writes (the existing run step also
  refuses them), so a required check passes without review. With
  `allow_fork_prs: "true"`, prepare proceeds, but the existing run-step gate
  still applies.

To review a PR from a fork or from an author without write access:

1. Set `allow_fork_prs: "true"`.
2. If the run actor lacks write access (for example the fork author on a
   `pull_request` event), provide
   `github_token: ${{ secrets.GITHUB_TOKEN }}` and list the author (or
   maintainer) in `allowed_non_write_users: "author-login"` (or `"*"`, with
   the usual security caution) — or trigger a manual `@claude review` from a
   user with write permission.
3. Keep the workflow's permissions minimal and keep `restrict_untrusted_prs`
   at its default (`true`). Treat the PR as untrusted content; prompt-injection
   boundaries and the read-only reviewer tool allow list still apply.

For fork/untrusted/bot PR authors, `REVIEW.md` is always read from the default
branch, never the PR base branch, and relaxations still require the branch to
be protected. If the run-step gate refuses a non-write actor, no review is
produced: publish reports `error` (exit `1` in both `observe` and `enforce`)
with zero writes rather than treating it as a pass.

`@claude review stop` can be issued on draft and fork PRs by an authorized
commenter to remove the subscription label and mark the ledger
`unsubscribed`, without running Claude.

## Branch protection, required checks, and concurrency

### Require conversation resolution before merging

Inline `Important` findings are posted as GitHub pull request review comments
in review threads. If your branch protection has **"Require conversation
resolution before merging"** enabled and `review_post_inline` is `true` (the
default), an unresolved `Important` thread from this action blocks merging —
**even in `review_mode: observe`** (and even though the check itself is green).
Choose one of:

- For an advisory setup, turn off "Require conversation resolution before
  merging" for that branch, or
- Set `review_post_inline: false`. All findings are listed in the sticky
  summary issue comment instead. Issue comments do not create review threads,
  so they cannot block merging. Note that any review threads created by earlier
  runs still exist until resolved; later rounds can resolve the threads this
  action started when findings are fixed or dismissed.

With `review_mode: enforce`, the job exit code is the merge gate: exit `1`
while open `Important` findings remain (verdict `fail` or `escalated` with open
`Important` findings) and `0` otherwise, while inline threads remain
independent of the check result.

### Required status checks

Because draft, unchanged, unsubscribed, converged, escalated, fork-refused,
and permission skips all happen inside the job and finish successfully
(`review_verdict: skipped`, exit `0`), you can mark the workflow job as a
required status check and it will report success on those PRs. Do not add a
job-level `if:` (or `paths:` workflow filter) to skip those cases: a skipped
job may stay pending or fail to report success as a required check. Keep the
workflow triggered on `pull_request` with `[opened, ready_for_review,
reopened, synchronize]`, and let the action skip internally. A fatal configuration error
or runtime error fails in both modes and will fail a required check even in
`observe`.

### Concurrency

The examples serialize review runs per PR and never cancel an in-progress run,
because the Review Ledger is stored in the sticky comment and a cancelled run
could leave it half-updated:

```yaml
concurrency:
  group: claude-review-${{ github.event.pull_request.number }}
  cancel-in-progress: false
```

For the `issue_comment` command workflow the PR number is
`github.event.issue.number`:

```yaml
concurrency:
  group: claude-review-${{ github.event.issue.number }}
  cancel-in-progress: false
```

If a run does overlap and the head or sticky ledger changed before publish,
publish performs no writes and reports `skipped`.

## Troubleshooting

- **Job passes on a draft / unchanged push / fork PR**: expected. The skip
  happens inside the job with `review_verdict: skipped`; check the
  `Prepare Claude review` step log for the
  `Review gate decision: shouldRun=false reason=...` line (for example
  `reason=unsubscribed` or `reason=draft`) or the step summary for the reason.
- **Claude review fails with `verdict: error`**: open the `Run Claude Code Action`
  step log — failed runs report `Claude execution failed: ...` with the real
  SDK `errors` / `result` error text (secrets redacted), rather than only a
  missing `structured_output` message.
- **Review fails with `verdict: rate_limited`**: the model provider returned
  HTTP 429 (rate limit or quota exhaustion) and the reset window did not fit
  `review_rate_limit_max_wait_seconds`, or retries were exhausted. Read the
  `review_rate_limit` output or the step summary for `provider`, `status`,
  `reset_at` and `retry_after_seconds`, wait until the reset time, then re-run
  the review. That run made no GitHub writes, did not consume a review round
  and did not escalate. Raise `review_rate_limit_max_wait_seconds` to wait
  longer inside the job for short windows, or set it to `0` to disable in-job
  retry.
- **No inline comments even though findings exist**: check
  `review_post_inline` (set to `false`?), whether the findings are `Nit` or
  `Pre-existing` (summary only), whether this was a later round with findings
  outside the fix diff (deferred by the anchor gate), and whether
  `review_max_nits: "0"` hides Nits.
- **`REVIEW.md` relaxations seem ignored**: the branch is treated as
  unprotected, or the rules branch is not the one you edited (untrusted/fork
  authors read the default branch), or the token cannot read branch protection
  or rules. Check the sticky summary's **Rule notes** and the logged
  `REVIEW.md` branch and SHA (`review_rules_sha` on the ledger).
- **Review escalated immediately**: a previous run reached the round cap, an
  A→B→A oscillation was detected, or `@claude review always` was used on an
  escalated ledger (it does not reset the budget). Use `@claude review` to
  reset and run a fresh round 1.
- **The job failed in `observe` mode**: findings never fail in `observe`, but
  runtime errors (`review_verdict: error`), provider rate limits
  (`review_verdict: rate_limited`), and fatal configuration errors do.
  Check the `Run Claude Code Action` log for `Claude execution failed:` and the
  publish step summary for the `error` message, or check the `review_*` input
  values against [Configuration errors](#configuration-errors).
- **Repeated runs are expensive**: set `review_max_budget_usd` and/or
  `review_max_turns`, and note that `synchronize` reviews run only when the
  subscription label is present; a one-off `@claude review` does not subscribe
  the PR.
