import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { renderMarkdown } from "./markdown.js";

interface StructuredEvent {
  ts: string;
  kind: string;
  text: string;
}

interface ActiveJobSummary {
  job_id: string;
  task_id: string;
  title: string;
  cwd: string;
  profile: string;
  round: number;
  status: string;
  thread_id: string | null;
  duration_sec: number;
  started_at: string;
}

interface RecentTaskEntry {
  cwd: string;
  task_id: string;
  title: string;
  status: string;
  round: number;
  thread_id: string | null;
  profile: string;
  updated_at: string;
}

interface ActiveRoundSnapshot {
  round: number;
  type: "run" | "resume";
  prompt_markdown: string;
  events: StructuredEvent[];
  duration_sec: number;
  status: "running";
}

interface PollSnapshot {
  found: boolean;
  status: string;
  task_id: string | null;
  job_id: string | null;
  title: string | null;
  cwd: string | null;
  profile: string | null;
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

interface RoundRecord {
  round: number;
  type: "run" | "resume";
  status: string;
  duration_sec: number;
  prompt_markdown?: string;
  summary: string;
  events?: StructuredEvent[];
  changed_files?: string[];
  git_diff_stat?: string | null;
  error_kind?: string | null;
  ts: string;
}

interface DiscoveredModel {
  slug: string;
  display_name: string;
  description: string;
  default_reasoning_level: string;
  supported_reasoning_levels: string[];
}

interface SettingsPayload {
  settings: {
    default_model: string;
    default_reasoning_effort: string;
    execution_mode: "" | "handoff" | "poll";
    sync_wait_sec: number | null;
    poll_interval_sec: number | null;
    idle_timeout_sec: number | null;
    hard_timeout_sec: number | null;
    max_tasks_per_project: number | null;
    allowed_roots: string[];
  };
  settings_path: string;
  model_catalog?: {
    source_path: string;
    fetched_at: string | null;
    models: DiscoveredModel[];
  };
  env_defaults: {
    default_model: string;
    default_reasoning_effort: string;
    execution_mode: "handoff" | "poll";
    sync_wait_sec: number;
    poll_interval_sec: number;
    idle_timeout_sec: number;
    hard_timeout_sec: number;
    max_tasks_per_project: number;
    allowed_roots: string[];
  };
}

const app = new App({ name: "Codex Monitor", version: "0.3.0" }, {});

const state = {
  selectedCwd: null as string | null,
  selectedTaskId: null as string | null,
  selectedJobId: null as string | null,
  currentSnapshot: null as PollSnapshot | null,
  specMarkdown: null as string | null,
  rounds: [] as RoundRecord[],
  loadedRoundsKey: null as string | null,
  rawLogText: "",
  logOffset: 0,
  logTotalBytes: 0,
  activeJobs: [] as ActiveJobSummary[],
  recentTasks: [] as RecentTaskEntry[],
  projectFilter: "",
  pollTimer: null as number | null,
  canSendMessage: false,
  connected: false,
  pendingFocus: null as { cwd?: string | null; task_id?: string | null; job_id?: string | null } | null,
  receivedHostFocus: false,
  drawerOpen: false,
  pendingClearMode: null as "failed" | "completed" | "all_finished" | null,
  pendingClearTarget: null as "drawer" | "settings" | null,
  // Preserve user expand/collapse state across live polls
  expandedPrompts: new Set<string>(),
  expandedSteps: new Map<string, boolean>(),
  expandedFiles: new Set<string>(),
};

let discoveredModels: DiscoveredModel[] = [];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  btnToggleDrawer: $<HTMLButtonElement>("btn-toggle-drawer"),
  btnCloseDrawer: $<HTMLButtonElement>("btn-close-drawer"),
  drawerRunningDot: $<HTMLSpanElement>("drawer-running-dot"),
  drawerBackdrop: $<HTMLDivElement>("drawer-backdrop"),
  historyDrawer: $<HTMLElement>("history-drawer"),
  projectFilter: $<HTMLSelectElement>("project-filter"),
  btnClearFailed: $<HTMLButtonElement>("btn-clear-failed"),
  btnClearCompleted: $<HTMLButtonElement>("btn-clear-completed"),
  drawerConfirm: $<HTMLDivElement>("drawer-confirm"),
  drawerConfirmText: $<HTMLSpanElement>("drawer-confirm-text"),
  btnConfirmCancel: $<HTMLButtonElement>("btn-confirm-cancel"),
  btnConfirmOk: $<HTMLButtonElement>("btn-confirm-ok"),
  runningSection: $<HTMLDivElement>("running-section"),
  runningCount: $<HTMLSpanElement>("running-count"),
  runningList: $<HTMLDivElement>("running-list"),
  recentCount: $<HTMLSpanElement>("recent-count"),
  recentList: $<HTMLDivElement>("recent-list"),

  statusDot: $<HTMLSpanElement>("status-dot"),
  taskTitle: $<HTMLHeadingElement>("task-title"),
  cwdText: $<HTMLSpanElement>("cwd-text"),
  metaChip: $<HTMLSpanElement>("meta-chip"),
  timerText: $<HTMLSpanElement>("timer-text"),
  btnCopyThread: $<HTMLButtonElement>("btn-copy-thread"),
  btnOpenLogs: $<HTMLButtonElement>("btn-open-logs"),
  btnRefresh: $<HTMLButtonElement>("btn-refresh"),
  btnOpenSettings: $<HTMLButtonElement>("btn-open-settings"),

  errorBanner: $<HTMLDivElement>("error-banner"),
  chatScroll: $<HTMLDivElement>("chat-scroll"),
  chatThread: $<HTMLDivElement>("chat-thread"),

  composerBar: $<HTMLElement>("composer-bar"),
  runningBar: $<HTMLDivElement>("running-bar"),
  runningLabel: $<HTMLSpanElement>("running-label"),
  btnCancel: $<HTMLButtonElement>("btn-cancel"),
  replyBar: $<HTMLDivElement>("reply-bar"),
  btnAskVerify: $<HTMLButtonElement>("btn-ask-verify"),
  btnVerifyNewChat: $<HTMLButtonElement>("btn-verify-new-chat"),
  btnCopyVerify: $<HTMLButtonElement>("btn-copy-verify"),
  btnAskRework: $<HTMLButtonElement>("btn-ask-rework"),
  composerInput: $<HTMLTextAreaElement>("composer-input"),
  btnSendFeedback: $<HTMLButtonElement>("btn-send-feedback"),
  globalActionsBar: $<HTMLDivElement>("global-actions-bar"),
  btnCopyVerifyGlobal: $<HTMLButtonElement>("btn-copy-verify-global"),

  logsOverlay: $<HTMLDivElement>("logs-overlay"),
  logSizeBadge: $<HTMLSpanElement>("log-size-badge"),
  btnCopyLogpath: $<HTMLButtonElement>("btn-copy-logpath"),
  logFilter: $<HTMLInputElement>("log-filter"),
  logAutoscroll: $<HTMLInputElement>("log-autoscroll"),
  rawLog: $<HTMLPreElement>("raw-log"),

