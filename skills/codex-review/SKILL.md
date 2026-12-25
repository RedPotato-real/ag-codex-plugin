---
name: codex-review
description: >-
  Run a read-only second-opinion code review using the local OpenAI Codex CLI
  via codex-delegate-mcp. Use when the user asks Codex to review current git
  changes, a diff, or specific files without modifying the repository.
---

# Codex Read-Only Code Review

Use `profile: "inspect"` (`--sandbox read-only`) so Codex cannot modify any files.

## Steps
1. Determine the target scope:
   - Current uncommitted changes (`git status` + `git diff --stat`), or
   - Specific files/directories named by the user.
2. Call `codex_run` with:
   - `cwd`: workspace root absolute path.
   - `title`: e.g., `review-git-diff`.
   - `profile`: `"inspect"`.
   - Omit `wait_seconds` (do not pass `wait_seconds: 0`) so the configured `sync_wait_sec` (default 30s) applies.
   - `spec_markdown`: instruct Codex to review the target scope for:
     1. Correctness bugs and broken edge cases.
     2. Concurrency, state, or Windows path/encoding issues.
     3. Security or permission boundary risks.
     4. Maintainability issues worth fixing now (no stylistic nitpicks).
     Require file path + line reference + concrete fix suggestion for each finding.
3. If `status: "running"`, handle it according to `next_action`:
   - Always call `codex_open_monitor({ cwd, task_id, job_id })` once so the user can watch live progress in the side pane.
   - **If `next_action === "handoff_to_monitor"` (default)**: Do **NOT** poll with `codex_job_status`. Briefly tell the user the review is running live in Codex Monitor and end your turn; wait for the user to trigger follow-up/verification when ready.
   - **If `next_action === "poll_again"`**: Poll with `codex_job_status({ job_id })` (omitting `wait_seconds` so `poll_interval_sec` applies), inspect `new_events` and `idle_sec`, and call `codex_cancel_job(job_id)` if Codex gets stuck.
4. Filter Codex's findings against the actual code to remove false positives, then present the verified findings sorted by severity (Critical / Important / Minor).
