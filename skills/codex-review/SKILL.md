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
   - `spec_markdown`: instruct Codex to review the target scope for:
     1. Correctness bugs and broken edge cases.
     2. Concurrency, state, or Windows path/encoding issues.
     3. Security or permission boundary risks.
     4. Maintainability issues worth fixing now (no stylistic nitpicks).
     Require file path + line reference + concrete fix suggestion for each finding.
3. If `status: "running"`, wait via `codex_job_status`.
4. Filter Codex's findings against the actual code to remove false positives, then present the verified findings sorted by severity (Critical / Important / Minor).
