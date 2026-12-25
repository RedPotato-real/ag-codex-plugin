import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import type { ResolvedCodexCommand } from "./security.js";

export type CodexErrorKind =
  | "sandbox_denied"
  | "network_disabled"
  | "auth_required"
  | "idle_timeout"
  | "timeout"
  | "cancelled"
  | "cli_error"
  | null;

export interface CodexRunResult {
  exitCode: number | null;
  threadId: string | null;
  summary: string;
  errorKind: CodexErrorKind;
  timedOut: boolean;
  cancelled: boolean;
  durationSec: number;
}

export interface StructuredEvent {
  ts: string;
  kind: "thread" | "command" | "message" | "stderr" | "system" | "event";
  text: string;
}

export interface RunningCodexHandle {
  pid: number | undefined;
  promise: Promise<CodexRunResult>;
  cancel: () => void;
  getRecentEvents: (tailLines: number) => string[];
  getStructuredEvents: (tailLines: number) => StructuredEvent[];
  getEventsSince: (cursor: number, maxItems?: number) => { events: string[]; nextCursor: number };
  getThreadId: () => string | null;
  getIdleSec: () => number;
}

function escapeCmdArg(arg: string): string {
  if (/^[a-zA-Z0-9._:=/-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function spawnCodexProcess(
  resolved: ResolvedCodexCommand,
  args: string[],
  cwd: string
): ChildProcess {
  const fullArgs = [...resolved.prefixArgs, ...args];
  if (resolved.kind === "ps1") {
    return spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolved.executable, ...fullArgs],
      { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
  }
  if (resolved.kind === "cmd") {
    const inner = [escapeCmdArg(resolved.executable), ...fullArgs.map(escapeCmdArg)].join(" ");
    return spawn("cmd.exe", ["/d", "/s", "/c", `"${inner}"`], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(resolved.executable, fullArgs, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Ignore kill errors if process already exited.
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }
}

function extractThreadId(obj: Record<string, unknown>): string | null {
  if (typeof obj.thread_id === "string" && obj.thread_id.trim()) return obj.thread_id.trim();
  if (typeof obj.session_id === "string" && obj.session_id.trim()) return obj.session_id.trim();
  if (obj.thread && typeof obj.thread === "object") {
    const nested = obj.thread as Record<string, unknown>;
    if (typeof nested.id === "string" && nested.id.trim()) return nested.id.trim();
  }
  return null;
}

function extractTextFromEvent(obj: Record<string, unknown>): string | null {
  if (obj.item && typeof obj.item === "object") {
    const item = obj.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
    if (typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
  }
  if (obj.type === "agent_message" && typeof obj.text === "string" && obj.text.trim()) {
    return obj.text.trim();
  }
  if (typeof obj.last_agent_message === "string" && obj.last_agent_message.trim()) {
    return obj.last_agent_message.trim();
  }
  return null;
}

function classifyError(
  exitCode: number | null,
  timeoutKind: "idle" | "hard" | null,
  cancelled: boolean,
  stderrText: string,
  recentLines: string[]
): CodexErrorKind {
  if (cancelled) return "cancelled";
  if (timeoutKind === "idle") return "idle_timeout";
  if (timeoutKind === "hard") return "timeout";
  if (exitCode === 0) return null;

  const combined = `${stderrText}\n${recentLines.join("\n")}`.toLowerCase();
  if (
    combined.includes("not logged in") ||
    combined.includes("unauthorized") ||
    combined.includes("authentication") ||
    combined.includes("api key")
  ) {
    return "auth_required";
  }
  if (
    combined.includes("network") &&
    (combined.includes("disabled") ||
      combined.includes("denied") ||
      combined.includes("resolve host") ||
      combined.includes("connection refused"))
  ) {
    return "network_disabled";
  }
  if (
    combined.includes("sandbox") &&
    (combined.includes("denied") || combined.includes("not permitted") || combined.includes("blocked"))
  ) {
    return "sandbox_denied";
  }
  return "cli_error";
}

function summarizeEvent(obj: Record<string, unknown>): { kind: StructuredEvent["kind"]; text: string } | null {
  const type = typeof obj.type === "string" ? obj.type : null;
  if (!type) return null;
  if (type === "thread.started") {
    return { kind: "thread", text: `thread.started: ${extractThreadId(obj) ?? "unknown"}` };
  }
  if (obj.item && typeof obj.item === "object") {
    const item = obj.item as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "item";
    if (itemType === "command_execution" && typeof item.command === "string") {
      return { kind: "command", text: `cmd: ${item.command.slice(0, 160)}` };
    }
    if (itemType === "agent_message" && typeof item.text === "string") {
      return { kind: "message", text: item.text.replace(/\s+/g, " ").slice(0, 220) };
    }
    return { kind: "event", text: `${type}: ${itemType}` };
  }
  return { kind: "event", text: type };
}

export function startCodexProcess(params: {
  resolved: ResolvedCodexCommand;
  args: string[];
  cwd: string;
  promptMarkdown: string;
  logPath: string;
  lastMessageFile: string;
  idleTimeoutSec: number;
  hardTimeoutSec: number;
  round: number;
  onThreadId?: (threadId: string) => void;
}): RunningCodexHandle {
  const startedAt = Date.now();
  const logStream = fs.createWriteStream(params.logPath, { flags: "a", encoding: "utf8" });
  logStream.write(`\n=== ROUND ${params.round} STARTED ${new Date().toISOString()} ===\n`);

  const child = spawnCodexProcess(params.resolved, params.args, params.cwd);
  let threadId: string | null = null;
  let lastTextFallback = "";
  let stdoutBuffer = "";
  let stderrBuffer = "";
  const recentEvents: Array<StructuredEvent & { seq: number }> = [];
  let nextSeq = 0;
  let timeoutKind: "idle" | "hard" | null = null;
  let cancelled = false;
  let idleHandle: NodeJS.Timeout | null = null;
  let lastActivityAt = startedAt;

  const pushRecent = (kind: StructuredEvent["kind"], text: string) => {
    recentEvents.push({ seq: ++nextSeq, ts: new Date().toISOString(), kind, text });
    if (recentEvents.length > 120) recentEvents.shift();
  };

  const resetIdleTimer = () => {
    lastActivityAt = Date.now();
    if (idleHandle) {
      clearTimeout(idleHandle);
      idleHandle = null;
    }
    if (params.idleTimeoutSec <= 0 || timeoutKind || cancelled) return;
    idleHandle = setTimeout(() => {
      if (timeoutKind || cancelled) return;
      timeoutKind = "idle";
      pushRecent(
        "system",
        `Idle timeout reached (${params.idleTimeoutSec}s with no output), terminating process tree.`
      );
      killProcessTree(child.pid);
    }, params.idleTimeoutSec * 1000);
  };

  pushRecent("system", `Round ${params.round} started`);
  resetIdleTimer();

  const handleStdoutLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const tid = extractThreadId(parsed);
      if (tid && !threadId) {
        threadId = tid;
        params.onThreadId?.(tid);
      }
      const text = extractTextFromEvent(parsed);
      if (text) lastTextFallback = text;
      const summary = summarizeEvent(parsed);
      if (summary) pushRecent(summary.kind, summary.text);
    } catch {
      lastTextFallback = lastTextFallback || trimmed.slice(0, 500);
      pushRecent("event", trimmed.slice(0, 180));
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    if (chunk.length > 0) resetIdleTimer();
    const text = chunk.toString("utf8");
    logStream.write(text);
    stdoutBuffer += text;
    let idx = stdoutBuffer.indexOf("\n");
    while (idx !== -1) {
      handleStdoutLine(stdoutBuffer.slice(0, idx));
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      idx = stdoutBuffer.indexOf("\n");
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (chunk.length > 0) resetIdleTimer();
    const text = chunk.toString("utf8");
    logStream.write(`[stderr] ${text}`);
    stderrBuffer += text;
    if (stderrBuffer.length > 8192) {
      stderrBuffer = stderrBuffer.slice(-8192);
    }
    const line = text.trim();
    if (line) pushRecent("stderr", line.slice(0, 200));
  });

  const timeoutHandle =
    params.hardTimeoutSec > 0
      ? setTimeout(() => {
          if (timeoutKind || cancelled) return;
          timeoutKind = "hard";
          pushRecent("system", `Hard timeout reached (${params.hardTimeoutSec}s), terminating process tree.`);
          killProcessTree(child.pid);
        }, params.hardTimeoutSec * 1000)
      : null;

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (idleHandle) {
      clearTimeout(idleHandle);
      idleHandle = null;
    }
    pushRecent("system", "Cancelled by user/Antigravity.");
    killProcessTree(child.pid);
  };

  // Write UTF-8 prompt to stdin to avoid Windows shell escaping and length limits.
  if (child.stdin) {
    child.stdin.on("error", () => {
      // Process may exit early before stdin finishes draining.
    });
    child.stdin.write(params.promptMarkdown, "utf8");
    child.stdin.end();
  }

  const promise = new Promise<CodexRunResult>((resolve) => {
    const finish = (exitCode: number | null) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (idleHandle) {
        clearTimeout(idleHandle);
        idleHandle = null;
      }
      if (stdoutBuffer.trim()) handleStdoutLine(stdoutBuffer);
      const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;

      let summary = "";
      if (fs.existsSync(params.lastMessageFile)) {
        try {
          summary = fs.readFileSync(params.lastMessageFile, "utf8").trim();
        } catch {
          summary = "";
        }
      }
      if (!summary) {
        summary = lastTextFallback.trim();
      }
      if (!summary) {
        if (timeoutKind === "idle") {
          summary = `Idle timeout reached (${params.idleTimeoutSec}s with no output). Process tree terminated.`;
        } else if (timeoutKind === "hard") {
          summary = `Hard timeout reached (${params.hardTimeoutSec}s). Process tree terminated.`;
        } else {
          summary =
            exitCode === 0
              ? "Codex completed with exit code 0 (no final message captured)."
              : stderrBuffer.trim().slice(-600) || `Codex exited with code ${exitCode ?? "unknown"}.`;
        }
      }
      if (summary.length > 4000) {
        summary = `${summary.slice(0, 4000)}\n...(truncated; see raw.log)`;
      }

      const errorKind = classifyError(
        exitCode,
        timeoutKind,
        cancelled,
        stderrBuffer,
        recentEvents.map((e) => e.text)
      );
      pushRecent("system", `Round ${params.round} ended (exit=${exitCode ?? "null"}, ${durationSec}s)`);
      logStream.write(
        `\n=== ROUND ${params.round} ENDED exit=${exitCode} status=${errorKind ?? "ok"} duration=${durationSec}s ===\n`
      );
      logStream.end();

      resolve({
        exitCode,
        threadId,
        summary,
        errorKind,
        timedOut: timeoutKind !== null,
        cancelled,
        durationSec,
      });
    };

    child.once("error", (err) => {
      stderrBuffer += `\nFailed to spawn Codex: ${err.message}`;
      finish(-1);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });

  return {
    pid: child.pid,
    promise,
    cancel,
    getRecentEvents: (tailLines: number) =>
      recentEvents.slice(-Math.max(1, tailLines)).map((e) => e.text),
    getStructuredEvents: (tailLines: number) =>
      recentEvents.slice(-Math.max(1, tailLines)).map(({ ts, kind, text }) => ({ ts, kind, text })),
    getEventsSince: (cursor: number, maxItems = 8) => {
      const fresh = recentEvents.filter((e) => e.seq > cursor);
      const sliced = fresh.slice(-Math.max(1, maxItems));
      return {
        events: sliced.map((e) => `[${e.kind}] ${e.text}`),
        nextCursor: nextSeq,
      };
    },
    getThreadId: () => threadId,
    getIdleSec: () => Math.round(((Date.now() - lastActivityAt) / 1000) * 10) / 10,
  };
}
