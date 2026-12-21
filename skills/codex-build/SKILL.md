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

## Step 1: Scout Context
1. Inspect the repository structure, relevant source files, test configuration, and `AGENTS.md` (if present).
2. If the user asks to continue a prior task, call `codex_list_tasks(cwd)` and `codex_get_task(cwd, task_id)` to restore `spec.md`, `rounds`, and `thread_id`.
3. If `codex` availability is uncertain, call `codex_check_env()`.

## Step 2: Draft the Task Specification
Use [spec-template.md](./references/spec-template.md) to write a concrete, unambiguous spec:
- Goal and explicit **Out of Scope** items.
- Exact files to modify/create and existing files to reference.
- Key design points, interfaces, and edge cases.
- Concrete verification commands (tests, typecheck, build).
- Identify any new dependencies needed; **plan to install them in Antigravity before calling Codex**, because Codex runs offline.

## Step 3: Confirmation Gate
- **Default for `edit` profile**: Present the concise plan summary and selected permission profile (`edit`), then wait for the user to confirm before calling `codex_run`.
- Skip waiting only if the user explicitly requested direct execution (e.g., "直接做 / 无需确认") **and** the profile is `edit`.
- **Mandatory for `extended` profile** (`add_dirs` or `skip_git_repo_check: true`): Always explain the exact extra directory or non-Git reason and obtain explicit user approval before calling the tool.

## Step 4: Baseline Check & Delegate
1. Check `git status` in the target workspace. If there are unrelated uncommitted changes, note them to the user.
2. Call `codex_run` (new task) or `codex_resume` (continuing an existing task) with:
   - `cwd`: exact absolute workspace path.
   - `title`: short readable slug (for `codex_run`).
   - `spec_markdown` / `feedback_markdown`: the full structured markdown.
   - `profile`: `"edit"` (or approved `"extended"`).
   - For typical multi-step coding tasks, pass `wait_seconds: 0` (or rely on the 30s default) and **immediately call `codex_open_monitor(cwd, task_id, job_id)`** whenever a task starts in the background or returns `status: "running"`, so the user can watch live Codex activity in the side pane.
3. If the tool returns `status: "running"`, poll with `codex_job_status(job_id, wait_seconds: 30)` until a terminal status is returned, briefly reporting progress if multiple polls occur. If a job hangs or drifts badly, call `codex_cancel_job(job_id)`.

## Step 5: Independent Verification
Do **not** trust Codex's summary blindly:
1. Run `git diff --stat` and inspect the key diffs.
2. Flag any unexpected edits to `.env`, lockfiles, CI configs, or files outside the spec.
3. Run the verification commands specified in Step 2 yourself.

## Step 6: Rework Loop or Report
- **If verification fails or requirements are missed**:
  - Send concise failure output and specific fix instructions via `codex_resume(cwd, task_id, feedback_markdown)`.
  - Limit automatic rework to **at most 3 rounds**. If the same error repeats or Codex goes off track, stop resuming, revise the spec, and ask the user whether to restart with a fresh `thread_id`.
- **If verification passes**:
  - Summarize changed files, verification results, and the `task_id` for future resumption.
