import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  normalizeForCompare,
  parseExecutionMode,
  parseReasoningEffort,
  type PermissionProfile,
  type RuntimeConfig,
  type UserSettings,
} from "./security.js";

export type TaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "interrupted";

export interface TaskMeta {
  task_id: string;
  title: string;
  cwd: string;
  profile: PermissionProfile;
  skip_git_repo_check: boolean;
  thread_id: string | null;
  status: TaskStatus;
  round: number;
  active_job_id: string | null;
  git_base_head: string | null;
  created_at: string;
  updated_at: string;
}

export interface PersistedEvent {
  ts: string;
  kind: string;
  text: string;
}

export interface RoundRecord {
  round: number;
  job_id: string;
  type: "run" | "resume";
  profile: PermissionProfile;
  thread_id: string | null;
  status: TaskStatus;
  exit_code: number | null;
  prompt_markdown?: string;
  summary: string;
  events?: PersistedEvent[];
  changed_files: string[];
  git_diff_stat: string | null;
  error_kind: string | null;
  duration_sec: number;
  ts: string;
}

export type ClearTasksMode = "failed" | "completed" | "all_finished";

export interface ProjectTaskIndexEntry {
  task_id: string;
  title: string;
  status: TaskStatus;
  round: number;
  thread_id: string | null;
  profile: PermissionProfile;
  updated_at: string;
}

export interface GlobalTaskIndexEntry extends ProjectTaskIndexEntry {
  cwd: string;
}

export interface LogChunkResult {
  chunk: string;
  next_offset: number;
  total_bytes: number;
  truncated: boolean;
}

