import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  buildCodexResumeArgs,
  buildCodexRunArgs,
  isInsideGitRepo,
  normalizeForCompare,
  resolveCodexCommand,
  type PermissionProfile,
  type ReasoningEffort,
  type RuntimeConfig,
} from "./security.js";
import { startCodexProcess, type RunningCodexHandle } from "./codex-runner.js";
import { StateStore, type TaskMeta, type TaskStatus } from "./state-store.js";

export interface JobResponse {
  status: "running" | TaskStatus;
  task_id: string;
  job_id: string;
  round: number;
  thread_id: string | null;
  exit_code: number | null;
  duration_sec: number;
  summary: string;
  changed_files: string[];
  git_diff_stat: string | null;
  error_kind: string | null;
  log_path: string;
  recent_events?: string[];
}

interface ActiveJob {
  jobId: string;
  taskId: string;
  cwd: string;
  round: number;
  profile: PermissionProfile;
  startedAt: number;
  handle: RunningCodexHandle;
  done: Promise<JobResponse>;
  finalResponse: JobResponse | null;
  holdsWriteLock: boolean;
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
      .map((line) => line.trim())
      .filter(Boolean)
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
    private readonly config: RuntimeConfig,
    private readonly store: StateStore
  ) {}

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
    const resolved = resolveCodexCommand(this.config.codexBinHint);
    if (!resolved) {
      throw new Error(
        `Codex CLI executable not found (hint: '${this.config.codexBinHint}'). Ensure codex is on PATH or set CODEX_DELEGATE_CODEX_BIN.`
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
    const args = buildCodexRunArgs({
      cwd: params.cwd,
      profile: params.profile,
      addDirs: params.addDirs,
      skipGitRepoCheck: params.skipGitRepoCheck,
      lastMessageFile,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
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
      waitSeconds: params.waitSeconds ?? this.config.syncWaitSec,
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
    const resolved = resolveCodexCommand(this.config.codexBinHint);
    if (!resolved) {
      throw new Error(
        `Codex CLI executable not found (hint: '${this.config.codexBinHint}'). Ensure codex is on PATH or set CODEX_DELEGATE_CODEX_BIN.`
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
    const args = buildCodexResumeArgs({
      threadId,
      profile,
      skipGitRepoCheck,
      lastMessageFile,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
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
      waitSeconds: params.waitSeconds ?? this.config.syncWaitSec,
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
  }): Promise<JobResponse> {
    const logPath = this.store.logPath(params.meta.cwd, params.meta.task_id);
    const handle = startCodexProcess({
      resolved: params.resolved,
      args: params.args,
      cwd: params.meta.cwd,
      promptMarkdown: params.promptMarkdown,
      logPath,
      lastMessageFile: params.lastMessageFile,
      hardTimeoutSec: this.config.hardTimeoutSec,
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
        summary: res.summary,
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
      cwd: params.meta.cwd,
      round: params.meta.round,
      profile: params.meta.profile,
      startedAt,
      handle,
      done,
      finalResponse: null,
      holdsWriteLock: params.holdsWriteLock,
    };
    this.jobs.set(params.jobId, job);

    const finished = await waitWithTimeout(done, params.waitSeconds);
    if (finished) return finished;

    return {
      status: "running",
      task_id: params.meta.task_id,
      job_id: params.jobId,
      round: params.meta.round,
      thread_id: handle.getThreadId() ?? params.meta.thread_id,
      exit_code: null,
      duration_sec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
      summary: "Task is still running in the background. Poll with codex_job_status.",
      changed_files: [],
      git_diff_stat: null,
      error_kind: null,
      log_path: logPath,
      recent_events: handle.getRecentEvents(10),
    };
  }

  async getJobStatus(jobId: string, waitSeconds = 30, tailLines = 20): Promise<JobResponse> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.finalResponse) {
      return job.finalResponse;
    }

    const finished = await waitWithTimeout(job.done, waitSeconds);
    if (finished) return finished;

    return {
      status: "running",
      task_id: job.taskId,
      job_id: job.jobId,
      round: job.round,
      thread_id: job.handle.getThreadId(),
      exit_code: null,
      duration_sec: Math.round(((Date.now() - job.startedAt) / 1000) * 10) / 10,
      summary: "Task is still running.",
      changed_files: [],
      git_diff_stat: null,
      error_kind: null,
      log_path: this.store.logPath(job.cwd, job.taskId),
      recent_events: job.handle.getRecentEvents(tailLines),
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
}