  settingsOverlay: $<HTMLDivElement>("settings-overlay"),
  settingsForm: $<HTMLFormElement>("settings-form"),
  tipSettingsInfo: $<HTMLButtonElement>("tip-settings-info"),
  tipModel: $<HTMLButtonElement>("tip-model"),
  setModelSelect: $<HTMLSelectElement>("set-model-select"),
  setModelCustom: $<HTMLInputElement>("set-model-custom"),
  btnRefreshModels: $<HTMLButtonElement>("btn-refresh-models"),
  setEffort: $<HTMLSelectElement>("set-effort"),
  setExecMode: $<HTMLSelectElement>("set-exec-mode"),
  setSyncWait: $<HTMLInputElement>("set-sync-wait"),
  setPollInterval: $<HTMLInputElement>("set-poll-interval"),
  setIdleTimeout: $<HTMLInputElement>("set-idle-timeout"),
  setHardTimeout: $<HTMLInputElement>("set-hard-timeout"),
  setMaxTasks: $<HTMLInputElement>("set-max-tasks"),
  setAllowedRoots: $<HTMLTextAreaElement>("set-allowed-roots"),
  settingsFeedback: $<HTMLSpanElement>("settings-feedback"),
  btnResetSettings: $<HTMLButtonElement>("btn-reset-settings"),
  btnSaveSettings: $<HTMLButtonElement>("btn-save-settings"),
  btnSettingsClearFailed: $<HTMLButtonElement>("btn-settings-clear-failed"),
  btnSettingsClearAll: $<HTMLButtonElement>("btn-settings-clear-all"),
  settingsConfirm: $<HTMLDivElement>("settings-confirm"),
  settingsConfirmText: $<HTMLSpanElement>("settings-confirm-text"),
  btnSconfirmCancel: $<HTMLButtonElement>("btn-sconfirm-cancel"),
  btnSconfirmOk: $<HTMLButtonElement>("btn-sconfirm-ok"),
  uiTooltip: $<HTMLDivElement>("ui-tooltip"),
};

