import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  buildCodexResumeArgs,
  buildCodexRunArgs,
  isInsideGitRepo,
  normalizeForCompare,
  resolveCodexCommand,
  resolveEffectiveConfig,
  type ExecutionMode,
  type PermissionProfile,
  type ReasoningEffort,
  type RuntimeConfig,
} from "./security.js";
import {
  startCodexProcess,
  type RunningCodexHandle,
  type StructuredEvent,
} from "./codex-runner.js";
import {
  StateStore,
  type GlobalTaskIndexEntry,
  type TaskMeta,
  type TaskStatus,
} from "./state-store.js";

export interface ActiveJobSummary {
  job_id: string;
  task_id: string;
  title: string;
  cwd: string;
  profile: PermissionProfile;
  round: number;
  status: "running" | TaskStatus;
  thread_id: string | null;
  duration_sec: number;
  started_at: string;
}

export interface ActiveRoundSnapshot {
  round: number;
  type: "run" | "resume";
  prompt_markdown: string;
  events: StructuredEvent[];
  duration_sec: number;
  status: "running";
}

export interface AppPollSnapshot {
  found: boolean;
  status: "running" | TaskStatus | "idle";
  task_id: string | null;
  job_id: string | null;
  title: string | null;
  cwd: string | null;
  profile: PermissionProfile | null;
  round: number | null;
  rounds_count: number;
  thread_id: string | null;
  duration_sec: number;
  summary: string;
  changed_files: string[];
  git_diff_stat: string | null;
  error_kind: string | null;
  log_path: string | null;
  active_round: ActiveRoundSnapshot | null;
  log_chunk: string;
  log_next_offset: number;
  log_total_bytes: number;
}

export interface FocusSummary {
  active_count: number;
  cwd: string | null;
  task_id: string | null;
  job_id: string | null;
  status: "running" | TaskStatus | "idle";
}

export interface JobResponse {
  status: "running" | TaskStatus;
  task_id: string;
  job_id: string;
  round: number;
  thread_id: string | null;
  exit_code: number | null;
  duration_sec: number;
  idle_sec?: number;
  execution_mode?: ExecutionMode;
  next_action?: "handoff_to_monitor" | "poll_again";
  poll_interval_sec?: number;
  summary: string;
  changed_files?: string[];
  changed_files_count?: number;
  sensitive_files_touched?: string[];
  git_diff_stat?: string | null;
  error_kind: string | null;
  log_path: string;
  new_events?: string[];
  recent_events?: string[];
}

interface ActiveJob {
  jobId: string;
  taskId: string;
  title: string;
  cwd: string;
  round: number;
  type: "run" | "resume";
  promptMarkdown: string;
  profile: PermissionProfile;
  startedAt: number;
  lastPolledCursor: number;
  handle: RunningCodexHandle;
  done: Promise<JobResponse>;
  finalResponse: JobResponse | null;
  holdsWriteLock: boolean;
}

const SENSITIVE_FILE_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|cargo\.lock)$/i,
  /(^|\/)\.github\//i,
];

function findSensitiveFiles(files: string[]): string[] {
  return files.filter((f) => {
    const norm = f.replace(/\\/g, "/");
    return SENSITIVE_FILE_PATTERNS.some((re) => re.test(norm));
  });
}

function makeJobId(): string {
  return `job_${crypto.randomBytes(6).toString("hex")}`;
}

function getGitHead(cwd: string): string | null {
  if (!isInsideGitRepo(cwd)) return null;
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

function getGitDiffSummary(cwd: string): { changedFiles: string[]; diffStat: string | null } {
  if (!isInsideGitRepo(cwd)) return { changedFiles: [], diffStat: null };
  try {
    const statusOut = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const changedFiles = statusOut
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => line.slice(3).trim())
      .slice(0, 100);

    const statOut = execFileSync("git", ["diff", "--stat"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    }).trim();

    return {
      changedFiles,
      diffStat: statOut || null,
    };
  } catch {
    return { changedFiles: [], diffStat: null };
  }
}

