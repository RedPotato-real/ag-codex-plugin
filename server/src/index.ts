import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  discoverCodexModels,
  loadConfig,
  resolveCodexCommand,
  SecurityValidationError,
  validateDirectoryPath,
  validateExecutionRequest,
  type ResolvedCodexCommand,
} from "./security.js";
import { StateStore } from "./state-store.js";
import { JobManager } from "./job-manager.js";
import { MONITOR_HTML } from "./generated/monitor-html.js";

const MONITOR_URI = "ui://codex-delegate/monitor.html";
const MONITOR_MIME = "text/html;profile=mcp-app";

const config = loadConfig();
const store = new StateStore(config);
store.reconcileStaleRunningTasks();
const manager = new JobManager(config, store);

function jsonResult(data: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function handleError(err: unknown) {
  if (err instanceof SecurityValidationError) {
    return jsonResult({ error_kind: err.errorKind, message: err.message }, true);
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResult({ error_kind: "error", message }, true);
}

function escapeCmdArg(arg: string): string {
  if (/^[a-zA-Z0-9._:=/-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function runQuickCodex(resolved: ResolvedCodexCommand, args: string[]): string {
  const fullArgs = [...resolved.prefixArgs, ...args];
  if (resolved.kind === "ps1") {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolved.executable, ...fullArgs],
      { encoding: "utf8", windowsHide: true, timeout: 10000 }
    ).trim();
  }
  if (resolved.kind === "cmd") {
    const inner = [escapeCmdArg(resolved.executable), ...fullArgs.map(escapeCmdArg)].join(" ");
    const res = spawnSync("cmd.exe", ["/d", "/s", "/c", `"${inner}"`], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      windowsVerbatimArguments: true,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `exit code ${res.status}`).trim());
    }
    return (res.stdout || "").trim();
  }
  return execFileSync(resolved.executable, fullArgs, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
    shell: false,
  }).trim();
}

const server = new McpServer({
  name: "codex-delegate-mcp",
  version: "0.2.0",
});

function loadMonitorHtml(): string {
  const overridePath = (process.env.CODEX_DELEGATE_APP_HTML ?? "").trim();
  if (overridePath && fs.existsSync(overridePath)) {
    return fs.readFileSync(overridePath, "utf8");
  }
  return MONITOR_HTML;
}

server.registerResource(
  "codex-monitor-ui",
  MONITOR_URI,
  {
    title: "Codex Monitor",
    description: "Interactive real-time monitor for Codex Delegate jobs, logs, and diffs.",
    mimeType: MONITOR_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: MONITOR_URI,
        mimeType: MONITOR_MIME,
        text: loadMonitorHtml(),
      },
    ],
  })
);