function parseToolResult<T>(res: unknown): T | null {
  if (!res || typeof res !== "object") return null;
  const r = res as { structuredContent?: T; content?: Array<{ type: string; text?: string }> };
  if (r.structuredContent) return r.structuredContent;
  const text = r.content?.find((c) => c.type === "text" && c.text)?.text;
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toTimeString().slice(0, 8);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function projectShortName(cwd: string): string {
  const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

function toFileUri(cwd: string, relPath: string): string {
  const cleanRel = relPath.replace(/^"+|"+$/g, "").replace(/\\/g, "/");
  const cleanCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = /^[a-zA-Z]:\//.test(cleanRel) || cleanRel.startsWith("/")
    ? cleanRel
    : `${cleanCwd}/${cleanRel}`;
  const prefixed = full.startsWith("/") ? full : `/${full}`;
  return `file://${encodeURI(prefixed)}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard may be restricted in sandboxed iframes; try execCommand fallback.
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function flashButtonLabel(btn: HTMLButtonElement, tempText: string, durationMs = 1800): void {
  const prev = btn.dataset.origLabel ?? btn.textContent ?? "";
  btn.dataset.origLabel = prev;
  btn.textContent = tempText;
  const existingTimer = Number(btn.dataset.flashTimer || "0");
  if (existingTimer) window.clearTimeout(existingTimer);
  const timer = window.setTimeout(() => {
    btn.textContent = btn.dataset.origLabel ?? prev;
    delete btn.dataset.flashTimer;
    delete btn.dataset.origLabel;
  }, durationMs);
  btn.dataset.flashTimer = String(timer);
}

function buildFreshVerifyPrompt(snap: PollSnapshot): string {
  return `请先调用 codex_get_task(cwd: "${snap.cwd}", task_id: "${snap.task_id}") 恢复任务 Spec 与执行记录，再按规范执行独立验收：检查 git diff --stat 与敏感文件改动，运行 Spec 中的测试/构建命令，并汇总验收结果。`;
}

/* ---------- Drawer & Overlay Controls ---------- */
function isWideLayout(): boolean {
  return window.innerWidth >= 860;
}

function syncDrawerVisual(): void {
  if (isWideLayout()) {
    els.historyDrawer.classList.remove("open");
    els.historyDrawer.classList.toggle("collapsed", !state.drawerOpen);
    els.drawerBackdrop.classList.add("hidden");
  } else {
    els.historyDrawer.classList.remove("collapsed");
    els.historyDrawer.classList.toggle("open", state.drawerOpen);
    els.drawerBackdrop.classList.toggle("hidden", !state.drawerOpen);
  }
  els.btnToggleDrawer.classList.toggle("active", state.drawerOpen);
}

function setDrawerOpen(open: boolean): void {
  state.drawerOpen = open;
  syncDrawerVisual();
}

function openOverlay(which: "logs" | "settings"): void {
  if (which === "logs") {
    els.logsOverlay.classList.remove("hidden");
    renderRawLog();
  } else {
    els.settingsOverlay.classList.remove("hidden");
    void loadSettings();
  }
}

function closeOverlays(): void {
  hideTooltip();
  els.logsOverlay.classList.add("hidden");
  els.settingsOverlay.classList.add("hidden");
  hideInlineConfirm();
}

/* ---------- Floating Hover Tooltip ---------- */
function showTooltipFor(target: HTMLElement): void {
  const text = target.getAttribute("data-tooltip")?.trim();
  if (!text) return;
  const tip = els.uiTooltip;
  tip.textContent = text;
  tip.classList.remove("hidden");
  tip.style.left = "0px";
  tip.style.top = "0px";

  const rect = target.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const margin = 10;
  const gap = 8;

  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));

  let top = rect.bottom + gap;
  if (top + tipRect.height > window.innerHeight - margin && rect.top - gap - tipRect.height >= margin) {
    top = rect.top - gap - tipRect.height;
  } else {
    top = Math.min(top, window.innerHeight - tipRect.height - margin);
  }

  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(Math.max(margin, top))}px`;
}

function hideTooltip(): void {
  els.uiTooltip.classList.add("hidden");
}

function wireTooltips(): void {
  const findTipTarget = (evTarget: EventTarget | null): HTMLElement | null => {
    if (!(evTarget instanceof Element)) return null;
    return evTarget.closest<HTMLElement>("[data-tooltip]");
  };

  document.addEventListener("pointerover", (ev) => {
    const target = findTipTarget(ev.target);
    if (target) showTooltipFor(target);
  });
  document.addEventListener("pointerout", (ev) => {
    const target = findTipTarget(ev.target);
    if (!target) return;
    const next = findTipTarget(ev.relatedTarget);
    if (next !== target) hideTooltip();
  });
  document.addEventListener("focusin", (ev) => {
    const target = findTipTarget(ev.target);
    if (target) showTooltipFor(target);
  });
  document.addEventListener("focusout", (ev) => {
    if (findTipTarget(ev.target)) hideTooltip();
  });
  window.addEventListener("scroll", hideTooltip, true);
  window.addEventListener("resize", hideTooltip);
}

/* ---------- Inline Cleanup Confirmation ---------- */
function showInlineConfirm(target: "drawer" | "settings", mode: "failed" | "completed" | "all_finished", text: string): void {
  state.pendingClearMode = mode;
  state.pendingClearTarget = target;
  if (target === "drawer") {
    els.drawerConfirmText.textContent = text;
    els.drawerConfirm.classList.remove("hidden");
  } else {
    els.settingsConfirmText.textContent = text;
    els.settingsConfirm.classList.remove("hidden");
  }
}

function hideInlineConfirm(): void {
  state.pendingClearMode = null;
  state.pendingClearTarget = null;
  els.drawerConfirm.classList.add("hidden");
  els.settingsConfirm.classList.add("hidden");
}

async function executeConfirmedClear(): Promise<void> {
  const mode = state.pendingClearMode;
  const target = state.pendingClearTarget;
  if (!mode) return;
  hideInlineConfirm();
  const cwdArg = target === "drawer" && state.projectFilter ? state.projectFilter : undefined;
  try {
    const res = await app.callServerTool({
      name: "app_clear_tasks",
      arguments: { mode, cwd: cwdArg },
    });
    const data = parseToolResult<{
      deleted_count?: number;
      active_jobs?: ActiveJobSummary[];
      recent_tasks?: RecentTaskEntry[];
    }>(res);
    if (data?.active_jobs) state.activeJobs = data.active_jobs;
    if (data?.recent_tasks) state.recentTasks = data.recent_tasks;
    if (target === "settings") {
      setSettingsFeedback(`已清理 ${data?.deleted_count ?? 0} 个任务。`, "ok");
    }
    // If the currently viewed task was deleted, switch to the newest remaining task.
    const stillExists =
      state.selectedTaskId &&
      (state.activeJobs.some((j) => j.task_id === state.selectedTaskId) ||
        state.recentTasks.some((t) => t.task_id === state.selectedTaskId));
    if (!stillExists) {
      state.selectedCwd = null;
      state.selectedTaskId = null;
      state.selectedJobId = null;
      state.rounds = [];
      state.specMarkdown = null;
      state.loadedRoundsKey = null;
      state.rawLogText = "";
      state.logOffset = 0;
      await pollCurrent();
    } else {
      renderSidebar();
    }
  } catch {
    if (target === "settings") setSettingsFeedback("清理失败。", "err");
  }
}

/* ---------- Sidebar Rendering ---------- */
function renderProjectFilterOptions(): void {
  const projects = new Map<string, string>();
  for (const j of state.activeJobs) projects.set(j.cwd, projectShortName(j.cwd));
  for (const t of state.recentTasks) projects.set(t.cwd, projectShortName(t.cwd));

  const prev = state.projectFilter;
  els.projectFilter.innerHTML = `<option value="">全部项目 (${projects.size})</option>`;
  for (const [cwd, shortName] of projects.entries()) {
    const opt = document.createElement("option");
    opt.value = cwd;
    opt.textContent = shortName;
    opt.title = cwd;
    els.projectFilter.appendChild(opt);
  }
  if (prev && projects.has(prev)) {
    els.projectFilter.value = prev;
  } else {
    state.projectFilter = "";
    els.projectFilter.value = "";
  }
}

function renderSidebar(): void {
  renderProjectFilterOptions();
  const filter = state.projectFilter;
  const visibleRunning = filter
    ? state.activeJobs.filter((j) => j.cwd === filter)
    : state.activeJobs;
  const visibleRecent = filter
    ? state.recentTasks.filter((t) => t.cwd === filter)
    : state.recentTasks;

  els.drawerRunningDot.classList.toggle("hidden", state.activeJobs.length === 0);
  els.runningSection.classList.toggle("hidden", visibleRunning.length === 0);
  els.runningCount.textContent = String(visibleRunning.length);
  els.runningList.innerHTML = "";

  for (const job of visibleRunning) {
    const row = document.createElement("div");
    row.className = "task-item" + (job.task_id === state.selectedTaskId ? " selected" : "");
    row.innerHTML = `
      <span class="status-dot running" style="margin-top:4px;"></span>
      <div class="task-item-main">
        <div class="task-item-title"></div>
        <div class="task-item-meta mono"></div>
      </div>
    `;
    row.querySelector(".task-item-title")!.textContent = job.title;
    row.querySelector(".task-item-meta")!.textContent = `${projectShortName(job.cwd)} · ${job.duration_sec}s · R${job.round}`;
    row.onclick = () => {
      void selectTask(job.cwd, job.task_id, job.job_id);
      if (!isWideLayout()) setDrawerOpen(false);
    };
    els.runningList.appendChild(row);
  }

  els.recentCount.textContent = String(visibleRecent.length);
  els.recentList.innerHTML = "";
  if (visibleRecent.length === 0) {
    els.recentList.innerHTML = `<div class="field-hint" style="padding:8px 4px;">暂无历史任务</div>`;
    return;
  }

  for (const task of visibleRecent) {
    const isRunning =
      task.status === "running" || state.activeJobs.some((j) => j.task_id === task.task_id);
    const row = document.createElement("div");
    row.className = "task-item" + (task.task_id === state.selectedTaskId ? " selected" : "");
    row.innerHTML = `
      <span class="status-dot ${isRunning ? "running" : task.status}" style="margin-top:4px;"></span>
      <div class="task-item-main">
        <div class="task-item-title"></div>
        <div class="task-item-meta mono"></div>
      </div>
      ${isRunning ? "" : `<button class="task-del-btn" title="删除此任务">✕</button>`}
    `;
    row.querySelector(".task-item-title")!.textContent = task.title;
    row.querySelector(".task-item-meta")!.textContent = `${projectShortName(task.cwd)} · R${task.round} · ${task.status}`;
    row.onclick = () => {
      void selectTask(task.cwd, task.task_id, null);
      if (!isWideLayout()) setDrawerOpen(false);
    };
    const delBtn = row.querySelector<HTMLButtonElement>(".task-del-btn");
    if (delBtn) {
      delBtn.onclick = async (ev) => {
        ev.stopPropagation();
        await deleteSingleTask(task.cwd, task.task_id);
      };
    }
    els.recentList.appendChild(row);
  }
}

async function deleteSingleTask(cwd: string, taskId: string): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_delete_task",
      arguments: { cwd, task_id: taskId },
    });
    const data = parseToolResult<{
      active_jobs?: ActiveJobSummary[];
      recent_tasks?: RecentTaskEntry[];
    }>(res);
    if (data?.active_jobs) state.activeJobs = data.active_jobs;
    if (data?.recent_tasks) state.recentTasks = data.recent_tasks;
    if (state.selectedTaskId === taskId) {
      state.selectedCwd = null;
      state.selectedTaskId = null;
      state.selectedJobId = null;
      state.rounds = [];
      state.specMarkdown = null;
      state.loadedRoundsKey = null;
      state.rawLogText = "";
      state.logOffset = 0;
      await pollCurrent();
    } else {
      renderSidebar();
    }
  } catch {
    // Ignore transient errors.
  }
}

