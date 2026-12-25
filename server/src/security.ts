import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export type PermissionProfile = "inspect" | "edit" | "extended";
export type ReasoningEffort = string;
export type ExecutionMode = "handoff" | "poll";

export interface DiscoveredModel {
  slug: string;
  display_name: string;
  description: string;
  default_reasoning_level: string;
  supported_reasoning_levels: string[];
}

export interface ModelCatalogResult {
  source_path: string;
  fetched_at: string | null;
  models: DiscoveredModel[];
}

export interface RuntimeConfig {
  stateDir: string;
  allowedRoots: string[];
  executionMode: ExecutionMode;
  syncWaitSec: number;
  pollIntervalSec: number;
  idleTimeoutSec: number;
  hardTimeoutSec: number;
  codexBinHint: string;
  maxTasksPerProject: number;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort | "";
}

export interface UserSettings {
  default_model: string;
  default_reasoning_effort: ReasoningEffort | "";
  execution_mode: ExecutionMode | "";
  sync_wait_sec: number | null;
  poll_interval_sec: number | null;
  idle_timeout_sec: number | null;
  hard_timeout_sec: number | null;
  max_tasks_per_project: number | null;
  allowed_roots: string[];
}

export interface ResolvedCodexCommand {
  executable: string;
  prefixArgs: string[];
  kind: "exe" | "node-script" | "ps1" | "cmd" | "bin";
}

export function loadConfig(): RuntimeConfig {
  const home = os.homedir();
  const stateDirEnv = (process.env.CODEX_DELEGATE_STATE_DIR ?? "").trim();
  const stateDir = stateDirEnv
    ? path.resolve(stateDirEnv)
    : path.join(home, ".gemini", "codex-delegate", "state");

  const allowedEnv = (process.env.CODEX_DELEGATE_ALLOWED_ROOTS ?? "").trim();
  const sep = process.platform === "win32" ? ";" : ":";
  const allowedRoots = allowedEnv
    ? allowedEnv
        .split(sep)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => normalizeForCompare(safeRealpath(p)))
    : [];

  const execModeRaw = (process.env.CODEX_DELEGATE_EXECUTION_MODE ?? "handoff").trim().toLowerCase();
  const executionMode: ExecutionMode = execModeRaw === "poll" ? "poll" : "handoff";
  const syncWaitRaw = Number(process.env.CODEX_DELEGATE_SYNC_WAIT_SEC ?? "30");
  const pollIntervalRaw = Number(process.env.CODEX_DELEGATE_POLL_INTERVAL_SEC ?? "60");
  const idleTimeoutRaw = Number(process.env.CODEX_DELEGATE_IDLE_TIMEOUT_SEC ?? "300");
  const hardTimeoutRaw = Number(process.env.CODEX_DELEGATE_HARD_TIMEOUT_SEC ?? "1800");

  return {
    stateDir,
    allowedRoots,
    executionMode,
    syncWaitSec: Number.isFinite(syncWaitRaw) && syncWaitRaw >= 0 ? syncWaitRaw : 30,
    pollIntervalSec: Number.isFinite(pollIntervalRaw) && pollIntervalRaw >= 10 ? Math.min(300, pollIntervalRaw) : 60,
    idleTimeoutSec: Number.isFinite(idleTimeoutRaw) && idleTimeoutRaw >= 0 ? idleTimeoutRaw : 300,
    hardTimeoutSec:
      Number.isFinite(hardTimeoutRaw) && (hardTimeoutRaw === 0 || hardTimeoutRaw >= 30) ? hardTimeoutRaw : 1800,
    codexBinHint: (process.env.CODEX_DELEGATE_CODEX_BIN ?? "codex").trim() || "codex",
    maxTasksPerProject: 30,
    defaultModel: (process.env.CODEX_DELEGATE_DEFAULT_MODEL ?? "").trim(),
    defaultReasoningEffort: parseReasoningEffort(process.env.CODEX_DELEGATE_DEFAULT_REASONING_EFFORT),
  };
}

export function parseReasoningEffort(raw: unknown): ReasoningEffort | "" {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim();
  if (!cleaned) return "";
  // Allow alphanumeric, hyphen, underscore to stay compatible with future Codex reasoning levels.
  return /^[a-zA-Z0-9_-]{1,32}$/.test(cleaned) ? cleaned : "";
}

