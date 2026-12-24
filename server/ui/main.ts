import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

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

interface PollSnapshot {
  found: boolean;
  status: string;
  task_id: string | null;
  job_id: string | null;
  title: string | null;
  cwd: string | null;
  profile: string | null;
  round: number | null;
  thread_id: string | null;
  duration_sec: number;
  summary: string;
  changed_files: string[];
  git_diff_stat: string | null;
  error_kind: string | null;
  log_path: string | null;
  events: StructuredEvent[];
  log_chunk: string;
  log_next_offset: number;
  log_total_bytes: number;
}

interface RoundRecord {
  round: number;
  type: string;
  status: string;
  duration_sec: number;
  summary: string;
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
    sync_wait_sec: number | null;
    hard_timeout_sec: number | null;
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
    sync_wait_sec: number;
    hard_timeout_sec: number;
    allowed_roots: string[];
  };
}

const app = new App({ name: "Codex Monitor", version: "0.2.0" }, {});

const state = {
  selectedCwd: null as string | null,
  selectedTaskId: null as string | null,
  selectedJobId: null as string | null,
  currentSnapshot: null as PollSnapshot | null,
  rawLogText: "",
  logOffset: 0,
  activeJobs: [] as ActiveJobSummary[],
  recentTasks: [] as RecentTaskEntry[],
  pollTimer: null as number | null,
  canSendMessage: false,
  detailLoadedKey: null as string | null,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  statusPill: $<HTMLSpanElement>("status-pill"),
  statusText: $<HTMLSpanElement>("status-text"),
  taskTitle: $<HTMLHeadingElement>("task-title"),
  profileBadge: $<HTMLSpanElement>("profile-badge"),
  roundBadge: $<HTMLSpanElement>("round-badge"),
  timerText: $<HTMLSpanElement>("timer-text"),
  btnCopyThread: $<HTMLButtonElement>("btn-copy-thread"),
  btnCancel: $<HTMLButtonElement>("btn-cancel"),
  btnRefresh: $<HTMLButtonElement>("btn-refresh"),
  cwdText: $<HTMLSpanElement>("cwd-text"),
  errorBadge: $<HTMLSpanElement>("error-badge"),
  runningCount: $<HTMLSpanElement>("running-count"),
  runningList: $<HTMLDivElement>("running-list"),
  recentList: $<HTMLDivElement>("recent-list"),
  filesCount: $<HTMLSpanElement>("files-count"),
  summaryBox: $<HTMLDivElement>("summary-box"),
  eventsList: $<HTMLDivElement>("events-list"),
  diffStat: $<HTMLPreElement>("diff-stat"),
  filesList: $<HTMLDivElement>("files-list"),
  specContent: $<HTMLPreElement>("spec-content"),
  roundsList: $<HTMLDivElement>("rounds-list"),
  logFilter: $<HTMLInputElement>("log-filter"),
  logAutoscroll: $<HTMLInputElement>("log-autoscroll"),
  btnCopyLogpath: $<HTMLButtonElement>("btn-copy-logpath"),
  rawLog: $<HTMLPreElement>("raw-log"),
  actionBar: $<HTMLElement>("action-bar"),
  btnAskVerify: $<HTMLButtonElement>("btn-ask-verify"),
  btnAskRework: $<HTMLButtonElement>("btn-ask-rework"),
  settingsForm: $<HTMLFormElement>("settings-form"),
  settingsPath: $<HTMLSpanElement>("settings-path"),
  setModelSelect: $<HTMLSelectElement>("set-model-select"),
  setModelCustom: $<HTMLInputElement>("set-model-custom"),
  btnRefreshModels: $<HTMLButtonElement>("btn-refresh-models"),
  modelSourceHint: $<HTMLDivElement>("model-source-hint"),
  setEffort: $<HTMLSelectElement>("set-effort"),
  setSyncWait: $<HTMLInputElement>("set-sync-wait"),
  setHardTimeout: $<HTMLInputElement>("set-hard-timeout"),
  setAllowedRoots: $<HTMLTextAreaElement>("set-allowed-roots"),
  settingsFeedback: $<HTMLSpanElement>("settings-feedback"),
  btnResetSettings: $<HTMLButtonElement>("btn-reset-settings"),
  btnSaveSettings: $<HTMLButtonElement>("btn-save-settings"),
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

function toFileUri(cwd: string, relPath: string): string {
  const cleanRel = relPath.replace(/^"+|"+$/g, "").replace(/\\/g, "/");
  const cleanCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = /^[a-zA-Z]:\//.test(cleanRel) || cleanRel.startsWith("/")
    ? cleanRel
    : `${cleanCwd}/${cleanRel}`;
  const prefixed = full.startsWith("/") ? full : `/${full}`;
  return `file://${encodeURI(prefixed)}`;
}

async function copyText(text: string, btn?: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const old = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = old;
      }, 1200);
    }
  } catch {
    // Clipboard may be restricted in sandboxed iframes.
  }
}