async function waitWithTimeout<T>(promise: Promise<T>, seconds: number): Promise<T | null> {
  if (seconds <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const race = await Promise.race([
      promise.then((val) => ({ done: true as const, val })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), seconds * 1000);
      }),
    ]);
    return race.done ? race.val : null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class JobManager {
  private readonly jobs = new Map<string, ActiveJob>();
  private readonly writeLocks = new Map<string, string>(); // normalized cwd -> jobId

  constructor(
    private readonly baseConfig: RuntimeConfig,
    private readonly store: StateStore
  ) {}

  getEffectiveConfig(): RuntimeConfig {
    return resolveEffectiveConfig(this.baseConfig, this.store.readSettings());
  }

  private acquireWriteLock(cwd: string, jobId: string): void {
    const key = normalizeForCompare(cwd);
    const existing = this.writeLocks.get(key);
    if (existing) {
      throw new Error(
        `Workspace already has an active write job (${existing}). Wait for it via codex_job_status or cancel it via codex_cancel_job.`
      );
    }
    this.writeLocks.set(key, jobId);
  }

  private releaseWriteLock(cwd: string, jobId: string): void {
    const key = normalizeForCompare(cwd);
    if (this.writeLocks.get(key) === jobId) {
      this.writeLocks.delete(key);
    }
  }

  async startNewTask(params: {
    cwd: string;
    title: string;
    specMarkdown: string;
    profile: PermissionProfile;
    addDirs: string[];
    skipGitRepoCheck: boolean;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    waitSeconds?: number;
  }): Promise<JobResponse> {
    const cfg = this.getEffectiveConfig();
    const resolved = resolveCodexCommand(cfg.codexBinHint);
    if (!resolved) {
      throw new Error(
        `Codex CLI executable not found (hint: '${cfg.codexBinHint}'). Ensure codex is on PATH or set CODEX_DELEGATE_CODEX_BIN.`
      );
    }

    const jobId = makeJobId();
    const holdsWriteLock = params.profile !== "inspect";
    if (holdsWriteLock) {
      this.acquireWriteLock(params.cwd, jobId);
    }

    let meta: TaskMeta;
    try {
      meta = this.store.createTask({
        cwd: params.cwd,
        title: params.title,
        specMarkdown: params.specMarkdown,
        profile: params.profile,
        skipGitRepoCheck: params.skipGitRepoCheck,
        gitBaseHead: getGitHead(params.cwd),
        jobId,
      });
    } catch (err) {
      if (holdsWriteLock) this.releaseWriteLock(params.cwd, jobId);
      throw err;
    }

    const lastMessageFile = this.store.lastMessagePath(params.cwd, meta.task_id, meta.round);
    const effectiveModel = params.model?.trim() || cfg.defaultModel || undefined;
    const effectiveEffort = params.reasoningEffort || (cfg.defaultReasoningEffort || undefined);
    const args = buildCodexRunArgs({
      cwd: params.cwd,
      profile: params.profile,
      addDirs: params.addDirs,
      skipGitRepoCheck: params.skipGitRepoCheck,
      lastMessageFile,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
    });

    return this.launchAndTrack({
      jobId,
      type: "run",
      meta,
      resolved,
      args,
      promptMarkdown: params.specMarkdown,
      lastMessageFile,
      holdsWriteLock,
      waitSeconds: params.waitSeconds ?? cfg.syncWaitSec,
      idleTimeoutSec: cfg.idleTimeoutSec,
      hardTimeoutSec: cfg.hardTimeoutSec,
    });
  }

  async resumeTask(params: {
    cwd: string;
    taskId?: string;
    threadId?: string;
    feedbackMarkdown: string;
    profileOverride?: PermissionProfile;
    skipGitRepoCheck?: boolean;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    waitSeconds?: number;
  }): Promise<JobResponse> {
    const cfg = this.getEffectiveConfig();
    const resolved = resolveCodexCommand(cfg.codexBinHint);
    if (!resolved) {
      throw new Error(
        `Codex CLI executable not found (hint: '${cfg.codexBinHint}'). Ensure codex is on PATH or set CODEX_DELEGATE_CODEX_BIN.`
      );
    }

    let meta: TaskMeta | null = null;
    if (params.taskId) {
      meta = this.store.readMeta(params.cwd, params.taskId);
      if (!meta) {
        throw new Error(`Task not found for cwd ${params.cwd}: ${params.taskId}`);
      }
    } else if (params.threadId) {
      meta = this.store.findTaskByThreadId(params.cwd, params.threadId);
    }

    const threadId = params.threadId ?? meta?.thread_id ?? null;
    if (!threadId) {
      throw new Error("No thread_id available to resume. Start a new task with codex_run.");
    }

    const profile = params.profileOverride ?? meta?.profile ?? "edit";
    const skipGitRepoCheck = params.skipGitRepoCheck ?? meta?.skip_git_repo_check ?? false;
    const jobId = makeJobId();
    const holdsWriteLock = profile !== "inspect";
    if (holdsWriteLock) {
      this.acquireWriteLock(params.cwd, jobId);
    }

    if (!meta) {
      meta = this.store.createTask({
        cwd: params.cwd,
        title: `resume-${threadId.slice(0, 8)}`,
        specMarkdown: params.feedbackMarkdown,
        profile,
        skipGitRepoCheck,
        gitBaseHead: getGitHead(params.cwd),
        jobId,
      });
      meta.thread_id = threadId;
      this.store.saveMeta(meta);
    } else {
      meta.round += 1;
      meta.profile = profile;
      meta.skip_git_repo_check = skipGitRepoCheck;
      meta.status = "running";
      meta.active_job_id = jobId;
      this.store.saveMeta(meta);
    }

    const lastMessageFile = this.store.lastMessagePath(params.cwd, meta.task_id, meta.round);
    const effectiveModel = params.model?.trim() || cfg.defaultModel || undefined;
    const effectiveEffort = params.reasoningEffort || (cfg.defaultReasoningEffort || undefined);
    const args = buildCodexResumeArgs({
      threadId,
      profile,
      skipGitRepoCheck,
      lastMessageFile,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
    });

    return this.launchAndTrack({
      jobId,
      type: "resume",
      meta,
      resolved,
      args,
      promptMarkdown: params.feedbackMarkdown,
      lastMessageFile,
      holdsWriteLock,
      waitSeconds: params.waitSeconds ?? cfg.syncWaitSec,
      idleTimeoutSec: cfg.idleTimeoutSec,
      hardTimeoutSec: cfg.hardTimeoutSec,
    });
  }

  private async launchAndTrack(params: {
    jobId: string;
    type: "run" | "resume";
    meta: TaskMeta;
    resolved: ReturnType<typeof resolveCodexCommand> & object;
    args: string[];
    promptMarkdown: string;
    lastMessageFile: string;
    holdsWriteLock: boolean;
    waitSeconds: number;
    idleTimeoutSec: number;
    hardTimeoutSec: number;
  }): Promise<JobResponse> {
    const logPath = this.store.logPath(params.meta.cwd, params.meta.task_id);
    const handle = startCodexProcess({
      resolved: params.resolved,
      args: params.args,
      cwd: params.meta.cwd,
      promptMarkdown: params.promptMarkdown,
      logPath,
      lastMessageFile: params.lastMessageFile,
      idleTimeoutSec: params.idleTimeoutSec,
      hardTimeoutSec: params.hardTimeoutSec,
      round: params.meta.round,
      onThreadId: (tid) => {
        params.meta.thread_id = tid;
        this.store.saveMeta(params.meta);
      },
    });

    const startedAt = Date.now();
    const done = handle.promise.then((res) => {
      let status: TaskStatus;
      if (res.cancelled) status = "cancelled";
      else if (res.timedOut) status = "timed_out";
      else if (res.exitCode === 0) status = "completed";
      else status = "failed";

      const gitSummary = getGitDiffSummary(params.meta.cwd);
      params.meta.thread_id = res.threadId ?? params.meta.thread_id;
      params.meta.status = status;
      params.meta.active_job_id = null;
      this.store.saveMeta(params.meta);

      this.store.appendRound(params.meta.cwd, params.meta.task_id, {
        round: params.meta.round,
        job_id: params.jobId,
        type: params.type,
        profile: params.meta.profile,
        thread_id: params.meta.thread_id,
        status,
        exit_code: res.exitCode,
        prompt_markdown: params.promptMarkdown,
        summary: res.summary,
        events: handle.getStructuredEvents(80),
        changed_files: gitSummary.changedFiles,
        git_diff_stat: gitSummary.diffStat,
        error_kind: res.errorKind,
        duration_sec: res.durationSec,
        ts: new Date().toISOString(),
      });

      if (params.holdsWriteLock) {
        this.releaseWriteLock(params.meta.cwd, params.jobId);
      }

      const finalResp: JobResponse = {
        status,
        task_id: params.meta.task_id,
        job_id: params.jobId,
        round: params.meta.round,
        thread_id: params.meta.thread_id,
        exit_code: res.exitCode,
        duration_sec: res.durationSec,
        summary: res.summary,
        changed_files: gitSummary.changedFiles,
        git_diff_stat: gitSummary.diffStat,
        error_kind: res.errorKind,
        log_path: logPath,
      };
      const entry = this.jobs.get(params.jobId);
      if (entry) entry.finalResponse = finalResp;
      return finalResp;
    });

    const job: ActiveJob = {
      jobId: params.jobId,
      taskId: params.meta.task_id,
      title: params.meta.title,
      cwd: params.meta.cwd,
      round: params.meta.round,
      type: params.type,
      promptMarkdown: params.promptMarkdown,
      profile: params.meta.profile,
      startedAt,
      lastPolledCursor: 0,
      handle,
      done,
      finalResponse: null,
      holdsWriteLock: params.holdsWriteLock,
    };
    this.jobs.set(params.jobId, job);

    const finished = await waitWithTimeout(done, params.waitSeconds);
    if (finished) return finished;

    const liveGit = getGitDiffSummary(params.meta.cwd);
    const eff = this.getEffectiveConfig();
    const delta = handle.getEventsSince(job.lastPolledCursor, 8);
    job.lastPolledCursor = delta.nextCursor;
    const sensitive = findSensitiveFiles(liveGit.changedFiles);
    const nextAction = eff.executionMode === "handoff" ? "handoff_to_monitor" : "poll_again";
    return {
      status: "running",
      task_id: params.meta.task_id,
      job_id: params.jobId,
      round: params.meta.round,
      thread_id: handle.getThreadId() ?? params.meta.thread_id,
      exit_code: null,
      duration_sec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
      idle_sec: handle.getIdleSec(),
      execution_mode: eff.executionMode,
      next_action: nextAction,
      poll_interval_sec: eff.pollIntervalSec,
      summary:
        nextAction === "handoff_to_monitor"
          ? "Running in background. Call codex_open_monitor and END your turn without polling (zero AGY quota burn). The user will watch in the side pane and trigger verification when ready."
          : "Running in background. Call codex_open_monitor, inspect new_events/idle_sec/sensitive_files_touched, and poll with codex_job_status.",
      changed_files_count: liveGit.changedFiles.length,
      sensitive_files_touched: sensitive,
      error_kind: null,
      log_path: logPath,
      new_events: delta.events,
    };
  }

  async getJobStatus(jobId: string, waitSeconds?: number, tailLines = 8): Promise<JobResponse> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.finalResponse) {
      return job.finalResponse;
    }

    const eff = this.getEffectiveConfig();
    const effectiveWait = waitSeconds ?? eff.pollIntervalSec;
    const finished = await waitWithTimeout(job.done, effectiveWait);
    if (finished) return finished;

    const liveGit = getGitDiffSummary(job.cwd);
    const delta = job.handle.getEventsSince(job.lastPolledCursor, tailLines);
    job.lastPolledCursor = delta.nextCursor;
    const sensitive = findSensitiveFiles(liveGit.changedFiles);
    const nextAction = eff.executionMode === "handoff" ? "handoff_to_monitor" : "poll_again";
    return {
      status: "running",
      task_id: job.taskId,
      job_id: job.jobId,
      round: job.round,
      thread_id: job.handle.getThreadId(),
      exit_code: null,
      duration_sec: Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10,
      idle_sec: job.handle.getIdleSec(),
      execution_mode: eff.executionMode,
      next_action: nextAction,
      poll_interval_sec: eff.pollIntervalSec,
      summary:
        nextAction === "handoff_to_monitor"
          ? "Still running in background. Handoff to Codex Monitor side pane and stop polling."
          : "Still running. Review new_events, idle_sec, and sensitive_files_touched before continuing.",
      changed_files_count: liveGit.changedFiles.length,
      sensitive_files_touched: sensitive,
      error_kind: null,
      log_path: this.store.logPath(job.cwd, job.taskId),
      new_events: delta.events,
    };
  }

  async cancelJob(jobId: string): Promise<JobResponse> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.finalResponse) {
      return job.finalResponse;
    }
    job.handle.cancel();
    const finished = await waitWithTimeout(job.done, 10);
    if (finished) return finished;

    if (job.holdsWriteLock) {
      this.releaseWriteLock(job.cwd, job.jobId);
    }
    return {
      status: "cancelled",
      task_id: job.taskId,
      job_id: job.jobId,
      round: job.round,
      thread_id: job.handle.getThreadId(),
      exit_code: null,
      duration_sec: Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10,
      summary: "Cancellation signal sent to process tree.",
      changed_files: [],
      git_diff_stat: null,
      error_kind: "cancelled",
      log_path: this.store.logPath(job.cwd, job.taskId),
    };
  }

  isTaskRunning(cwd: string, taskId: string): boolean {
    const norm = normalizeForCompare(cwd);
    for (const job of this.jobs.values()) {
      if (!job.finalResponse && job.taskId === taskId && normalizeForCompare(job.cwd) === norm) {
        return true;
      }
    }
    return false;
  }

  listActiveJobs(cwdFilter?: string): ActiveJobSummary[] {
    const normFilter = cwdFilter ? normalizeForCompare(cwdFilter) : null;
    const out: ActiveJobSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.finalResponse) continue;
      if (normFilter && normalizeForCompare(job.cwd) !== normFilter) continue;
      out.push({
        job_id: job.jobId,
        task_id: job.taskId,
        title: job.title,
        cwd: job.cwd,
        profile: job.profile,
        round: job.round,
        status: "running",
        thread_id: job.handle.getThreadId(),
        duration_sec: Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10,
        started_at: new Date(job.startedAt).toISOString(),
      });
    }
    out.sort((a, b) => b.started_at.localeCompare(a.started_at));
    return out;
  }

  getDashboard(cwdFilter?: string, limit = 20): {
    active_jobs: ActiveJobSummary[];
    recent_tasks: GlobalTaskIndexEntry[];
  } {
    const active = this.listActiveJobs(cwdFilter);
    const recent = cwdFilter
      ? this.store.listTasks(cwdFilter, limit).map((t) => ({ ...t, cwd: cwdFilter }))
      : this.store.listRecentTasks(limit);
    return { active_jobs: active, recent_tasks: recent };
  }

  getFocusSummary(params: {
    jobId?: string;
    cwd?: string;
    taskId?: string;
  }): FocusSummary {
    const activeCount = this.listActiveJobs(params.cwd).length;
    let job: ActiveJob | undefined;
    if (params.jobId) {
      job = this.jobs.get(params.jobId);
    }
    if (!job && params.cwd && params.taskId) {
      for (const candidate of this.jobs.values()) {
        if (
          candidate.taskId === params.taskId &&
          normalizeForCompare(candidate.cwd) === normalizeForCompare(params.cwd)
        ) {
          job = candidate;
        }
      }
    }
    if (!job && !params.taskId) {
      for (const candidate of this.jobs.values()) {
        if (!candidate.finalResponse) {
          if (!params.cwd || normalizeForCompare(candidate.cwd) === normalizeForCompare(params.cwd)) {
            job = candidate;
            break;
          }
        }
      }
    }

    if (job) {
      return {
        active_count: activeCount,
        cwd: job.cwd,
        task_id: job.taskId,
        job_id: job.jobId,
        status: job.finalResponse ? job.finalResponse.status : "running",
      };
    }

    let targetCwd = params.cwd;
    let targetTaskId = params.taskId;
    if (!targetTaskId) {
      if (params.cwd) {
        const recent = this.store.listTasks(params.cwd, 1)[0];
        if (recent) {
          targetCwd = params.cwd;
          targetTaskId = recent.task_id;
        }
      } else {
        const recent = this.store.listRecentTasks(1)[0];
        if (recent) {
          targetCwd = recent.cwd;
          targetTaskId = recent.task_id;
        }
      }
    }

    if (targetCwd && targetTaskId) {
      const meta = this.store.readMeta(targetCwd, targetTaskId);
      if (meta) {
        return {
          active_count: activeCount,
          cwd: meta.cwd,
          task_id: meta.task_id,
          job_id: meta.active_job_id,
          status: meta.status,
        };
      }
    }

    return {
      active_count: activeCount,
      cwd: params.cwd ?? null,
      task_id: params.taskId ?? null,
      job_id: params.jobId ?? null,
      status: "idle",
    };
  }

  pollForApp(params: {
    jobId?: string;
    cwd?: string;
    taskId?: string;
    logOffset?: number;
  }): AppPollSnapshot {
    let job: ActiveJob | undefined;
    if (params.jobId) {
      job = this.jobs.get(params.jobId);
    }
    if (!job && params.cwd && params.taskId) {
      for (const candidate of this.jobs.values()) {
        if (
          candidate.taskId === params.taskId &&
          normalizeForCompare(candidate.cwd) === normalizeForCompare(params.cwd)
        ) {
          job = candidate;
        }
      }
    }
    if (!job && !params.taskId) {
      for (const candidate of this.jobs.values()) {
        if (!candidate.finalResponse) {
          job = candidate;
          break;
        }
      }
    }

    if (job) {
      const logChunk = this.store.readLogChunk(job.cwd, job.taskId, params.logOffset ?? 0);
      const fin = job.finalResponse;
      const persistedRounds = this.store.readRounds(job.cwd, job.taskId);
      const elapsedSec = Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10;
      return {
        found: true,
        status: fin ? fin.status : "running",
        task_id: job.taskId,
        job_id: job.jobId,
        title: job.title,
        cwd: job.cwd,
        profile: job.profile,
        round: job.round,
        rounds_count: persistedRounds.length,
        thread_id: fin ? fin.thread_id : job.handle.getThreadId(),
        duration_sec: fin ? fin.duration_sec : elapsedSec,
        summary: fin ? fin.summary : "Running...",
        changed_files: fin ? (fin.changed_files ?? []) : [],
        git_diff_stat: fin ? (fin.git_diff_stat ?? null) : null,
        error_kind: fin ? fin.error_kind : null,
        log_path: this.store.logPath(job.cwd, job.taskId),
        active_round: fin
          ? null
          : {
              round: job.round,
              type: job.type,
              prompt_markdown: job.promptMarkdown,
              events: job.handle.getStructuredEvents(80),
              duration_sec: elapsedSec,
              status: "running",
            },
        log_chunk: logChunk.chunk,
        log_next_offset: logChunk.next_offset,
        log_total_bytes: logChunk.total_bytes,
      };
    }

    let targetCwd = params.cwd;
    let targetTaskId = params.taskId;
    if (!targetTaskId) {
      const recent = this.store.listRecentTasks(1)[0];
      if (recent) {
        targetCwd = recent.cwd;
        targetTaskId = recent.task_id;
      }
    }

    if (targetCwd && targetTaskId) {
      const meta = this.store.readMeta(targetCwd, targetTaskId);
      if (meta) {
        const rounds = this.store.readRounds(targetCwd, targetTaskId);
        const lastRound = rounds[rounds.length - 1];
        const logChunk = this.store.readLogChunk(targetCwd, targetTaskId, params.logOffset ?? 0);
        return {
          found: true,
          status: meta.status,
          task_id: meta.task_id,
          job_id: meta.active_job_id ?? lastRound?.job_id ?? null,
          title: meta.title,
          cwd: meta.cwd,
          profile: meta.profile,
          round: meta.round,
          rounds_count: rounds.length,
          thread_id: meta.thread_id,
          duration_sec: lastRound?.duration_sec ?? 0,
          summary: lastRound?.summary ?? "",
          changed_files: lastRound?.changed_files ?? [],
          git_diff_stat: lastRound?.git_diff_stat ?? null,
          error_kind: lastRound?.error_kind ?? null,
          log_path: this.store.logPath(targetCwd, targetTaskId),
          active_round: null,
          log_chunk: logChunk.chunk,
          log_next_offset: logChunk.next_offset,
          log_total_bytes: logChunk.total_bytes,
        };
      }
    }

    return {
      found: false,
      status: "idle",
      task_id: null,
      job_id: null,
      title: null,
      cwd: null,
      profile: null,
      round: null,
      rounds_count: 0,
      thread_id: null,
      duration_sec: 0,
      summary: "No Codex tasks yet.",
      changed_files: [],
      git_diff_stat: null,
      error_kind: null,
      log_path: null,
      active_round: null,
      log_chunk: "",
      log_next_offset: 0,
      log_total_bytes: 0,
    };
  }
}