/* ---------- Chat Thread Rendering ---------- */
function createPromptBlock(round: number, type: "run" | "resume", promptText: string, taskId: string): HTMLElement {
  const key = `${taskId}::prompt::${round}`;
  const block = document.createElement("div");
  block.className = "msg-block";

  const isLong = promptText.length > 320 || promptText.split("\n").length > 5;
  const isExpanded = !isLong || state.expandedPrompts.has(key);
  const label = type === "run" ? "规划与要点 (Spec)" : "返工 / 增量反馈";

  block.innerHTML = `
    <div class="msg-header">
      <span class="msg-sender"><span class="avatar avatar-ag">AG</span>Antigravity</span>
      <span class="msg-meta">${label}</span>
    </div>
    <div class="ag-bubble">
      <div class="ag-bubble-body md-content ${isExpanded ? "" : "collapsed"}"></div>
      ${isLong ? `<button class="expand-toggle">${isExpanded ? "收起内容" : "展开完整内容"}</button>` : ""}
    </div>
  `;

  block.querySelector(".ag-bubble-body")!.innerHTML = renderMarkdown(promptText);
  const toggleBtn = block.querySelector<HTMLButtonElement>(".expand-toggle");
  if (toggleBtn) {
    toggleBtn.onclick = () => {
      if (state.expandedPrompts.has(key)) {
        state.expandedPrompts.delete(key);
      } else {
        state.expandedPrompts.add(key);
      }
      renderThread();
    };
  }
  return block;
}

function createStepsAccordion(
  key: string,
  events: StructuredEvent[],
  isRunning: boolean,
  durationSec: number
): HTMLElement {
  const defaultOpen = isRunning;
  const isOpen = state.expandedSteps.has(key) ? Boolean(state.expandedSteps.get(key)) : defaultOpen;

  const acc = document.createElement("div");
  acc.className = "accordion" + (isOpen ? " open" : "");

  const cmdCount = events.filter((e) => e.kind === "command").length;
  const titleText = isRunning
    ? `正在执行 · ${events.length} 个事件${cmdCount > 0 ? ` (${cmdCount} 条命令)` : ""} · ${durationSec.toFixed(1)}s`
    : `已执行 ${events.length} 个步骤${cmdCount > 0 ? `（含 ${cmdCount} 条命令）` : ""} · 耗时 ${durationSec.toFixed(1)}s`;

  acc.innerHTML = `
    <button class="accordion-trigger">
      <span class="accordion-left">
        <span class="chevron">▸</span>
        ${isRunning ? `<span class="status-dot running"></span>` : ""}
        <span></span>
      </span>
    </button>
    <div class="accordion-panel"></div>
  `;
  acc.querySelector(".accordion-left span:last-child")!.textContent = titleText;

  const panel = acc.querySelector(".accordion-panel")!;
  if (events.length === 0) {
    panel.innerHTML = `<div class="field-hint">等待 Codex 输出事件...</div>`;
  } else {
    for (const ev of events) {
      const row = document.createElement("div");
      row.className = "step-row";
      row.innerHTML = `
        <span class="step-time"></span>
        <span class="step-kind ${ev.kind}"></span>
        <span class="step-text"></span>
      `;
      row.querySelector(".step-time")!.textContent = formatTime(ev.ts);
      row.querySelector(".step-kind")!.textContent = ev.kind;
      row.querySelector(".step-text")!.textContent = ev.text;
      panel.appendChild(row);
    }
  }

  acc.querySelector<HTMLButtonElement>(".accordion-trigger")!.onclick = () => {
    const next = !acc.classList.contains("open");
    state.expandedSteps.set(key, next);
    acc.classList.toggle("open", next);
  };

  return acc;
}

function createFilesAccordion(
  key: string,
  cwd: string,
  files: string[],
  diffStat: string | null
): HTMLElement {
  const isOpen = state.expandedFiles.has(key);
  const acc = document.createElement("div");
  acc.className = "accordion" + (isOpen ? " open" : "");

  acc.innerHTML = `
    <button class="accordion-trigger">
      <span class="accordion-left">
        <span class="chevron">▸</span>
        <span>改动了 ${files.length} 个文件（点击展开 / 跳转源码）</span>
      </span>
    </button>
    <div class="accordion-panel"></div>
  `;

  const panel = acc.querySelector(".accordion-panel")!;
  if (diffStat) {
    const pre = document.createElement("pre");
    pre.className = "diff-stat-pre";
    pre.textContent = diffStat;
    panel.appendChild(pre);
  }
  for (const f of files) {
    const btn = document.createElement("button");
    btn.className = "file-link-btn";
    btn.textContent = f;
    btn.title = "在 Antigravity 侧边栏打开文件";
    btn.onclick = () => void openWorkspaceFile(cwd, f);
    panel.appendChild(btn);
  }

  acc.querySelector<HTMLButtonElement>(".accordion-trigger")!.onclick = () => {
    const next = !acc.classList.contains("open");
    if (next) state.expandedFiles.add(key);
    else state.expandedFiles.delete(key);
    acc.classList.toggle("open", next);
  };

  return acc;
}

