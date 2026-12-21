# Codex Task Specification Template

Fill this template concisely and concretely before calling `codex_run`.

## 1. Goal
<One or two sentences describing the exact outcome to achieve.>

## 2. Out of Scope
- <What NOT to change, refactor, or add.>

## 3. Target Files & References
- **Modify / Create**:
  - `path/to/file` — <what changes>
- **Read for conventions**:
  - `path/to/existing` — <pattern to follow>

## 4. Design & Contract Details
- <Data structures, CLI flags, API signatures, or state transitions.>
- <Edge cases and error handling requirements.>

## 5. Constraints
- Do not install dependencies or run network commands inside the sandbox.
- Keep changes minimal and strictly aligned with existing repository conventions.
- Do not modify `.env`, lockfiles, or unrelated files.

## 6. Verification Commands
- `<command 1, e.g. npm test>`
- `<command 2, e.g. npm run build>`

## 7. Expected Output Summary
Report: files changed, summary of implementation, verification commands run and their results, and any remaining risks.