function renderSidebar(): void {
  els.runningCount.textContent = String(state.activeJobs.length);
  els.runningList.innerHTML = "";
  if (state.activeJobs.length === 0) {
    els.runningList.innerHTML = `<div class="muted" style="font-size:11px;padding:4px;">None</div>`;
  } else {
    for (const job of state.activeJobs) {
      const btn = document.createElement("button");
      btn.className = "task-item" + (job.task_id === state.selectedTaskId ? " selected" : "");
      btn.innerHTML = `
        <div class="task-item-top">
          <span class="task-item-name"></span>
          <span class="status-dot running"></span>
        </div>
        <div class="task-item-sub mono"></div>
      `;
      btn.querySelector(".task-item-name")!.textContent = job.title;
      btn.querySelector(".task-item-sub")!.textContent = `${job.duration_sec}s · r${job.round}`;
      btn.onclick = () => selectTask(job.cwd, job.task_id, job.job_id);
      els.runningList.appendChild(btn);
    }
  }

  els.recentList.innerHTML = "";
  if (state.recentTasks.length === 0) {
    els.recentList.innerHTML = `<div class="muted" style="font-size:11px;padding:4px;">No history</div>`;
  } else {
    for (const task of state.recentTasks) {
      const btn = document.createElement("button");
      btn.className = "task-item" + (task.task_id === state.selectedTaskId ? " selected" : "");
      btn.innerHTML = `
        <div class="task-item-top">
          <span class="task-item-name"></span>
          <span class="status-dot ${task.status}"></span>
        </div>
        <div class="task-item-sub mono"></div>
      `;
      btn.querySelector(".task-item-name")!.textContent = task.title;
      btn.querySelector(".task-item-sub")!.textContent = `${task.status} · r${task.round}`;
      btn.onclick = () => selectTask(task.cwd, task.task_id, null);
      els.recentList.appendChild(btn);
    }
  }
}