function renderThread(): void {
  const snap = state.currentSnapshot;
  const thread = els.chatThread;

  if (!snap || !snap.found || !snap.task_id) {
    thread.innerHTML = `
      <div class="empty-hero">
        <div class="empty-title">Codex Monitor</div>
        <div class="empty-desc">等待 Antigravity 派发任务，或点击左上角 ☰ 查看历史对话。</div>
      </div>
    `;
    return;
  }

  // Remember whether user was near the bottom to auto-stick during live streaming
  const wasNearBottom =
    els.chatScroll.scrollHeight - els.chatScroll.scrollTop - els.chatScroll.clientHeight < 64;

  thread.innerHTML = "";
  const taskId = snap.task_id;
  const cwd = snap.cwd || "";
  const renderedRounds = new Set<number>();

  // 1. Render persisted completed rounds
  for (const r of state.rounds) {
    renderedRounds.add(r.round);
    if (state.rounds.length > 1 || snap.active_round) {
      const divider = document.createElement("div");
      divider.className = "round-divider";
      divider.textContent = `Round ${r.round} · ${formatTime(r.ts)}`;
      thread.appendChild(divider);
    }

    const promptText = r.prompt_markdown || (r.round === 1 ? state.specMarkdown : null);
    if (promptText) {
      thread.appendChild(createPromptBlock(r.round, r.type, promptText, taskId));
    }

    const codexBlock = document.createElement("div");
    codexBlock.className = "msg-block";
    codexBlock.innerHTML = `
      <div class="msg-header">
        <span class="msg-sender"><span class="avatar avatar-codex">CX</span>Codex</span>
        <span class="msg-meta mono">
          <span class="status-dot ${r.status}"></span>
          <span>${r.status} · ${r.duration_sec.toFixed(1)}s</span>
        </span>
      </div>
      <div class="codex-body"></div>
    `;
    const body = codexBlock.querySelector(".codex-body")!;

    if (r.events && r.events.length > 0) {
      body.appendChild(createStepsAccordion(`${taskId}::steps::${r.round}`, r.events, false, r.duration_sec));
    }

    const mdDiv = document.createElement("div");
    mdDiv.className = "md-content";
    mdDiv.innerHTML = renderMarkdown(r.summary || "(无文字摘要)");
    body.appendChild(mdDiv);

    const files = r.changed_files ?? [];
    if (files.length > 0 && cwd) {
      body.appendChild(createFilesAccordion(`${taskId}::files::${r.round}`, cwd, files, r.git_diff_stat ?? null));
    }

    thread.appendChild(codexBlock);
  }

  // 2. Render active running round (if any)
  if (snap.active_round && !renderedRounds.has(snap.active_round.round)) {
    const ar = snap.active_round;
    if (state.rounds.length > 0) {
      const divider = document.createElement("div");
      divider.className = "round-divider";
      divider.textContent = `Round ${ar.round} · 运行中`;
      thread.appendChild(divider);
    }

    if (ar.prompt_markdown) {
      thread.appendChild(createPromptBlock(ar.round, ar.type, ar.prompt_markdown, taskId));
    }

    const codexBlock = document.createElement("div");
    codexBlock.className = "msg-block";
    codexBlock.innerHTML = `
      <div class="msg-header">
        <span class="msg-sender"><span class="avatar avatar-codex">CX</span>Codex</span>
        <span class="msg-meta mono">
          <span class="status-dot running"></span>
          <span>running · ${ar.duration_sec.toFixed(1)}s</span>
        </span>
      </div>
      <div class="codex-body"></div>
    `;
    const body = codexBlock.querySelector(".codex-body")!;
    body.appendChild(createStepsAccordion(`${taskId}::steps::${ar.round}`, ar.events, true, ar.duration_sec));
    thread.appendChild(codexBlock);
  } else if (state.rounds.length === 0) {
    // Fallback for interrupted task that never wrote a round record
    if (state.specMarkdown) {
      thread.appendChild(createPromptBlock(1, "run", state.specMarkdown, taskId));
    }
    const codexBlock = document.createElement("div");
    codexBlock.className = "msg-block";
    codexBlock.innerHTML = `
      <div class="msg-header">
        <span class="msg-sender"><span class="avatar avatar-codex">CX</span>Codex</span>
        <span class="msg-meta mono"><span class="status-dot ${snap.status}"></span><span>${snap.status}</span></span>
      </div>
      <div class="codex-body">
        <div class="md-content">${renderMarkdown(snap.summary || "该任务在完成前已中断，可点击右上角查看原始日志。")}</div>
      </div>
    `;
    thread.appendChild(codexBlock);
  }

  if (wasNearBottom && snap.status === "running") {
    els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
  }
}

function renderRawLog(): void {
  els.logSizeBadge.textContent = formatBytes(state.logTotalBytes);
  const filter = els.logFilter.value.trim().toLowerCase();
  const display = filter
    ? state.rawLogText
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().includes(filter))
        .join("\n")
    : state.rawLogText;
  els.rawLog.textContent = display || "(暂无日志内容)";
  if (els.logAutoscroll.checked) {
    els.rawLog.scrollTop = els.rawLog.scrollHeight;
  }
}

function renderSnapshot(snap: PollSnapshot): void {
  state.currentSnapshot = snap;
  if (snap.cwd) state.selectedCwd = snap.cwd;
  if (snap.task_id) state.selectedTaskId = snap.task_id;
  if (snap.job_id) state.selectedJobId = snap.job_id;

  const status = snap.status || "idle";
  els.statusDot.className = `status-dot ${status}`;
  els.taskTitle.textContent = snap.title || "Codex Monitor";
  els.cwdText.textContent = snap.cwd ? snap.cwd : "暂无选中任务";
  els.cwdText.title = snap.cwd ? `${snap.cwd} (${snap.task_id ?? ""})` : "";

  if (snap.profile && snap.round) {
    els.metaChip.textContent = `${snap.profile} · R${snap.round}`;
    els.metaChip.classList.remove("hidden");
  } else {
    els.metaChip.classList.add("hidden");
  }

  if (snap.found) {
    els.timerText.textContent = `${snap.duration_sec.toFixed(1)}s`;
    els.timerText.classList.remove("hidden");
  } else {
    els.timerText.classList.add("hidden");
  }

  els.btnCopyThread.classList.toggle("hidden", !snap.thread_id);
  els.btnCopyLogpath.classList.toggle("hidden", !snap.log_path);

  if (snap.error_kind) {
    let detail = "";
    if (snap.error_kind === "idle_timeout") {
      detail = "（连续无输出静默超时，已终止进程树，可能卡在阻塞/常驻命令）";
    } else if (snap.status === "timed_out") {
      detail = "（已达单轮硬超时上限并清理进程树）";
    }
    els.errorBanner.textContent = `执行异常：${snap.error_kind}${detail}`;
    els.errorBanner.classList.remove("hidden");
  } else {
    els.errorBanner.classList.add("hidden");
  }

  if (snap.log_chunk) {
    state.rawLogText += snap.log_chunk;
    if (state.rawLogText.length > 220000) {
      state.rawLogText = state.rawLogText.slice(-220000);
    }
  }
  state.logOffset = snap.log_next_offset;
  state.logTotalBytes = snap.log_total_bytes;
  if (!els.logsOverlay.classList.contains("hidden")) {
    renderRawLog();
  }

  // Bottom composer state
  const isRunning = status === "running" && Boolean(snap.job_id);
  const canReply = !isRunning && snap.found && state.canSendMessage;
  const showGlobalActions = !isRunning && snap.found && !state.canSendMessage;
  els.composerBar.classList.toggle("hidden", !isRunning && !canReply && !showGlobalActions);
  els.runningBar.classList.toggle("hidden", !isRunning);
  els.replyBar.classList.toggle("hidden", !canReply);
  els.globalActionsBar.classList.toggle("hidden", !showGlobalActions);
  if (isRunning) {
    els.runningLabel.textContent = `Codex 正在执行 Round ${snap.round ?? 1}（已耗时 ${snap.duration_sec.toFixed(1)}s）...`;
  }
  if (canReply) {
    // When Codex ran >= 5 min, KV prefix cache in the original conversation has likely expired;
    // visually recommend verifying in a fresh session to avoid full uncached prefill.
    const recommendFresh = snap.duration_sec >= 300;
    els.btnAskVerify.classList.toggle("primary", !recommendFresh);
    els.btnVerifyNewChat.classList.toggle("primary", recommendFresh);
    if (!els.btnVerifyNewChat.dataset.flashTimer) {
      els.btnVerifyNewChat.textContent = recommendFresh ? "↗ 新会话验收（省缓存推荐）" : "↗ 新会话验收";
    }
  }

  renderThread();
  renderSidebar();
  schedulePolling(status === "running" || state.activeJobs.length > 0);
}

