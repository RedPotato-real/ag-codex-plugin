# Codex Delegate (`codex-delegate`)

An Antigravity plugin that pairs **Antigravity** (planning, confirmation gates, independent verification) with the local **OpenAI Codex CLI** (sandboxed code execution and read-only review) via a lightweight, single-file Node.js MCP server.

## Structure

- `plugin.json` — Plugin manifest
- `mcp_config.json` — Local Stdio MCP server registration (`server/dist/index.mjs`)
- `rules/AGENTS.md` — Collaboration guardrails active when the plugin is enabled
- `skills/codex-build/` — Main workflow skill (`SKILL.md` + `references/spec-template.md`)
- `skills/codex-review/` — Read-only code review skill
- `server/src/` — Full TypeScript source code
- `server/dist/index.mjs` — Bundled single-file MCP server artifact

## Configuration (Environment Variables)

All paths are resolved dynamically with no hardcoded drive letters:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CODEX_DELEGATE_STATE_DIR` | `~/.gemini/codex-delegate/state` | Persisted task state (`spec.md`, `meta.json`, `rounds.jsonl`, `raw.log`) |
| `CODEX_DELEGATE_ALLOWED_ROOTS` | `""` (empty) | Optional `;`-separated allowed workspace roots (protected system/credential dirs are always blocked) |
| `CODEX_DELEGATE_SYNC_WAIT_SEC` | `90` | Sync wait before auto-falling back to background `running` status |
| `CODEX_DELEGATE_HARD_TIMEOUT_SEC` | `600` | Hard timeout before terminating the Codex process tree |
| `CODEX_DELEGATE_CODEX_BIN` | `codex` | Executable name or full path |

## Development

```powershell
cd "server"
npm install
npm run typecheck
npm run build
```

## Installing into Antigravity

To activate this plugin globally in Antigravity, register or copy/link this directory into `%USERPROFILE%\.gemini\config\plugins\codex-delegate\`.