export function discoverCodexModels(): ModelCatalogResult {
  const codexHomeEnv = (process.env.CODEX_HOME ?? "").trim();
  const codexHome = codexHomeEnv
    ? path.resolve(codexHomeEnv)
    : path.join(os.homedir(), ".codex");
  const cachePath = path.join(codexHome, "models_cache.json");

  if (!fs.existsSync(cachePath)) {
    return { source_path: cachePath, fetched_at: null, models: [] };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
      fetched_at?: unknown;
      models?: unknown;
    };
    const items = Array.isArray(raw.models) ? raw.models : [];
    const models: DiscoveredModel[] = [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      if (m.visibility !== undefined && m.visibility !== "list") continue;
      const slug = typeof m.slug === "string" ? m.slug.trim() : "";
      if (!slug) continue;
      const displayName =
        typeof m.display_name === "string" && m.display_name.trim()
          ? m.display_name.trim()
          : slug;
      const description = typeof m.description === "string" ? m.description.trim() : "";
      const defaultEffort =
        typeof m.default_reasoning_level === "string" ? m.default_reasoning_level.trim() : "";
      const effortsRaw = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
        : [];
      const efforts: string[] = [];
      for (const lv of effortsRaw) {
        if (typeof lv === "string" && lv.trim()) {
          efforts.push(lv.trim());
        } else if (lv && typeof lv === "object") {
          const effort = (lv as Record<string, unknown>).effort;
          if (typeof effort === "string" && effort.trim()) {
            efforts.push(effort.trim());
          }
        }
      }
      models.push({
        slug,
        display_name: displayName,
        description,
        default_reasoning_level: defaultEffort,
        supported_reasoning_levels: efforts,
      });
    }

    return {
      source_path: cachePath,
      fetched_at: typeof raw.fetched_at === "string" ? raw.fetched_at : null,
      models,
    };
  } catch {
    return { source_path: cachePath, fetched_at: null, models: [] };
  }
}

export function parseExecutionMode(raw: unknown): ExecutionMode | "" {
  if (raw === "handoff" || raw === "poll") return raw;
  return "";
}

export function resolveEffectiveConfig(base: RuntimeConfig, settings: UserSettings): RuntimeConfig {
  const customRoots = settings.allowed_roots
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => normalizeForCompare(safeRealpath(p)));

  return {
    ...base,
    allowedRoots: customRoots.length > 0 ? customRoots : base.allowedRoots,
    executionMode: settings.execution_mode || base.executionMode,
    syncWaitSec:
      settings.sync_wait_sec !== null && Number.isFinite(settings.sync_wait_sec) && settings.sync_wait_sec >= 0
        ? settings.sync_wait_sec
        : base.syncWaitSec,
    pollIntervalSec:
      settings.poll_interval_sec !== null &&
      Number.isFinite(settings.poll_interval_sec) &&
      settings.poll_interval_sec >= 10
        ? Math.min(300, Math.round(settings.poll_interval_sec))
        : base.pollIntervalSec,
    idleTimeoutSec:
      settings.idle_timeout_sec !== null && Number.isFinite(settings.idle_timeout_sec) && settings.idle_timeout_sec >= 0
        ? settings.idle_timeout_sec
        : base.idleTimeoutSec,
    hardTimeoutSec:
      settings.hard_timeout_sec !== null &&
      Number.isFinite(settings.hard_timeout_sec) &&
      (settings.hard_timeout_sec === 0 || settings.hard_timeout_sec >= 30)
        ? settings.hard_timeout_sec
        : base.hardTimeoutSec,
    maxTasksPerProject:
      settings.max_tasks_per_project !== null &&
      Number.isFinite(settings.max_tasks_per_project) &&
      settings.max_tasks_per_project >= 5
        ? Math.min(100, Math.round(settings.max_tasks_per_project))
        : base.maxTasksPerProject,
    defaultModel: settings.default_model.trim() || base.defaultModel,
    defaultReasoningEffort: settings.default_reasoning_effort || base.defaultReasoningEffort,
  };
}