/* ---------- Server Calls ---------- */
async function openWorkspaceFile(cwd: string, relPath: string): Promise<void> {
  const uri = toFileUri(cwd, relPath);
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      await copyText(`${cwd}\\${relPath}`);
    }
  } catch {
    await copyText(`${cwd}\\${relPath}`);
  }
}

async function ensureTaskDetailLoaded(cwd: string, taskId: string, expectedRounds: number): Promise<void> {
  const key = `${cwd}::${taskId}::${expectedRounds}`;
  if (state.loadedRoundsKey === key) return;
  state.loadedRoundsKey = key;
  try {
    const res = await app.callServerTool({
      name: "app_get_task_detail",
      arguments: { cwd, task_id: taskId },
    });
    const data = parseToolResult<{
      spec_markdown?: string | null;
      rounds?: RoundRecord[];
    }>(res);
    if (!data) return;
    if (state.selectedTaskId !== taskId) return;
    state.specMarkdown = data.spec_markdown ?? null;
    state.rounds = data.rounds ?? [];
    renderThread();
  } catch {
    // Allow retry on next poll
    state.loadedRoundsKey = null;
  }
}

async function refreshDashboard(): Promise<void> {
  try {
    const res = await app.callServerTool({ name: "app_get_dashboard", arguments: { limit: 50 } });
    const data = parseToolResult<{
      active_jobs: ActiveJobSummary[];
      recent_tasks: RecentTaskEntry[];
    }>(res);
    if (!data) return;
    state.activeJobs = data.active_jobs ?? [];
    state.recentTasks = data.recent_tasks ?? [];
    renderSidebar();
  } catch {
    // Ignore transient errors.
  }
}

async function pollCurrent(): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_poll_job",
      arguments: {
        job_id: state.selectedJobId ?? undefined,
        cwd: state.selectedCwd ?? undefined,
        task_id: state.selectedTaskId ?? undefined,
        log_offset: state.logOffset,
      },
    });
    const snap = parseToolResult<PollSnapshot>(res);
    if (!snap) return;
    renderSnapshot(snap);
    if (snap.cwd && snap.task_id) {
      await ensureTaskDetailLoaded(snap.cwd, snap.task_id, snap.rounds_count);
    }
  } catch {
    // Ignore transient errors.
  }
}

async function selectTask(cwd: string, taskId: string, jobId: string | null): Promise<void> {
  state.selectedCwd = cwd;
  state.selectedTaskId = taskId;
  state.selectedJobId = jobId;
  state.rounds = [];
  state.specMarkdown = null;
  state.loadedRoundsKey = null;
  state.rawLogText = "";
  state.logOffset = 0;
  state.logTotalBytes = 0;
  await pollCurrent();
}

function schedulePolling(shouldPoll: boolean): void {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (!shouldPoll) return;
  state.pollTimer = window.setTimeout(async () => {
    await refreshDashboard();
    await pollCurrent();
  }, 1500);
}

/* ---------- Settings Logic ---------- */
function getSelectedModelValue(): string {
  return els.setModelSelect.value === "__custom__"
    ? els.setModelCustom.value.trim()
    : els.setModelSelect.value;
}

function populateEffortOptions(modelSlug: string, currentEffort: string): void {
  const matched = discoveredModels.find((m) => m.slug === modelSlug);
  let efforts: string[] = [];
  if (matched && matched.supported_reasoning_levels.length > 0) {
    efforts = matched.supported_reasoning_levels;
  } else {
    const union = new Set<string>();
    for (const m of discoveredModels) {
      for (const lv of m.supported_reasoning_levels) union.add(lv);
    }
    efforts = union.size > 0 ? Array.from(union) : ["low", "medium", "high"];
  }
  if (currentEffort && !efforts.includes(currentEffort)) {
    efforts = [...efforts, currentEffort];
  }

  els.setEffort.innerHTML = "";
  const inheritOpt = document.createElement("option");
  inheritOpt.value = "";
  inheritOpt.textContent = matched?.default_reasoning_level
    ? `默认（${matched.default_reasoning_level}）`
    : "默认";
  els.setEffort.appendChild(inheritOpt);

  for (const effort of efforts) {
    const opt = document.createElement("option");
    opt.value = effort;
    opt.textContent = effort;
    els.setEffort.appendChild(opt);
  }
  els.setEffort.value = currentEffort || "";
}