function renderRawLog(): void {
  const filter = els.logFilter.value.trim().toLowerCase();
  const display = filter
    ? state.rawLogText
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().includes(filter))
        .join("\n")
    : state.rawLogText;
  els.rawLog.textContent = display || "(empty log)";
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
  els.statusPill.className = `pill pill-${status}`;
  els.statusText.textContent = status;
  els.taskTitle.textContent = snap.title || "Codex Monitor";
  els.timerText.textContent = `${snap.duration_sec.toFixed(1)}s`;
  els.cwdText.textContent = snap.cwd ? `${snap.cwd}  (${snap.task_id ?? ""})` : "No active task selected";

  if (snap.profile) {
    els.profileBadge.textContent = snap.profile;
    els.profileBadge.classList.remove("hidden");
  } else {
    els.profileBadge.classList.add("hidden");
  }

  if (snap.round) {
    els.roundBadge.textContent = `Round ${snap.round}`;
    els.roundBadge.classList.remove("hidden");
  } else {
    els.roundBadge.classList.add("hidden");
  }

  if (snap.error_kind) {
    els.errorBadge.textContent = snap.error_kind;
    els.errorBadge.classList.remove("hidden");
  } else {
    els.errorBadge.classList.add("hidden");
  }

  els.btnCopyThread.classList.toggle("hidden", !snap.thread_id);
  els.btnCancel.classList.toggle("hidden", status !== "running" || !snap.job_id);
  els.btnCopyLogpath.classList.toggle("hidden", !snap.log_path);

  if (snap.summary && status !== "running") {
    els.summaryBox.textContent = snap.summary;
    els.summaryBox.classList.remove("hidden");
  } else {
    els.summaryBox.classList.add("hidden");
  }

  els.eventsList.innerHTML = "";
  if (snap.events.length === 0) {
    els.eventsList.innerHTML = `<div class="empty-state">${snap.found ? "Waiting for events..." : "No Codex tasks yet."}</div>`;
  } else {
    for (const ev of snap.events) {
      const row = document.createElement("div");
      row.className = "event-row";
      row.innerHTML = `
        <span class="event-time"></span>
        <span class="event-kind ${ev.kind}"></span>
        <span class="event-text"></span>
      `;
      row.querySelector(".event-time")!.textContent = formatTime(ev.ts);
      row.querySelector(".event-kind")!.textContent = ev.kind;
      row.querySelector(".event-text")!.textContent = ev.text;
      els.eventsList.appendChild(row);
    }
  }

  els.filesCount.textContent = String(snap.changed_files.length);
  if (snap.git_diff_stat) {
    els.diffStat.textContent = snap.git_diff_stat;
    els.diffStat.classList.remove("hidden");
  } else {
    els.diffStat.classList.add("hidden");
  }

  els.filesList.innerHTML = "";
  if (snap.changed_files.length === 0) {
    els.filesList.innerHTML = `<div class="empty-state">No changed files recorded for this task.</div>`;
  } else {
    for (const file of snap.changed_files) {
      const btn = document.createElement("button");
      btn.className = "file-row";
      btn.textContent = file;
      btn.title = "Open file in Antigravity side pane";
      btn.onclick = () => openWorkspaceFile(snap.cwd!, file);
      els.filesList.appendChild(btn);
    }
  }

  if (snap.log_chunk) {
    state.rawLogText += snap.log_chunk;
    if (state.rawLogText.length > 200000) {
      state.rawLogText = state.rawLogText.slice(-200000);
    }
  }
  state.logOffset = snap.log_next_offset;
  renderRawLog();

  const showActions = state.canSendMessage && snap.found && status !== "running";
  els.actionBar.classList.toggle("hidden", !showActions);

  renderSidebar();
  schedulePolling(status === "running" || state.activeJobs.length > 0);
}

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

async function loadTaskDetail(cwd: string, taskId: string): Promise<void> {
  const key = `${cwd}::${taskId}`;
  if (state.detailLoadedKey === key) return;
  state.detailLoadedKey = key;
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
    els.specContent.textContent = data.spec_markdown || "(no spec.md)";
    els.roundsList.innerHTML = "";
    const rounds = data.rounds ?? [];
    if (rounds.length === 0) {
      els.roundsList.innerHTML = `<div class="empty-state">No completed rounds yet.</div>`;
    } else {
      for (const r of rounds) {
        const card = document.createElement("div");
        card.className = "round-card";
        card.innerHTML = `
          <div class="round-head">
            <span>Round ${r.round} (${r.type}) — ${r.status}</span>
            <span class="mono muted">${r.duration_sec}s · ${formatTime(r.ts)}</span>
          </div>
          <div class="round-body"></div>
        `;
        card.querySelector(".round-body")!.textContent = r.summary;
        els.roundsList.appendChild(card);
      }
    }
  } catch {
    // Ignore transient errors.
  }
}