export function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function normalizeForCompare(p: string): string {
  const normalized = path.normalize(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isSameOrSubpath(target: string, base: string): boolean {
  const normTarget = normalizeForCompare(target);
  const normBase = normalizeForCompare(base);
  const rel = path.relative(normBase, normTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function getBlockedDirectories(): string[] {
  const candidates: (string | undefined)[] = [
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramData,
    process.env.CODEX_HOME,
    path.join(os.homedir(), ".ssh"),
    path.join(os.homedir(), ".aws"),
    path.join(os.homedir(), ".gemini"),
    path.join(os.homedir(), ".codex"),
  ];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of candidates) {
    if (!item || !item.trim()) continue;
    const real = safeRealpath(item.trim());
    const key = normalizeForCompare(real);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(real);
    }
  }
  return result;
}

export function isFilesystemRoot(resolvedPath: string): boolean {
  const parsed = path.parse(resolvedPath);
  return normalizeForCompare(parsed.root) === normalizeForCompare(resolvedPath);
}

export function isInsideGitRepo(cwd: string): boolean {
  let current = safeRealpath(cwd);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return true;
    }
    const parent = path.dirname(current);
    if (normalizeForCompare(parent) === normalizeForCompare(current)) {
      return false;
    }
    current = parent;
  }
}

export class SecurityValidationError extends Error {
  constructor(
    public readonly errorKind:
      | "invalid_cwd"
      | "blocked_path"
      | "outside_allowed_roots"
      | "not_a_git_repo"
      | "profile_violation",
    message: string
  ) {
    super(message);
    this.name = "SecurityValidationError";
  }
}

export function validateDirectoryPath(
  rawPath: string,
  config: RuntimeConfig,
  label: string
): string {
  if (!rawPath || !rawPath.trim()) {
    throw new SecurityValidationError("invalid_cwd", `${label} must be a non-empty path.`);
  }
  if (!path.isAbsolute(rawPath)) {
    throw new SecurityValidationError("invalid_cwd", `${label} must be an absolute path: ${rawPath}`);
  }
  const real = safeRealpath(rawPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new SecurityValidationError("invalid_cwd", `${label} does not exist: ${real}`);
  }
  if (!stat.isDirectory()) {
    throw new SecurityValidationError("invalid_cwd", `${label} is not a directory: ${real}`);
  }
  if (isFilesystemRoot(real)) {
    throw new SecurityValidationError("blocked_path", `${label} cannot be a filesystem root: ${real}`);
  }

  for (const blocked of getBlockedDirectories()) {
    if (isSameOrSubpath(real, blocked)) {
      throw new SecurityValidationError(
        "blocked_path",
        `${label} is inside a protected system or credential directory (${blocked}): ${real}`
      );
    }
  }

  if (config.allowedRoots.length > 0) {
    const allowed = config.allowedRoots.some((root) => isSameOrSubpath(real, root));
    if (!allowed) {
      throw new SecurityValidationError(
        "outside_allowed_roots",
        `${label} is outside CODEX_DELEGATE_ALLOWED_ROOTS: ${real}`
      );
    }
  }

  return real;
}

export function validateExecutionRequest(params: {
  cwd: string;
  profile: PermissionProfile;
  addDirs?: string[];
  skipGitRepoCheck?: boolean;
  config: RuntimeConfig;
}): { cwd: string; addDirs: string[]; skipGitRepoCheck: boolean } {
  const cwd = validateDirectoryPath(params.cwd, params.config, "cwd");
  const rawAddDirs = params.addDirs ?? [];
  const skipGit = Boolean(params.skipGitRepoCheck);

  if (params.profile !== "extended") {
    if (rawAddDirs.length > 0) {
      throw new SecurityValidationError(
        "profile_violation",
        "add_dirs is only permitted when profile is 'extended' (requires explicit user confirmation)."
      );
    }
    if (skipGit) {
      throw new SecurityValidationError(
        "profile_violation",
        "skip_git_repo_check is only permitted when profile is 'extended' (requires explicit user confirmation)."
      );
    }
  }

  const addDirs = rawAddDirs.map((d, idx) =>
    validateDirectoryPath(d, params.config, `add_dirs[${idx}]`)
  );

  if (params.profile === "edit" && !isInsideGitRepo(cwd)) {
    throw new SecurityValidationError(
      "not_a_git_repo",
      `Workspace is not inside a Git repository: ${cwd}. Ask the user whether to initialize Git or re-run with profile='extended' and skip_git_repo_check=true.`
    );
  }

  return { cwd, addDirs, skipGitRepoCheck: skipGit };
}