server.registerTool(
  "codex_open_monitor",
  {
    title: "Codex Monitor",
    description:
      "Open or update the interactive Codex Monitor UI in the side pane (or global sidebar) to inspect live Codex execution, changed files, spec, and raw logs.",
    inputSchema: {
      cwd: z.string().optional().describe("Optional workspace absolute path to focus."),
      task_id: z.string().optional().describe("Optional task_id to focus."),
      job_id: z.string().optional().describe("Optional running job_id to focus."),
    },
    _meta: {
      ui: {
        resourceUri: MONITOR_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Monitor", hideFloatingComposer: true },
          { type: "global", title: "Codex Monitor" },
        ],
      },
    },
  },
  async (input) => {
    try {
      const safeCwd = input.cwd ? validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd") : undefined;
      const dashboard = manager.getDashboard(safeCwd, 50);
      const snapshot = manager.pollForApp({
        jobId: input.job_id,
        cwd: safeCwd,
        taskId: input.task_id,
        logOffset: 0,
      });
      const payload = {
        active_jobs: dashboard.active_jobs,
        recent_tasks: dashboard.recent_tasks,
        snapshot,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                opened: true,
                active_count: dashboard.active_jobs.length,
                focused_task_id: snapshot.task_id,
                focused_status: snapshot.status,
              },
              null,
              2
            ),
          },
        ],
        structuredContent: payload,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "app_get_dashboard",
  {
    title: "Get Monitor Dashboard",
    description: "App-only tool: fetch active running Codex jobs and recent tasks.",
    inputSchema: {
      cwd: z.string().optional(),
      limit: z.number().min(1).max(50).optional(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const safeCwd = input.cwd ? validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd") : undefined;
      const dashboard = manager.getDashboard(safeCwd, input.limit ?? 50);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(dashboard) }],
        structuredContent: dashboard,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "app_poll_job",
  {
    title: "Poll Codex Job",
    description: "App-only tool: incrementally poll live status, events, and raw log chunk.",
    inputSchema: {
      job_id: z.string().optional(),
      cwd: z.string().optional(),
      task_id: z.string().optional(),
      log_offset: z.number().min(0).optional(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const safeCwd = input.cwd ? validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd") : undefined;
      const snapshot = manager.pollForApp({
        jobId: input.job_id,
        cwd: safeCwd,
        taskId: input.task_id,
        logOffset: input.log_offset ?? 0,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "app_get_task_detail",
  {
    title: "Get Task Detail",
    description: "App-only tool: read spec.md and round summaries for a persisted task.",
    inputSchema: {
      cwd: z.string(),
      task_id: z.string(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const cwd = validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd");
      const meta = store.readMeta(cwd, input.task_id);
      if (!meta) {
        return jsonResult({ error_kind: "not_found", message: `Task not found: ${input.task_id}` }, true);
      }
      const detail = {
        meta,
        spec_markdown: store.readSpec(cwd, input.task_id),
        rounds: store.readRounds(cwd, input.task_id),
        log_path: store.logPath(cwd, input.task_id),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(detail) }],
        structuredContent: detail,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "app_cancel_job",
  {
    title: "Cancel Codex Job",
    description: "App-only tool: cancel a running Codex job from the monitor UI.",
    inputSchema: {
      job_id: z.string(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const result = await manager.cancelJob(input.job_id);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

function buildSettingsPayload() {
  const settings = store.readSettings();
  const effective = manager.getEffectiveConfig();
  const catalog = discoverCodexModels();
  return {
    settings,
    settings_path: store.settingsPath(),
    model_catalog: catalog,
    env_defaults: {
      default_model: config.defaultModel,
      default_reasoning_effort: config.defaultReasoningEffort,
      execution_mode: config.executionMode,
      sync_wait_sec: config.syncWaitSec,
      poll_interval_sec: config.pollIntervalSec,
      idle_timeout_sec: config.idleTimeoutSec,
      hard_timeout_sec: config.hardTimeoutSec,
      max_tasks_per_project: config.maxTasksPerProject,
      allowed_roots: config.allowedRoots,
    },
    effective: {
      default_model: effective.defaultModel,
      default_reasoning_effort: effective.defaultReasoningEffort,
      execution_mode: effective.executionMode,
      sync_wait_sec: effective.syncWaitSec,
      poll_interval_sec: effective.pollIntervalSec,
      idle_timeout_sec: effective.idleTimeoutSec,
      hard_timeout_sec: effective.hardTimeoutSec,
      max_tasks_per_project: effective.maxTasksPerProject,
      allowed_roots: effective.allowedRoots,
    },
  };
}

server.registerTool(
  "app_delete_task",
  {
    title: "Delete Persisted Task",
    description: "App-only tool: delete a finished task directory and remove it from task indexes.",
    inputSchema: {
      cwd: z.string(),
      task_id: z.string(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const cwd = validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd");
      if (manager.isTaskRunning(cwd, input.task_id)) {
        return jsonResult(
          { error_kind: "task_running", message: "Cannot delete a running task. Cancel it first." },
          true
        );
      }
      const res = store.deleteTask(cwd, input.task_id);
      if (!res.deleted) {
        return jsonResult({ error_kind: "delete_rejected", message: res.reason ?? "Delete failed." }, true);
      }
      const dashboard = manager.getDashboard(undefined, 50);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, ...dashboard }) }],
        structuredContent: { deleted: true, ...dashboard } as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "app_clear_tasks",
  {
    title: "Clear Finished Tasks",
    description: "App-only tool: batch delete finished tasks (failed/timed_out/cancelled/interrupted, completed, or all_finished).",
    inputSchema: {
      mode: z.enum(["failed", "completed", "all_finished"]),
      cwd: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const safeCwd = input.cwd ? validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd") : undefined;
      const summary = store.clearTasks({
        mode: input.mode,
        cwd: safeCwd,
        isTaskRunning: (c, id) => manager.isTaskRunning(c, id),
      });
      const dashboard = manager.getDashboard(undefined, 50);
      const payload = { ...summary, ...dashboard };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.registerTool(
  "codex_list_models",
  {
    title: "List Available Codex Models",
    description:
      "Dynamically read visible Codex models and their supported reasoning efforts from local $CODEX_HOME/models_cache.json (no hardcoded list).",
    inputSchema: {},
  },
  async () => {
    const catalog = discoverCodexModels();
    return jsonResult(catalog);
  }
);

server.registerTool(
  "app_get_settings",
  {
    title: "Get Codex Delegate Settings",
    description: "App-only tool: read persisted UI settings and effective runtime configuration.",
    inputSchema: {},
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async () => {
    const payload = buildSettingsPayload();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      structuredContent: payload as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  "app_save_settings",
  {
    title: "Save Codex Delegate Settings",
    description: "App-only tool: save UI settings to settings.json (takes effect immediately without restart).",
    inputSchema: {
      default_model: z.string().default(""),
      default_reasoning_effort: z.string().regex(/^[a-zA-Z0-9_-]{0,32}$/).default(""),
      execution_mode: z.enum(["", "handoff", "poll"]).default(""),
      sync_wait_sec: z.number().min(0).max(600).nullable().default(null),
      poll_interval_sec: z.number().min(10).max(300).nullable().default(null),
      idle_timeout_sec: z.number().min(0).max(1800).nullable().default(null),
      hard_timeout_sec: z
        .number()
        .refine((v) => v === 0 || (v >= 30 && v <= 3600), "Must be 0 (disabled) or between 30 and 3600 seconds.")
        .nullable()
        .default(null),
      max_tasks_per_project: z.number().min(5).max(100).nullable().default(null),
      allowed_roots: z.array(z.string()).default([]),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (input) => {
    try {
      const cleanedRoots = input.allowed_roots.map((r) => r.trim()).filter(Boolean);
      for (const root of cleanedRoots) {
        if (!path.isAbsolute(root)) {
          return jsonResult(
            { error_kind: "invalid_input", message: `Allowed root must be an absolute path: ${root}` },
            true
          );
        }
      }
      store.saveSettings({
        default_model: input.default_model,
        default_reasoning_effort: input.default_reasoning_effort,
        execution_mode: input.execution_mode,
        sync_wait_sec: input.sync_wait_sec,
        poll_interval_sec: input.poll_interval_sec,
        idle_timeout_sec: input.idle_timeout_sec,
        hard_timeout_sec: input.hard_timeout_sec,
        max_tasks_per_project: input.max_tasks_per_project,
        allowed_roots: cleanedRoots,
      });
      const payload = buildSettingsPayload();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_check_env",
  "Check local Codex CLI installation, executable resolution, version, and MCP server configuration.",
  {},
  async () => {
    const eff = manager.getEffectiveConfig();
    const resolved = resolveCodexCommand(eff.codexBinHint);
    if (!resolved) {
      return jsonResult(
        {
          installed: false,
          codex_bin_hint: eff.codexBinHint,
          state_dir: eff.stateDir,
          settings_path: store.settingsPath(),
          allowed_roots: eff.allowedRoots,
          message: "Codex CLI not found on PATH. Install @openai/codex or set CODEX_DELEGATE_CODEX_BIN.",
        },
        true
      );
    }

    let version: string | null = null;
    let execHelpOk = false;
    try {
      version = runQuickCodex(resolved, ["--version"]);
    } catch (err) {
      version = err instanceof Error ? `error: ${err.message}` : "unknown";
    }
    try {
      const help = runQuickCodex(resolved, ["exec", "--help"]);
      execHelpOk = help.includes("--sandbox") && help.includes("--json");
    } catch {
      execHelpOk = false;
    }

    return jsonResult({
      installed: true,
      binary_path: resolved.executable,
      prefix_args: resolved.prefixArgs,
      binary_kind: resolved.kind,
      version,
      exec_flags_compatible: execHelpOk,
      state_dir: eff.stateDir,
      settings_path: store.settingsPath(),
      default_model: eff.defaultModel || "(inherit config.toml)",
      default_reasoning_effort: eff.defaultReasoningEffort || "(inherit config.toml)",
      execution_mode: eff.executionMode,
      allowed_roots: eff.allowedRoots,
      sync_wait_sec: eff.syncWaitSec,
      poll_interval_sec: eff.pollIntervalSec,
      idle_timeout_sec: eff.idleTimeoutSec,
      hard_timeout_sec: eff.hardTimeoutSec,
    });
  }
);

server.tool(
  "codex_run",
  "Start a new Codex CLI task in a validated workspace directory. Uses sync-with-async-fallback: returns full results if finished within wait_seconds, or returns status='running' with job_id for polling.",
  {
    cwd: z.string().describe("Absolute path to the target workspace directory."),
    title: z.string().describe("Short task title used to form a readable task_id."),
    spec_markdown: z.string().describe("Complete structured task specification passed via stdin."),
    profile: z
      .enum(["inspect", "edit", "extended"])
      .default("edit")
      .describe("Permission profile: inspect (read-only), edit (workspace-write in Git repo), extended (requires user confirmation for add_dirs / skip_git_repo_check)."),
    add_dirs: z
      .array(z.string())
      .optional()
      .describe("Additional writable directories (only allowed with profile='extended')."),
    skip_git_repo_check: z
      .boolean()
      .optional()
      .describe("Allow running outside a Git repository (only allowed with profile='extended')."),
    model: z.string().optional().describe("Optional Codex model override."),
    reasoning_effort: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,32}$/)
      .optional()
      .describe("Optional reasoning effort override (e.g. low, medium, high, xhigh, max, ultra)."),
    wait_seconds: z.number().min(0).max(600).optional().describe("Seconds to wait synchronously before returning running status."),
  },
  async (input) => {
    try {
      const validated = validateExecutionRequest({
        cwd: input.cwd,
        profile: input.profile,
        addDirs: input.add_dirs,
        skipGitRepoCheck: input.skip_git_repo_check,
        config: manager.getEffectiveConfig(),
      });
      const result = await manager.startNewTask({
        cwd: validated.cwd,
        title: input.title,
        specMarkdown: input.spec_markdown,
        profile: input.profile,
        addDirs: validated.addDirs,
        skipGitRepoCheck: validated.skipGitRepoCheck,
        model: input.model,
        reasoningEffort: input.reasoning_effort,
        waitSeconds: input.wait_seconds,
      });
      return jsonResult(result, result.status === "failed" || result.status === "timed_out");
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_resume",
  "Resume an existing Codex task/thread with follow-up feedback, test errors, or incremental changes.",
  {
    cwd: z.string().describe("Absolute path to the target workspace directory."),
    task_id: z.string().optional().describe("Existing task_id created by codex_run."),
    thread_id: z.string().optional().describe("Existing Codex thread_id (if task_id is omitted)."),
    feedback_markdown: z.string().describe("Concrete feedback, failure logs, or incremental instructions."),
    profile: z
      .enum(["inspect", "edit", "extended"])
      .optional()
      .describe("Optional profile override; defaults to the task's previous profile."),
    model: z.string().optional().describe("Optional Codex model override."),
    reasoning_effort: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,32}$/)
      .optional()
      .describe("Optional reasoning effort override (e.g. low, medium, high, xhigh, max, ultra)."),
    wait_seconds: z.number().min(0).max(600).optional().describe("Seconds to wait synchronously before returning running status."),
  },
  async (input) => {
    try {
      const cwd = validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd");
      if (!input.task_id && !input.thread_id) {
        return jsonResult({ error_kind: "invalid_input", message: "Either task_id or thread_id is required." }, true);
      }
      const existingMeta = input.task_id ? store.readMeta(cwd, input.task_id) : null;
      const effectiveProfile = input.profile ?? existingMeta?.profile ?? "edit";
      const effectiveSkipGit = existingMeta?.skip_git_repo_check ?? false;
      const validated = validateExecutionRequest({
        cwd,
        profile: effectiveProfile,
        skipGitRepoCheck: effectiveSkipGit,
        config: manager.getEffectiveConfig(),
      });
      const result = await manager.resumeTask({
        cwd: validated.cwd,
        taskId: input.task_id,
        threadId: input.thread_id,
        feedbackMarkdown: input.feedback_markdown,
        profileOverride: input.profile,
        skipGitRepoCheck: validated.skipGitRepoCheck,
        model: input.model,
        reasoningEffort: input.reasoning_effort,
        waitSeconds: input.wait_seconds,
      });
      return jsonResult(result, result.status === "failed" || result.status === "timed_out");
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_job_status",
  "Long-poll status, incremental new_events, idle_sec, and changed_files_count for a running or finished Codex job. Omit wait_seconds to use the configured poll_interval_sec setting.",
  {
    job_id: z.string().describe("Job ID returned by codex_run or codex_resume."),
    wait_seconds: z
      .number()
      .min(0)
      .max(300)
      .optional()
      .describe("Optional long-poll wait duration in seconds; omit to use the configured poll_interval_sec (default 60s)."),
    tail_lines: z.number().min(1).max(30).default(8).describe("Max incremental new events to return."),
  },
  async (input) => {
    try {
      const result = await manager.getJobStatus(input.job_id, input.wait_seconds, input.tail_lines);
      return jsonResult(result, result.status === "failed" || result.status === "timed_out");
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_cancel_job",
  "Terminate a running Codex job and its child process tree, releasing the workspace lock.",
  {
    job_id: z.string().describe("Job ID to cancel."),
  },
  async (input) => {
    try {
      const result = await manager.cancelJob(input.job_id);
      return jsonResult(result);
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_list_tasks",
  "List recent persisted Codex tasks for a workspace directory to restore context across conversations.",
  {
    cwd: z.string().describe("Absolute path to the workspace directory."),
    limit: z.number().min(1).max(30).default(10).describe("Maximum number of tasks to return."),
  },
  async (input) => {
    try {
      const cwd = validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd");
      return jsonResult({ cwd, tasks: store.listTasks(cwd, input.limit) });
    } catch (err) {
      return handleError(err);
    }
  }
);

server.tool(
  "codex_get_task",
  "Load a persisted task's metadata, original spec.md, and round summaries.",
  {
    cwd: z.string().describe("Absolute path to the workspace directory."),
    task_id: z.string().describe("Task ID to load."),
    include_spec: z.boolean().default(true).describe("Include spec.md content."),
    include_rounds: z.boolean().default(true).describe("Include rounds.jsonl summary entries."),
  },
  async (input) => {
    try {
      const cwd = validateDirectoryPath(input.cwd, manager.getEffectiveConfig(), "cwd");
      const meta = store.readMeta(cwd, input.task_id);
      if (!meta) {
        return jsonResult({ error_kind: "not_found", message: `Task not found: ${input.task_id}` }, true);
      }
      const compactRounds = input.include_rounds
        ? store.readRounds(cwd, input.task_id).map(({ events: _events, prompt_markdown: _p, ...rest }) => rest)
        : undefined;
      return jsonResult({
        meta,
        spec_markdown: input.include_spec ? store.readSpec(cwd, input.task_id) : undefined,
        rounds: compactRounds,
        log_path: store.logPath(cwd, input.task_id),
      });
    } catch (err) {
      return handleError(err);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