function populateSettingsForm(data: SettingsPayload): void {
  els.tipSettingsInfo.setAttribute(
    "data-tooltip",
    `保存后立即生效，无需重启。\n配置文件：${data.settings_path}\n生效优先级：单次对话指定 > 插件设置 > 环境变量 > Codex 本地配置 (config.toml)。`
  );
  discoveredModels = data.model_catalog?.models ?? [];

  els.setModelSelect.innerHTML = "";
  const inheritOpt = document.createElement("option");
  inheritOpt.value = "";
  inheritOpt.textContent = data.env_defaults.default_model
    ? `跟随默认配置（${data.env_defaults.default_model}）`
    : "跟随默认配置";
  els.setModelSelect.appendChild(inheritOpt);

  for (const m of discoveredModels) {
    const opt = document.createElement("option");
    opt.value = m.slug;
    opt.textContent = m.display_name !== m.slug ? `${m.display_name} (${m.slug})` : m.slug;
    if (m.description) opt.title = m.description;
    els.setModelSelect.appendChild(opt);
  }

  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "自定义模型...";
  els.setModelSelect.appendChild(customOpt);

  const savedModel = data.settings.default_model || "";
  if (!savedModel) {
    els.setModelSelect.value = "";
    els.setModelCustom.classList.add("hidden");
    els.setModelCustom.value = "";
  } else if (discoveredModels.some((m) => m.slug === savedModel)) {
    els.setModelSelect.value = savedModel;
    els.setModelCustom.classList.add("hidden");
    els.setModelCustom.value = "";
  } else {
    els.setModelSelect.value = "__custom__";
    els.setModelCustom.classList.remove("hidden");
    els.setModelCustom.value = savedModel;
  }

  if (discoveredModels.length > 0) {
    const ts = data.model_catalog?.fetched_at ? `（更新于 ${formatTime(data.model_catalog.fetched_at)}）` : "";
    els.tipModel.setAttribute(
      "data-tooltip",
      `指定 Codex 执行任务时默认使用的模型；选择“跟随默认配置”将沿用环境变量或本地 config.toml。\n已从本地 Codex 缓存读取 ${discoveredModels.length} 个可用模型${ts}。`
    );
  } else {
    els.tipModel.setAttribute(
      "data-tooltip",
      "指定 Codex 执行任务时默认使用的模型；选择“跟随默认配置”将沿用环境变量或本地 config.toml。\n未检测到本地模型缓存，可选择“自定义模型...”手动输入模型标识。"
    );
  }

  populateEffortOptions(savedModel, data.settings.default_reasoning_effort || "");

  const inheritExecOpt = els.setExecMode.querySelector<HTMLOptionElement>('option[value=""]');
  if (inheritExecOpt) {
    inheritExecOpt.textContent =
      data.env_defaults.execution_mode === "poll"
        ? "默认（自动轮询监控）"
        : "默认（手动触发验收）";
  }
  els.setExecMode.value = data.settings.execution_mode || "";

  els.setSyncWait.value = data.settings.sync_wait_sec !== null ? String(data.settings.sync_wait_sec) : "";
  els.setSyncWait.placeholder = String(data.env_defaults.sync_wait_sec);
  els.setPollInterval.value = data.settings.poll_interval_sec !== null ? String(data.settings.poll_interval_sec) : "";
  els.setPollInterval.placeholder = String(data.env_defaults.poll_interval_sec);
  els.setIdleTimeout.value = data.settings.idle_timeout_sec !== null ? String(data.settings.idle_timeout_sec) : "";
  els.setIdleTimeout.placeholder = String(data.env_defaults.idle_timeout_sec);
  els.setHardTimeout.value = data.settings.hard_timeout_sec !== null ? String(data.settings.hard_timeout_sec) : "";
  els.setHardTimeout.placeholder = String(data.env_defaults.hard_timeout_sec);
  els.setMaxTasks.value = data.settings.max_tasks_per_project !== null ? String(data.settings.max_tasks_per_project) : "";
  els.setMaxTasks.placeholder = String(data.env_defaults.max_tasks_per_project);
  els.setAllowedRoots.value = (data.settings.allowed_roots ?? []).join("\n");
}

function setSettingsFeedback(msg: string, kind: "ok" | "err" | ""): void {
  els.settingsFeedback.textContent = msg;
  els.settingsFeedback.className = kind ? `settings-feedback ${kind}` : "settings-feedback";
}

async function loadSettings(): Promise<void> {
  try {
    const res = await app.callServerTool({ name: "app_get_settings", arguments: {} });
    const data = parseToolResult<SettingsPayload>(res);
    if (data) populateSettingsForm(data);
  } catch {
    setSettingsFeedback("加载设置失败。", "err");
  }
}

/* ---------- Event Wiring ---------- */
els.btnToggleDrawer.onclick = () => setDrawerOpen(!state.drawerOpen);
els.btnCloseDrawer.onclick = () => setDrawerOpen(false);
els.drawerBackdrop.onclick = () => setDrawerOpen(false);

els.btnOpenLogs.onclick = () => openOverlay("logs");
els.btnOpenSettings.onclick = () => openOverlay("settings");
document.querySelectorAll<HTMLElement>("[data-close]").forEach((el) => {
  el.onclick = () => closeOverlays();
});

els.projectFilter.onchange = () => {
  state.projectFilter = els.projectFilter.value;
  renderSidebar();
};

els.btnClearFailed.onclick = () => {
  const scope = state.projectFilter ? `当前项目 (${projectShortName(state.projectFilter)}) ` : "全部项目";
  showInlineConfirm("drawer", "failed", `确认清理${scope}中所有失败/超时/中断的任务？`);
};
els.btnClearCompleted.onclick = () => {
  const scope = state.projectFilter ? `当前项目 (${projectShortName(state.projectFilter)}) ` : "全部项目";
  showInlineConfirm("drawer", "completed", `确认清理${scope}中所有已完成的任务？`);
};
els.btnConfirmCancel.onclick = () => hideInlineConfirm();
els.btnConfirmOk.onclick = () => void executeConfirmedClear();

els.btnSettingsClearFailed.onclick = () =>
  showInlineConfirm("settings", "failed", "确认清理全部项目中所有失败、超时、取消和中断的任务？");
els.btnSettingsClearAll.onclick = () =>
  showInlineConfirm("settings", "all_finished", "确认清空全部历史任务？（运行中的任务会被保留）");
els.btnSconfirmCancel.onclick = () => hideInlineConfirm();
els.btnSconfirmOk.onclick = () => void executeConfirmedClear();

els.btnRefresh.onclick = async () => {
  state.loadedRoundsKey = null;
  await refreshDashboard();
  await pollCurrent();
};

els.btnCopyThread.onclick = () => {
  if (state.currentSnapshot?.thread_id) {
    void copyText(state.currentSnapshot.thread_id);
  }
};

els.btnCopyLogpath.onclick = () => {
  if (state.currentSnapshot?.log_path) {
    void copyText(state.currentSnapshot.log_path);
  }
};

els.logFilter.oninput = () => renderRawLog();

els.btnCancel.onclick = async () => {
  const jobId = state.currentSnapshot?.job_id;
  if (!jobId) return;
  els.btnCancel.disabled = true;
  els.btnCancel.textContent = "正在中止...";
  try {
    await app.callServerTool({ name: "app_cancel_job", arguments: { job_id: jobId } });
    await refreshDashboard();
    await pollCurrent();
  } finally {
    els.btnCancel.disabled = false;
    els.btnCancel.textContent = "中止任务";
  }
};

els.btnAskVerify.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id) return;
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `请对 Codex 任务 ${snap.task_id}（cwd: ${snap.cwd}）执行独立验收：检查 git diff 并运行规划中的测试/构建命令。`,
      },
    ],
  });
};

els.btnVerifyNewChat.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id || !snap.cwd) return;
  const prompt = buildFreshVerifyPrompt(snap);
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    } as Parameters<typeof app.sendMessage>[0]);
    if (res?.isError) {
      await copyText(prompt);
      flashButtonLabel(els.btnVerifyNewChat, "✓ 已复制新会话指令");
    } else {
      flashButtonLabel(els.btnVerifyNewChat, "✓ 已发起新会话验收");
    }
  } catch {
    await copyText(prompt);
    flashButtonLabel(els.btnVerifyNewChat, "✓ 已复制新会话指令");
  }
};

els.btnCopyVerify.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id || !snap.cwd) return;
  const ok = await copyText(buildFreshVerifyPrompt(snap));
  flashButtonLabel(els.btnCopyVerify, ok ? "✓ 已复制验收指令" : "复制受限");
};

