import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  normalizeForCompare,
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

export interface RoundRecord {
  round: number;
  job_id: string;
  type: "run" | "resume";
  profile: PermissionProfile;
  thread_id: string | null;
  status: TaskStatus;
  exit_code: number | null;
  summary: string;
  changed_files: string[];
  git_diff_stat: string | null;
  error_kind: string | null;
  duration_sec: number;
  ts: string;
}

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
      sync_wait_sec: null,
      hard_timeout_sec: null,
      allowed_roots: [],
    };
    const file = this.settingsPath();
    if (!fs.existsSync(file)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UserSettings>;
      return {
        default_model: typeof raw.default_model === "string" ? raw.default_model.trim() : "",
        default_reasoning_effort: parseReasoningEffort(raw.default_reasoning_effort),
        sync_wait_sec:
          typeof raw.sync_wait_sec === "number" && Number.isFinite(raw.sync_wait_sec) && raw.sync_wait_sec >= 0
            ? Math.min(600, Math.round(raw.sync_wait_sec))
            : null,
        hard_timeout_sec:
          typeof raw.hard_timeout_sec === "number" && Number.isFinite(raw.hard_timeout_sec) && raw.hard_timeout_sec >= 30
            ? Math.min(3600, Math.round(raw.hard_timeout_sec))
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
      sync_wait_sec:
        next.sync_wait_sec !== null && Number.isFinite(next.sync_wait_sec) && next.sync_wait_sec >= 0
          ? Math.min(600, Math.round(next.sync_wait_sec))
          : null,
      hard_timeout_sec:
        next.hard_timeout_sec !== null && Number.isFinite(next.hard_timeout_sec) && next.hard_timeout_sec >= 30
          ? Math.min(3600, Math.round(next.hard_timeout_sec))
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
    this.pruneOldTasks(params.cwd);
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
    return fs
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
    const trimmed = filtered.slice(0, 30);
    const file = this.globalRecentPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2), "utf8");
  }

  private pruneOldTasks(cwd: string): void {
    const idx = this.readIndex(cwd);
    if (idx.tasks.length <= this.config.maxTasksPerProject) return;
    const keep = idx.tasks.slice(0, this.config.maxTasksPerProject);
    const remove = idx.tasks.slice(this.config.maxTasksPerProject);
    for (const item of remove) {
      if (item.status === "running") {
        keep.push(item);
        continue;
      }
      const dir = this.taskDir(cwd, item.task_id);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    idx.tasks = keep;
    fs.writeFileSync(this.indexPath(cwd), JSON.stringify(idx, null, 2), "utf8");
  }
}