async function refreshDashboard(): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_get_dashboard",
      arguments: {},
    });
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
      void loadTaskDetail(snap.cwd, snap.task_id);
    }
  } catch {
    // Ignore transient errors.
  }
}

async function selectTask(cwd: string, taskId: string, jobId: string | null): Promise<void> {
  state.selectedCwd = cwd;
  state.selectedTaskId = taskId;
  state.selectedJobId = jobId;
  state.rawLogText = "";
  state.logOffset = 0;
  state.detailLoadedKey = null;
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

// Wire UI tabs & buttons
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((tab) => {
  tab.onclick = () => {
    const name = tab.dataset.tab!;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${name}`));
    if (name === "settings") {
      void loadSettings();
    }
  };
});

let discoveredModels: DiscoveredModel[] = [];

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
    ? `Inherit (model default: ${matched.default_reasoning_level})`
    : "Inherit (config.toml)";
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
  els.settingsPath.textContent = data.settings_path;
  discoveredModels = data.model_catalog?.models ?? [];

  // Build model dropdown dynamically from local Codex models_cache.json.
  els.setModelSelect.innerHTML = "";
  const inheritOpt = document.createElement("option");
  inheritOpt.value = "";
  inheritOpt.textContent = data.env_defaults.default_model
    ? `Inherit (env: ${data.env_defaults.default_model})`
    : "Inherit (Codex config.toml)";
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
  customOpt.textContent = "Custom model...";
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
    const ts = data.model_catalog?.fetched_at ? formatTime(data.model_catalog.fetched_at) : "";
    els.modelSourceHint.textContent = `Loaded ${discoveredModels.length} models from local Codex cache${ts ? ` (${ts})` : ""}.`;
  } else {
    els.modelSourceHint.textContent = "Local models_cache.json not found or empty; choose Custom model to enter manually.";
  }

  populateEffortOptions(savedModel, data.settings.default_reasoning_effort || "");

  els.setSyncWait.value = data.settings.sync_wait_sec !== null ? String(data.settings.sync_wait_sec) : "";
  els.setSyncWait.placeholder = `Default: ${data.env_defaults.sync_wait_sec}`;
  els.setHardTimeout.value = data.settings.hard_timeout_sec !== null ? String(data.settings.hard_timeout_sec) : "";
  els.setHardTimeout.placeholder = `Default: ${data.env_defaults.hard_timeout_sec}`;
  els.setAllowedRoots.value = (data.settings.allowed_roots ?? []).join("\n");
}

els.setModelSelect.onchange = () => {
  const isCustom = els.setModelSelect.value === "__custom__";
  els.setModelCustom.classList.toggle("hidden", !isCustom);
  if (isCustom) {
    els.setModelCustom.focus();
  }
  populateEffortOptions(getSelectedModelValue(), els.setEffort.value);
};

els.btnRefreshModels.onclick = () => {
  setSettingsFeedback("Refreshing models...", "");
  void loadSettings().then(() => setSettingsFeedback("Model list refreshed.", "ok"));
};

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
    setSettingsFeedback("Failed to load settings.", "err");
  }
}

els.settingsForm.onsubmit = async (ev) => {
  ev.preventDefault();
  setSettingsFeedback("Saving...", "");
  els.btnSaveSettings.disabled = true;
  try {
    const syncRaw = els.setSyncWait.value.trim();
    const hardRaw = els.setHardTimeout.value.trim();
    const roots = els.setAllowedRoots.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        default_model: getSelectedModelValue(),
        default_reasoning_effort: els.setEffort.value,
        sync_wait_sec: syncRaw === "" ? null : Number(syncRaw),
        hard_timeout_sec: hardRaw === "" ? null : Number(hardRaw),
        allowed_roots: roots,
      },
    });
    const r = res as { isError?: boolean };
    if (r?.isError) {
      const errData = parseToolResult<{ message?: string }>(res);
      setSettingsFeedback(errData?.message || "Invalid settings.", "err");
      return;
    }
    const data = parseToolResult<SettingsPayload>(res);
    if (data) populateSettingsForm(data);
    setSettingsFeedback("Saved! Active immediately.", "ok");
  } catch (err) {
    setSettingsFeedback(err instanceof Error ? err.message : "Save failed.", "err");
  } finally {
    els.btnSaveSettings.disabled = false;
  }
};

els.btnResetSettings.onclick = async () => {
  setSettingsFeedback("Resetting...", "");
  try {
    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        default_model: "",
        default_reasoning_effort: "",
        sync_wait_sec: null,
        hard_timeout_sec: null,
        allowed_roots: [],
      },
    });
    const data = parseToolResult<SettingsPayload>(res);
    if (data) populateSettingsForm(data);
    setSettingsFeedback("Reset to defaults.", "ok");
  } catch {
    setSettingsFeedback("Reset failed.", "err");
  }
};

els.logFilter.oninput = () => renderRawLog();
els.btnRefresh.onclick = async () => {
  state.detailLoadedKey = null;
  await refreshDashboard();
  await pollCurrent();
};

els.btnCopyThread.onclick = () => {
  if (state.currentSnapshot?.thread_id) {
    void copyText(state.currentSnapshot.thread_id, els.btnCopyThread);
  }
};

els.btnCopyLogpath.onclick = () => {
  if (state.currentSnapshot?.log_path) {
    void copyText(state.currentSnapshot.log_path, els.btnCopyLogpath);
  }
};

els.btnCancel.onclick = async () => {
  const jobId = state.currentSnapshot?.job_id;
  if (!jobId) return;
  els.btnCancel.disabled = true;
  els.btnCancel.textContent = "Cancelling...";
  try {
    await app.callServerTool({
      name: "app_cancel_job",
      arguments: { job_id: jobId },
    });
    await refreshDashboard();
    await pollCurrent();
  } finally {
    els.btnCancel.disabled = false;
    els.btnCancel.textContent = "Cancel";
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

els.btnAskRework.onclick = async () => {
  const snap = state.currentSnapshot;
  if (!snap?.task_id) return;
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `Codex 任务 ${snap.task_id} 状态为 ${snap.status}（错误类型：${snap.error_kind ?? "无"}）。请根据执行摘要和日志安排返工修复。`,
      },
    ],
  });
};

// Register MCP App handlers BEFORE connect() so no initial notification is missed.
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

app.ontoolinput = ({ arguments: args }) => {
  const a = (args ?? {}) as { cwd?: string; task_id?: string; job_id?: string };
  if (a.cwd) state.selectedCwd = a.cwd;
  if (a.task_id) state.selectedTaskId = a.task_id;
  if (a.job_id) state.selectedJobId = a.job_id;
};

app.ontoolresult = (result) => {
  const data = parseToolResult<{
    active_jobs?: ActiveJobSummary[];
    recent_tasks?: RecentTaskEntry[];
    snapshot?: PollSnapshot;
  }>(result);
  if (!data) return;
  if (data.active_jobs) state.activeJobs = data.active_jobs;
  if (data.recent_tasks) state.recentTasks = data.recent_tasks;
  if (data.snapshot) {
    state.rawLogText = "";
    state.logOffset = 0;
    state.detailLoadedKey = null;
    renderSnapshot(data.snapshot);
    if (data.snapshot.cwd && data.snapshot.task_id) {
      void loadTaskDetail(data.snapshot.cwd, data.snapshot.task_id);
    }
  } else {
    renderSidebar();
  }
};

async function init(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canSendMessage = Boolean(caps && caps.message);

  if (!state.currentSnapshot) {
    await refreshDashboard();
    await pollCurrent();
  }
}

void init();