els.btnCopyVerifyGlobal.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id || !snap.cwd) return;
  const ok = await copyText(buildFreshVerifyPrompt(snap));
  flashButtonLabel(els.btnCopyVerifyGlobal, ok ? "✓ 已复制验收指令" : "复制受限");
};

els.btnAskRework.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id) return;
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `Codex 任务 ${snap.task_id} 状态为 ${snap.status}（错误类型：${snap.error_kind ?? "无"}）。请根据执行摘要和日志安排下一轮返工修复。`,
      },
    ],
  });
};

async function sendComposerFeedback(): Promise<void> {
  const text = els.composerInput.value.trim();
  const snap = state.currentSnapshot;
  if (!text || !snap?.task_id) return;
  els.composerInput.value = "";
  els.composerInput.style.height = "auto";
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `针对 Codex 任务 ${snap.task_id}（cwd: ${snap.cwd}），请将以下反馈整理后通过 codex_resume 派发给 Codex 继续修改：\n\n${text}`,
      },
    ],
  });
}

els.btnSendFeedback.onclick = () => void sendComposerFeedback();
els.composerInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    void sendComposerFeedback();
  }
});
els.composerInput.addEventListener("input", () => {
  els.composerInput.style.height = "auto";
  els.composerInput.style.height = `${Math.min(els.composerInput.scrollHeight, 96)}px`;
});

els.setModelSelect.onchange = () => {
  const isCustom = els.setModelSelect.value === "__custom__";
  els.setModelCustom.classList.toggle("hidden", !isCustom);
  if (isCustom) els.setModelCustom.focus();
  populateEffortOptions(getSelectedModelValue(), els.setEffort.value);
};

els.btnRefreshModels.onclick = () => {
  setSettingsFeedback("正在刷新模型列表...", "");
  void loadSettings().then(() => setSettingsFeedback("模型列表已刷新。", "ok"));
};

els.settingsForm.onsubmit = async (ev) => {
  ev.preventDefault();
  setSettingsFeedback("正在保存...", "");
  els.btnSaveSettings.disabled = true;
  try {
    const syncRaw = els.setSyncWait.value.trim();
    const pollRaw = els.setPollInterval.value.trim();
    const idleRaw = els.setIdleTimeout.value.trim();
    const hardRaw = els.setHardTimeout.value.trim();
    const maxRaw = els.setMaxTasks.value.trim();
    const roots = els.setAllowedRoots.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        default_model: getSelectedModelValue(),
        default_reasoning_effort: els.setEffort.value,
        execution_mode: els.setExecMode.value as "" | "handoff" | "poll",
        sync_wait_sec: syncRaw === "" ? null : Number(syncRaw),
        poll_interval_sec: pollRaw === "" ? null : Number(pollRaw),
        idle_timeout_sec: idleRaw === "" ? null : Number(idleRaw),
        hard_timeout_sec: hardRaw === "" ? null : Number(hardRaw),
        max_tasks_per_project: maxRaw === "" ? null : Number(maxRaw),
        allowed_roots: roots,
      },
    });
    const r = res as { isError?: boolean };
    if (r?.isError) {
      const errData = parseToolResult<{ message?: string }>(res);
      setSettingsFeedback(errData?.message || "设置校验失败。", "err");
      return;
    }
    const data = parseToolResult<SettingsPayload>(res);
    if (data) populateSettingsForm(data);
    setSettingsFeedback("已保存并立即生效。", "ok");
  } catch (err) {
    setSettingsFeedback(err instanceof Error ? err.message : "保存失败。", "err");
  } finally {
    els.btnSaveSettings.disabled = false;
  }
};

els.btnResetSettings.onclick = async () => {
  setSettingsFeedback("正在恢复默认...", "");
  try {
    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        default_model: "",
        default_reasoning_effort: "",
        execution_mode: "",
        sync_wait_sec: null,
        poll_interval_sec: null,
        idle_timeout_sec: null,
        hard_timeout_sec: null,
        max_tasks_per_project: null,
        allowed_roots: [],
      },
    });
    const data = parseToolResult<SettingsPayload>(res);
    if (data) populateSettingsForm(data);
    setSettingsFeedback("已恢复默认设置。", "ok");
  } catch {
    setSettingsFeedback("重置失败。", "err");
  }
};

window.addEventListener("resize", () => syncDrawerVisual());

/* ---------- MCP App Lifecycle ---------- */
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function applyHostFocus(focus: {
  cwd?: string | null;
  task_id?: string | null;
  job_id?: string | null;
}): Promise<void> {
  if (!state.connected) {
    state.pendingFocus = focus;
    return;
  }
  const nextCwd = focus.cwd ?? null;
  const nextTaskId = focus.task_id ?? null;
  const nextJobId = focus.job_id ?? null;
  const targetChanged =
    nextTaskId !== state.selectedTaskId ||
    nextJobId !== state.selectedJobId ||
    nextCwd !== state.selectedCwd;

  state.selectedCwd = nextCwd;
  state.selectedTaskId = nextTaskId;
  state.selectedJobId = nextJobId;

  if (targetChanged || !state.currentSnapshot) {
    state.rawLogText = "";
    state.logOffset = 0;
    state.logTotalBytes = 0;
    state.rounds = [];
    state.specMarkdown = null;
    state.loadedRoundsKey = null;
  }

  await refreshDashboard();
  await pollCurrent();
}

app.ontoolinput = ({ arguments: args }) => {
  const a = (args ?? {}) as { cwd?: string; task_id?: string; job_id?: string };
  if (a.cwd) state.selectedCwd = a.cwd;
  if (a.task_id) state.selectedTaskId = a.task_id;
  if (a.job_id) state.selectedJobId = a.job_id;
};

app.ontoolresult = (result) => {
  const data = parseToolResult<{
    cwd?: string | null;
    task_id?: string | null;
    job_id?: string | null;
  }>(result);
  state.receivedHostFocus = true;
  void applyHostFocus({
    cwd: data && "cwd" in data ? (data.cwd ?? null) : state.selectedCwd,
    task_id: data && "task_id" in data ? (data.task_id ?? null) : state.selectedTaskId,
    job_id: data && "job_id" in data ? (data.job_id ?? null) : state.selectedJobId,
  });
};

async function init(): Promise<void> {
  wireTooltips();
  // Default open sidebar only on wide global view; collapsed on narrow side pane.
  state.drawerOpen = isWideLayout();
  syncDrawerVisual();

  await app.connect();
  state.connected = true;
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canSendMessage = Boolean(caps && caps.message);

  if (state.pendingFocus) {
    const focus = state.pendingFocus;
    state.pendingFocus = null;
    await applyHostFocus(focus);
  } else if (!state.receivedHostFocus && !state.currentSnapshot) {
    await refreshDashboard();
    await pollCurrent();
  }
}

void init();