interface ProjectIndexFile {
  cwd: string;
  tasks: ProjectTaskIndexEntry[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function slugifyTitle(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || "task";
}

function makeTimestampPrefix(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class StateStore {
  constructor(private readonly config: RuntimeConfig) {}

  get stateDir(): string {
    return this.config.stateDir;
  }

  private projectDir(cwd: string): string {
    const hash = crypto
      .createHash("sha256")
      .update(normalizeForCompare(cwd))
      .digest("hex")
      .slice(0, 12);
    return path.join(this.config.stateDir, hash);
  }

  private tasksDir(cwd: string): string {
    return path.join(this.projectDir(cwd), "tasks");
  }

  private indexPath(cwd: string): string {
    return path.join(this.projectDir(cwd), "index.json");
  }

  private globalRecentPath(): string {
    return path.join(this.config.stateDir, "recent.json");
  }

  settingsPath(): string {
    return path.join(this.config.stateDir, "settings.json");
  }

  readSettings(): UserSettings {
    const empty: UserSettings = {
      default_model: "",
      default_reasoning_effort: "",
      execution_mode: "",
      sync_wait_sec: null,
      poll_interval_sec: null,
      idle_timeout_sec: null,
      hard_timeout_sec: null,
      max_tasks_per_project: null,
      allowed_roots: [],
    };
    const file = this.settingsPath();
    if (!fs.existsSync(file)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UserSettings>;
      return {
        default_model: typeof raw.default_model === "string" ? raw.default_model.trim() : "",
        default_reasoning_effort: parseReasoningEffort(raw.default_reasoning_effort),
        execution_mode: parseExecutionMode(raw.execution_mode),
        sync_wait_sec:
          typeof raw.sync_wait_sec === "number" && Number.isFinite(raw.sync_wait_sec) && raw.sync_wait_sec >= 0
            ? Math.min(600, Math.round(raw.sync_wait_sec))
            : null,
        poll_interval_sec:
          typeof raw.poll_interval_sec === "number" &&
          Number.isFinite(raw.poll_interval_sec) &&
          raw.poll_interval_sec >= 10
            ? Math.min(300, Math.round(raw.poll_interval_sec))
            : null,
        idle_timeout_sec:
          typeof raw.idle_timeout_sec === "number" && Number.isFinite(raw.idle_timeout_sec) && raw.idle_timeout_sec >= 0
            ? Math.min(1800, Math.round(raw.idle_timeout_sec))
            : null,
        hard_timeout_sec:
          typeof raw.hard_timeout_sec === "number" &&
          Number.isFinite(raw.hard_timeout_sec) &&
          (raw.hard_timeout_sec === 0 || raw.hard_timeout_sec >= 30)
            ? Math.min(3600, Math.round(raw.hard_timeout_sec))
            : null,
        max_tasks_per_project:
          typeof raw.max_tasks_per_project === "number" &&
          Number.isFinite(raw.max_tasks_per_project) &&
          raw.max_tasks_per_project >= 5
            ? Math.min(100, Math.round(raw.max_tasks_per_project))
            : null,
        allowed_roots: Array.isArray(raw.allowed_roots)
          ? raw.allowed_roots.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean)
          : [],
      };
    } catch {
      return empty;
    }
  }

  saveSettings(next: UserSettings): UserSettings {
    const normalized: UserSettings = {
      default_model: next.default_model.trim(),
      default_reasoning_effort: parseReasoningEffort(next.default_reasoning_effort),
      execution_mode: parseExecutionMode(next.execution_mode),
      sync_wait_sec:
        next.sync_wait_sec !== null && Number.isFinite(next.sync_wait_sec) && next.sync_wait_sec >= 0
          ? Math.min(600, Math.round(next.sync_wait_sec))
          : null,
      poll_interval_sec:
        next.poll_interval_sec !== null &&
        Number.isFinite(next.poll_interval_sec) &&
        next.poll_interval_sec >= 10
          ? Math.min(300, Math.round(next.poll_interval_sec))
          : null,
      idle_timeout_sec:
        next.idle_timeout_sec !== null && Number.isFinite(next.idle_timeout_sec) && next.idle_timeout_sec >= 0
          ? Math.min(1800, Math.round(next.idle_timeout_sec))
          : null,
      hard_timeout_sec:
        next.hard_timeout_sec !== null &&
        Number.isFinite(next.hard_timeout_sec) &&
        (next.hard_timeout_sec === 0 || next.hard_timeout_sec >= 30)
          ? Math.min(3600, Math.round(next.hard_timeout_sec))
          : null,
      max_tasks_per_project:
        next.max_tasks_per_project !== null &&
        Number.isFinite(next.max_tasks_per_project) &&
        next.max_tasks_per_project >= 5
          ? Math.min(100, Math.round(next.max_tasks_per_project))
          : null,
      allowed_roots: next.allowed_roots.map((x) => x.trim()).filter(Boolean),
    };
    const file = this.settingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(normalized, null, 2), "utf8");
    return normalized;
  }

  taskDir(cwd: string, taskId: string): string {
    return path.join(this.tasksDir(cwd), taskId);
  }

  metaPath(cwd: string, taskId: string): string {
    return path.join(this.taskDir(cwd, taskId), "meta.json");
  }

  specPath(cwd: string, taskId: string): string {
    return path.join(this.taskDir(cwd, taskId), "spec.md");
  }

  roundsPath(cwd: string, taskId: string): string {
    return path.join(this.taskDir(cwd, taskId), "rounds.jsonl");
  }

  logPath(cwd: string, taskId: string): string {
    return path.join(this.taskDir(cwd, taskId), "raw.log");
  }

  lastMessagePath(cwd: string, taskId: string, round: number): string {
    return path.join(this.taskDir(cwd, taskId), `last-message-r${round}.txt`);
  }

  createTask(params: {
    cwd: string;
    title: string;
    specMarkdown: string;
    profile: PermissionProfile;
    skipGitRepoCheck: boolean;
    gitBaseHead: string | null;
    jobId: string;
  }): TaskMeta {
    const id = `${makeTimestampPrefix()}-${slugifyTitle(params.title)}`;
    const dir = this.taskDir(params.cwd, id);
    fs.mkdirSync(dir, { recursive: true });

    const ts = nowIso();
    const meta: TaskMeta = {
      task_id: id,
      title: params.title,
      cwd: params.cwd,
      profile: params.profile,
      skip_git_repo_check: params.skipGitRepoCheck,
      thread_id: null,
      status: "running",
      round: 1,
      active_job_id: params.jobId,
      git_base_head: params.gitBaseHead,
      created_at: ts,
      updated_at: ts,
    };

    fs.writeFileSync(this.specPath(params.cwd, id), params.specMarkdown, "utf8");
    this.saveMeta(meta);
    this.upsertIndex(meta);
    const maxKeep = this.readSettings().max_tasks_per_project ?? this.config.maxTasksPerProject;
    this.pruneOldTasks(params.cwd, maxKeep);
    return meta;
  }

  readMeta(cwd: string, taskId: string): TaskMeta | null {
    const file = this.metaPath(cwd, taskId);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as TaskMeta;
  }

  saveMeta(meta: TaskMeta): void {
    const dir = this.taskDir(meta.cwd, meta.task_id);
    fs.mkdirSync(dir, { recursive: true });
    meta.updated_at = nowIso();
    fs.writeFileSync(this.metaPath(meta.cwd, meta.task_id), JSON.stringify(meta, null, 2), "utf8");
    this.upsertIndex(meta);
  }

  appendRound(cwd: string, taskId: string, record: RoundRecord): void {
    const file = this.roundsPath(cwd, taskId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  }

  readSpec(cwd: string, taskId: string): string | null {
    const file = this.specPath(cwd, taskId);
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file, "utf8");
  }

  readRounds(cwd: string, taskId: string): RoundRecord[] {
    const file = this.roundsPath(cwd, taskId);
    if (!fs.existsSync(file)) return [];
    const rounds = fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as RoundRecord];
        } catch {
          return [];
        }
      });
    // Backfill round 1 prompt_markdown from spec.md for legacy tasks.
    if (rounds.length > 0 && rounds[0].round === 1 && !rounds[0].prompt_markdown) {
      const spec = this.readSpec(cwd, taskId);
      if (spec) rounds[0].prompt_markdown = spec;
    }
    return rounds;
  }

  deleteTask(cwd: string, taskId: string): { deleted: boolean; reason?: string } {
    const meta = this.readMeta(cwd, taskId);
    if (meta && meta.status === "running") {
      return { deleted: false, reason: "Cannot delete a running task. Cancel it first." };
    }
    const dir = this.taskDir(cwd, taskId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const idx = this.readIndex(cwd);
    const before = idx.tasks.length;
    idx.tasks = idx.tasks.filter((t) => t.task_id !== taskId);
    if (idx.tasks.length !== before) {
      const file = this.indexPath(cwd);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(idx, null, 2), "utf8");
    }
    this.removeFromGlobalRecent(cwd, taskId);
    return { deleted: true };
  }

  clearTasks(params: {
    mode: ClearTasksMode;
    cwd?: string;
    isTaskRunning?: (cwd: string, taskId: string) => boolean;
  }): { deleted_count: number; skipped_running: number } {
    const matchesMode = (status: TaskStatus): boolean => {
      if (status === "running") return false;
      if (params.mode === "failed") {
        return status === "failed" || status === "timed_out" || status === "cancelled" || status === "interrupted";
      }
      if (params.mode === "completed") {
        return status === "completed";
      }
      return true;
    };

    let deletedCount = 0;
    let skippedRunning = 0;
    const removedKeys = new Set<string>();

    const cleanProjectIndexFile = (indexFile: string, tasksRoot: string) => {
      if (!fs.existsSync(indexFile)) return;
      let idx: ProjectIndexFile;
      try {
        idx = JSON.parse(fs.readFileSync(indexFile, "utf8")) as ProjectIndexFile;
      } catch {
        return;
      }
      const keep: ProjectTaskIndexEntry[] = [];
      for (const entry of idx.tasks ?? []) {
        const runningNow =
          entry.status === "running" || Boolean(params.isTaskRunning?.(idx.cwd, entry.task_id));
        if (runningNow) {
          skippedRunning += 1;
          keep.push(entry);
          continue;
        }
        if (matchesMode(entry.status)) {
          const dir = path.join(tasksRoot, entry.task_id);
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
          removedKeys.add(`${normalizeForCompare(idx.cwd)}::${entry.task_id}`);
          deletedCount += 1;
        } else {
          keep.push(entry);
        }
      }
      idx.tasks = keep;
      fs.writeFileSync(indexFile, JSON.stringify(idx, null, 2), "utf8");
    };

    if (params.cwd) {
      cleanProjectIndexFile(this.indexPath(params.cwd), this.tasksDir(params.cwd));
    } else if (fs.existsSync(this.config.stateDir)) {
      const dirs = fs.readdirSync(this.config.stateDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const projDir = path.join(this.config.stateDir, d.name);
        cleanProjectIndexFile(path.join(projDir, "index.json"), path.join(projDir, "tasks"));
      }
    }

    const recent = this.listRecentTasks(50);
    const nextRecent = recent.filter((item) => {
      const key = `${normalizeForCompare(item.cwd)}::${item.task_id}`;
      if (removedKeys.has(key)) return false;
      if (!params.cwd || normalizeForCompare(item.cwd) === normalizeForCompare(params.cwd)) {
        const runningNow =
          item.status === "running" || Boolean(params.isTaskRunning?.(item.cwd, item.task_id));
        if (!runningNow && matchesMode(item.status)) {
          return false;
        }
      }
      return true;
    });
    const recentFile = this.globalRecentPath();
    fs.mkdirSync(path.dirname(recentFile), { recursive: true });
    fs.writeFileSync(recentFile, JSON.stringify(nextRecent.slice(0, 50), null, 2), "utf8");

    return { deleted_count: deletedCount, skipped_running: skippedRunning };
  }

  private removeFromGlobalRecent(cwd: string, taskId: string): void {
    const existing = this.listRecentTasks(50);
    const filtered = existing.filter(
      (item) => !(item.task_id === taskId && normalizeForCompare(item.cwd) === normalizeForCompare(cwd))
    );
    const file = this.globalRecentPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(filtered.slice(0, 50), null, 2), "utf8");
  }

  listTasks(cwd: string, limit = 10): ProjectTaskIndexEntry[] {
    const idx = this.readIndex(cwd);
    return idx.tasks.slice(0, Math.max(1, limit));
  }

  listRecentTasks(limit = 20): GlobalTaskIndexEntry[] {
    const file = this.globalRecentPath();
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as GlobalTaskIndexEntry[];
      if (!Array.isArray(parsed)) return [];
      return parsed.slice(0, Math.max(1, limit));
    } catch {
      return [];
    }
  }

  readLogChunk(cwd: string, taskId: string, byteOffset = 0, maxBytes = 65536): LogChunkResult {
    const file = this.logPath(cwd, taskId);
    if (!fs.existsSync(file)) {
      return { chunk: "", next_offset: 0, total_bytes: 0, truncated: false };
    }
    try {
      const stat = fs.statSync(file);
      const total = stat.size;
      const safeOffset = Math.max(0, Math.min(byteOffset, total));
      const available = total - safeOffset;
      if (available <= 0) {
        return { chunk: "", next_offset: total, total_bytes: total, truncated: false };
      }
      const toRead = Math.min(available, maxBytes);
      const buf = Buffer.allocUnsafe(toRead);
      const fd = fs.openSync(file, "r");
      try {
        const bytesRead = fs.readSync(fd, buf, 0, toRead, safeOffset);
        return {
          chunk: buf.subarray(0, bytesRead).toString("utf8"),
          next_offset: safeOffset + bytesRead,
          total_bytes: total,
          truncated: safeOffset + bytesRead < total,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { chunk: "", next_offset: byteOffset, total_bytes: byteOffset, truncated: false };
    }
  }

  findTaskByThreadId(cwd: string, threadId: string): TaskMeta | null {
    const idx = this.readIndex(cwd);
    const match = idx.tasks.find((t) => t.thread_id === threadId);
    if (!match) return null;
    return this.readMeta(cwd, match.task_id);
  }

  reconcileStaleRunningTasks(): number {
    if (!fs.existsSync(this.config.stateDir)) return 0;
    let recovered = 0;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.config.stateDir, { withFileTypes: true });
    } catch {
      return 0;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tasksRoot = path.join(this.config.stateDir, entry.name, "tasks");
      if (!fs.existsSync(tasksRoot)) continue;

      let taskDirs: fs.Dirent[];
      try {
        taskDirs = fs.readdirSync(tasksRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const taskDir of taskDirs) {
        if (!taskDir.isDirectory()) continue;
        const metaFile = path.join(tasksRoot, taskDir.name, "meta.json");
        if (!fs.existsSync(metaFile)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as TaskMeta;
          if (meta.status === "running") {
            meta.status = "interrupted";
            meta.active_job_id = null;
            this.saveMeta(meta);
            recovered += 1;
          }
        } catch {
          // Skip unreadable or malformed meta files.
        }
      }
    }

    // Also normalize any orphaned running entries in recent.json.
    const recent = this.listRecentTasks(50);
    let recentChanged = false;
    for (const item of recent) {
      if (item.status === "running") {
        item.status = "interrupted";
        item.updated_at = nowIso();
        recentChanged = true;
      }
    }
    if (recentChanged) {
      const file = this.globalRecentPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(recent.slice(0, 30), null, 2), "utf8");
    }

    return recovered;
  }

  private readIndex(cwd: string): ProjectIndexFile {
    const file = this.indexPath(cwd);
    if (!fs.existsSync(file)) {
      return { cwd, tasks: [] };
    }
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as ProjectIndexFile;
    } catch {
      return { cwd, tasks: [] };
    }
  }

  private upsertIndex(meta: TaskMeta): void {
    const idx = this.readIndex(meta.cwd);
    const entry: ProjectTaskIndexEntry = {
      task_id: meta.task_id,
      title: meta.title,
      status: meta.status,
      round: meta.round,
      thread_id: meta.thread_id,
      profile: meta.profile,
      updated_at: meta.updated_at,
    };
    const filtered = idx.tasks.filter((t) => t.task_id !== meta.task_id);
    filtered.unshift(entry);
    filtered.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    idx.cwd = meta.cwd;
    idx.tasks = filtered;
    const file = this.indexPath(meta.cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(idx, null, 2), "utf8");
    this.upsertGlobalRecent({ ...entry, cwd: meta.cwd });
  }

  private upsertGlobalRecent(entry: GlobalTaskIndexEntry): void {
    const existing = this.listRecentTasks(50);
    const filtered = existing.filter(
      (item) => !(item.task_id === entry.task_id && normalizeForCompare(item.cwd) === normalizeForCompare(entry.cwd))
    );
    filtered.unshift(entry);
    filtered.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const trimmed = filtered.slice(0, 50);
    const file = this.globalRecentPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2), "utf8");
  }

  private pruneOldTasks(cwd: string, maxKeep?: number): void {
    const limit = maxKeep ?? this.config.maxTasksPerProject;
    const idx = this.readIndex(cwd);
    if (idx.tasks.length <= limit) return;
    const keep = idx.tasks.slice(0, limit);
    const remove = idx.tasks.slice(limit);
    for (const item of remove) {
      if (item.status === "running") {
        keep.push(item);
        continue;
      }
      const dir = this.taskDir(cwd, item.task_id);
      fs.rmSync(dir, { recursive: true, force: true });
      this.removeFromGlobalRecent(cwd, item.task_id);
    }
    idx.tasks = keep;
    fs.writeFileSync(this.indexPath(cwd), JSON.stringify(idx, null, 2), "utf8");
  }
}
