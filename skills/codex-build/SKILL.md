---
name: codex-build
description: >-
  Plan a coding task in Antigravity, present the plan for user confirmation,
  delegate implementation to the local OpenAI Codex CLI via codex-delegate-mcp,
  and independently verify results in a closed loop. Use when the user asks to
  implement, refactor, fix, or continue a task using Codex.
---

# Codex Build Workflow

Follow this 6-step loop whenever the user wants Codex to implement or update code.

## Step 1: Scout Context (Token-Efficient)
1. Inspect only the minimal context needed to write a sharp plan: directory tree, `AGENTS.md` (if present), test config, and key interface files. Let Codex read full implementation details inside its own session to avoid duplicating large context in Antigravity.
2. If the user asks to continue a prior task, call `codex_list_tasks(cwd)` and `codex_get_task(cwd, task_id)` to restore `spec.md`, compact round summaries, and `thread_id`.
3. If `codex` availability is uncertain, call `codex_check_env()`.

## Step 2: Draft the Task Specification
Use [spec-template.md](./references/spec-template.md) to write a concrete, unambiguous spec:
- Goal and explicit **Out of Scope** items.
- Exact files to modify/create and existing files to reference.
- Key design points, interfaces, and edge cases.
- Concrete verification commands (tests, typecheck, build).
- Identify any new dependencies needed; **plan to install them in Antigravity before calling Codex**, because Codex runs offline.

## Step 3: Confirmation Gate
- **Default for `edit` profile**: Present a **concise** plan summary (5–8 short bullets covering goal, out-of-scope, target files, verification commands, and permission profile `edit`) and wait for the user to confirm before calling `codex_run`. Do **not** paste the entire multi-page spec verbatim in chat before Step 4, so the full spec is only stored once in `codex_run`'s `spec_markdown`.
- Skip waiting only if the user explicitly requested direct execution (e.g., "直接做 / 无需确认") **and** the profile is `edit`.
- **Mandatory for `extended` profile** (`add_dirs` or `skip_git_repo_check: true`): Always explain the exact extra directory or non-Git reason and obtain explicit user approval before calling the tool.

## Step 4: Baseline Check & Delegate
1. Check `git status` in the target workspace. If there are unrelated uncommitted changes, note them to the user.
2. Call `codex_run` (new task) or `codex_resume` (continuing an existing task) with:
   - `cwd`: exact absolute workspace path.
   - `title`: short readable slug (for `codex_run`).
   - `spec_markdown` / `feedback_markdown`: the full structured markdown.
   - `profile`: `"edit"` (or approved `"extended"`).
   - **Omit `wait_seconds`** (do **NOT** pass `wait_seconds: 0` unless the user explicitly asks to background immediately) so the configured `sync_wait_sec` (default 30s, or user setting in Monitor Settings) applies. Short tasks finish synchronously in one turn; only longer tasks transition to background `status: "running"`.
3. Handle background runs (`status: "running"`) according to the returned `next_action`:
   - Always call `codex_open_monitor({ cwd, task_id, job_id })` once so the user can watch live progress in the zero-quota side pane.
   - **If `next_action === "handoff_to_monitor"` (default quota-saving mode)**: Do **NOT** loop on `codex_job_status`. Briefly tell the user the task is running live in Codex Monitor and end your turn; wait for the user to trigger verification from the monitor panel (**"让 Antigravity 验收"** in the current chat, or **"新会话验收"** in a fresh chat after long runs to avoid cold KV-cache re-prefill).
   - **If `next_action === "poll_again"` (auto-inspect mode)**: Poll with `codex_job_status({ job_id })` (omitting `wait_seconds` so the user's `poll_interval_sec` setting applies). On each poll, inspect incremental `new_events`, `idle_sec`, and `sensitive_files_touched`:
     1. **Stuck loop**: Codex repeating the same failing command/error 3+ times without progress.
     2. **Blocked environment**: Repeated offline package-install failures or sandbox permission denials.
     3. **Scope drift**: Unexpected edits in `sensitive_files_touched` (`.env`, lockfiles, CI configs).
     4. **Hung process**: Large `idle_sec` right after launching a long-lived/watch command.
     If clearly stuck or out-of-scope, call `codex_cancel_job(job_id)` immediately to stop waste.

## Step 5: Independent Verification (Token-Efficient)
Do **not** trust Codex's summary blindly, and do **not** dump massive full-repo diffs into context:
1. Run `git diff --stat` and check changed filenames first; flag unexpected edits to `.env`, lockfiles, CI configs, or files outside the spec.
2. Run the verification commands specified in Step 2 yourself.
3. Inspect targeted file diffs only for high-risk files, unexpected edits, or failing tests.

## Step 6: Rework Loop or Report
- **If verification fails or requirements are missed**:
  - Send concise failure output and specific fix instructions via `codex_resume(cwd, task_id, feedback_markdown)`.
  - Limit automatic rework to **at most 3 rounds**. If the same error repeats or Codex goes off track, stop resuming, revise the spec, and ask the user whether to restart with a fresh `thread_id`.
- **If verification passes**:
  - Summarize changed files, verification results, and the `task_id` for future resumption.
