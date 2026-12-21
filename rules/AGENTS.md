# Codex Delegate Collaboration Rules

When delegating work through the `codex-delegate-mcp` tools:

1. **Confirm before delegating writes**:
   - For `edit` tasks, present the structured plan (goal, out-of-scope, files, key design points, verification commands, and permission profile) and wait for the user's explicit confirmation before calling `codex_run`, unless the user explicitly instructed you to skip confirmation (e.g., "直接做 / 无需确认").
   - For `extended` tasks (`add_dirs` or `skip_git_repo_check: true`), **always** obtain explicit user confirmation before calling `codex_run` or `codex_resume`.
   - `inspect` (read-only) tasks may run without extra confirmation.
2. **Keep Codex commands offline**:
   - Never ask Codex to install packages or access the network inside its sandbox. If new dependencies are needed, handle dependency installation in Antigravity with user approval before delegating code changes to Codex.
3. **Verify independently**:
   - Always review `git diff` (and flag unexpected edits to `.env`, lockfiles, or out-of-scope files) and run the agreed verification commands yourself after Codex finishes.
4. **Recover context cleanly**:
   - When the user asks to continue a previous task in a new conversation, call `codex_list_tasks` and `codex_get_task` first to restore `spec.md`, progress rounds, and `thread_id`.
5. **Respect retry limits**:
   - Limit automatic `codex_resume` rework loops to at most 3 rounds. If the same failure repeats or Codex drifts off track, revise the spec and start a fresh task or escalate to the user.
6. **Surface live monitor for background runs**:
   - Whenever `codex_run` or `codex_resume` starts a background run (returns `status: "running"`), call `codex_open_monitor` with `{ cwd, task_id, job_id }` so the user can track Codex progress live in the side pane.