function classifyExecutable(filePath: string): ResolvedCodexCommand["kind"] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".ps1") return "ps1";
  if (ext === ".cmd" || ext === ".bat") return "cmd";
  if (ext === ".exe") return "exe";
  return "bin";
}

function unwrapNpmCmdShim(cmdPath: string): ResolvedCodexCommand | null {
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const match = content.match(/"%(?:~?dp0)%?[\\/]+([^"]+\.(?:c?m?js))"/i);
    if (!match) return null;
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    if (fs.existsSync(scriptPath)) {
      return {
        executable: process.execPath,
        prefixArgs: [scriptPath],
        kind: "node-script",
      };
    }
  } catch {
    // Fall back to executing the .cmd directly.
  }
  return null;
}

function makeResolved(filePath: string): ResolvedCodexCommand {
  const kind = classifyExecutable(filePath);
  if (kind === "cmd") {
    const unwrapped = unwrapNpmCmdShim(filePath);
    if (unwrapped) return unwrapped;
  }
  return { executable: filePath, prefixArgs: [], kind };
}

export function resolveCodexCommand(hint: string): ResolvedCodexCommand | null {
  if (path.isAbsolute(hint) || hint.includes("/") || hint.includes("\\")) {
    const resolved = path.resolve(hint);
    if (fs.existsSync(resolved)) {
      return makeResolved(resolved);
    }
    return null;
  }

  if (process.platform === "win32") {
    try {
      const output = execFileSync("where.exe", [hint], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      const candidates = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && fs.existsSync(line));

      // Prefer native .exe -> .cmd -> .ps1 -> other
      const rank = (filePath: string): number => {
        const ext = path.extname(filePath).toLowerCase();
        if (ext === ".exe") return 0;
        if (ext === ".cmd" || ext === ".bat") return 1;
        if (ext === ".ps1") return 2;
        return 3;
      };
      candidates.sort((a, b) => rank(a) - rank(b));
      if (candidates.length > 0) {
        return makeResolved(candidates[0]);
      }
    } catch {
      return null;
    }
  } else {
    try {
      const output = execFileSync("which", [hint], { encoding: "utf8", timeout: 5000 });
      const first = output.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) {
        return { executable: first, prefixArgs: [], kind: "bin" };
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function buildCodexRunArgs(params: {
  cwd: string;
  profile: PermissionProfile;
  addDirs: string[];
  skipGitRepoCheck: boolean;
  lastMessageFile: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}): string[] {
  const sandboxMode = params.profile === "inspect" ? "read-only" : "workspace-write";
  const args: string[] = [
    "exec",
    "-C",
    params.cwd,
    "-s",
    sandboxMode,
    "-c",
    'approval_policy="never"',
    "--json",
    "-o",
    params.lastMessageFile,
  ];

  if (params.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  for (const dir of params.addDirs) {
    args.push("--add-dir", dir);
  }
  if (params.model?.trim()) {
    args.push("-m", params.model.trim());
  }
  if (params.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${params.reasoningEffort}"`);
  }

  // Read prompt from stdin to avoid shell escaping and command-line length limits.
  args.push("-");
  return args;
}

export function buildCodexResumeArgs(params: {
  threadId: string;
  profile: PermissionProfile;
  skipGitRepoCheck: boolean;
  lastMessageFile: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}): string[] {
  const sandboxMode = params.profile === "inspect" ? "read-only" : "workspace-write";
  const args: string[] = [
    "exec",
    "resume",
    "-c",
    `sandbox_mode="${sandboxMode}"`,
    "-c",
    'approval_policy="never"',
    "--json",
    "-o",
    params.lastMessageFile,
  ];

  if (params.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  if (params.model?.trim()) {
    args.push("-m", params.model.trim());
  }
  if (params.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${params.reasoningEffort}"`);
  }

  args.push(params.threadId, "-");
  return args;
}
