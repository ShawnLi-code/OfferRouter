import { t, getUiLocale, applyLocaleFromState, applyUiLocale } from "./i18n.js";
import { RELEASE_NOTES_EN } from "./i18n-core.js";

const DEFAULT_ROLES = [];

const state = {
  data: null,
  egoProfiles: [],
  activeView: "jobs",
  activeFilter: "ALL",
  platformFilter: "all",
  expFilter: "all",
  aiFilter: "all",
  riskFilter: "all",
  patrolPlatforms: new Set(["boss"]),
  cityFilter: "all",
  commuteMaxMin: "all",
  searchText: "",
  searchScope: "title", // "title" = 标题/公司（精准）, "all" = 含 JD 全文
  patrolTab: "regular", // "regular" | "quick"
  patrolAdvancedOpen: false,
  moreMenuOpen: false,
  quickCustomer: false,
  dateMode: "all",
  dateFrom: "",
  dateTo: "",
  quickHighScore: false,
  quickIdealSalary: false,
  currentPage: 1,
  sortBy: "match",
  selectedJobId: null,
  inspectorTab: "match",
  pendingVerifySpaceId: null,
  latestUpdate: null,
  watchlist: [...DEFAULT_ROLES],
  selectedWatchlist: new Set(DEFAULT_ROLES),
  watchlistInitialized: false,
  editingResumeCtx: null,
  deliveryPlatform: "ALL",
  deliveryFilter: "ALL",
  deliveryMaterial: "ALL",
  deliveryProfile: null,
  deliverySearch: "",
  justSyncedJobIds: new Set(),
  lastSyncSummary: null,
  followupJobId: null,
  followupProfileId: null,
  followupMessages: [],
  followupCanSendImg: false,
  followupAdvice: null,
  batchMode: false,
  batchSelectedIds: new Set(),
  batchQuickLimit: null,
  batchRunning: false,
  batchAbortRequested: false,
  jobDetailCache: new Map(),
  aiTaskByJob: new Map(), // jobId -> { kind, title, model, steps, stepIdx, startedAt, timerId }
  aiReceiptByJob: new Map(), // jobId -> { title, model, elapsedMs, updatedAt, items: [{label, target, kind}] }
  justUpdatedByJob: new Map(), // jobId -> Set<sectionKey>
  prevGreetingByJob: new Map(), // jobId -> previous greeting string before AI overwrite
  expandedJdIds: new Set(),
  followupAiTimerId: null,
  funnelTab: "drill", // "drill" | "platforms" | "blacklist"
  telemetrySelectedDate: null, // null = auto-pick latest day; "ALL" = all dates summary; "YYYY-MM-DD" = specific day
  telemetryKwSort: "kept", // "kept" | "rate"
  telemetryKwSearch: "",
};

const els = {
  versionTag: document.getElementById("app-version-tag"),
  navJobsCount: document.getElementById("nav-jobs-count"),
  navDeliveriesCount: document.getElementById("nav-deliveries-count"),
  sideALabel: document.getElementById("side-a-label"),
  sideAQuota: document.getElementById("side-a-quota"),
  sideMultiQuotas: document.getElementById("side-multi-quotas"),
  sideConcurrencyNote: document.getElementById("side-concurrency-note"),
  sidePatrolStatus: document.getElementById("side-patrol-status"),
  sideScrapeRetention: document.getElementById("side-scrape-retention"),
  btnCheckUpdate: document.getElementById("btn-check-update"),
  updateBanner: document.getElementById("update-banner"),
  updateBannerTitle: document.getElementById("update-banner-title"),
  updateBannerDesc: document.getElementById("update-banner-desc"),
  btnOpenUpdateModal: document.getElementById("btn-open-update-modal"),
  btnDismissUpdateBanner: document.getElementById("btn-dismiss-update-banner"),
  updateModal: document.getElementById("update-modal"),
  updateStatusText: document.getElementById("update-status-text"),
  updateStateBadge: document.getElementById("update-state-badge"),
  updateMetaRow: document.getElementById("update-meta-row"),
  btnRecheckUpdate: document.getElementById("btn-recheck-update"),
  updateNotesWrap: document.getElementById("update-notes-wrap"),
  updateNotesTag: document.getElementById("update-notes-tag"),
  updateNotesBox: document.getElementById("update-notes-box"),
  updateProgressWrap: document.getElementById("update-progress-wrap"),
  updateProgressLabel: document.getElementById("update-progress-label"),
  updateProgress: document.getElementById("update-progress"),
  updateReleaseLink: document.getElementById("update-release-link"),
  btnApplyUpdate: document.getElementById("btn-apply-update"),
  workerPill: document.getElementById("worker-pill"),
  workerStatusText: document.getElementById("worker-status-text"),
  verifyBanner: document.getElementById("verify-banner"),
  verifyTitle: document.getElementById("verify-title"),
  verifyDesc: document.getElementById("verify-desc"),
  verifyDoneBtn: document.getElementById("verify-done-btn"),
  verifyDismissBtn: document.getElementById("verify-dismiss-btn"),
  btnTogglePatrolCfg: document.getElementById("btn-toggle-patrol-cfg"),
  patrolSummaryPill: document.getElementById("patrol-summary-pill"),
  patrolDrawer: document.getElementById("patrol-drawer"),
  patrolPlatformChips: document.getElementById("patrol-platform-chips"),
  btnOpenImportJob: document.getElementById("btn-open-import-job"),
  importJobModal: document.getElementById("import-job-modal"),
  importJobForm: document.getElementById("import-job-form"),
  btnToggleFilters: document.getElementById("btn-toggle-filters"),
  btnRefreshJobs: document.getElementById("btn-refresh-jobs"),
  filtersDrawer: document.getElementById("filters-drawer"),
  filterCountDot: document.getElementById("filter-count-dot"),
  jobPlatformFilter: document.getElementById("job-platform-filter"),
  jobExpFilter: document.getElementById("job-exp-filter"),
  jobAiFilter: document.getElementById("job-ai-filter"),
  jobRiskFilter: document.getElementById("job-risk-filter"),
  jobPlatformStrip: document.getElementById("job-platform-strip"),
  deliveryTodoStrip: document.getElementById("delivery-todo-strip"),
  platformLimitsGrid: document.getElementById("platform-limits-grid"),
  jobCommuteFilterWrap: document.getElementById("job-commute-filter-wrap"),
  jobSortCommuteOpt: document.getElementById("job-sort-commute-opt"),
  customTagsGroup: document.getElementById("custom-tags-group"),
  customTagChips: document.getElementById("custom-tag-chips"),
  btnCalcCommute: document.getElementById("btn-calc-commute"),
  watchlistChips: document.getElementById("watchlist-chips"),
  patrolKwCount: document.getElementById("patrol-kw-count"),
  patrolPlanHint: document.getElementById("patrol-plan-hint"),
  btnWatchlistAll: document.getElementById("btn-watchlist-all"),
  btnWatchlistClear: document.getElementById("btn-watchlist-clear"),
  btnClosePatrolDrawer: document.getElementById("btn-close-patrol-drawer"),
  btnPatrolRunDrawer: document.getElementById("btn-patrol-run-drawer"),
  patrolTabs: [...document.querySelectorAll("[data-patrol-tab]")],
  patrolPanelRegular: document.getElementById("patrol-panel-regular"),
  patrolPanelQuick: document.getElementById("patrol-panel-quick"),
  patrolHeadRegular: document.getElementById("patrol-head-regular"),
  patrolHeadQuick: document.getElementById("patrol-head-quick"),
  patrolTabBadge: document.getElementById("patrol-tab-badge"),
  btnPatrolAdvanced: document.getElementById("btn-patrol-advanced"),
  patrolAdvancedPanel: document.getElementById("patrol-advanced-panel"),
  patrolPlanHintQuick: document.getElementById("quick-plan-hint"),
  patrolGreetWrap: document.getElementById("patrol-greet-wrap"),
  scrapeGreetWrap: document.getElementById("scrape-greet-wrap"),
  patrolGreetNote: document.getElementById("patrol-greet-note"),
  scrapeGreetNote: document.getElementById("scrape-greet-note"),
  btnMore: document.getElementById("btn-more"),
  moreMenu: document.getElementById("more-menu"),
  filtersState: document.getElementById("filters-state"),
  btnCloseFiltersDrawer: document.getElementById("btn-close-filters-drawer"),
  newWatchlistKw: document.getElementById("new-watchlist-kw"),
  btnAddWatchlist: document.getElementById("btn-add-watchlist"),
  btnSaveWatchlist: document.getElementById("btn-save-watchlist"),
  scrapeQuery: document.getElementById("scrape-query"),
  scrapeCity: document.getElementById("scrape-city"),
  scrapeHrActive: document.getElementById("scrape-hr-active"),
  scrapeMax: document.getElementById("scrape-max"),
  scrapeMode: document.getElementById("scrape-mode"),
  patrolAutoAi: document.getElementById("patrol-auto-ai"),
  patrolAutoGreet: document.getElementById("patrol-auto-greet"),
  scrapeAutoGreet: document.getElementById("scrape-auto-greet"),
  autoGreetPanel: document.getElementById("auto-greet-panel"),
  autoGreetStatus: document.getElementById("auto-greet-status"),
  autoGreetLogs: document.getElementById("auto-greet-logs"),
  btnAutoGreetSkip: document.getElementById("btn-auto-greet-skip"),
  btnAutoGreetStop: document.getElementById("btn-auto-greet-stop"),
  btnPatrol: document.getElementById("btn-patrol"),
  btnScrape: document.getElementById("btn-scrape"),
  btnRecalcAll: document.getElementById("btn-recalc-all"),
  cntAll: document.getElementById("cnt-all"),
  cntFavorites: document.getElementById("cnt-favorites"),
  cntContacted: document.getElementById("cnt-contacted"),
  cntFiltered: document.getElementById("cnt-filtered"),
  btnOpenOnboarding: document.getElementById("btn-open-onboarding"),
  preflightModal: document.getElementById("preflight-modal"),
  preflightCards: document.getElementById("preflight-cards"),
  btnRerunPreflight: document.getElementById("btn-rerun-preflight"),
  btnPreflightToOnboarding: document.getElementById("btn-preflight-to-onboarding"),
  onboardingModal: document.getElementById("onboarding-modal"),
  btnPurgeFiltered: document.getElementById("btn-purge-filtered"),
  jobSearchInput: document.getElementById("job-search-input"),
  btnSearchScope: document.getElementById("btn-search-scope"),
  listResultCount: document.getElementById("list-result-count"),
  btnResetListFilters: document.getElementById("btn-reset-list-filters"),
  jobPagination: document.getElementById("job-pagination"),
  jobCityFilter: document.getElementById("job-city-filter"),
  jobCommuteFilter: document.getElementById("job-commute-filter"),
  jobSortSelect: document.getElementById("job-sort-select"),
  jobListPane: document.getElementById("job-list-pane"),
  jobInspectorPane: document.getElementById("job-inspector-pane"),
  liveLogLatest: document.getElementById("live-log-latest"),
  resumesContainer: document.getElementById("resumes-container"),
  funnelCards: document.getElementById("funnel-cards"),
  platformFunnelStrip: document.getElementById("platform-funnel-strip"),
  patrolKpiStrip: document.getElementById("patrol-kpi-strip"),
  telemetryDayList: document.getElementById("telemetry-day-list"),
  telemetryDetailTitle: document.getElementById("telemetry-detail-title"),
  telemetryDetailSub: document.getElementById("telemetry-detail-sub"),
  telemetryDayRuns: document.getElementById("telemetry-day-runs"),
  telemetryKwSearch: document.getElementById("telemetry-kw-search"),
  keywordStatsTableBody: document.querySelector("#keyword-stats-table tbody"),
  cntBlacklist: document.getElementById("cnt-blacklist"),
  tracksConfigList: document.getElementById("tracks-config-list"),
  settingsForm: document.getElementById("settings-form"),
  blacklistForm: document.getElementById("blacklist-form"),
  blacklistInput: document.getElementById("blacklist-input"),
  blacklistItems: document.getElementById("blacklist-items"),
  deliveryLogsList: document.getElementById("delivery-logs-list"),
  platformHealthStrip: document.getElementById("platform-health-strip"),
  deliveryKpiStrip: document.getElementById("delivery-kpi-strip"),
  deliveriesList: document.getElementById("deliveries-list"),
  deliveryMaterialFilter: document.getElementById("delivery-material-filter"),
  deliveryProfileFilter: document.getElementById("delivery-profile-filter"),
  deliverySearchInput: document.getElementById("delivery-search-input"),
  btnSyncAllPlatforms: document.getElementById("btn-sync-all-platforms"),
  btnSyncBossChats: document.getElementById("btn-sync-boss-chats"),
  followupModal: document.getElementById("followup-modal"),
  followupModalSub: document.getElementById("followup-modal-sub"),
  followupOpenExtLink: document.getElementById("followup-open-ext-link"),
  followupSyncBtn: document.getElementById("followup-sync-btn"),
  followupImgUnlockPill: document.getElementById("followup-img-unlock-pill"),
  followupChatThread: document.getElementById("followup-chat-thread"),
  followupManualHrInput: document.getElementById("followup-manual-hr-input"),
  followupRecalcBtn: document.getElementById("followup-recalc-btn"),
  followupIntentTitle: document.getElementById("followup-intent-title"),
  followupModelBadge: document.getElementById("followup-model-badge"),
  followupStrategyTip: document.getElementById("followup-strategy-tip"),
  followupAiProgress: document.getElementById("followup-ai-progress"),
  followupTraceMeta: document.getElementById("followup-trace-meta"),
  followupTemplatesList: document.getElementById("followup-templates-list"),
  followupReplyLen: document.getElementById("followup-reply-len"),
  followupReplyTextarea: document.getElementById("followup-reply-textarea"),
  followupSendImgWrap: document.getElementById("followup-send-img-wrap"),
  followupSendImgChk: document.getElementById("followup-send-img-chk"),
  followupPreviewImgBtn: document.getElementById("followup-preview-img-btn"),
  followupCopyBtn: document.getElementById("followup-copy-btn"),
  followupSendBtn: document.getElementById("followup-send-btn"),
  btnToggleBatch: document.getElementById("btn-toggle-batch"),
  batchDeliverBar: document.getElementById("batch-deliver-bar"),
  btnBatchSelectNew: document.getElementById("btn-batch-select-new"),
  btnBatchFavorite: document.getElementById("btn-batch-favorite"),
  btnBatchClear: document.getElementById("btn-batch-clear"),
  batchSelectedCount: document.getElementById("batch-selected-count"),
  batchStyleWrap: document.getElementById("batch-style-wrap"),
  batchGreetingWrap: document.getElementById("batch-greeting-wrap"),
  batchGreetingInput: document.getElementById("batch-greeting-input"),
  batchTemplateStyle: document.getElementById("batch-template-style"),
  batchProfileSelect: document.getElementById("batch-profile-select"),
  batchSendImgChk: document.getElementById("batch-send-img-chk"),
  btnBatchDeliver: document.getElementById("btn-batch-deliver"),
  btnBatchStop: document.getElementById("btn-batch-stop"),
  batchProgressText: document.getElementById("batch-progress-text"),
  themeToggleBtn: document.getElementById("theme-toggle-btn"),
  themeToggleLabel: document.getElementById("theme-toggle-label"),
  resumeEditModal: document.getElementById("resume-edit-modal"),
  resumeEditTitle: document.getElementById("resume-edit-modal-title"),
  resumeEditForm: document.getElementById("resume-edit-form"),
  resumeEditFields: document.getElementById("resume-edit-fields"),
  resumeEditCancel: document.getElementById("resume-edit-cancel"),
  imagePreviewModal: document.getElementById("image-preview-modal"),
  imagePreviewFull: document.getElementById("image-preview-full"),
};

const STATUS_LABELS = {
  NEW: "待沟通",
  DRAFT: "草稿待发",
  SKIP: "已拦截",
  PREPARED: "已打开聊天",
  DELIVERED: "已打招呼",
  REPLIED: "HR已回复",
  INTERVIEW: "已约面试",
  REJECTED: "不合适/结束",
};

const PLATFORM_META = {
  boss: { label: "Boss直聘", short: "Boss", cls: "plat-boss" },
  zhaopin: { label: "智联招聘", short: "智联", cls: "plat-zhaopin" },
  job51: { label: "前程无忧 51job", short: "51job", cls: "plat-job51" },
  nowcoder: { label: "牛客网", short: "牛客", cls: "plat-nowcoder" },
  liepin: { label: "猎聘", short: "猎聘", cls: "plat-liepin" },
  official: { label: "官网 / ATS", short: "官网", cls: "plat-official" },
  email163: { label: "163邮箱 / ATS", short: "163邮箱", cls: "plat-email163" },
};

function statusLabel(status) {
  return t(`status.${String(status || "").toLowerCase()}`, STATUS_LABELS[status] || status || "");
}

function adviceLabel(key) {
  return t(`advice.${key}`, ADVICE_LABELS[key] || key || "");
}

function platformShortLabel(platform = "boss") {
  const key = platform || "boss";
  return PLATFORM_META[key] ? t(`plat.${key}.short`, PLATFORM_META[key].short) : (platform || "Boss");
}

function platformFullLabel(platform = "boss") {
  const key = platform || "boss";
  return PLATFORM_META[key] ? t(`plat.${key}`, PLATFORM_META[key].label) : (platform || "Boss直聘");
}

function platformBadgeHtml(platform = "boss") {
  const key = PLATFORM_META[platform] ? platform : "boss";
  const m = PLATFORM_META[key];
  return `<span class="plat-badge ${m.cls}">${esc(platformShortLabel(key))}</span>`;
}

const CONTACTED_STATUSES = new Set(["PREPARED", "DELIVERED", "REPLIED", "INTERVIEW"]);

const ADVICE_LABELS = {
  DIRECT_APPLY: "推荐沟通",
  REVISE_FIRST: "匹配良好",
  LOW_FIT: "匹配偏低",
};

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString(getUiLocale() === "en" ? "en-US" : "zh-CN", { hour12: false });
  } catch {
    return String(iso).slice(0, 19).replace("T", " ");
  }
}

const FEEDBACK_ICONS = {
  success: "✓",
  warn: "!",
  error: "!",
  danger: "!",
  info: "i",
};

function showToast(message, { type = "info", duration = 3600 } = {}) {
  const stack = document.getElementById("app-toast-stack");
  const text = String(message || "").trim();
  if (!stack || !text) return;
  while (stack.children.length >= 4) {
    stack.firstElementChild?.remove();
  }
  const kind = ["success", "warn", "error", "info"].includes(type) ? type : "info";
  const toast = document.createElement("div");
  toast.className = `app-toast is-${kind}`;
  toast.setAttribute("role", kind === "error" ? "alert" : "status");
  toast.innerHTML = `
    <span class="app-toast-ico" aria-hidden="true">${FEEDBACK_ICONS[kind] || "i"}</span>
    <span class="app-toast-msg">${esc(text)}</span>
    <button type="button" class="app-toast-close" aria-label="${esc(t("common.ariaClose", "关闭"))}">×</button>
  `;
  let timer = null;
  const dismiss = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!toast.isConnected) return;
    toast.classList.add("is-leaving");
    setTimeout(() => toast.remove(), 170);
  };
  const armTimer = () => {
    if (duration > 0) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(dismiss, duration);
    }
  };
  toast.addEventListener("mouseenter", () => { if (timer) { clearTimeout(timer); timer = null; } });
  toast.addEventListener("mouseleave", armTimer);
  toast.querySelector(".app-toast-close")?.addEventListener("click", dismiss);
  stack.appendChild(toast);
  armTimer();
}

let _feedbackDialogQueue = Promise.resolve();

function openFeedbackDialog({
  message,
  title = t("common.tip", "提示"),
  type = "info",
  confirmMode = false,
  okText = t("common.ok", "确定"),
  cancelText = t("common.cancel", "取消"),
  danger = false,
  copyable = false,
} = {}) {
  const run = () => new Promise((resolve) => {
    const dlg = document.getElementById("app-feedback-modal");
    const titleEl = document.getElementById("app-feedback-title");
    const icoEl = document.getElementById("app-feedback-ico");
    const bodyEl = document.getElementById("app-feedback-body");
    const okBtn = document.getElementById("app-feedback-ok");
    const cancelBtn = document.getElementById("app-feedback-cancel");
    const closeBtn = document.getElementById("app-feedback-close");
    const copyBtn = document.getElementById("app-feedback-copy");
    if (!dlg || !bodyEl || !okBtn) {
      showToast(message, { type: type === "danger" ? "error" : type });
      resolve(!confirmMode);
      return;
    }
    const kind = danger ? "danger" : (type === "error" ? "danger" : (["success", "warn", "danger", "info"].includes(type) ? type : "info"));
    if (titleEl) titleEl.textContent = title;
    if (icoEl) {
      icoEl.className = `app-feedback-ico is-${kind}`;
      icoEl.textContent = FEEDBACK_ICONS[kind] || "i";
    }
    const msgText = String(message || "");
    bodyEl.textContent = msgText;
    okBtn.textContent = okText;
    okBtn.className = `btn btn-sm ${danger ? "btn-danger" : "btn-primary"}`;
    if (cancelBtn) {
      cancelBtn.hidden = !confirmMode;
      cancelBtn.textContent = cancelText;
    }
    if (copyBtn) {
      copyBtn.hidden = !copyable;
      copyBtn.textContent = t("common.copyContent", "复制内容");
    }

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn?.removeEventListener("click", onCancel);
      closeBtn?.removeEventListener("click", onCancel);
      copyBtn?.removeEventListener("click", onCopy);
      dlg.removeEventListener("cancel", onNativeCancel);
      dlg.removeEventListener("click", onBackdrop);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onNativeCancel = (e) => { e.preventDefault(); finish(false); };
    const onBackdrop = (e) => { if (e.target === dlg) finish(false); };
    const onCopy = async () => {
      try {
        await navigator.clipboard.writeText(msgText);
        if (copyBtn) copyBtn.textContent = t("common.copied", "已复制");
      } catch {
        showToast(t("common.copyFail", "复制失败，请手动选中文本"), { type: "warn" });
      }
    };

    okBtn.addEventListener("click", onOk);
    cancelBtn?.addEventListener("click", onCancel);
    closeBtn?.addEventListener("click", onCancel);
    copyBtn?.addEventListener("click", onCopy);
    dlg.addEventListener("cancel", onNativeCancel);
    dlg.addEventListener("click", onBackdrop);
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    requestAnimationFrame(() => okBtn.focus());
  });
  const next = _feedbackDialogQueue.then(run, run);
  _feedbackDialogQueue = next.catch(() => {});
  return next;
}

function appAlert(message, opts = {}) {
  const isErr = opts.type === "error" || opts.type === "danger";
  return openFeedbackDialog({
    message,
    title: opts.title || (isErr ? t("common.failedTitle", "操作失败") : t("common.tip", "提示")),
    type: opts.type || "info",
    confirmMode: false,
    okText: opts.okText || t("common.known", "知道了"),
    danger: Boolean(opts.danger),
    copyable: opts.copyable ?? isErr,
  });
}

function appConfirm(message, opts = {}) {
  return openFeedbackDialog({
    message,
    title: opts.title || t("common.confirmTitle", "请确认操作"),
    type: opts.danger ? "danger" : (opts.type || "warn"),
    confirmMode: true,
    okText: opts.okText || t("common.ok", "确定"),
    cancelText: opts.cancelText || t("common.cancel", "取消"),
    danger: Boolean(opts.danger),
    copyable: false,
  });
}

const isTauriRuntime = () => Boolean(window.__TAURI__?.core?.invoke);

async function api(url, options = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    const method = String(options.method || "GET").toUpperCase();
    const body = options.body !== undefined && options.body !== null ? String(options.body) : "";
    const res = await invoke("api_dispatch", { method, path: url, body });
    const data = res?.data ?? {};
    if (!res?.ok) throw new Error(data.error || t("common.requestFail", "请求失败 ({status})", { status: res?.status ?? 500 }));
    return data;
  }
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || t("common.requestFail", "请求失败 ({status})", { status: res.status }));
  return data;
}

function setWorkerBusy(busy, label = "") {
  els.workerPill.classList.toggle("status-busy", busy);
  els.workerStatusText.textContent = busy ? (label || t("worker.busy", "Ego 执行中")) : t("worker.idle", "Ego 空闲");
  if (els.btnScrape) els.btnScrape.disabled = busy;
  if (els.btnPatrol) els.btnPatrol.disabled = busy;
  if (els.btnPatrolRunDrawer) els.btnPatrolRunDrawer.disabled = busy || state.selectedWatchlist.size === 0;
  if (els.btnAutoGreetSkip) els.btnAutoGreetSkip.disabled = false;
  if (els.btnAutoGreetStop) els.btnAutoGreetStop.disabled = false;
  const stopTopBtn = document.getElementById("btn-stop-patrol");
  const stopSideBtn = document.getElementById("btn-cancel-task");
  if (stopTopBtn) stopTopBtn.hidden = !busy;
  if (stopSideBtn) stopSideBtn.hidden = !busy;
}

function showVerifyBanner(payload) {
  state.pendingVerifySpaceId = payload.taskSpaceId || null;
  els.verifyTitle.textContent = t("verify.bannerTitle", `需要人工安全验证（TaskSpace #${payload.taskSpaceId ?? "-"} · 已自动暂停保护账号）`, { id: payload.taskSpaceId ?? "-" });
  els.verifyDesc.textContent = payload.message || t("verify.bannerDesc", "请在 Ego 浏览器完成验证后点击右侧恢复。");
  els.verifyBanner.hidden = false;
}

let _resumeImgCache = { updatedAt: "", dataUrl: "" };

async function loadResumeImageSrc(meta) {
  if (!meta?.exists) return "";
  if (!isTauriRuntime()) return meta.url || "/api/resume-image";
  const stamp = `${meta.updated_at || ""}:${meta.bytes || 0}`;
  if (_resumeImgCache.updatedAt === stamp && _resumeImgCache.dataUrl) {
    return _resumeImgCache.dataUrl;
  }
  const res = await api("/api/resume-image-data");
  if (res?.dataUrl) {
    _resumeImgCache = { updatedAt: stamp, dataUrl: res.dataUrl };
    return res.dataUrl;
  }
  return "";
}

function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(",");
  const header = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : "";
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const mimeMatch = header.match(/data:([^;]+);/i);
  const mime = mimeMatch ? mimeMatch[1] : "image/png";
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function copyResumeImageToClipboard() {
  const meta = state.data?.resume_image;
  if (!meta?.exists) {
    throw new Error(t("resume.noImgYet", "当前还没有生成图片简历，请先在「我的简历」右侧上传 PDF 或生成图片简历"));
  }
  const srcUrl = await loadResumeImageSrc(meta);
  if (!srcUrl) throw new Error(t("resume.imgReadFail", "读取图片简历失败"));
  const blob = srcUrl.startsWith("data:")
    ? dataUrlToBlob(srcUrl)
    : await fetch(srcUrl).then((r) => {
        if (!r.ok) throw new Error(t("resume.imgReadFail", "读取图片简历失败"));
        return r.blob();
      });
  let pngBlob = blob;
  if (blob.type !== "image/png") {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}

// Sidebar navigation
const navItems = [...document.querySelectorAll(".nav-item[data-view]")];
const viewPanes = {
  jobs: document.getElementById("view-jobs"),
  resumes: document.getElementById("view-resumes"),
  deliveries: document.getElementById("view-deliveries"),
  funnel: document.getElementById("view-funnel"),
  settings: document.getElementById("view-settings"),
};

function renderActiveView() {
  if (!state.data) return;
  if (state.activeView === "jobs") {
    renderWatchlistChips();
    renderProfileSelectors();
    updateBatchBarUi();
    renderJobList();
    renderInspector();
  } else if (state.activeView === "resumes") {
    renderResumes();
  } else if (state.activeView === "deliveries") {
    renderDeliveries();
  } else if (state.activeView === "funnel") {
    renderFunnel();
    renderBlacklist();
    renderDeliveryLogs();
  } else if (state.activeView === "settings") {
    renderSettings();
  }
}

function switchView(view) {
  state.activeView = view;
  for (const btn of navItems) {
    btn.setAttribute("aria-current", btn.dataset.view === view ? "page" : "false");
  }
  for (const [key, el] of Object.entries(viewPanes)) {
    el.hidden = key !== view;
  }
  renderActiveView();
}

for (const btn of navItems) {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
}

// Dialog light-dismiss fallback & returnValue reset per modern-web-guidance
if (!("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener("pointerup", (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
  }
}
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("close", () => { dialog.returnValue = ""; });
}

els.resumeEditCancel?.addEventListener("click", () => els.resumeEditModal.close());

const THEME_STORAGE_KEY = "offerrouter:theme";
const THEME_ORDER = ["black-gold", "light", "dark"];
const THEME_META = {
  "black-gold": { label: "黑金", colorScheme: "dark" },
  light: { label: "暖铂", colorScheme: "light" },
  dark: { label: "曜石", colorScheme: "dark" },
};

function readStoredTheme() {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    return THEME_ORDER.includes(val) ? val : null;
  } catch {
    return null;
  }
}

function resolveTheme(storedTheme) {
  if (THEME_ORDER.includes(storedTheme)) return storedTheme;
  return "black-gold";
}

function getNextTheme(currentTheme) {
  const idx = THEME_ORDER.indexOf(currentTheme);
  return THEME_ORDER[(idx === -1 ? 0 : idx + 1) % THEME_ORDER.length];
}

function applyTheme(theme, { persist = false } = {}) {
  const resolved = THEME_ORDER.includes(theme) ? theme : "black-gold";
  const meta = THEME_META[resolved];
  const nextKey = getNextTheme(resolved);
  const nextLabel = t(`theme.${nextKey.replace("-", "_")}`, THEME_META[nextKey].label);

  if (persist) {
    try { localStorage.setItem(THEME_STORAGE_KEY, resolved); } catch {}
  }

  document.documentElement.setAttribute("data-theme", resolved);

  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  if (colorSchemeMeta) {
    colorSchemeMeta.content = meta.colorScheme;
  }

  if (els.themeToggleBtn) {
    els.themeToggleBtn.dataset.currentTheme = resolved;
    const tip = t("theme.currentTip", `当前主题：${meta.label}（点击切换至${nextLabel}）`, {
      cur: t(`theme.${resolved.replace("-", "_")}`, meta.label),
      next: nextLabel,
    });
    els.themeToggleBtn.title = tip;
    els.themeToggleBtn.setAttribute("aria-label", tip);
  }
  if (els.themeToggleLabel) {
    els.themeToggleLabel.textContent = t(`theme.${resolved.replace("-", "_")}`, meta.label);
  }
  return resolved;
}

applyTheme(resolveTheme(readStoredTheme()), { persist: false });

els.themeToggleBtn?.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme")
    || resolveTheme(readStoredTheme());
  applyTheme(getNextTheme(current), { persist: true });
});

window.addEventListener("storage", (e) => {
  if (e.key !== THEME_STORAGE_KEY) return;
  const stored = THEME_ORDER.includes(e.newValue) ? e.newValue : null;
  applyTheme(resolveTheme(stored), { persist: false });
});

els.sideScrapeRetention?.addEventListener("click", () => switchView("funnel"));

// Re-render the dynamic UI when the resolved UI locale changes.
window.addEventListener("offerrouter:locale", () => {
  if (!state.data) return;
  applyTheme(document.documentElement.getAttribute("data-theme") || resolveTheme(readStoredTheme()), { persist: false });
  syncSearchScopeBtn();
  renderAll();
  const sel = document.getElementById("ui-locale-select");
  if (sel && state.data.ui_locale) sel.value = state.data.ui_locale;
  // Re-render open environment dialogs so preflight cards switch language too.
  const obSummary = document.getElementById("ob-preflight-summary");
  if (els.onboardingModal?.open && obSummary) {
    runPreflightCheck({ targetEl: obSummary }).then(() => populateOnboardingControls()).catch(() => {});
  } else if (els.preflightModal?.open && els.preflightCards) {
    runPreflightCheck({ targetEl: els.preflightCards }).catch(() => {});
  }
});

// Language switcher: persist via the settings API, then re-render immediately.
document.getElementById("ui-locale-select")?.addEventListener("change", async (e) => {
  const val = e.target.value;
  const name = e.target.selectedOptions?.[0]?.textContent || val;
  try {
    const res = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ ui_locale: val }),
    });
    if (res?.state) state.data = res.state;
    applyLocaleFromState(state.data);
    renderAll();
    els.liveLogLatest.textContent = t("settings.langSaved", `界面语言已更新：${name}`, { name });
  } catch (err) {
    appAlert(err.message, { type: "error" });
  }
});

function setMoreMenuOpen(open) {
  state.moreMenuOpen = Boolean(open);
  if (els.moreMenu) els.moreMenu.hidden = !state.moreMenuOpen;
  if (els.btnMore) els.btnMore.setAttribute("aria-expanded", String(state.moreMenuOpen));
}

function syncPatrolDrawerUi() {
  const patrolOpen = Boolean(els.patrolDrawer && !els.patrolDrawer.hidden);
  const filtersOpen = Boolean(els.filtersDrawer && !els.filtersDrawer.hidden);
  els.btnTogglePatrolCfg?.setAttribute("aria-expanded", String(patrolOpen));
  els.btnTogglePatrolCfg?.classList.toggle("is-active", patrolOpen);
  els.btnToggleFilters?.setAttribute("aria-expanded", String(filtersOpen));
  els.btnToggleFilters?.classList.toggle("is-active", filtersOpen);
}

function closePatrolDrawer() {
  if (els.patrolDrawer) els.patrolDrawer.hidden = true;
  resetAutoGreetConsent("all");
  syncPatrolDrawerUi();
}

function closeFiltersDrawer() {
  if (els.filtersDrawer) els.filtersDrawer.hidden = true;
  syncPatrolDrawerUi();
}

els.btnTogglePatrolCfg?.addEventListener("click", () => {
  const open = els.patrolDrawer.hidden;
  els.patrolDrawer.hidden = !open;
  if (open && els.filtersDrawer && !els.filtersDrawer.hidden) els.filtersDrawer.hidden = true;
  if (!open) resetAutoGreetConsent("all");
  syncPatrolDrawerUi();
});

els.btnToggleFilters?.addEventListener("click", () => {
  const open = els.filtersDrawer.hidden;
  els.filtersDrawer.hidden = !open;
  if (open && els.patrolDrawer && !els.patrolDrawer.hidden) {
    els.patrolDrawer.hidden = true;
    resetAutoGreetConsent("all");
  }
  syncPatrolDrawerUi();
});

els.btnCloseFiltersDrawer?.addEventListener("click", () => {
  closeFiltersDrawer();
  els.btnToggleFilters?.focus?.({ preventScroll: true });
});

els.btnMore?.addEventListener("click", (e) => {
  e.stopPropagation();
  setMoreMenuOpen(!state.moreMenuOpen);
});
els.moreMenu?.addEventListener("click", (e) => {
  if (e.target.closest?.(".menu-item")) setMoreMenuOpen(false);
});
document.addEventListener("click", (e) => {
  if (state.moreMenuOpen && !e.target.closest?.(".more-wrap")) setMoreMenuOpen(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.moreMenuOpen) {
    setMoreMenuOpen(false);
    els.btnMore?.focus?.({ preventScroll: true });
  }
});

els.scrapeCity?.addEventListener("change", () => updatePatrolSummaryPill());
els.scrapeMax?.addEventListener("change", () => updatePatrolSummaryPill());
els.scrapeMax?.addEventListener("input", () => updatePatrolSummaryPill());
els.patrolAutoAi?.addEventListener("change", async () => {
  const mode = els.patrolAutoAi.value;
  try {
    const res = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ auto_ai_enrich_on_scrape: mode }),
    });
    if (res?.state) state.data = res.state;
    else if (state.data?.settings) state.data.settings.auto_ai_enrich_on_scrape = mode;
    if (els.settingsForm?.auto_ai_enrich_on_scrape) {
      els.settingsForm.auto_ai_enrich_on_scrape.value = mode;
    }
    const labelMap = {
      false: t("patrol.autoAi.off", "关闭（按需手动）"),
      selective: t("patrol.autoAi.selective", "仅精选高分自动"),
      true: t("patrol.autoAi.on", "全量自动分析"),
    };
    els.liveLogLatest.textContent = t("patrol.autoAiUpdated", `已更新新岗 AI 分析策略：${labelMap[mode] || mode}`, { mode: labelMap[mode] || mode });
  } catch (err) {
    appAlert(t("patrol.autoAiSaveFail", `保存新岗 AI 策略失败：${err.message}`, { msg: err.message }), { title: t("common.saveFailedTitle", "保存失败"), type: "error" });
  }
});

function bindFilterSegButtons() {
  document.querySelectorAll(".seg-btn[data-filter]").forEach((btn) => {
    if (btn.dataset.boundSeg === "1") return;
    btn.dataset.boundSeg = "1";
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn[data-filter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeFilter = btn.dataset.filter;
      state.currentPage = 1;
      renderCityFilterOptions();
      renderJobList(true);
      renderInspector(false);
    });
  });
}
bindFilterSegButtons();

function syncSearchScopeBtn() {
  if (!els.btnSearchScope) return;
  const isFull = state.searchScope === "all";
  els.btnSearchScope.textContent = isFull ? t("search.scopeTitleAll", "含JD全文") : t("search.scopeTitle", "标题/公司");
  els.btnSearchScope.classList.toggle("is-full", isFull);
  els.btnSearchScope.title = isFull
    ? t("search.scopeTipAll", "当前匹配标题、公司、JD 全文与巡检来源词，点击切回精准「标题/公司」")
    : t("search.scopeTipTitle", "当前仅精准匹配岗位标题与公司名（短英文词启用词边界防误命中），点击切换含 JD 全文搜索");
  if (els.jobSearchInput) {
    els.jobSearchInput.placeholder = isFull
      ? t("search.placeholderAll", "搜标题 / 公司 / 地址 / JD 全文（按 / 聚焦）")
      : t("search.placeholderTitle", "搜岗位标题 / 公司名（按 / 聚焦）");
  }
}
syncSearchScopeBtn();

els.btnSearchScope?.addEventListener("click", () => {
  state.searchScope = state.searchScope === "title" ? "all" : "title";
  state.currentPage = 1;
  syncSearchScopeBtn();
  renderJobList(true);
  renderInspector(false);
});

document.querySelectorAll(".slice-pill[data-quick-slice]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const kind = btn.dataset.quickSlice;
    if (kind === "customer") state.quickCustomer = !state.quickCustomer;
    else if (kind === "high") state.quickHighScore = !state.quickHighScore;
    else if (kind === "salary") state.quickIdealSalary = !state.quickIdealSalary;
    state.currentPage = 1;
    syncQuickSliceUi();
    renderJobList(true);
    renderInspector(false);
  });
});

const dateMode = document.getElementById("job-date");
const dateRange = document.getElementById("job-range");
const dateFrom = document.getElementById("job-from");
const dateTo = document.getElementById("job-to");
for (const input of [dateMode, dateFrom, dateTo]) {
  input.addEventListener("change", () => {
    if (!input.reportValidity()) return;
    state.dateMode = dateMode.value;
    dateRange.hidden = state.dateMode !== "custom";
    state.dateFrom = dateTo.min = dateFrom.value;
    state.dateTo = dateFrom.max = dateTo.value;
    state.currentPage = 1;
    updateFilterIndicator();
    renderJobList(true);
    renderInspector(false);
  });
}

function quickPreferences(settings = {}) {
  const score = Number(settings.quick_score_min);
  const min = Number(settings.target_salary_min_k);
  const max = Number(settings.target_salary_max_k);
  return {
    customer: settings.quick_customer === "true",
    high: Number.isInteger(score) && score >= 1 && score <= 100 ? score : 0,
    salary: settings.quick_salary !== "false" && min > 0 && Number.isFinite(max) && max >= min,
  };
}

function syncQuickSliceUi() {
  const prefs = quickPreferences(state.data?.settings);
  if (!prefs.customer) state.quickCustomer = false;
  if (!prefs.high) state.quickHighScore = false;
  if (!prefs.salary) state.quickIdealSalary = false;
  document.querySelectorAll(".slice-pill[data-quick-slice]").forEach((btn) => {
    const kind = btn.dataset.quickSlice;
    btn.hidden = !prefs[kind];
    if (kind === "high") btn.textContent = t("slice.high", `高分 ≥${prefs.high}`, { n: prefs.high });
    const on = kind === "customer" ? state.quickCustomer : kind === "high" ? state.quickHighScore : state.quickIdealSalary;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

els.btnResetListFilters?.addEventListener("click", () => {
  state.searchText = "";
  if (els.jobSearchInput) els.jobSearchInput.value = "";
  state.cityFilter = "all";
  if (els.jobCityFilter) els.jobCityFilter.value = "all";
  state.commuteMaxMin = "all";
  if (els.jobCommuteFilter) els.jobCommuteFilter.value = "all";
  state.platformFilter = "all";
  state.expFilter = "all";
  state.aiFilter = "all";
  state.riskFilter = "all";
  if (els.jobPlatformFilter) els.jobPlatformFilter.value = "all";
  if (els.jobExpFilter) els.jobExpFilter.value = "all";
  if (els.jobAiFilter) els.jobAiFilter.value = "all";
  if (els.jobRiskFilter) els.jobRiskFilter.value = "all";
  syncPlatformStripUi();
  state.quickCustomer = false;
  state.dateMode = dateMode.value = "all";
  state.dateFrom = dateFrom.value = dateFrom.max = "";
  state.dateTo = dateTo.value = dateTo.min = "";
  dateRange.hidden = true;
  state.quickHighScore = false;
  state.quickIdealSalary = false;
  state.currentPage = 1;
  syncQuickSliceUi();
  updateFilterIndicator();
  renderJobList(true);
  renderInspector(false);
});

function syncPlatformStripUi() {
  if (!els.jobPlatformStrip) return;
  els.jobPlatformStrip.querySelectorAll("[data-job-plat]").forEach((b) => {
    b.classList.toggle("active", b.dataset.jobPlat === state.platformFilter);
  });
}

els.jobPlatformStrip?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-job-plat]");
  if (!btn) return;
  state.platformFilter = btn.dataset.jobPlat || "all";
  if (els.jobPlatformFilter && ["all", "boss", "zhaopin", "official"].includes(state.platformFilter)) {
    els.jobPlatformFilter.value = state.platformFilter;
  }
  syncPlatformStripUi();
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobPlatformFilter?.addEventListener("change", () => {
  state.platformFilter = els.jobPlatformFilter.value || "all";
  syncPlatformStripUi();
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobExpFilter?.addEventListener("change", () => {
  state.expFilter = els.jobExpFilter.value || "all";
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobAiFilter?.addEventListener("change", () => {
  state.aiFilter = els.jobAiFilter.value || "all";
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobRiskFilter?.addEventListener("change", () => {
  state.riskFilter = els.jobRiskFilter.value || "all";
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

let searchDebounceTimer = null;
els.jobSearchInput.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    state.searchText = els.jobSearchInput.value.trim().toLowerCase();
    state.currentPage = 1;
    renderJobList(true);
    renderInspector(false);
  }, 110);
});

els.jobCityFilter?.addEventListener("change", () => {
  state.cityFilter = els.jobCityFilter.value;
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobCommuteFilter.addEventListener("change", () => {
  state.commuteMaxMin = els.jobCommuteFilter.value;
  state.currentPage = 1;
  renderJobList(true);
  renderInspector(false);
  updateFilterIndicator();
});

els.jobSortSelect.addEventListener("change", () => {
  state.sortBy = els.jobSortSelect.value;
  state.currentPage = 1;
  renderJobList(false);
  updateFilterIndicator();
});

function activeFilterCount() {
  let n = 0;
  if (state.quickCustomer) n += 1;
  if (state.quickHighScore) n += 1;
  if (state.quickIdealSalary) n += 1;
  if (state.dateMode && state.dateMode !== "all") n += 1;
  if (state.cityFilter && state.cityFilter !== "all") n += 1;
  if (state.platformFilter && state.platformFilter !== "all") n += 1;
  if (state.expFilter && state.expFilter !== "all") n += 1;
  if (state.aiFilter && state.aiFilter !== "all") n += 1;
  if (state.riskFilter && state.riskFilter !== "all") n += 1;
  if (state.commuteMaxMin && state.commuteMaxMin !== "all") n += 1;
  if (state.sortBy !== "match") n += 1;
  return n;
}

function updateFilterIndicator() {
  const count = activeFilterCount();
  const active = count > 0;
  if (els.filterCountDot) els.filterCountDot.hidden = !active;
  if (els.filtersState) {
    els.filtersState.textContent = active
      ? t("filters.stateActive", `已启用 ${count} 项条件`, { n: count })
      : t("filters.stateNone", "未启用筛选条件");
  }
  if (els.btnToggleFilters) {
    els.btnToggleFilters.title = active
      ? t("filters.btnActiveTitle", `已启用 ${count} 项筛选条件`, { n: count })
      : t("filters.btnTitle", "筛选岗位");
  }
}

function syncWatchlistFromSettings(settings = {}) {
  try {
    const arr = JSON.parse(settings.watchlist_keywords || "[]");
    if (Array.isArray(arr)) {
      const cleaned = [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
      state.watchlist = cleaned;
      if (!state.watchlistInitialized) {
        state.selectedWatchlist = new Set(cleaned);
        state.watchlistInitialized = true;
      } else {
        const kept = [...state.selectedWatchlist].filter((kw) => cleaned.includes(kw));
        state.selectedWatchlist = new Set(kept);
      }
    }
  } catch {
    state.watchlist = [];
    state.selectedWatchlist = new Set();
  }
}

async function refreshState() {
  const data = await api("/api/state");
  state.data = data;
  state.jobDetailCache.clear();
  if (data.version) els.versionTag.textContent = `v${data.version}`;
  syncWatchlistFromSettings(data.settings);
  setWorkerBusy(Boolean(data.activeLock || data.patrolRunning), data.activeLock?.label || (data.patrolRunning ? t("worker.patrolRunning", "每日巡检中...") : ""));
  applyLocaleFromState(data);
  if (!state.selectedJobId && data.jobs?.length > 0) {
    const firstVisible = getFilteredSortedJobs()[0];
    const firstPass = firstVisible || data.jobs.find((j) => (j.filter_status || "PASS") === "PASS") || data.jobs[0];
    state.selectedJobId = firstPass.id;
  }
  renderAll();
}

let jobsRefreshInFlight = false;

async function refreshJobsData() {
  if (jobsRefreshInFlight) return;
  jobsRefreshInFlight = true;
  const btn = els.btnRefreshJobs;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.textContent = t("jobs.refreshing", "刷新中...");
  }
  try {
    await refreshState();
    const count = state.data?.jobs?.length ?? 0;
    els.liveLogLatest.textContent = t("jobs.refreshedLog", `已刷新岗位数据（共 ${count} 个岗位）`, { n: count });
    showToast(t("jobs.refreshedToast", `岗位数据已刷新（共 ${count} 个岗位）`, { n: count }), { type: "success" });
  } catch (err) {
    appAlert(t("jobs.refreshFail", `刷新失败：${err.message}`, { msg: err.message }), { title: t("jobs.refreshFailTitle", "刷新失败"), type: "error" });
  } finally {
    jobsRefreshInFlight = false;
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      btn.textContent = t("jobs.refresh", "刷新");
    }
  }
}

els.btnRefreshJobs?.addEventListener("click", refreshJobsData);

async function loadEgoProfiles() {
  try {
    const res = await api("/api/ego/profiles");
    state.egoProfiles = res.profiles || [];
  } catch {
    state.egoProfiles = [
      { id: "Profile 1", name: "Profile 1", isDefault: true },
    ];
  }
  renderProfileSelectors();
}

function getPrimaryProfileId() {
  return state.data?.tracks?.[0]?.profile_id || "Profile 1";
}

function profileDisplayName(profileId) {
  const tr = (state.data?.tracks || []).find((t) => t.profile_id === profileId);
  if (tr?.profile_name) return tr.profile_name === "默认账号" ? t("common.defaultAccount", "默认账号") : tr.profile_name;
  const ep = (state.egoProfiles || []).find((p) => p.id === profileId);
  return ep?.name || profileId || t("common.mainAccount", "主力账号");
}

// Backend seed/profile/mode labels are zh data; map them by key at render
// time so a late locale switch relabels dropdowns too.
const presetLabel = (p) => t(`preset.${p.key}`, p.label);
const presetDesc = (p) => t(`presetDesc.${p.key}`, p.desc || "");
const riskLabel = (m) => t(`risk.${m.key}`, m.label);
const riskDesc = (m) => t(`riskDesc.${m.key}`, m.desc || "");
const expLabel = (m) => t(`exp.${m.key}`, m.label);
const llmPresetLabel = (p) => t(`llmpreset.${p.key}`, p.label);

// "全国" (code 100010000) is the backend's nationwide city constant.
function cityDisplayName(name) {
  const n = String(name || "");
  return n === "全国" ? t("common.national", "全国") : n;
}

// Backend keyword placeholder for unmatched patrol sources.
function kwDisplayName(kw) {
  return kw === "未知来源" ? t("funnel.unknownSource", "未知来源") : kw;
}

// Backend seed account name; display mapping only — saved values stay raw.
function profileListName(name) {
  return name === "默认账号" ? t("common.defaultAccount", "默认账号") : name;
}

function getBatchSelectableJobs() {
  const activeProfileId = getPrimaryProfileId();
  return getFilteredSortedJobs().filter((j) => {
    if (j.filter_status === "FILTERED" || j.blacklisted) return false;
    if (CONTACTED_STATUSES.has(j.status)) return false;
    if ((j.company_history || []).some((h) => !h.profile_id || h.profile_id === activeProfileId)) return false;
    return true;
  });
}

function updateBatchBarUi() {
  if (!els.batchDeliverBar || !els.btnToggleBatch) return;
  els.batchDeliverBar.hidden = !state.batchMode;
  els.btnToggleBatch.classList.toggle("active", state.batchMode);
  els.btnToggleBatch.textContent = state.batchMode ? t("batch.exit", "退出多选") : t("filters.batch", "多选批量投递");
  // 未配置 AI 模型时批量不套用系统模板：隐藏话术类型，改为一条手写内容。
  const llmReady = Boolean(state.data?.llmConfigured);
  if (els.batchStyleWrap) els.batchStyleWrap.hidden = !llmReady;
  if (els.batchGreetingWrap) els.batchGreetingWrap.hidden = llmReady;

  const count = state.batchSelectedIds.size;
  if (els.batchSelectedCount) els.batchSelectedCount.textContent = String(count);
  document.querySelectorAll("[data-batch-top]").forEach((btn) => {
    btn.classList.toggle("active", count > 0 && Number(btn.dataset.batchTop) === state.batchQuickLimit);
  });
  if (els.btnBatchDeliver) {
    els.btnBatchDeliver.disabled = state.batchRunning || count === 0;
    els.btnBatchDeliver.textContent = state.batchRunning
      ? t("batch.deliverRunning", "批量投递中...")
      : t("batch.deliver", `批量打招呼 (${count})`, { n: count });
  }
  if (els.btnBatchFavorite) {
    els.btnBatchFavorite.disabled = state.batchRunning || count === 0;
  }
  if (els.btnBatchStop) els.btnBatchStop.hidden = !state.batchRunning;

  if (els.batchProfileSelect && state.data) {
    const tracks = state.data.tracks || [];
    const pool = tracks.length ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name })) : [{ id: getPrimaryProfileId(), name: t("common.mainAccount", "主力账号") }];
    const prev = els.batchProfileSelect.value;
    const selectedId = pool.some((p) => p.id === prev) ? prev : pool[0].id;
    els.batchProfileSelect.innerHTML = pool.map((p) => {
      const tr = tracks.find((t) => t.profile_id === p.id);
      const qTxt = tr ? ` (${tr.today_delivered}/${tr.daily_limit || 150}${tr.breaker_active ? t("common.paused", " 暂停") : ""})` : "";
      return `<option value="${esc(p.id)}" ${selectedId === p.id ? "selected" : ""}>${esc(profileDisplayName(p.id))}${esc(qTxt)}</option>`;
    }).join("");
  }
  if (els.batchSendImgChk && state.data) {
    const hasImg = Boolean(state.data.resume_image?.exists);
    els.batchSendImgChk.disabled = !hasImg;
    if (!hasImg) els.batchSendImgChk.checked = false;
  }
}

function renderAll() {
  if (!state.data) return;
  syncQuickSliceUi();
  syncAutoGreetUi();
  syncPatrolAdvancedUi();
  renderSidebarSummary();
  renderActiveView();
}

function renderCityFilterOptions() {
  if (!els.jobCityFilter || !state.data) return;
  const tabJobs = getJobsInActiveTab();
  const cityCounts = new Map();
  for (const j of tabJobs) {
    const c = String(j.city || "").replace(/市$/, "").trim();
    if (!c) continue;
    cityCounts.set(c, (cityCounts.get(c) || 0) + 1);
  }
  if (state.cityFilter && state.cityFilter !== "all" && !cityCounts.has(state.cityFilter)) {
    state.cityFilter = "all";
  }
  const orderedCities = [...cityCounts.entries()].sort((a, b) => b[1] - a[1]);
  const prevCity = state.cityFilter || "all";
  els.jobCityFilter.innerHTML = `<option value="all">${t("filters.allCities", `全部城市 (${tabJobs.length})`, { n: tabJobs.length })}</option>`
    + orderedCities.map(([c, cnt]) => `<option value="${esc(c)}" ${prevCity === c ? "selected" : ""}>${esc(c)} (${cnt})</option>`).join("");
}

function renderCitySelectControl() {
  if (!els.scrapeCity || !state.data) return;
  const opts = state.data.city_options || [{ code: "100010000", name: t("common.national", "全国") }];
  const curVal = els.scrapeCity.dataset.initialized === "1"
    ? els.scrapeCity.value
    : (state.data.settings?.search_city || "100010000");
  els.scrapeCity.innerHTML = opts
    .map((c) => `<option value="${esc(c.code)}" ${c.code === curVal ? "selected" : ""}>${esc(cityDisplayName(c.name))}</option>`)
    .join("");
  els.scrapeCity.dataset.initialized = "1";
}

const LEGACY_PRESET_TAG_IDS = new Set([
  "voice_ai",
  "high_conc",
  "ai_fe",
  "agent_rag",
  "ai_pm",
  "growth_roi",
  "aigc_design",
]);

function getUserCustomTags() {
  const raw = state.data?.settings?.custom_smart_tags;
  if (!raw) return [];
  const presetIds = new Set([
    ...LEGACY_PRESET_TAG_IDS,
    ...(state.data?.profile_presets || []).flatMap((p) => (p.defaultSmartTags || []).map((t) => String(t?.id || ""))),
  ]);
  try {
    const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((t, idx) => ({
        id: String(t?.id || `tag_${idx + 1}`),
        label: String(t?.label || "").trim(),
        keywords: Array.isArray(t?.keywords) ? t.keywords.map((k) => String(k).trim()).filter(Boolean) : [],
      }))
      .filter((t) => t.label && t.keywords.length > 0 && !presetIds.has(t.id));
  } catch {
    return [];
  }
}

function currentPatrolCityName() {
  return cityDisplayName(els.scrapeCity?.selectedOptions?.[0]?.textContent?.trim())
    || cityDisplayName((state.data?.city_options || []).find((c) => c.code === state.data?.settings?.search_city)?.name)
    || t("common.national", "全国");
}

function currentPatrolMaxPer() {
  return Math.max(1, Number(els.scrapeMax?.value || state.data?.settings?.scrape_max_jobs || 10));
}

function updateQuickPlanHint() {
  if (!els.patrolPlanHintQuick) return;
  const q = (els.scrapeQuery?.value || "").trim() || state.watchlist[0] || "";
  const cityOpt = currentPatrolCityName();
  const maxPer = currentPatrolMaxPer();
  els.patrolPlanHintQuick.textContent = q
    ? t("patrol.quickPlanReady", `快采「${q}」· ${cityOpt} · 最多 ${maxPer} 条 · 不改巡检词`, { q, city: cityOpt, max: maxPer })
    : t("patrol.quickPlanEmpty", "请输入岗位关键词后开始快采");
  els.patrolPlanHintQuick.title = els.patrolPlanHintQuick.textContent;
}

function updatePatrolSummaryPill() {
  const cityOpt = currentPatrolCityName();
  const selectedCount = state.selectedWatchlist.size;
  const totalCount = state.watchlist.length;
  const maxPer = currentPatrolMaxPer();
  if (els.patrolSummaryPill) {
    els.patrolSummaryPill.textContent = selectedCount > 0
      ? t("patrol.summaryWords", `${cityOpt} · ${selectedCount}词 · 每词${maxPer}条`, { city: cityOpt, n: selectedCount, m: maxPer })
      : (totalCount > 0
        ? t("patrol.summaryNoneSelected", `${cityOpt} · 未勾选巡检词`, { city: cityOpt })
        : t("patrol.summaryNoWords", `${cityOpt} · 未设巡检词`, { city: cityOpt }));
  }
  if (els.patrolKwCount) {
    els.patrolKwCount.textContent = t("patrol.kwSelected", `已选 ${selectedCount} / ${totalCount}`, { a: selectedCount, b: totalCount });
  }
  if (els.patrolTabBadge) {
    els.patrolTabBadge.textContent = t("patrol.tabBadge", `${selectedCount} 词`, { n: selectedCount });
  }
  if (els.patrolPlanHint) {
    els.patrolPlanHint.textContent = selectedCount > 0
      ? t("patrol.planReady", `本次将巡检「${cityOpt}」的 ${selectedCount} 个关键词，每词最多 ${maxPer} 条（上限约 ${selectedCount * maxPer} 条）`, { city: cityOpt, n: selectedCount, max: maxPer, total: selectedCount * maxPer })
      : t("patrol.planEmpty", "请至少勾选 1 个巡检关键词后开始巡检");
  }
  if (els.btnPatrolRunDrawer) {
    els.btnPatrolRunDrawer.disabled = selectedCount === 0 || Boolean(els.btnPatrol?.disabled);
  }
  updateQuickPlanHint();
}

// 自定义专题标签只在用户自己在设置里填了才出现；预设标签（语音/外呼等）不再展示。
function renderCustomTagChips(eligible = []) {
  if (!els.customTagChips || !els.customTagsGroup) return;
  const tags = getUserCustomTags();
  if (state.activeFilter.startsWith("SMART:")) {
    const tid = state.activeFilter.slice("SMART:".length);
    if (!tags.some((t) => t.id === tid)) {
      state.activeFilter = "ALL";
      document.querySelector('.seg-btn[data-filter="ALL"]')?.classList.add("active");
    }
  }
  els.customTagsGroup.hidden = tags.length === 0;
  els.customTagChips.innerHTML = tags.map((t) => {
    const filterKey = `SMART:${t.id}`;
    const cnt = eligible.filter((j) => Array.isArray(j.smart_tag_ids) && j.smart_tag_ids.includes(t.id)).length;
    const isAct = state.activeFilter === filterKey;
    return `<button type="button" class="watch-chip ${isAct ? "active" : ""}" data-custom-tag="${esc(filterKey)}">${esc(t.label)} <span>${cnt}</span></button>`;
  }).join("");
  els.customTagChips.querySelectorAll("[data-custom-tag]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeFilter = state.activeFilter === btn.dataset.customTag ? "ALL" : btn.dataset.customTag;
      document.querySelectorAll(".seg-btn[data-filter]").forEach((b) => {
        b.classList.toggle("active", b.dataset.filter === state.activeFilter);
      });
      renderCustomTagChips(eligible);
      renderCityFilterOptions();
      renderJobList();
      renderInspector(false);
    });
  });
}

function renderSidebarSummary() {
  const { jobs, tracks, settings, logs = [] } = state.data;
  const eligible = jobs.filter((j) => (j.filter_status || "PASS") === "PASS" && !CONTACTED_STATUSES.has(j.status));
  const contacted = jobs.filter((j) => CONTACTED_STATUSES.has(j.status));
  const filtered = jobs.filter((j) => j.filter_status === "FILTERED");

  els.navJobsCount.textContent = eligible.length;
  if (els.navDeliveriesCount) {
    const deliveredJobsCount = Math.max(
      contacted.length,
      new Set(logs.filter((l) => l.status === "DELIVERED" || l.status === "DRAFT").map((l) => l.job_id)).size
    );
    els.navDeliveriesCount.textContent = deliveredJobsCount;
  }
  els.cntAll.textContent = eligible.length;
  if (els.cntFavorites) els.cntFavorites.textContent = jobs.filter((j) => j.is_favorite && j.filter_status !== "CHAT_ONLY").length;
  renderCustomTagChips(eligible);
  renderCitySelectControl();

  els.cntContacted.textContent = contacted.length;
  els.cntFiltered.textContent = filtered.length;
  // 未填居住地时彻底隐藏所有通勤选项。
  const hasHome = Boolean(String(settings?.home_address || "").trim());
  if (els.jobCommuteFilterWrap) els.jobCommuteFilterWrap.hidden = !hasHome;
  if (els.jobSortCommuteOpt) els.jobSortCommuteOpt.hidden = !hasHome;
  if (els.btnCalcCommute) els.btnCalcCommute.hidden = !hasHome;
  if (!hasHome) {
    state.commuteMaxMin = "all";
    if (state.sortBy === "commute") {
      state.sortBy = "match";
      if (els.jobSortSelect) els.jobSortSelect.value = "match";
    }
  }
  if (els.scrapeQuery && !els.scrapeQuery.value.trim() && state.watchlist.length > 0) {
    els.scrapeQuery.placeholder = t("patrol.quickPlaceholder", `输入岗位词快采（默认：${state.watchlist[0]}）`, { kw: state.watchlist[0] });
  }
  renderCityFilterOptions();
  updateFilterIndicator();
  updatePatrolSummaryPill();
  els.btnPurgeFiltered.hidden = state.activeFilter !== "FILTERED" || filtered.length === 0;

  const t1 = tracks[0];
  const pq = state.data?.platform_quotas || {};
  if (t1 && els.sideALabel && els.sideAQuota) {
    const bossQ = pq.boss;
    const limit = Number(bossQ?.limit || t1.daily_limit) || 150;
    const used = Number(bossQ?.used ?? t1.today_delivered) || 0;
    els.sideALabel.textContent = t("sidebar.todayGreet", "Boss 今日打招呼");
    els.sideAQuota.textContent = t("common.quota", `${used} / ${limit}${t1.breaker_active ? t("common.paused", " 暂停") : ""}`, { used, limit, paused: t1.breaker_active ? t("common.paused", " 暂停") : "" });
    const fill = document.getElementById("side-quota-fill");
    if (fill) fill.style.width = `${Math.min(100, Math.round((used / limit) * 100))}%`;
  }
  if (els.sideMultiQuotas) {
    const zl = pq.zhaopin || { used: 0, limit: 50 };
    const j51 = pq.job51 || { used: 0, limit: 40 };
    const nc = pq.nowcoder || { used: 0, limit: 30 };
    const lp = pq.liepin || { used: 0, limit: 40 };
    const off = pq.official || { used: 0, limit: 0 };
    els.sideMultiQuotas.innerHTML = `
      <div class="side-mini-quota-row"><span>${esc(t("plat.zhaopin.short", "智联"))}</span><strong>${zl.used} / ${zl.limit}</strong></div>
      <div class="side-mini-quota-row"><span>51job</span><strong>${j51.used || 0} / ${j51.limit || 40}</strong></div>
      <div class="side-mini-quota-row"><span>${esc(t("plat.nowcoder.short", "牛客"))}</span><strong>${nc.used || 0} / ${nc.limit || 30}</strong></div>
      <div class="side-mini-quota-row"><span>${esc(t("plat.liepin.short", "猎聘"))}</span><strong>${lp.used || 0} / ${lp.limit || 40}</strong></div>
      <div class="side-mini-quota-row"><span>${esc(t("plat.official.short", "官网"))}</span><strong>${off.used || 0}</strong></div>
    `;
  }
  if (els.sideConcurrencyNote) {
    const conc = state.data?.browser_concurrency || 2;
    els.sideConcurrencyNote.textContent = t("sidebar.concurrency", `并发上限：${conc} 浏览器（无图节流）`, { n: conc });
  }

  const st = state.data?.scrape_telemetry;
  const today = new Date().toLocaleDateString("sv-SE");
  if (st && st.today_ran) {
    const quotaText = st.today_quota_filled
      ? t("sidebar.quotaFilled", `今日已抓满 (${st.today_patrol_scanned}/${st.planned_quota})`, { a: st.today_patrol_scanned, b: st.planned_quota })
      : t("sidebar.quotaProgress", `今日已抓 ${st.today_patrol_scanned}/${st.planned_quota}`, { a: st.today_patrol_scanned, b: st.planned_quota });
    els.sidePatrolStatus.textContent = t("sidebar.patrolLine", `巡检：${quotaText}`, { s: quotaText });
  } else if (settings?.last_daily_check_date === today) {
    els.sidePatrolStatus.textContent = t("sidebar.patrolDone", "今日巡检：已完成");
  } else {
    els.sidePatrolStatus.textContent = settings?.daily_check_enabled === "true"
      ? t("sidebar.autoPatrol", `自动巡检：${settings.daily_check_time || "09:30"}`, { t: settings.daily_check_time || "09:30" })
      : t("sidebar.patrolManual", "巡检：手动触发");
  }
  if (els.sideScrapeRetention && st) {
    els.sideScrapeRetention.textContent = t("sidebar.retention", `今日新 ${st.today_new_count} 留 ${st.today_new_kept} · 累计留 ${st.total_kept} →`, { a: st.today_new_count, b: st.today_new_kept, c: st.total_kept });
  }
}

function renderWatchlistChips() {
  if (!els.watchlistChips) return;
  els.watchlistChips.innerHTML = state.watchlist.length
    ? state.watchlist
      .map((kw) => {
        const active = state.selectedWatchlist.has(kw);
        return `
          <span class="watch-chip ${active ? "active" : ""}" data-toggle-kw="${esc(kw)}" role="checkbox" aria-checked="${active}" tabindex="0">
            <span class="chip-check" aria-hidden="true">${active ? "✓" : ""}</span>
            <span>${esc(kw)}</span>
            <button type="button" class="chip-del" data-remove-kw="${esc(kw)}" aria-label="${esc(t("patrol.removeKwAria", "移除关键词"))}">×</button>
          </span>
        `;
      })
      .join("")
    : `<span class="muted">${t("watchlist.chipsEmpty", "暂无巡检关键词，请在右侧输入并添加")}</span>`;

  els.watchlistChips.querySelectorAll("[data-toggle-kw]").forEach((el) => {
    const toggleKw = () => {
      const kw = el.dataset.toggleKw;
      if (state.selectedWatchlist.has(kw)) {
        state.selectedWatchlist.delete(kw);
      } else {
        state.selectedWatchlist.add(kw);
      }
      renderWatchlistChips();
    };
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-remove-kw]")) return;
      toggleKw();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleKw();
      }
    });
  });

  els.watchlistChips.querySelectorAll("[data-remove-kw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kw = btn.dataset.removeKw;
      if (state.watchlist.length <= 1) return;
      state.watchlist = state.watchlist.filter((k) => k !== kw);
      state.selectedWatchlist.delete(kw);
      renderWatchlistChips();
    });
  });

  updatePatrolSummaryPill();
}

function renderProfileSelectors() {
  const tracks = state.data?.tracks || [];
  const list = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }))
    : [{ id: getPrimaryProfileId(), name: t("common.mainAccount", "主力账号") }];
  const options = list.map((p, idx) => {
    const v = `single:${p.id}`;
    return `<option value="${esc(v)}" ${idx === 0 ? "selected" : ""}>${t("common.mainAccountOption", `主力账号 · ${esc(profileDisplayName(p.id))}`, { name: esc(profileDisplayName(p.id)) })}</option>`;
  });
  els.scrapeMode.innerHTML = options.join("");
}

function getWelfareTags(job = {}) {
  const raw = job.welfare_tags ?? job.external_meta?.welfare_tags ?? job.parsed?.welfare_tags;
  return Array.isArray(raw) ? raw.map((t) => String(t || "").trim()).filter(Boolean) : [];
}

function greetingUnits(text) {
  const value = String(text || "").trim();
  return Math.ceil((value.length + value.replace(/[\x00-\xff]/g, "").length) / 2);
}

function getUserQuickGreetings() {
  const raw = state.data?.settings?.user_quick_greetings;
  if (!raw) return [];
  try {
    const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return [];
    return arr.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 3);
  } catch {
    return [];
  }
}

function commuteText(job) {
  const c = job?.commute;
  if (c?.status === "CROSS_CITY") return t("commute.far", "异地");
  if (c?.status === "CITY_UNKNOWN") return t("commute.unknown", "城市待确认");
  if (!c || c.status !== "DONE" || c.effective_min == null) return "";
  if (c.effective_min >= 900 || c.tier_label === "异地/超远") return t("commute.far", "异地");
  const mode = c.mode === "bike" ? t("commute.bike", "骑行") : c.mode === "drive" ? t("commute.drive", "驾车") : t("commute.transit", "公交地铁");
  return t("commute.summary", `${mode} ${c.effective_min} 分`, { mode, min: c.effective_min });
}

function deliveryBadgeHtml(job) {
  const imgDel = job.tailored_resume?.image_delivery;
  if (imgDel === "SENT") return t("job.deliverySentImg", "已发文字+图片");
  if (CONTACTED_STATUSES.has(job.status)) return statusLabel(job.status) || t("job.deliveryContacted", "已沟通");
  return statusLabel(job.status);
}

function deliveryStatusClass(job) {
  const imgDel = job.tailored_resume?.image_delivery;
  const st = String(job.status || "").toUpperCase();
  if (st === "INTERVIEW") return "status-interview";
  if (st === "REPLIED") return "status-replied";
  if (imgDel === "SENT" || st === "DELIVERED" || st === "PREPARED") return "status-sent";
  if (st === "NEW") return "status-new";
  if (st === "DRAFT") return "status-draft";
  if (st === "REJECTED" || st === "SKIP") return "status-closed";
  return "status-neutral";
}

const ROW_OUTSOURCE_VENDORS = [
  "软通", "中软", "博彦", "文思海辉", "法本", "德科", "科锐", "诚迈",
  "华钦", "佰钧成", "润和", "宇信", "长亮", "神州信息", "东软", "柯莱特",
  "中电金信", "高伟达", "新致软件", "信雅达", "赢时胜", "亿达", "微创软件",
];

function rowRiskBadgeHtml(job) {
  if (!job || job.filter_status === "FILTERED") return "";
  const company = String(job.company_name || "");
  const title = String(job.job_title || "");
  const jd = String(job.jd_text || job.jd_snippet || "");
  const negStrip = /(?:绝非|并非|不是|不做|不涉及|没有|无需|不用|非|不|无|免|零)\s*(?:外包|驻场|人力外派|劳务派遣|外派|驻点|外协|OD)/gi;
  const cleanedTitle = title.replace(negStrip, "");
  const cleanedText = `${cleanedTitle} ${jd.replace(negStrip, "")}`;
  const isOutsourceVendor = ROW_OUTSOURCE_VENDORS.some((v) => company.includes(v));
  const isOutsourceText = /(?:外包|驻场|人力外派|劳务派遣|外派至|驻点|外协)/.test(cleanedText)
    || /(?:^|[^a-z0-9])od(?:[^a-z0-9]|$)/i.test(cleanedTitle)
    || /华为\s*od/i.test(cleanedText);
  if (isOutsourceVendor || isOutsourceText) {
    return `<span class="job-row-risk is-outsource" title="${esc(t("job.outsourceTitle", "识别到外包/驻场特征，建议重点核查用工形式与企业背调"))}">${t("job.outsource", "外包预警")}</span>`;
  }
  if (String(job.zone || "").toUpperCase() === "RED") {
    return `<span class="job-row-risk is-red" title="${esc(t("job.highRiskTitle", "企业风险等级偏高，建议先查看右侧企业背调"))}">${t("job.highRisk", "高风险提示")}</span>`;
  }
  return "";
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getSearchTokens(rawQuery) {
  return String(rawQuery || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function tokenMatchesText(haystackLower, token) {
  // Short pure-ASCII tokens (e.g. "ai", "go", "qa", "ui", "pm") use ASCII word boundary
  // so "ai" matches "AI测试" / "软件测试（ai）" but NEVER falsely hits "email", "detail", "main", "daily".
  if (/^[a-z0-9]{1,3}$/i.test(token)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, "i");
    return re.test(haystackLower);
  }
  return haystackLower.includes(token);
}

function clientName(job) {
  const name = (job.customer_brand || "").trim();
  // BOSS commonly echoes the recruiting brand in customerBrandName.
  return (job.platform || "boss") === "boss" && name === job.company_name?.trim() ? "" : name;
}

function jobMatchesQuery(j, tokens, scope) {
  if (!tokens.length) return true;
  const titleCompany = `${j.job_title || ""} ${j.company_name || ""} ${j.customer_brand || ""}`.toLowerCase();
  const hay = scope === "all"
    ? `${titleCompany} ${j.work_address || ""} ${j.customer_address || ""} ${j.city || ""} ${j.matched_query || ""} ${j.jd_text || j.jd_snippet || ""} ${j.industry || ""} ${j.filter_reason || ""}`.toLowerCase()
    : titleCompany;
  return tokens.every((tok) => tokenMatchesText(hay, tok));
}

function highlightMatchHtml(rawText, query) {
  const safe = esc(rawText || "");
  const tokens = getSearchTokens(query);
  if (!tokens.length || !safe) return safe;
  let out = safe;
  for (const tok of tokens) {
    const escapedTok = escapeRegExp(esc(tok));
    if (!escapedTok) continue;
    if (/^[a-z0-9]{1,3}$/i.test(tok)) {
      const re = new RegExp(`(^|[^a-z0-9])(${escapedTok})(?=[^a-z0-9]|$)`, "gi");
      out = out.replace(re, `$1<mark class="kw-hl">$2</mark>`);
    } else {
      const re = new RegExp(`(${escapedTok})`, "gi");
      out = out.replace(re, `<mark class="kw-hl">$1</mark>`);
    }
  }
  return out;
}

function matchesCreatedDate(timestamp, today, {dateMode, dateFrom, dateTo}) {
  if (!dateMode || dateMode === "all") return true;
  const instant = new Date(timestamp);
  if (!timestamp || !Number.isFinite(instant.getTime())) return false;
  const day = instant.toLocaleDateString("sv-SE");
  if (dateMode === "custom") return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
  if (dateMode === "today") return day === today;
  // Calendar arithmetic on date-only labels avoids DST transitions.
  const age = (Date.parse(today) - Date.parse(day)) / 86400000;
  return dateMode === "yesterday" ? age === 1 : age >= 0 && age < Number(dateMode);
}

function jobMatchesSecondaryFilters(j, todayStr, tokens) {
  if (state.platformFilter && state.platformFilter !== "all") {
    const jp = j.platform || "boss";
    if (state.platformFilter === "other") {
      if (jp !== "job51" && jp !== "nowcoder" && jp !== "liepin") return false;
    } else if (jp !== state.platformFilter) {
      return false;
    }
  }
  if (state.expFilter && state.expFilter !== "all") {
    const exp = String(j.experience_req || "");
    if (state.expFilter === "1-3" && !/(?:1-3|1～3|1年以上|经验不限|不限)/.test(exp)) return false;
    if (state.expFilter === "3-5" && !/(?:3-5|3～5|3年以上)/.test(exp)) return false;
    if (state.expFilter === "5+" && !/(?:5-10|5年以上|10年以上)/.test(exp)) return false;
    if (state.expFilter === "fresh" && !/(?:应届|在校|实习|无需经验|经验不限)/.test(exp)) return false;
  }
  if (state.aiFilter && state.aiFilter !== "all") {
    const isAi = Boolean(j.ai_enriched || j.match?.ai_enriched);
    if (state.aiFilter === "ai_done" && !isAi) return false;
    if (state.aiFilter === "ai_pending" && isAi) return false;
  }
  if (state.riskFilter && state.riskFilter !== "all") {
    const zone = String(j.risk_zone || j.intel?.risk?.zone || "YELLOW").toUpperCase();
    if (state.riskFilter === "green" && zone !== "GREEN") return false;
    if (state.riskFilter === "no_red" && zone === "RED") return false;
  }
  if (state.cityFilter && state.cityFilter !== "all") {
    const jc = String(j.city || "").replace(/市$/, "").trim();
    if (jc !== state.cityFilter) return false;
  }
  if (state.commuteMaxMin !== "all") {
    const cap = Number(state.commuteMaxMin);
    const mins = j.commute?.status === "DONE" ? j.commute?.effective_min : null;
    if (mins == null || mins > cap) return false;
  }
  if (state.quickCustomer && !clientName(j)) return false;
  if (!matchesCreatedDate(j.created_at, todayStr, state)) return false;
  if (state.quickHighScore) {
    const isAi = Boolean(j.ai_enriched || j.match?.ai_enriched);
    const scoreVal = isAi ? (j.match?.ai_score ?? j.match_score ?? 0) : (j.match_score || 0);
    if (scoreVal < quickPreferences(state.data?.settings).high) return false;
  }
  if (state.quickIdealSalary) {
    if (!j.match?.salary_fit?.highlighted) return false;
  }
  if (tokens.length && !jobMatchesQuery(j, tokens, state.searchScope)) return false;
  return true;
}

function getJobsForTabKey(tabKey) {
  const all = state.data?.jobs || [];
  const activeProfileId = getPrimaryProfileId();
  return all.filter((j) => {
    const contacted = CONTACTED_STATUSES.has(j.status) || (Array.isArray(j.chat_messages) && j.chat_messages.length > 0);
    if (contacted && j.assigned_profile_id !== activeProfileId && j.source_profile_id !== activeProfileId) return false;
    if (tabKey === "FAVORITES") {
      return Boolean(j.is_favorite) && j.filter_status !== "CHAT_ONLY";
    }
    if (tabKey === "FILTERED") return j.filter_status === "FILTERED";
    if (tabKey === "CONTACTED") return CONTACTED_STATUSES.has(j.status);
    if ((j.filter_status || "PASS") !== "PASS") return false;
    // 「待看」只展示真正尚未沟通的新岗，避免已打招呼/HR已回复混在待看中造成干扰
    if (tabKey === "ALL" && CONTACTED_STATUSES.has(j.status)) return false;
    if (tabKey.startsWith("SMART:")) {
      const tagId = tabKey.slice("SMART:".length);
      return Array.isArray(j.smart_tag_ids) && j.smart_tag_ids.includes(tagId);
    }
    return true;
  });
}

function getJobsInActiveTab() {
  return getJobsForTabKey(state.activeFilter);
}

function hasActiveListNarrowing() {
  return Boolean(
    state.searchText
    || (state.platformFilter && state.platformFilter !== "all")
    || (state.expFilter && state.expFilter !== "all")
    || (state.aiFilter && state.aiFilter !== "all")
    || (state.riskFilter && state.riskFilter !== "all")
    || (state.cityFilter && state.cityFilter !== "all")
    || state.commuteMaxMin !== "all"
    || state.quickCustomer
    || state.dateMode !== "all"
    || state.quickHighScore
    || state.quickIdealSalary
  );
}

function getFilteredSortedJobs() {
  const todayStr = new Date().toLocaleDateString("sv-SE");
  const tokens = getSearchTokens(state.searchText);
  let list = getJobsInActiveTab().filter((j) => jobMatchesSecondaryFilters(j, todayStr, tokens));

  if (state.sortBy === "fav") {
    list = [...list].sort((a, b) =>
      (Number(Boolean(b.is_favorite)) - Number(Boolean(a.is_favorite))) ||
      (b.match_score || 0) - (a.match_score || 0) ||
      (b.match?.salary_fit?.rank || 0) - (a.match?.salary_fit?.rank || 0) ||
      b.id - a.id
    );
  } else if (state.sortBy === "match") {
    list = [...list].sort((a, b) =>
      (b.match_score || 0) - (a.match_score || 0) ||
      (b.match?.salary_fit?.rank || 0) - (a.match?.salary_fit?.rank || 0) ||
      b.id - a.id
    );
  } else if (state.sortBy === "commute") {
    list = [...list].sort((a, b) => {
      const am = a.commute?.status === "DONE" && a.commute.effective_min != null ? a.commute.effective_min : 9999;
      const bm = b.commute?.status === "DONE" && b.commute.effective_min != null ? b.commute.effective_min : 9999;
      return am - bm || (b.match_score || 0) - (a.match_score || 0);
    });
  } else if (state.sortBy === "recent") {
    list = [...list].sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")) || b.id - a.id);
  }
  return list;
}

function updateLiveListCounts(matchedCount) {
  const narrowing = hasActiveListNarrowing();
  const todayStr = new Date().toLocaleDateString("sv-SE");
  const tokens = getSearchTokens(state.searchText);

  const countTab = (key) => {
    const base = getJobsForTabKey(key);
    return narrowing ? base.filter((j) => jobMatchesSecondaryFilters(j, todayStr, tokens)).length : base.length;
  };
  if (els.cntAll) els.cntAll.textContent = countTab("ALL");
  if (els.cntFavorites) els.cntFavorites.textContent = countTab("FAVORITES");
  if (els.cntContacted) els.cntContacted.textContent = countTab("CONTACTED");
  if (els.cntFiltered) els.cntFiltered.textContent = countTab("FILTERED");

  const activeBaseCount = getJobsInActiveTab().length;
  if (els.listResultCount) {
    els.listResultCount.textContent = narrowing
      ? t("list.hit", `命中 ${matchedCount} / ${activeBaseCount} 岗`, { m: matchedCount, n: activeBaseCount })
      : t("list.count", `共 ${activeBaseCount} 岗`, { n: activeBaseCount });
    els.listResultCount.classList.toggle("is-filtered", narrowing);
  }
  if (els.btnResetListFilters) {
    els.btnResetListFilters.hidden = !narrowing;
  }
}

async function toggleJobFavorite(jobId) {
  const job = (state.data?.jobs || []).find((x) => x.id === jobId);
  if (!job) return;
  const nextFav = !Boolean(job.is_favorite);
  job.is_favorite = nextFav;
  const cached = state.jobDetailCache.get(jobId);
  if (cached) cached.is_favorite = nextFav;
  renderSidebarSummary();
  renderJobList();
  if (state.selectedJobId === jobId) {
    const inspBtn = document.getElementById("insp-fav-btn");
    if (inspBtn) {
      inspBtn.className = `btn ${nextFav ? "btn-fav-active" : "btn-secondary"} btn-xs`;
      inspBtn.textContent = nextFav ? t("action.favBtnActive", "已收藏") : t("action.favBtnIdle", "收藏");
    }
  }
  els.liveLogLatest.textContent = nextFav
    ? t("action.favDone", `已收藏「${job.company_name} · ${job.job_title}」，可在「已收藏」分类中查看`, { company: job.company_name, job: job.job_title })
    : t("action.unfavDone", `已取消收藏「${job.company_name} · ${job.job_title}」`, { company: job.company_name, job: job.job_title });
  try {
    await api(`/api/jobs/${jobId}`, {
      method: "PATCH",
      body: JSON.stringify({ is_favorite: nextFav, lightweight: true }),
    });
  } catch (err) {
    job.is_favorite = !nextFav;
    if (cached) cached.is_favorite = !nextFav;
    renderSidebarSummary();
    renderJobList();
    appAlert(t("action.favFail", `收藏操作失败：${err.message}`, { msg: err.message }), { title: t("action.favFailTitle", "收藏操作失败"), type: "error" });
  }
}

const JOB_LIST_PAGE_SIZE = 50;
let renderedJobsSnapshot = [];

function assessmentLabel(scope) {
  if (scope === "analysis") return t("score.match", "岗位匹配分（独立分析）");
  if (scope === "all") return t("score.overall", "综合推荐分（综合分析）");
  return t("score.legacy", "历史 AI 评分（类型未记录）");
}

function renderAssessments(match) {
  const dimensions = [
    ["core_responsibility", t("score.core", "核心职责"), 40],
    ["skill_match", t("score.skill", "技能实践"), 35],
    ["business_seniority", t("score.context", "业务与资历"), 25],
  ];
  return ["analysis", "all"].map(scope => {
    const item = match[scope + "_assessment"];
    if (!item || !Number.isFinite(item.score)) return "";
    const hint = scope === "analysis" ? t("score.fitHint", "对照岗位要求与简历") : t("score.allHint", "结合已核实的团队与业务场景，企业风险另列");
    const weights = item.ratings ? '<p class="muted">' + esc(t("score.weights", "职责与技能按要求逐项等权，业务场景 10 分、年限 10 分、学历 5 分。")) + '</p>' : "";
    const rows = dimensions.map(([id, label, max]) => {
      const points = item.rubric?.[id];
      const reason = item.deductions?.find(d => d.dimension === id)?.reason;
      const loss = points < max ? '（−' + (max - points) + '）' + esc(reason || t("score.noEvidence", "模型未说明具体依据")) : "";
      return '<li>' + esc(label) + ' ' + esc(points) + '/' + max + ' ' + loss + '</li>';
    }).join("");
    return '<details class="ai-probes-sub" open><summary><strong>' + esc(assessmentLabel(scope)) + ' · ' + item.score + '/100</strong></summary><p class="muted">' + esc(hint) + '</p>' + weights + '<ul>' + rows + '</ul></details>';
  }).join("");
}

function buildJobRowHtml(j, hasHome) {
  const selected = j.id === state.selectedJobId;
  const checked = state.batchSelectedIds.has(j.id);
  const isFav = Boolean(j.is_favorite);
  const isFiltered = j.filter_status === "FILTERED";
  const adv = j.apply_advice || j.match?.apply_advice || "REVISE_FIRST";
  const isAi = Boolean(j.ai_enriched || j.match?.ai_enriched);
  const scoreVal = isAi ? (j.match?.ai_score ?? j.match_score ?? 0) : (j.match_score || 0);
  const welfare = getWelfareTags(j).slice(0, 2).map((t) => `<span class="job-row-welfare-tag">${esc(t)}</span>`).join("");
  const city = String(j.city || "").replace(/市$/, "").trim();
  const commute = hasHome ? commuteText(j) : "";
  const delivery = deliveryBadgeHtml(j);
  const deliveryCls = deliveryStatusClass(j);
  const riskBadge = rowRiskBadgeHtml(j);
  const titleHtml = highlightMatchHtml(j.job_title, state.searchText);
  const companyMetaParts = [
    highlightMatchHtml(j.company_name, state.searchText),
    esc(j.scale || ""),
    esc(city),
  ].filter(Boolean).join(" · ");
  const rowBtn = `
    <div class="job-row" role="option" tabindex="0" aria-selected="${selected}" data-select-job="${j.id}">
      <div class="job-row-top">
        <div class="job-row-title-wrap">
          ${j.platform && j.platform !== "boss" ? platformBadgeHtml(j.platform) : ""}
          <span class="job-row-title">${titleHtml}</span>
        </div>
        <span class="job-row-salary">${esc(j.salary_range || t("job.salaryNA", "面议"))}</span>
      </div>
      <div class="job-row-sub"><span class="job-row-company-meta">${companyMetaParts}</span>${welfare ? `<span class="job-row-welfare">${welfare}</span>` : ""}</div>
      <div class="job-row-meta">
        ${isFiltered
          ? `<span class="job-row-tag">${esc(j.filter_reason || t("job.filteredTag", "已过滤"))}</span>`
          : `<span class="zone-tag advice-${esc(adv)} ${isAi ? "is-ai-score" : "is-rule-score"}" title="${esc(isAi ? assessmentLabel(j.match?.score_scope) : t("job.scoreRuleTitle", "规则初筛得分（点击右侧「AI 深度分析」获取模型精评）"))}">${isAi ? esc((j.match?.score_scope === "analysis" ? t("score.shortFit", "匹配") : j.match?.score_scope === "all" ? t("score.shortAll", "推荐") : "AI") + " " + scoreVal) : t("job.ruleScore", `初筛 ${esc(scoreVal)}`, { score: esc(scoreVal) })}</span>`}
        ${delivery ? `<span class="job-row-delivery ${deliveryCls}">${esc(delivery)}</span>` : ""}
        ${riskBadge}
        ${commute ? `<span class="job-row-commute">${esc(commute)}</span>` : ""}
        <button type="button" class="fav-star-btn ${isFav ? "is-fav" : ""}" data-toggle-fav="${j.id}" title="${isFav ? esc(t("job.unfavTitle", "取消收藏")) : esc(t("job.favTitle", "收藏该岗位"))}" aria-label="${isFav ? esc(t("job.unfavTitle", "取消收藏")) : esc(t("job.favTitle", "收藏该岗位"))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 17.1l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg></button>
      </div>
    </div>
  `;
  if (!state.batchMode) return rowBtn;
  return `
    <div class="job-row-wrap">
      <label class="batch-job-chk-wrap" title="${esc(t("batch.chkTitle", "勾选加入批量投递"))}">
        <input type="checkbox" class="batch-job-chk" data-batch-chk="${j.id}" ${checked ? "checked" : ""}>
      </label>
      ${rowBtn}
    </div>
  `;
}

function selectJobInCurrentPage(jobId, scrollIntoView = false) {
  if (state.selectedJobId !== jobId) {
    const prevEl = els.jobListPane.querySelector('[data-select-job][aria-selected="true"]');
    if (prevEl) prevEl.setAttribute("aria-selected", "false");
    const nextEl = els.jobListPane.querySelector(`[data-select-job="${jobId}"]`);
    if (nextEl) {
      nextEl.setAttribute("aria-selected", "true");
      if (scrollIntoView) nextEl.scrollIntoView({ block: "nearest" });
    }
    state.selectedJobId = jobId;
  }
  renderInspector(false);
}

function goToJobPage(targetPage, autoSelectFirst = true) {
  const totalPages = Math.max(1, Math.ceil(renderedJobsSnapshot.length / JOB_LIST_PAGE_SIZE));
  const next = Math.max(1, Math.min(totalPages, Number(targetPage) || 1));
  if (next === state.currentPage) return;
  state.currentPage = next;
  renderJobList(autoSelectFirst);
  if (els.jobListPane) els.jobListPane.scrollTop = 0;
  if (autoSelectFirst) renderInspector(false);
}

function renderPaginationBar(totalItems, totalPages, startIdx, endIdx) {
  if (!els.jobPagination) return;
  if (totalItems === 0 || totalPages <= 1) {
    els.jobPagination.hidden = true;
    els.jobPagination.innerHTML = "";
    return;
  }
  els.jobPagination.hidden = false;
  els.jobPagination.innerHTML = `
    <span class="page-meta" title="${esc(t("page.tooltip", "快捷键：↑↓ / J K 逐条速览，←→ 翻页，S 收藏，X 移入杂岗，/ 搜索"))}">
      ${t("page.meta", `第 <strong>${state.currentPage}</strong> / ${totalPages} 页 · ${startIdx + 1}-${endIdx} / ${totalItems}`, { p: state.currentPage, t: totalPages, s: startIdx + 1, e: endIdx, n: totalItems })}
    </span>
    <div class="page-controls">
      <button type="button" class="btn btn-ghost btn-xs" data-page-nav="prev" ${state.currentPage <= 1 ? "disabled" : ""}>${t("page.prev", "上一页")}</button>
      <input type="number" class="page-jump-input" min="1" max="${totalPages}" value="${state.currentPage}" aria-label="${esc(t("page.jumpAria", "跳转到页码"))}" title="${esc(t("page.jumpTitle", "输入页码后回车跳转"))}">
      <button type="button" class="btn btn-ghost btn-xs" data-page-nav="next" ${state.currentPage >= totalPages ? "disabled" : ""}>${t("page.next", "下一页")}</button>
    </div>
  `;
}

if (els.jobPagination && els.jobPagination.dataset.bound !== "1") {
  els.jobPagination.dataset.bound = "1";
  els.jobPagination.addEventListener("click", (e) => {
    const nav = e.target.closest("[data-page-nav]");
    if (!nav || nav.disabled) return;
    goToJobPage(nav.dataset.pageNav === "prev" ? state.currentPage - 1 : state.currentPage + 1, true);
  });
  els.jobPagination.addEventListener("keydown", (e) => {
    const inp = e.target.closest(".page-jump-input");
    if (!inp || e.key !== "Enter") return;
    e.preventDefault();
    goToJobPage(Number(inp.value), true);
  });
  els.jobPagination.addEventListener("change", (e) => {
    const inp = e.target.closest(".page-jump-input");
    if (!inp) return;
    goToJobPage(Number(inp.value), true);
  });
}

async function moveJobFilterStatus(jobId, nextStatus) {
  const jobs = state.data?.jobs || [];
  const job = jobs.find((x) => x.id === jobId);
  if (!job) return;
  const prevStatus = job.filter_status || "PASS";
  const curIdx = renderedJobsSnapshot.findIndex((x) => x.id === jobId);
  const nextCandidate = renderedJobsSnapshot[curIdx + 1] || renderedJobsSnapshot[curIdx - 1] || null;

  job.filter_status = nextStatus;
  state.jobDetailCache.delete(jobId);
  if (state.selectedJobId === jobId && nextCandidate) {
    state.selectedJobId = nextCandidate.id;
  }
  renderSidebarSummary();
  renderJobList(true);
  renderInspector(false);
  els.liveLogLatest.textContent = nextStatus === "FILTERED"
    ? t("action.moveToMisc", `已将「${job.company_name} · ${job.job_title}」移入杂岗`, { company: job.company_name, job: job.job_title })
    : t("action.restorePending", `已将「${job.company_name} · ${job.job_title}」恢复至待看`, { company: job.company_name, job: job.job_title });
  try {
    await api(`/api/jobs/${jobId}/override-filter`, {
      method: "POST",
      body: JSON.stringify({ filter_status: nextStatus }),
    });
  } catch (err) {
    job.filter_status = prevStatus;
    renderSidebarSummary();
    renderJobList(false);
    renderInspector(false);
    appAlert(t("action.moveFail", `操作失败：${err.message}`, { msg: err.message }), { title: t("action.moveFailTitle", "操作失败"), type: "error" });
  }
}

if (els.jobListPane && els.jobListPane.dataset.delegated !== "1") {
  els.jobListPane.dataset.delegated = "1";
  els.jobListPane.addEventListener("click", (e) => {
    const favBtn = e.target.closest("[data-toggle-fav]");
    if (favBtn) {
      e.stopPropagation();
      toggleJobFavorite(Number(favBtn.dataset.toggleFav));
      return;
    }
    if (e.target.closest(".batch-job-chk-wrap")) return;
    const row = e.target.closest("[data-select-job]");
    if (!row) return;
    selectJobInCurrentPage(Number(row.dataset.selectJob), false);
  });
  els.jobListPane.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest("[data-select-job]");
    if (!row || e.target.closest("[data-toggle-fav]")) return;
    e.preventDefault();
    row.click();
  });
  els.jobListPane.addEventListener("change", (e) => {
    const chk = e.target.closest("[data-batch-chk]");
    if (!chk) return;
    const id = Number(chk.dataset.batchChk);
    if (chk.checked) state.batchSelectedIds.add(id);
    else state.batchSelectedIds.delete(id);
    state.batchQuickLimit = null;
    updateBatchBarUi();
  });
}

// Single-hand keyboard triage (Superhuman/Linear style) on Jobs view
if (document.body.dataset.kbTriageBound !== "1") {
  document.body.dataset.kbTriageBound = "1";
  document.addEventListener("keydown", (e) => {
    if (state.activeView !== "jobs") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector("dialog[open]")) return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    const isTyping = tag === "input" || tag === "textarea" || tag === "select" || document.activeElement?.isContentEditable;
    if (e.key === "/" && !isTyping) {
      e.preventDefault();
      els.jobSearchInput?.focus();
      els.jobSearchInput?.select();
      return;
    }
    if (isTyping) return;
    const total = renderedJobsSnapshot.length;
    if (!total) return;

    if (e.key === "ArrowDown" || e.key === "j" || e.key === "J") {
      e.preventDefault();
      const idx = renderedJobsSnapshot.findIndex((x) => x.id === state.selectedJobId);
      const nextIdx = idx < 0 ? 0 : Math.min(total - 1, idx + 1);
      const nextJob = renderedJobsSnapshot[nextIdx];
      const nextPage = Math.floor(nextIdx / JOB_LIST_PAGE_SIZE) + 1;
      if (nextPage !== state.currentPage) {
        state.currentPage = nextPage;
        state.selectedJobId = nextJob.id;
        renderJobList(false);
        if (els.jobListPane) els.jobListPane.scrollTop = 0;
        renderInspector(false);
      } else {
        selectJobInCurrentPage(nextJob.id, true);
      }
    } else if (e.key === "ArrowUp" || e.key === "k" || e.key === "K") {
      e.preventDefault();
      const idx = renderedJobsSnapshot.findIndex((x) => x.id === state.selectedJobId);
      const prevIdx = idx <= 0 ? 0 : idx - 1;
      const prevJob = renderedJobsSnapshot[prevIdx];
      const prevPage = Math.floor(prevIdx / JOB_LIST_PAGE_SIZE) + 1;
      if (prevPage !== state.currentPage) {
        state.currentPage = prevPage;
        state.selectedJobId = prevJob.id;
        renderJobList(false);
        if (els.jobListPane) els.jobListPane.scrollTop = els.jobListPane.scrollHeight;
        renderInspector(false);
      } else {
        selectJobInCurrentPage(prevJob.id, true);
      }
    } else if (e.key === "ArrowRight" || e.key === "]") {
      e.preventDefault();
      goToJobPage(state.currentPage + 1, true);
    } else if (e.key === "ArrowLeft" || e.key === "[") {
      e.preventDefault();
      goToJobPage(state.currentPage - 1, true);
    } else if ((e.key === "s" || e.key === "S") && state.selectedJobId) {
      e.preventDefault();
      toggleJobFavorite(state.selectedJobId);
    } else if ((e.key === "x" || e.key === "X") && state.selectedJobId && state.activeFilter !== "FILTERED") {
      e.preventDefault();
      moveJobFilterStatus(state.selectedJobId, "FILTERED");
    }
  });
}

function renderJobList(autoSelectFirstIfMissing = false) {
  const jobs = getFilteredSortedJobs();
  renderedJobsSnapshot = jobs;
  updateLiveListCounts(jobs.length);

  if (jobs.length === 0) {
    renderPaginationBar(0, 0, 0, 0);
    const hint = state.searchText && state.searchScope === "title"
      ? t("list.emptySearch", `未在「标题/公司」中找到“${esc(state.searchText)}”，可点搜索框右侧切换为「含JD全文」。`, { q: esc(state.searchText) })
      : (state.activeFilter === "FAVORITES"
        ? t("list.emptyFavorites", "暂无收藏岗位，点击任意岗位右侧的星标即可加入收藏。")
        : t("list.emptyDefault", "当前筛选条件下暂无匹配岗位。"));
    els.jobListPane.innerHTML = `<div class="empty-state">${hint}</div>`;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(jobs.length / JOB_LIST_PAGE_SIZE));
  if (state.currentPage > totalPages) state.currentPage = totalPages;
  if (state.currentPage < 1) state.currentPage = 1;

  const startIdx = (state.currentPage - 1) * JOB_LIST_PAGE_SIZE;
  const endIdx = Math.min(jobs.length, startIdx + JOB_LIST_PAGE_SIZE);
  const pageJobs = jobs.slice(startIdx, endIdx);

  if (autoSelectFirstIfMissing || !pageJobs.some((x) => x.id === state.selectedJobId)) {
    const selGlobalIdx = state.selectedJobId ? jobs.findIndex((x) => x.id === state.selectedJobId) : -1;
    if (autoSelectFirstIfMissing || selGlobalIdx < 0) {
      state.selectedJobId = pageJobs[0].id;
    }
  }

  const hasHome = Boolean(String(state.data?.settings?.home_address || "").trim());
  els.jobListPane.innerHTML = pageJobs.map((j) => buildJobRowHtml(j, hasHome)).join("");
  renderPaginationBar(jobs.length, totalPages, startIdx, endIdx);
}

function pickBestProfileForJob(job, tracks, profilePool) {
  return tracks?.[0]?.profile_id || profilePool?.[0]?.id || getPrimaryProfileId();
}

function formatElapsedSec(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  return n < 1000 ? `${Math.max(100, Math.round(n))}ms` : `${(n / 1000).toFixed(1)}s`;
}

function fmtShortClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// "MM-DD HH:MM" built from Date components — locale-formatted strings must
// never be sliced (en renders "12/10/2026, 02:00" with different indices).
function fmtDayClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${fmtShortClock(iso)}`;
}

function highlightSkillsInRawText(rawText, skills) {
  const text = String(rawText || "");
  const cleanSkills = [...new Set((skills || [])
    .map((s) => String(s || "").trim())
    .filter((s) => s.length >= 2 && s.length <= 24))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 14);
  if (!cleanSkills.length || !text) return esc(text);
  const parts = cleanSkills.map((s) => (/^[a-z0-9+#.-]+$/i.test(s)
    ? `(?<![a-z0-9])${escapeRegExp(s)}(?![a-z0-9])`
    : escapeRegExp(s)));
  let re;
  try {
    re = new RegExp(`(${parts.join("|")})`, "gi");
  } catch {
    return esc(text);
  }
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out += esc(text.slice(last, idx));
    out += `<mark class="jd-skill-hl">${esc(m[0])}</mark>`;
    last = idx + m[0].length;
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

function formatStructuredJdHtml(rawJd, skills) {
  const normalized = String(rawJd || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return { html: `<p class="muted" style="margin:0;">${t("jd.noText", "暂无详细 JD 文本")}</p>`, itemCount: 0, isLong: false };
  const sectionPattern = /(岗位职责|工作职责|工作内容|职位描述|任职要求|任职资格|岗位要求|职位要求|加分项|优先条件|团队介绍|福利待遇|薪资福利)/;
  const preprocessed = normalized
    .replace(new RegExp(`([^\\n])\\s*(【?${sectionPattern.source}】?[:：])`, "g"), "$1\n$2")
    .replace(/([；;。！？])\s*(\d{1,2}\s*[.、)）])/g, "$1\n$2");
  const lines = preprocessed.split("\n").map((l) => l.trim()).filter(Boolean);
  const blocks = [];
  let itemCount = 0;
  const headRe = new RegExp(`^【?(${sectionPattern.source})】?[:：]?\\s*(.*)$`);

  for (const line of lines) {
    const hm = line.match(headRe);
    if (hm) {
      blocks.push(`<div class="jd-sec-heading">${esc(hm[1])}</div>`);
      const rest = (hm[3] || "").trim();
      if (rest) {
        itemCount += 1;
        blocks.push(`<p class="jd-para">${highlightSkillsInRawText(rest, skills)}</p>`);
      }
      continue;
    }
    const numMatch = line.match(/^(\d{1,2})\s*[.、)）]\s*(.+)$/) || line.match(/^[（(](\d{1,2})[)）]\s*(.+)$/);
    if (numMatch) {
      itemCount += 1;
      blocks.push(`<div class="jd-item"><span class="jd-num">${esc(numMatch[1])}.</span><span class="jd-item-body">${highlightSkillsInRawText(numMatch[2], skills)}</span></div>`);
      continue;
    }
    const bulletMatch = line.match(/^[•·▪\-–—]\s*(.+)$/);
    if (bulletMatch) {
      itemCount += 1;
      blocks.push(`<div class="jd-item"><span class="jd-num">·</span><span class="jd-item-body">${highlightSkillsInRawText(bulletMatch[1], skills)}</span></div>`);
      continue;
    }
    itemCount += 1;
    blocks.push(`<p class="jd-para">${highlightSkillsInRawText(line, skills)}</p>`);
  }
  const isLong = itemCount > 7 || normalized.length > 340;
  return { html: blocks.join(""), itemCount, isLong };
}

function renderAiRunBannerHtml(task) {
  if (!task) return "";
  const sec = ((Date.now() - task.startedAt) / 1000).toFixed(1);
  return `
    <div class="ai-run-banner" role="status" aria-live="polite">
      <div class="ai-run-top">
        <span class="ai-run-title-wrap">
          <span class="ai-pulse-dot" aria-hidden="true"></span>
          <strong>${esc(task.title)}</strong>
          ${task.model ? `<span class="ai-model-chip">${esc(task.model)}</span>` : ""}
        </span>
        <span class="ai-run-timer" data-ai-timer>${sec}s</span>
      </div>
      <div class="ai-run-steps">
        ${task.steps.map((step, i) => {
          const st = i < task.stepIdx ? "is-done" : (i === task.stepIdx ? "is-active" : "is-pending");
          return `<span class="ai-step ${st}" data-ai-step="${i}"><span class="ai-step-idx">${i < task.stepIdx ? "✓" : (i + 1)}</span>${esc(step)}</span>`;
        }).join(`<span class="ai-step-arrow" aria-hidden="true">›</span>`)}
      </div>
    </div>
  `;
}

function aiTaskKey(jobId, scope) {
  return `${jobId}:${scope}`;
}

function renderAiReceiptBannerHtml(receipt, scope = "") {
  if (!receipt) return "";
  const metaParts = [
    receipt.model || "",
    receipt.elapsedMs ? t("ai.elapsed", `耗时 ${formatElapsedSec(receipt.elapsedMs)}`, { t: formatElapsedSec(receipt.elapsedMs) }) : "",
    receipt.updatedAt ? fmtShortClock(receipt.updatedAt) : "",
  ].filter(Boolean).join(" · ");
  return `
    <div class="ai-receipt-banner" role="status" aria-live="polite">
      <div class="ai-receipt-head">
        <span class="ai-receipt-title-wrap">
          <span class="ai-receipt-check" aria-hidden="true">✓</span>
          <strong>${esc(receipt.title)}</strong>
          ${metaParts ? `<span class="ai-receipt-meta">${esc(metaParts)}</span>` : ""}
        </span>
        <button type="button" class="btn-icon-close" data-dismiss-receipt="${esc(scope)}" aria-label="${esc(t("ai.receipt.collapse", "收起回执"))}" title="${esc(t("ai.receipt.collapse", "收起"))}">×</button>
      </div>
      ${(receipt.items || []).length ? `
      <div class="ai-receipt-chips">
        ${receipt.items.map((it) => `
          <button type="button" class="ai-receipt-chip ${it.tone ? `is-${esc(it.tone)}` : ""}" data-receipt-jump="${esc(it.target || "")}">
            ${esc(it.label)}
          </button>
        `).join("")}
      </div>` : ""}
    </div>
  `;
}

function renderAiTraceDetailsHtml(matchObj, intel) {
  const rubric = matchObj?.ai_rubric && typeof matchObj.ai_rubric === "object" ? matchObj.ai_rubric : null;
  const guard = matchObj?.ai_greeting_fact_guard && typeof matchObj.ai_greeting_fact_guard === "object" ? matchObj.ai_greeting_fact_guard : null;
  const model = matchObj?.ai_model || "";
  const elapsed = formatElapsedSec(matchObj?.ai_elapsed_ms);
  const updated = fmtShortClock(matchObj?.ai_updated_at);
  const webSearched = Boolean(matchObj?.ai_web_searched);
  const srcCount = Number(matchObj?.ai_web_sources_count ?? (intel?.company_report?.sources?.length || 0));
  const hasRubric = rubric && (rubric.core_responsibility != null || rubric.skill_match != null || rubric.business_seniority != null);
  const summaryMeta = [model, elapsed ? t("ai.elapsed", `耗时 ${elapsed}`, { t: elapsed }) : "", updated ? t("ai.updatedAt", `${updated} 更新`, { t: updated }) : ""].filter(Boolean).join(" · ");

  const bars = hasRubric ? [
    { label: t("ai.rubric.core", "核心职责契合"), val: Number(rubric.core_responsibility || 0), max: Number(rubric.core_responsibility_max || 40) },
    { label: t("ai.rubric.skills", "技能实战匹配"), val: Number(rubric.skill_match || 0), max: Number(rubric.skill_match_max || 35) },
    { label: t("ai.rubric.business", "业务与资历"), val: Number(rubric.business_seniority || 0), max: Number(rubric.business_seniority_max || 25) },
  ] : [];

  return `
    <details class="ai-trace-details">
      <summary>
        <span>${t("ai.traceSummary", "查看 AI 评分依据与执行详情")}</span>
        ${summaryMeta ? `<span class="ai-trace-summary-meta">${esc(summaryMeta)}</span>` : ""}
      </summary>
      <div class="ai-trace-body">
        ${bars.length ? `
          <div class="ai-rubric-grid">
            ${bars.map((b) => {
              const pct = Math.max(0, Math.min(100, Math.round((b.val / Math.max(1, b.max)) * 100)));
              return `
                <div class="ai-rubric-item">
                  <div class="ai-rubric-head"><span>${esc(b.label)}</span><strong>${b.val} / ${b.max}</strong></div>
                  <div class="ai-rubric-bar"><span style="width:${pct}%"></span></div>
                </div>
              `;
            }).join("")}
          </div>` : ""}
        <div class="ai-trace-facts">
          ${model ? `<span>${t("ai.model", `模型：<strong>${esc(model)}</strong>`, { model: esc(model) })}</span>` : ""}
          ${elapsed ? `<span>${t("ai.elapsedLine", `耗时：<strong>${esc(elapsed)}</strong>`, { t: esc(elapsed) })}</span>` : ""}
          <span>${t("ai.websearched", `联网背调：<strong>${webSearched ? `已联网检索（${srcCount} 条来源）` : (srcCount > 0 ? `复用缓存来源（${srcCount} 条）` : "仅基于岗位与简历分析")}</strong>`, { detail: webSearched ? t("ai.websearched.yes", `已联网检索（${srcCount} 条来源）`, { n: srcCount }) : (srcCount > 0 ? t("ai.websearched.cache", `复用缓存来源（${srcCount} 条）`, { n: srcCount }) : t("ai.websearched.none", "仅基于岗位与简历分析")) })}</span>
          ${guard && guard.passed != null ? `<span>${t("ai.factGuard", `招呼语事实防编造校验：<strong>${guard.passed ? "通过" : "已拦截不实描述"}</strong>`, { result: guard.passed ? t("ai.factGuard.pass", "通过") : t("ai.factGuard.fail", "已拦截不实描述") })}</span>` : ""}
        </div>
      </div>
    </details>
  `;
}

function updateLiveAiBannerDom(jobId, scope) {
  if (state.selectedJobId !== jobId) return;
  const slot = els.jobInspectorPane?.querySelector(`[data-ai-slot="${scope}"]`);
  if (!slot) return;
  const key = aiTaskKey(jobId, scope);
  const task = state.aiTaskByJob.get(key);
  if (task) {
    slot.hidden = false;
    const timerEl = slot.querySelector("[data-ai-timer]");
    if (timerEl) {
      timerEl.textContent = `${((Date.now() - task.startedAt) / 1000).toFixed(1)}s`;
      slot.querySelectorAll("[data-ai-step]").forEach((el) => {
        const idx = Number(el.dataset.aiStep);
        el.classList.toggle("is-done", idx < task.stepIdx);
        el.classList.toggle("is-active", idx === task.stepIdx);
        el.classList.toggle("is-pending", idx > task.stepIdx);
        const idxEl = el.querySelector(".ai-step-idx");
        if (idxEl) idxEl.textContent = idx < task.stepIdx ? "✓" : String(idx + 1);
      });
      return;
    }
    slot.innerHTML = renderAiRunBannerHtml(task);
    return;
  }
  const receipt = state.aiReceiptByJob.get(key);
  if (receipt) {
    slot.hidden = false;
    slot.innerHTML = renderAiReceiptBannerHtml(receipt, scope);
  } else {
    slot.hidden = true;
    slot.innerHTML = "";
  }
}

function updateInspectorTabRunDots(jobId) {
  if (state.selectedJobId !== jobId) return;
  const matchRunning = Boolean(
    state.aiTaskByJob.get(aiTaskKey(jobId, "analysis"))
    || state.aiTaskByJob.get(aiTaskKey(jobId, "greeting"))
  );
  const intelRunning = Boolean(state.aiTaskByJob.get(aiTaskKey(jobId, "intel")));
  const mDot = document.getElementById("itab-match-run-dot");
  const iDot = document.getElementById("itab-intel-run-dot");
  if (mDot) mDot.hidden = !matchRunning;
  if (iDot) iDot.hidden = !intelRunning;
}

function startAiJobTask(jobId, scope, { title, steps, stepDelays = [350, 3200] }) {
  stopAiJobTask(jobId, scope);
  const key = aiTaskKey(jobId, scope);
  const model = String(state.data?.settings?.llm_model || "").trim();
  const task = {
    kind: scope,
    title,
    model,
    steps,
    stepIdx: 0,
    startedAt: Date.now(),
    timerId: null,
  };
  state.aiReceiptByJob.delete(key);
  state.aiTaskByJob.set(key, task);
  task.timerId = setInterval(() => {
    const elapsed = Date.now() - task.startedAt;
    let nextStep = 0;
    for (let i = 0; i < stepDelays.length; i += 1) {
      if (elapsed >= stepDelays[i]) nextStep = Math.min(steps.length - 1, i + 1);
    }
    task.stepIdx = nextStep;
    updateLiveAiBannerDom(jobId, scope);
  }, 150);
  updateLiveAiBannerDom(jobId, scope);
  updateInspectorTabRunDots(jobId);
  return task;
}

function stopAiJobTask(jobId, scope) {
  const key = aiTaskKey(jobId, scope);
  const prev = state.aiTaskByJob.get(key);
  if (prev?.timerId) clearInterval(prev.timerId);
  state.aiTaskByJob.delete(key);
  updateInspectorTabRunDots(jobId);
}

function markJobSectionsUpdated(jobId, sectionKeys) {
  state.justUpdatedByJob.set(jobId, new Set(sectionKeys));
  setTimeout(() => {
    state.justUpdatedByJob.delete(jobId);
    if (state.selectedJobId === jobId) {
      els.jobInspectorPane?.querySelectorAll(".ai-just-updated").forEach((el) => el.classList.remove("ai-just-updated"));
    }
  }, 1800);
}

// ---------- 岗位详情：企业背调（结构化卡片） ----------

const INTEL_LINKS = [
  { name: t("intel.links.aiqicha", "爱企查"), url: (q) => `https://aiqicha.baidu.com/s?q=${encodeURIComponent(q)}` },
  { name: t("intel.links.tianyancha", "天眼查"), url: (q) => `https://www.tianyancha.com/search?key=${encodeURIComponent(q)}` },
  { name: t("intel.links.qcc", "企查查"), url: (q) => `https://www.qcc.com/web/search?key=${encodeURIComponent(q)}` },
  { name: t("intel.links.maimai", "脉脉"), url: (q) => `https://maimai.cn/web/search_center?type=company&query=${encodeURIComponent(q)}` },
  { name: t("intel.links.zhihu", "知乎"), url: (q) => `https://www.zhihu.com/search?q=${encodeURIComponent(`${q} 公司 怎么样`)}` },
];

function intelValueHtml(text) {
  const v = String(text || "").trim();
  if (!v) return `<span class="intel-value is-unknown">${t("intel.unknown", "未知")}</span>`;
  const unknown = /^未知/.test(v) || /需配置 AI 模型/.test(v);
  return `<span class="intel-value${unknown ? " is-unknown" : ""}">${esc(v)}</span>`;
}

function intelTagsHtml(items, cls = "") {
  const list = (Array.isArray(items) ? items : []).map((t) => String(t || "").trim()).filter(Boolean);
  if (!list.length) return `<span class="intel-value is-unknown">${t("intel.none", "暂无")}</span>`;
  return `<span class="intel-tags">${list.map((t) => `<span class="intel-tag ${cls}">${esc(t)}</span>`).join("")}</span>`;
}

function intelSourceLinksHtml(sources, snippets) {
  const out = [];
  const seen = new Set();
  const push = (title, url) => {
    const safe = String(url || "").trim();
    if (!safe.startsWith("https://") || seen.has(safe)) return;
    seen.add(safe);
    out.push(`<a href="${esc(safe)}" data-open-https="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(String(title || "").trim() || t("intel.publicSource", "公开来源"))}</a>`);
  };
  for (const s of Array.isArray(sources) ? sources : []) push(s?.title, s?.url);
  for (const s of Array.isArray(snippets) ? snippets : []) push(s?.title, s?.url);
  return out.length ? out.join("") : `<span class="muted">${t("intel.noSources", "暂无公开来源")}</span>`;
}

function isPlaceholderText(s) {
  const t = String(s || "").trim();
  return !t || t.includes("需配置 AI 模型") || t.includes("未知（未查到") || t === "未知";
}

function buildCommuteMapLinks(homeAddr, homeCity, destAddr, destCity, mode = "transit") {
  const fromText = [homeCity && !String(homeAddr || "").includes(homeCity) ? homeCity : "", homeAddr || ""].filter(Boolean).join("");
  const toText = [destCity && !String(destAddr || "").includes(destCity) ? destCity : "", destAddr || ""].filter(Boolean).join("");
  const amapMode = mode === "drive" ? "car" : (mode === "bike" ? "ride" : "bus");
  const baiduMode = mode === "drive" ? "driving" : (mode === "bike" ? "riding" : "transit");
  const region = destCity || homeCity || "";
  return {
    amapUrl: `https://uri.amap.com/navigation?from=,,${encodeURIComponent(fromText)}&to=,,${encodeURIComponent(toText)}&mode=${amapMode}&src=OfferRouter`,
    baiduUrl: `https://api.map.baidu.com/direction?origin=${encodeURIComponent(fromText)}&destination=${encodeURIComponent(toText)}&mode=${baiduMode}&region=${encodeURIComponent(region)}&output=html&src=OfferRouter`,
  };
}

function renderIntelTabHtml(job, intel, llmConfigured, intelTask = null, intelReceipt = null) {
  const isIntelRunning = Boolean(intelTask);
  const report = intel?.company_report && typeof intel.company_report === "object" ? intel.company_report : {};
  const credit = intel?.credit || {};
  const reputation = intel?.reputation || {};
  const registered = String(intel?.registered_name || "").trim();
  const welfareTags = getWelfareTags(job);
  const lookup = registered || job.company_name || "";
  const intro = String(job.company_intro || "").trim();

  const cleanSummary = String(intel?.summary || "")
    .replace(/查验信号[:：][^；;。]+[；;。]?/g, "")
    .trim();
  const cleanSources = (Array.isArray(report.sources) ? report.sources : [])
    .filter((s) => s?.url && !/背调\s*OR\s*背景调查|百度图片/i.test(`${s.title || ""} ${s.url || ""}`));
  const cleanSnippets = (Array.isArray(intel?.snippets) ? intel.snippets : [])
    .filter((s) => s?.url && !/背调\s*OR\s*背景调查|百度图片/i.test(`${s.title || ""} ${s.url || ""}`));
  const isAiReport = report.generated_by === "llm";

  // Raw facts (before AI): strictly from Boss native metadata + public credit/reputation scraping
  const rawTeamParts = [
    job.scale,
    credit.insured_count != null ? t("intel.raw.insuredLine", `工商参保 ${credit.insured_count} 人`, { n: credit.insured_count }) : "",
  ].map((x) => String(x || "").trim()).filter(Boolean);
  const rawNegTags = (Array.isArray(reputation.negative_tags) ? reputation.negative_tags : [])
    .map((v) => String(v || "").trim()).filter(Boolean);
  const rawPosTags = (Array.isArray(reputation.positive_tags) ? reputation.positive_tags : [])
    .map((v) => String(v || "").trim()).filter(Boolean);

  // AI-refined fields (after AI): strictly from report generated_by === "llm"
  const aiBusiness = isPlaceholderText(report.business) ? "" : String(report.business || "").trim();
  const aiProfit = isPlaceholderText(report.profitability) ? "" : String(report.profitability || "").trim();
  const aiTeam = isPlaceholderText(report.team_size) ? "" : String(report.team_size || "").trim();
  const aiSchedule = isPlaceholderText(report.work_schedule) ? "" : String(report.work_schedule || "").trim();
  const aiWelfare = isPlaceholderText(report.welfare) ? "" : String(report.welfare || "").trim();
  const aiWelfareCombined = [aiSchedule, aiWelfare && aiWelfare !== aiSchedule ? aiWelfare : ""].filter(Boolean).join(" · ");
  const aiHighlights = (Array.isArray(report.highlights) ? report.highlights : [])
    .map((v) => String(v || "").trim()).filter(Boolean);
  const aiRedFlags = (Array.isArray(report.red_flags) ? report.red_flags : [])
    .map((v) => String(v || "").trim()).filter(Boolean);
  const aiIntelMeta = [
    report.ai_model || "",
    formatElapsedSec(report.ai_elapsed_ms) ? t("ai.elapsed", `耗时 ${formatElapsedSec(report.ai_elapsed_ms)}`, { t: formatElapsedSec(report.ai_elapsed_ms) }) : "",
    fmtShortClock(report.updated_at),
  ].filter(Boolean).join(" · ");

  return `
    <!-- 卡片 1：AI 生成前的原始工商与 Boss 资料 -->
    <section id="insp-intel-raw-card" class="surface-box intel-surface">
      <div class="intel-head">
        <div>
          <div class="intel-title-row">
            <h3 class="intel-head-title">${t("intel.raw.title", "原始工商与 Boss 资料")}</h3>
            <span class="source-pill is-rule">${t("intel.raw.pill", "原始事实 · 0 Token")}</span>
          </div>
          <p class="intel-head-meta">
            <span>${esc(registered || job.company_name || t("intel.raw.unknown", "工商全称未知"))}</span>
            ${credit.established_year ? `<span>${t("intel.raw.founded", `成立于 ${esc(credit.established_year)} 年`, { year: esc(credit.established_year) })}</span>` : ""}
            ${credit.paid_capital ? `<span>${t("intel.raw.paidCapital", `实缴 ${esc(credit.paid_capital)}`, { cap: esc(credit.paid_capital) })}</span>` : ""}
            ${credit.insured_count != null ? `<span>${t("intel.raw.insured", `参保 ${esc(credit.insured_count)} 人`, { n: esc(credit.insured_count) })}</span>` : ""}
          </p>
        </div>
        <button type="button" class="btn btn-secondary btn-xs" id="insp-fetch-raw-intel" ${isIntelRunning ? "disabled" : ""} title="${esc(t("intel.raw.fetchTitle", "只联网刷新公开工商与网页口碑片段，不调用大模型、不消耗 Token"))}">${t("intel.raw.fetchBtn", "仅联网抓原始资料")}</button>
      </div>

      <div class="intel-grid">
        <div class="intel-item">
          <span class="intel-label">${t("intel.label.industry", "行业与融资（Boss 原始）")}</span>
          ${intelValueHtml([job.industry, job.financing].filter(Boolean).join(" · "))}
        </div>
        <div class="intel-item">
          <span class="intel-label">${t("intel.label.team", "规模与工商参保")}</span>
          ${intelValueHtml(rawTeamParts.join(" · "))}
        </div>
        <div class="intel-item">
          <span class="intel-label">${t("intel.label.welfare", "Boss 福利与作息线索")}</span>
          ${(welfareTags.length || job.work_time_hint) ? `
            ${job.work_time_hint ? intelValueHtml(job.work_time_hint) : ""}
            ${welfareTags.length ? `<span class="intel-tags">${welfareTags.map((t) => `<span class="intel-tag">${esc(t)}</span>`).join("")}</span>` : ""}
          ` : `<span class="intel-value is-unknown">${t("intel.welfareNone", "Boss 页面暂未披露福利标签")}</span>`}
        </div>
        <div class="intel-item">
          <span class="intel-label">${t("intel.label.signals", "原始抓取口碑信号")}</span>
          ${(rawPosTags.length || rawNegTags.length) ? `
            <div class="intel-tags">
              ${rawPosTags.map((t) => `<span class="intel-tag intel-tag-good">${esc(t)}</span>`).join("")}
              ${rawNegTags.map((t) => `<span class="intel-tag intel-tag-bad">${esc(t)}</span>`).join("")}
            </div>
          ` : `<span class="intel-value is-unknown">${cleanSnippets.length ? t("intel.signalsFetched", `已抓取 ${cleanSnippets.length} 条公开网页片段`, { n: cleanSnippets.length }) : t("intel.signalsNotFetched", "尚未联网抓取口碑片段")}</span>`}
        </div>
      </div>

      ${cleanSummary ? `<p class="intel-summary">${esc(cleanSummary)}</p>` : ""}

      ${intro ? `
        <details class="intel-block">
          <summary>${t("intel.viewIntro", "查看 Boss 公司简介原文")}</summary>
          <p class="intel-summary">${esc(intro)}</p>
        </details>` : ""}

      <div class="intel-block intel-links-block">
        <span class="intel-label">${t("intel.thirdParty", "第三方权威直查 & 原始抓取来源")}</span>
        <div class="intel-links-pills">
          ${INTEL_LINKS.map((l) => {
            const url = l.url(lookup);
            return `<a class="intel-link-pill" href="${esc(url)}" data-open-https="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(l.name)} ↗</a>`;
          }).join("")}
        </div>
        ${cleanSnippets.length ? `
          <div class="intel-sources-list">
            ${intelSourceLinksHtml([], cleanSnippets)}
          </div>` : ""}
      </div>
    </section>

    <!-- 卡片 2：独立 AI 背调提炼报告卡片 -->
    <section id="insp-intel-ai-card" class="surface-box intel-surface insp-ai-card">
      <div class="intel-head">
        <div>
          <div class="intel-title-row">
            <h3 class="intel-head-title">${t("intel.ai.title", "AI 背调提炼报告")}</h3>
            ${isAiReport
              ? `<span class="source-pill is-ai">${t("intel.ai.pillDone", "AI 已提炼")}</span>`
              : `<span class="source-pill is-rule">${t("intel.ai.pillPending", "尚未 AI 提炼")}</span>`}
            ${aiIntelMeta ? `<span class="eval-meta-text">${esc(aiIntelMeta)}</span>` : ""}
          </div>
          <p class="intel-head-meta">${t("intel.ai.metaNote", "仅基于上方原始资料与联网片段独立提炼，绝不改动岗位评分、追问或打招呼语。")}</p>
        </div>
        ${llmConfigured
          ? `<button type="button" class="btn btn-primary btn-xs" id="insp-refresh-intel" ${isIntelRunning ? "disabled" : ""}>${isIntelRunning ? t("intel.ai.runningBtn", "联网提炼中...") : (isAiReport ? t("intel.ai.rerunBtn", "重新联网背调并 AI 提炼") : t("intel.ai.runBtn", "联网背调并 AI 提炼"))}</button>`
          : `<button type="button" class="btn btn-ghost btn-xs" id="insp-intel-goto-ai">${t("intel.ai.setupBtn", "配置模型解锁 AI 提炼")}</button>`}
      </div>

      <div class="ai-inline-slot" data-ai-slot="intel" ${(!intelTask && !intelReceipt) ? "hidden" : ""}>${intelTask ? renderAiRunBannerHtml(intelTask) : (intelReceipt ? renderAiReceiptBannerHtml(intelReceipt, "intel") : "")}</div>

      ${isAiReport ? `
        ${aiRedFlags.length ? `
          <div class="intel-risk-banner">
            <span class="intel-risk-title">${t("intel.ai.redFlags", "AI 避雷提示")}</span>
            <div class="intel-tags">${aiRedFlags.map((t) => `<span class="intel-tag intel-tag-bad">${esc(t)}</span>`).join("")}</div>
          </div>` : ""}

        <div class="intel-grid">
          <div class="intel-item intel-item-wide">
            <span class="intel-label">${t("intel.ai.label.business", "主营业务与核心产品（AI 提炼）")}</span>
            ${intelValueHtml(aiBusiness)}
          </div>
          <div class="intel-item">
            <span class="intel-label">${t("intel.ai.label.profit", "盈利 / 融资研判")}</span>
            ${intelValueHtml(aiProfit)}
          </div>
          <div class="intel-item">
            <span class="intel-label">${t("intel.ai.label.team", "团队背景、人数与参保线索")}</span>
            ${intelValueHtml(aiTeam)}
          </div>
          <div class="intel-item">
            <span class="intel-label">${t("intel.ai.label.welfare", "双休与福利研判")}</span>
            ${intelValueHtml(aiWelfareCombined)}
          </div>
          <div class="intel-item">
            <span class="intel-label">${t("intel.ai.label.highlights", "口碑亮点")}</span>
            ${aiHighlights.length ? intelTagsHtml(aiHighlights, "intel-tag-good") : `<span class="intel-value is-unknown">${t("intel.ai.highlightsNone", "暂无明确正面亮点")}</span>`}
          </div>
        </div>

        ${cleanSources.length ? `
          <div class="intel-block intel-links-block">
            <span class="intel-label">${t("intel.ai.sources", `AI 引用核验来源（${cleanSources.length} 条）`, { n: cleanSources.length })}</span>
            <div class="intel-sources-list">${intelSourceLinksHtml(cleanSources, [])}</div>
          </div>` : ""}
      ` : `
        <p class="muted" style="margin:0;">${t("intel.ai.emptyCta", "点击右上角「联网背调并 AI 提炼」，只为当前企业抓取公开信息并用 AI 总结主营、双休福利与避雷提示，不会重新跑岗位评分或覆盖打招呼语。")}</p>
      `}
    </section>
  `;
}

async function renderInspector(fetchFresh = false) {
  if (!state.selectedJobId) {
    els.jobInspectorPane.innerHTML = `<div class="empty-state">${t("inspector.emptySelect", "在左侧选择一个岗位，即可查看匹配摘要、打招呼与企业背调。")}</div>`;
    return;
  }

  const visibleJobs = getFilteredSortedJobs();
  let job = visibleJobs.find((j) => j.id === state.selectedJobId);
  if (!job) {
    if (visibleJobs.length > 0) {
      state.selectedJobId = visibleJobs[0].id;
      job = visibleJobs[0];
    } else {
      els.jobInspectorPane.innerHTML = `<div class="empty-state">${t("inspector.emptyTab", "当前分类下暂无岗位。")}</div>`;
      return;
    }
  }

  const targetId = job.id;
  const cachedFull = !fetchFresh ? state.jobDetailCache.get(targetId) : null;
  if (cachedFull) {
    job = { ...cachedFull, is_favorite: Boolean(job.is_favorite) };
  } else {
    try {
      const fresh = await api(`/api/jobs/${targetId}`);
      state.jobDetailCache.set(targetId, fresh);
      if (state.selectedJobId !== targetId) return;
      job = fresh;
    } catch {}
  }

  const settings = state.data?.settings || {};
  const tracks = state.data?.tracks || [];
  const resumeImg = state.data?.resume_image || { exists: false };
  const llmConfigured = Boolean(state.data?.llmConfigured);
  const profilePool = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }))
    : [{ id: getPrimaryProfileId(), name: t("common.mainAccount", "主力账号") }];
  const preferredProfile = pickBestProfileForJob(job, tracks, profilePool);

  const matchObj = job.match || {};
  const aiEnriched = Boolean(matchObj.ai_enriched || job.ai_enriched);
  const aiScore = matchObj.ai_score ?? job.match_score ?? 0;
  const ruleScore = matchObj.rule_score != null ? Number(matchObj.rule_score) : (!aiEnriched ? Number(job.match_score ?? 0) : null);
  const scoreDelta = aiEnriched && ruleScore != null ? (Number(aiScore) - ruleScore) : null;
  const aiVerdict = matchObj.ai_verdict || job.ai_verdict || matchObj.advice_label || adviceLabel(job.apply_advice || matchObj.apply_advice) || t("advice.REVISE_FIRST", "匹配良好");
  const aiReason = matchObj.ai_match_reason || job.ai_match_reason || matchObj.advice_summary || "";
  const ruleHits = (Array.isArray(matchObj.matched_keywords) ? matchObj.matched_keywords : []).filter(Boolean);
  const aiHits = (Array.isArray(matchObj.matched_points) && matchObj.matched_points.length ? matchObj.matched_points : (Array.isArray(matchObj.ai_hits) ? matchObj.ai_hits : [])) || [];
  const hits = aiHits.length ? aiHits : ruleHits;
  const concerns = (Array.isArray(matchObj.gap_points) && matchObj.gap_points.length ? matchObj.gap_points : (Array.isArray(matchObj.ai_concerns) ? matchObj.ai_concerns : matchObj.missing_must_haves)) || [];
  const eligibility = matchObj.eligibility || {};
  const gateText = eligibility.eligible === false
    ? t("insp.gateFail", `硬门槛未过${eligibility.exp_badge ? ` · ${eligibility.exp_badge}` : ""}`, { badge: eligibility.exp_badge ? ` · ${eligibility.exp_badge}` : "" })
    : t("insp.gatePass", `硬门槛通过${eligibility.exp_badge ? ` · ${eligibility.exp_badge}` : ""}`, { badge: eligibility.exp_badge ? ` · ${eligibility.exp_badge}` : "" });
  const interviewQuestions = (Array.isArray(matchObj.ai_interview_questions) ? matchObj.ai_interview_questions : [])
    .map(q => String(q || "").trim()).filter(Boolean);
  const probeQuestions = (Array.isArray(matchObj.ai_probe_questions) ? matchObj.ai_probe_questions : [])
    .map((q) => String(q || "").trim()).filter(Boolean);
  const quickGreetings = getUserQuickGreetings();
  const intel = (job.intel && typeof job.intel === "object" && Object.keys(job.intel).length)
    ? job.intel
    : ((job.intel_json && typeof job.intel_json === "object") ? job.intel_json : {});
  const commute = job.commute || {};
  const currentPlat = job.platform || "boss";
  const allHist = job.company_history || [];
  const activeHist = allHist.filter((h) => h.status !== "DRAFT");
  const sameAccountHistory = activeHist.find((h) => (h.platform || "boss") === currentPlat && (!h.profile_id || h.profile_id === preferredProfile));
  const crossPlatformHistory = activeHist.filter((h) => (h.platform || "boss") !== currentPlat);

  const hasHome = Boolean(String(settings.home_address || "").trim());
  const hasAmapKey = Boolean(settings.has_amap_key || (settings.amap_api_key && settings.amap_api_key !== ""));
  const sameCity = !["CROSS_CITY", "CITY_UNKNOWN"].includes(commute.status);
  const mapLinks = hasHome && sameCity
    ? buildCommuteMapLinks(
        settings.home_address,
        settings.home_city || "",
        job.work_address || job.area_district || job.company_name || "",
        job.city || "",
        settings.commute_mode || "transit",
      )
    : null;
  const defaultAutoSend = settings.deliver_auto_send !== "false";
  const defaultSendImg = settings.deliver_send_image !== "false" && resumeImg.exists;
  const imgDeliveryState = job.tailored_resume?.image_delivery || "NONE";
  const alreadyContacted = CONTACTED_STATUSES.has(job.status) || Boolean(sameAccountHistory);
  const crossPlatNames = [...new Set(crossPlatformHistory.map((h) => platformFullLabel(h.platform || "boss")))];
  // 未配置 AI 模型时绝不展示系统模板：输入框保持空白手写区。
  const greetingText = llmConfigured ? (job.custom_greeting || "") : "";
  const greetingPlaceholder = llmConfigured
    ? t("greet.placeholderAi", "点击「AI 生成」按 JD 生成专属招呼语，也可直接手写")
    : t("greet.placeholderManual", "输入打招呼内容，或点击上方你的个人常用语；配置 AI 模型后可按 JD 自动生成");
  const aiModelLabel = matchObj.ai_model || (aiEnriched ? (settings.llm_model || "") : "");
  const aiTimeLabel = fmtShortClock(matchObj.ai_updated_at);
  const aiElapsedLabel = formatElapsedSec(matchObj.ai_elapsed_ms);
  const greetAiGenerated = Boolean(matchObj.ai_greeting_generated) || (aiEnriched && matchObj.ai_greeting_generated !== false && Boolean(greetingText));
  const greetAiMeta = [matchObj.ai_greeting_model || "", fmtShortClock(matchObj.ai_greeting_updated_at)].filter(Boolean).join(" · ");
  const hasPrevGreeting = state.prevGreetingByJob.has(job.id);
  const analysisTask = state.aiTaskByJob.get(aiTaskKey(job.id, "analysis")) || null;
  const greetingTask = state.aiTaskByJob.get(aiTaskKey(job.id, "greeting")) || null;
  const intelTask = state.aiTaskByJob.get(aiTaskKey(job.id, "intel")) || null;
  const analysisReceipt = !analysisTask ? (state.aiReceiptByJob.get(aiTaskKey(job.id, "analysis")) || null) : null;
  const greetingReceipt = !greetingTask ? (state.aiReceiptByJob.get(aiTaskKey(job.id, "greeting")) || null) : null;
  const intelReceipt = !intelTask ? (state.aiReceiptByJob.get(aiTaskKey(job.id, "intel")) || null) : null;
  const isAnalysisRunning = Boolean(analysisTask);
  const isGreetingRunning = Boolean(greetingTask);
  const isIntelRunning = Boolean(intelTask);
  const updatedSet = state.justUpdatedByJob.get(job.id) || new Set();
  const isIntelAiReady = intel?.company_report?.generated_by === "llm";
  const greetingSourceTag = !greetingText
    ? ""
    : (greetAiGenerated
      ? `<span class="source-pill is-ai" id="insp-greeting-source" title="${esc(greetAiMeta || t("greet.sourceAiTitle", "AI 定制招呼语"))}">${t("greet.sourceAi", "AI 定制")}${greetAiMeta ? ` · ${esc(fmtShortClock(matchObj.ai_greeting_updated_at) || "")}` : ""}</span>`
      : `<span class="source-pill is-rule" id="insp-greeting-source">${t("greet.sourceRule", "规则草稿")}</span>`);
  const allSkillHighlightWords = [...aiHits, ...ruleHits];
  const jdParsed = formatStructuredJdHtml(job.jd_body || job.jd_text, allSkillHighlightWords);
  const isJdExpanded = state.expandedJdIds.has(job.id);

  els.jobInspectorPane.innerHTML = `
    <div class="inspector-head">
      <div>
        <h2 class="inspector-title">${esc(job.job_title)} · ${esc(job.company_name)}</h2>
        <p class="inspector-sub">
          <span class="salary">${esc(job.salary_range || t("insp.salaryNA", "薪资面议"))}</span> · ${esc(job.experience_req || t("insp.expAny", "经验不限"))} · ${esc(job.education_req || t("insp.eduAny", "学历不限"))} · ${esc(job.scale || t("insp.scaleUnknown", "规模未知"))} · ${esc(job.recruiter_title || t("insp.hrTitle", "HR"))}${t("insp.hrActiveWrap", `（${esc(job.recruiter_active || t("insp.hrActive", "近期活跃"))}）`, { v: esc(job.recruiter_active || t("insp.hrActive", "近期活跃")) })}
        </p>
      </div>
      <div class="inspector-controls">
        <button type="button" class="btn ${job.is_favorite ? "btn-fav-active" : "btn-secondary"} btn-xs" id="insp-fav-btn">${job.is_favorite ? t("action.favBtnActive", "已收藏") : t("action.favBtnIdle", "收藏")}</button>
        <button type="button" class="btn btn-secondary btn-xs" id="insp-open-chrome" title="${esc(t("insp.openPageTitle", "用本机 Google Chrome 打开岗位原页"))}">${t("insp.openPage", "打开原页")}</button>
        <button type="button" class="btn btn-ghost btn-xs" id="insp-open-page" title="${esc(t("insp.egoOpenTitle", "用已登录的 Ego 浏览器打开岗位原页"))}">${t("insp.egoOpen", "Ego 打开")}</button>
        ${job.filter_status === "FILTERED" ? `<button type="button" class="btn btn-secondary btn-xs" id="insp-restore-btn">${t("insp.restore", "放回")}</button>` : `<button type="button" class="btn btn-ghost btn-xs" id="insp-filter-out-btn">${t("insp.filterOut", "移入杂岗")}</button>`}
        <button type="button" class="btn btn-ghost btn-xs" id="insp-ban-btn">${t("insp.ban", "拉黑公司")}</button>
        ${alreadyContacted ? `<button type="button" class="btn btn-secondary btn-xs" id="insp-open-followup">${t("insp.followup", "连续沟通")}</button>` : ""}
      </div>
    </div>

    ${job.filter_status === "FILTERED" ? `<div class="alert-strip alert-warn" style="border-radius:8px;"><span><strong>${t("insp.filterReason", "已过滤原因：")}</strong>${esc(job.filter_reason || t("insp.filterReasonDefault", "非目标岗位"))}</span></div>` : ""}
    ${job.blacklisted ? `<div class="conflict-alert">${t("insp.blacklistBlock", `黑名单公司拦截：${esc(job.blacklisted.company_name)}（${esc(job.blacklisted.reason)}）`, { company: esc(job.blacklisted.company_name), reason: esc(job.blacklisted.reason) })}</div>` : ""}
    ${alreadyContacted ? `<div class="alert-strip alert-info" style="border-radius:8px;"><span><strong>${t("insp.dedupeLabel", "防重复提示：")}</strong>${CONTACTED_STATUSES.has(job.status) ? t("insp.dedupeStatus", `该岗位已处于「${esc(statusLabel(job.status))}」`, { status: esc(statusLabel(job.status)) }) : t("insp.dedupeAccount", `该公司此前已用 ${esc(profileDisplayName(sameAccountHistory?.profile_id || preferredProfile))} 沟通过（${esc((sameAccountHistory?.created_at || "").slice(0, 10))}）`, { account: esc(profileDisplayName(sameAccountHistory?.profile_id || preferredProfile)), date: esc((sameAccountHistory?.created_at || "").slice(0, 10)) })}${t("insp.dedupeSuffix", "；再次点击会先拦截确认。")}</span></div>` : ""}
    ${crossPlatformHistory.length > 0 ? `<div class="alert-strip alert-warn" style="border-radius:8px;"><span><strong>${t("insp.crossPlatLabel", "跨平台防重复提示：")}</strong>${t("insp.crossPlatBody", `该公司此前已在 <strong>${esc(crossPlatNames.join("、"))}</strong> 投递过；点击打招呼将先弹窗拦截确认。`, { platforms: esc(crossPlatNames.join("、")) })}</span></div>` : ""}

    <div class="inspector-tabs" role="tablist" aria-label="${esc(t("insp.tabs.aria", "岗位详情切换"))}">
      <button type="button" role="tab" id="itab-match" aria-selected="${state.inspectorTab === "match"}">${t("insp.tabs.job", "岗位与打招呼")}<span id="itab-match-run-dot" class="tab-run-dot" ${(!isAnalysisRunning && !isGreetingRunning) ? "hidden" : ""} title="${esc(t("insp.tabMatchDot", "后台正在执行 AI 分析或生成招呼语"))}"></span></button>
      <button type="button" role="tab" id="itab-intel" aria-selected="${state.inspectorTab === "intel"}">${t("insp.tabs.intel", "企业背调")}${isIntelAiReady ? `<span class="tab-ai-dot" title="${esc(t("insp.tabAiDot", "已由 AI 提炼企业背调"))}">AI</span>` : ""}<span id="itab-intel-run-dot" class="tab-run-dot" ${!isIntelRunning ? "hidden" : ""} title="${esc(t("insp.tabIntelDot", "后台正在执行企业背调"))}"></span></button>
    </div>

    <div role="tabpanel" aria-labelledby="itab-match" ${state.inspectorTab === "match" ? "" : "hidden"}>
      <div class="panel-inner insp-cards-stack">
        <!-- 卡片 1：规则初筛与通勤（AI 生成前的原始结果，永久保留不被覆盖） -->
        <section id="insp-eval-card" class="surface-box insp-eval-card">
          <div class="insp-eval-head">
            <div class="insp-eval-title-wrap">
              ${ruleScore != null ? `<span class="eval-score-num is-rule">${esc(ruleScore)}<small>${t("insp.scorePoint", "分")}</small></span>` : ""}
              <strong class="eval-verdict">${esc(gateText)}</strong>
              <span class="source-pill is-rule">${t("insp.pill.rule", "规则初筛（原始）")}</span>
            </div>
            <div class="match-summary-side">
              ${llmConfigured
                ? `<button type="button" class="btn ${aiEnriched ? "btn-secondary" : "btn-primary"} btn-xs" id="insp-ai-analyze" ${isAnalysisRunning ? "disabled" : ""} title="${esc(t("insp.analyzeTitle", "只做 AI 深度评分与 3 条针对性追问，支持与企业背调/打招呼并发执行"))}">${isAnalysisRunning ? t("insp.analyzing", "分析中...") : (aiEnriched ? t("insp.reanalyze", "AI 重新分析") : t("insp.analyze", "AI 深度分析"))}</button>`
                : `<button type="button" class="btn btn-ghost btn-xs" id="insp-goto-ai-settings">${t("insp.gotoAi", "配置模型解锁 AI 分析")}</button>`}
            </div>
          </div>

          ${ruleHits.length ? `
            <div class="eval-chip-row">
              <span class="eval-chip-label">${t("insp.ruleHits", "初筛命中")}</span>
              <div class="eval-chips">${ruleHits.map((h) => `<span class="eval-chip is-hit">${esc(h)}</span>`).join("")}</div>
            </div>` : ""}

          ${hasHome ? `
            <div class="eval-commute-row">
              <div class="eval-commute-info">
                <span class="eval-commute-tag">${t("insp.commuteTag", "通勤")}</span>
                <span class="eval-commute-addr">${esc(job.work_address || job.area_district || t("insp.commuteNoAddr", "暂未获取详细街道"))}</span>
                <span class="eval-commute-val ${commute.status === "DONE" ? "is-ready" : ""}">${esc(commute.status === "DONE" ? commute.summary : (commute.summary || t("insp.commuteNotCalced", "尚未测算")))}</span>
              </div>
              <div class="commute-actions">
                ${mapLinks ? `<a class="btn btn-ghost btn-xs" href="${esc(mapLinks.amapUrl)}" data-open-https="${esc(mapLinks.amapUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(t("insp.amapRouteTitle", "用高德地图查看实时路线"))}">${t("insp.amapRoute", "高德路线 ↗")}</a>` : ""}
                ${mapLinks ? `<a class="btn btn-ghost btn-xs" href="${esc(mapLinks.baiduUrl)}" data-open-https="${esc(mapLinks.baiduUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(t("insp.baiduRouteTitle", "用百度地图查看实时路线"))}">${t("insp.baiduRoute", "百度路线 ↗")}</a>` : ""}
                <button type="button" class="btn btn-secondary btn-xs" id="insp-calc-commute" ${sameCity ? "" : "hidden disabled"} title="${hasAmapKey ? esc(t("insp.calcCommuteTitleAmap", "通过高德测算同城通勤耗时")) : esc(t("insp.calcCommuteTitleNoKey", "需在偏好设置填写高德 Web 服务 Key 才可自动测算"))}">${t("insp.calcCommute", "测算通勤")}</button>
              </div>
            </div>
            <div id="insp-commute-hint" class="commute-inline-hint" hidden></div>` : ""}
        </section>

        <!-- 卡片 2：独立 AI 深度分析结果卡片（与原始初筛彻底分离，独立承载本模块进度与回执） -->
        <section id="insp-ai-analysis-card" class="surface-box insp-ai-card ${aiEnriched ? "" : "insp-ai-card-empty"} ${updatedSet.has("analysis") ? "ai-just-updated" : ""}">
          <div class="ai-inline-slot" data-ai-slot="analysis" ${(!analysisTask && !analysisReceipt) ? "hidden" : ""}>${analysisTask ? renderAiRunBannerHtml(analysisTask) : (analysisReceipt ? renderAiReceiptBannerHtml(analysisReceipt, "analysis") : "")}</div>
          ${aiEnriched ? `
            <div class="insp-eval-head">
              <div class="insp-eval-title-wrap">
                <span class="eval-score-num is-ai">${esc(aiScore)}<small>${t("insp.scorePoint", "分")}</small></span>
                <strong class="eval-verdict">${esc(aiVerdict)}</strong>
                <span class="source-pill is-ai">${esc(assessmentLabel(matchObj.score_scope))}</span>
                ${scoreDelta != null ? `<span class="delta-pill ${scoreDelta >= 0 ? "is-up" : "is-down"}">${scoreDelta >= 0 ? t("insp.deltaUp", `较初筛 +${scoreDelta}`, { d: scoreDelta }) : t("insp.deltaDown", `较初筛 ${scoreDelta}`, { d: scoreDelta })}</span>` : ""}
                ${(aiModelLabel || aiTimeLabel) ? `<span class="eval-meta-text">${esc([aiModelLabel, aiElapsedLabel, aiTimeLabel].filter(Boolean).join(" · "))}</span>` : ""}
              </div>
              ${llmConfigured ? `<button type="button" class="btn btn-ghost btn-xs" id="insp-ai-reanalyze" ${isAnalysisRunning ? "disabled" : ""}>${isAnalysisRunning ? t("insp.analyzing", "分析中...") : t("insp.reanalyzeOnly", "重新分析")}</button>` : ""}
            </div>

            ${renderAssessments(matchObj)}
            ${aiReason ? `<p class="eval-ai-reason">${esc(aiReason)}</p>` : ""}

            ${(aiHits.length || concerns.length) ? `
              <div class="eval-chips-block">
                ${aiHits.length ? `
                  <div class="eval-chip-row">
                    <span class="eval-chip-label is-ai">${t("insp.aiHits", "AI 命中")}</span>
                    <div class="eval-chips">${aiHits.map((h) => `<span class="eval-chip is-ai-hit">${esc(h)}</span>`).join("")}</div>
                  </div>` : ""}
                ${concerns.length ? `
                  <div class="eval-chip-row">
                    <span class="eval-chip-label is-warn">${t("insp.aiWatch", "AI 关注")}</span>
                    <div class="eval-chips">${concerns.map((c) => `<span class="eval-chip is-warn">${esc(c)}</span>`).join("")}</div>
                  </div>` : ""}
              </div>` : ""}

            ${interviewQuestions.length ? `
              <div class="ai-probes-sub">
                <span class="eval-chip-label is-ai">${t("insp.interviewQuestions", "面试官可能问我")}</span>
                <ol class="probe-list-cards">${interviewQuestions.map((q, i) => `<li class="probe-card-item"><span class="probe-idx">${i+1}</span><span class="probe-text">${esc(q)}</span></li>`).join("")}</ol>
              </div>` : ""}
            ${probeQuestions.length ? `
              <div class="ai-probes-sub" id="insp-probe-card">
                <div class="section-head">
                  <span class="eval-chip-label is-ai">${t("insp.probes", `我可以问招聘方（${probeQuestions.length} 条）`, { n: probeQuestions.length })}</span>
                  <button type="button" class="btn btn-ghost btn-xs" id="insp-copy-probe">${t("insp.copyAll", "复制全部")}</button>
                </div>
                <ol class="probe-list-cards" id="insp-probe-text">${probeQuestions.map((q, idx) => `
                  <li class="probe-card-item">
                    <span class="probe-idx">${idx + 1}</span>
                    <span class="probe-text">${esc(q)}</span>
                    <button type="button" class="btn btn-ghost btn-xs probe-copy-one" data-copy-probe-idx="${idx}">${t("insp.copy", "复制")}</button>
                  </li>`).join("")}</ol>
              </div>` : ""}

            ${renderAiTraceDetailsHtml(matchObj, intel)}
          ` : `
            <div class="insp-ai-empty-row">
              <div class="insp-ai-empty-copy">
                <span class="source-pill is-ai">${t("insp.aiPill", "AI 深度分析")}</span>
                <span class="muted">${t("insp.aiEmptyHint", "尚未生成 · 独立产出 AI 客观评分、匹配关注点与 3 条针对性追问（支持与背调/招呼语并发执行）")}</span>
              </div>
              ${llmConfigured ? `<button type="button" class="btn btn-secondary btn-xs" id="insp-probe-gen-btn" ${isAnalysisRunning ? "disabled" : ""}>${isAnalysisRunning ? t("insp.analyzing", "分析中...") : t("insp.probeGen", "立即分析")}</button>` : ""}
            </div>
          `}
        </section>

        <!-- 卡片 3：按平台自适应的投递 / 打招呼卡 -->
        <section id="insp-greet-card" class="greet-action-card ${updatedSet.has("greeting") ? "ai-just-updated" : ""}">
          <div class="greet-card-head">
            <span class="greet-card-title">
              <span>${currentPlat === "boss" ? t("greet.title", "打招呼") : (currentPlat === "zhaopin" ? t("greet.titleZhaopin", "智联投递") : (currentPlat === "job51" ? t("greet.titleJob51", "51job 投递") : (currentPlat === "nowcoder" ? t("greet.titleNowcoder", "牛客投递") : (currentPlat === "liepin" ? t("greet.titleLiepin", "猎聘投递") : t("greet.titleExternal", "官网 / 外渠投递")))))}</span>
              <span class="muted" style="font-weight:500;">${t("greet.len", `(<strong id="insp-greeting-len">${greetingUnits(greetingText)}</strong>/100 格)`, { n: greetingUnits(greetingText) })}</span>
              ${greetingSourceTag}
            </span>
            ${llmConfigured ? `
            <div class="greet-card-actions">
              ${hasPrevGreeting ? `<button type="button" class="btn btn-ghost btn-xs" id="insp-undo-greeting" title="${esc(t("greet.undoTitle", "恢复 AI 生成前的上一版招呼语"))}">${t("greet.undo", "撤回上一版")}</button>` : ""}
              <button type="button" class="btn btn-secondary btn-xs" id="insp-regen-greeting" ${isGreetingRunning ? "disabled" : ""} title="${esc(t("greet.regenTitle", "只用 AI 重写 目标 90～100 格的岗位招呼草稿，支持与其他 AI 任务并发执行"))}">${isGreetingRunning ? t("greet.regenBusy", "生成中...") : (greetingText ? t("greet.regenAgain", "AI 换一版") : t("greet.regenNew", "AI 生成"))}</button>
              <button type="button" class="btn btn-ghost btn-xs" id="insp-copy-greeting">${t("insp.copy", "复制")}</button>
            </div>` : ""}
          </div>

          <div class="ai-inline-slot" data-ai-slot="greeting" ${(!greetingTask && !greetingReceipt) ? "hidden" : ""}>${greetingTask ? renderAiRunBannerHtml(greetingTask) : (greetingReceipt ? renderAiReceiptBannerHtml(greetingReceipt, "greeting") : "")}</div>

          ${!llmConfigured ? (quickGreetings.length
            ? `<div class="quick-greetings">${quickGreetings.map((t, i) => `<button type="button" class="btn btn-secondary btn-xs" data-quick-greeting="${i}">${esc(t)}</button>`).join("")}</div>`
            : `<div class="inline-note"><span>${t("greet.quickNote", "去设置保存个人常用语 / 配置 AI 模型")}</span><button type="button" class="btn-text" id="insp-goto-greeting-settings">${t("greet.gotoSettings", "前往设置")}</button></div>`) : ""}

          <textarea id="insp-greeting" class="greet-textarea" rows="3" maxlength="200" placeholder="${esc(greetingPlaceholder)}">${esc(greetingText)}</textarea>

          <div class="greet-footer">
            <div class="greet-options">
              <label class="inline-ctrl">
                <span>${t("greet.account", "账号")}</span>
                <select id="insp-profile-select" class="input-compact">
                  ${profilePool.map((p) => {
                    const tr = tracks.find((t) => t.profile_id === p.id);
                    const qTxt = tr ? ` ${tr.today_delivered}/${tr.daily_limit || 150}` : "";
                    return `<option value="${esc(p.id)}" ${p.id === preferredProfile ? "selected" : ""}>${esc(profileDisplayName(p.id))}${esc(qTxt)}</option>`;
                  }).join("")}
                </select>
              </label>

              ${currentPlat === "boss" ? `
              <label class="check-label" for="insp-send-img-chk">
                <input type="checkbox" id="insp-send-img-chk" ${defaultSendImg ? "checked" : ""} ${resumeImg.exists ? "" : "disabled"}>
                <span>${t("greet.sendImg", "附图片简历")}</span>
              </label>
              ${resumeImg.exists
                ? `<button type="button" class="btn-text" id="insp-preview-img-btn">${t("insp.preview", "预览")}</button>`
                : `<button type="button" class="btn-text" id="insp-goto-resume-upload">${t("greet.uploadResume", "上传简历图")}</button>`}
              ` : `<input type="checkbox" id="insp-send-img-chk" hidden>`}

              ${(currentPlat === "boss" || currentPlat === "zhaopin" || currentPlat === "job51" || currentPlat === "nowcoder" || currentPlat === "liepin") ? `
              <label class="check-label" for="insp-auto-send-chk" title="${esc(t("greet.autoSendTitle", "取消勾选则只填好内容停在聊天页，由你亲自发送"))}">
                <input type="checkbox" id="insp-auto-send-chk" ${defaultAutoSend ? "checked" : ""}>
                <span>${t("greet.autoSend", "自动发送")}</span>
              </label>
              ` : `<input type="checkbox" id="insp-auto-send-chk" hidden>`}
            </div>

            <div class="greet-cta-group">
              ${(currentPlat === "boss" && alreadyContacted && imgDeliveryState !== "SENT" && resumeImg.exists)
                ? `<button type="button" class="btn btn-secondary btn-sm" id="insp-send-img-only" ${job.blacklisted ? "disabled" : ""}>${t("greet.sendImgOnly", "补发图片简历")}</button>`
                : ""}
              ${currentPlat !== "boss"
                ? `<button type="button" class="btn btn-secondary btn-sm" id="insp-mark-delivered" ${job.blacklisted ? "disabled" : ""}>${t("greet.markDelivered", "标记已投递")}</button>`
                : ""}
              <button type="button" class="btn btn-secondary btn-sm" id="insp-find-official">${t("greet.findOfficial", "搜官网/邮箱")}</button>
              <button type="button" class="btn btn-primary btn-sm greet-main-btn" id="insp-deliver-main" ${job.blacklisted ? "disabled" : ""}>${currentPlat === "boss" ? t("greet.deliver", "一键打招呼") : (currentPlat === "zhaopin" ? t("greet.deliverZhaopin", "智联一键投递") : (currentPlat === "job51" ? t("greet.deliverJob51", "51job 一键投递") : (currentPlat === "nowcoder" ? t("greet.deliverNowcoder", "牛客一键申请") : (currentPlat === "liepin" ? t("greet.deliverLiepin", "猎聘一键投递") : t("greet.openApply", "打开原页去投递")))))}</button>
            </div>
          </div>

          ${currentPlat === "boss" && imgDeliveryState === "PENDING_REPLY" ? `<p class="muted" style="margin:0;">${t("greet.imgPending", "上次已成功发出招呼语；对方回复前 Boss 暂锁首图，待 HR 回复后点「补发图片简历」。")}</p>` : ""}
          <div id="insp-official-result" class="inline-note" style="display:none;flex-direction:column;align-items:stretch;gap:6px;margin-top:8px;" hidden></div>
        </section>

        <!-- 卡片 4：结构化岗位 JD 与备注 -->
        <section id="insp-jd-card" class="surface-box insp-jd-card">
          <div class="section-head">
            <div class="jd-head-left">
              <h3>${t("jd.title", "岗位 JD")}</h3>
              ${allSkillHighlightWords.length ? `<span class="muted jd-hl-hint">${t("jd.hlHint", "已高亮命中词")}</span>` : ""}
            </div>
            <div class="jd-head-right">
              <span class="muted">${esc(job.matched_query || "")}${job.updated_at ? ` · ${esc(fmtTime(job.updated_at))}` : ""}</span>
              <button type="button" class="btn btn-ghost btn-xs" id="insp-copy-jd">${t("jd.copy", "复制 JD")}</button>
            </div>
          </div>
          <div class="job-parties">
            ${[
              [t("jd.employer", "招聘公司"), job.company_name],
              [t("jd.client", "客户公司"), clientName(job)],
              [t("jd.size", "客户规模"), job.customer_scale],
              [t("jd.work", "工作地点"), job.work_address || [job.city, job.area_district].filter(Boolean).join(" ")],
              [t("jd.address", "客户地址"), job.customer_address],
            ].filter(([,v]) => v).map(([k,v]) => `<div><span class="muted">${esc(k)}</span>　${esc(v)}</div>`).join("")}
            ${clientName(job) ? `<small class="muted">${t("jd.verify", "代招 / 驻场关系待核实")}</small>` : ""}
          </div>
          <div id="insp-jd-body" class="jd-structured ${jdParsed.isLong && !isJdExpanded ? "is-collapsed" : ""}">
            ${jdParsed.html}
          </div>
          ${jdParsed.isLong ? `
            <div class="jd-expand-row">
              <button type="button" class="btn btn-ghost btn-xs" id="insp-toggle-jd">${isJdExpanded ? t("jd.collapse", "收起 JD ▴") : t("jd.expand", `展开完整 JD（共 ${jdParsed.itemCount} 条）▾`, { n: jdParsed.itemCount })}</button>
            </div>` : ""}
          ${job.company_intro ? `<details class="job-source"><summary>${t("jd.intro", "招聘公司介绍")}</summary><div>${esc(job.company_intro)}</div></details>` : ""}
          <details class="job-source"><summary>${t("jd.raw", "原始 JD")}</summary><div>${esc(job.jd_text || "")}</div></details>
          <div class="jd-notes-row">
            <input type="text" id="insp-notes" placeholder="${esc(t("jd.notesPlaceholder", "随手记一句跟进备注..."))}" value="${esc(job.notes || "")}">
            <button type="button" class="btn btn-secondary btn-xs" id="insp-save-notes" style="flex:none;">${t("jd.saveNotes", "保存备注")}</button>
          </div>
        </section>
      </div>
    </div>

    <div role="tabpanel" aria-labelledby="itab-intel" ${state.inspectorTab === "intel" ? "" : "hidden"}>
      <div class="panel-inner company-tab ${updatedSet.has("intel") ? "ai-just-updated" : ""}">
        ${renderIntelTabHtml(job, intel, llmConfigured, intelTask, intelReceipt)}
      </div>
    </div>
  `;

  // Wire sub-tabs
  const itabs = [...els.jobInspectorPane.querySelectorAll('.inspector-tabs [role="tab"]')];
  const ipanels = [...els.jobInspectorPane.querySelectorAll('[role="tabpanel"]')];
  itabs.forEach((t) => {
    t.addEventListener("click", () => {
      state.inspectorTab = t.id.replace("itab-", "");
      itabs.forEach((x) => x.setAttribute("aria-selected", String(x === t)));
      ipanels.forEach((p) => { p.hidden = p.getAttribute("aria-labelledby") !== t.id; });
    });
  });

  // Tauri WebView does not open `target="_blank"` itself, so route these through the backend.
  els.jobInspectorPane.querySelectorAll("[data-open-https]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openExternalHttpsUrl(link.dataset.openHttps);
    });
  });

  const greetingEl = document.getElementById("insp-greeting");
  const lenEl = document.getElementById("insp-greeting-len");
  function showGreetingLength(text) {
    const units = greetingUnits(text);
    lenEl.textContent = units;
    lenEl.style.color = units > 100 ? "var(--danger, #b42318)" : "";
  }
  showGreetingLength(greetingEl.value);
  const sendImgChk = document.getElementById("insp-send-img-chk");
  const autoSendChk = document.getElementById("insp-auto-send-chk");
  const mainDeliverBtn = document.getElementById("insp-deliver-main");

  const updateDeliverBtnText = () => {
    if (currentPlat !== "boss") {
      if (currentPlat === "zhaopin") {
        mainDeliverBtn.textContent = autoSendChk.checked
          ? t("greet.deliverZhaopin", "智联一键投递")
          : t("greet.deliverZhaopinPrefill", "打开智联核对后投递");
      } else if (currentPlat === "job51") {
        mainDeliverBtn.textContent = autoSendChk.checked
          ? t("greet.deliverJob51", "51job 一键投递")
          : t("greet.deliverJob51Prefill", "打开 51job 核对后投递");
      } else if (currentPlat === "nowcoder") {
        mainDeliverBtn.textContent = autoSendChk.checked
          ? t("greet.deliverNowcoder", "牛客一键申请")
          : t("greet.deliverNowcoderPrefill", "打开牛客核对后申请");
      } else if (currentPlat === "liepin") {
        mainDeliverBtn.textContent = autoSendChk.checked
          ? t("greet.deliverLiepin", "猎聘一键投递")
          : t("greet.deliverLiepinPrefill", "打开猎聘核对后投递");
      } else {
        mainDeliverBtn.textContent = t("greet.openApply", "打开原页去投递");
      }
      return;
    }
    if (alreadyContacted) {
      mainDeliverBtn.textContent = t("greet.deliverAgain", "再次打招呼");
      return;
    }
    if (!autoSendChk.checked) {
      mainDeliverBtn.textContent = t("greet.deliverPrefill", "跳转聊天页（预填内容）");
    } else if (sendImgChk.checked && resumeImg.exists) {
      mainDeliverBtn.textContent = t("greet.deliverImg", "一键打招呼（附图片简历）");
    } else {
      mainDeliverBtn.textContent = t("greet.deliver", "一键打招呼");
    }
  };
  sendImgChk.addEventListener("change", updateDeliverBtnText);
  autoSendChk.addEventListener("change", updateDeliverBtnText);
  updateDeliverBtnText();

  greetingEl.addEventListener("input", () => {
    showGreetingLength(greetingEl.value);
    const srcPill = document.getElementById("insp-greeting-source");
    if (srcPill) {
      srcPill.className = "source-pill is-manual";
      srcPill.textContent = t("greet.sourceManual", "手动编辑");
    }
  });

  // Wire per-scope AI receipt dismiss & 1-click jump chips
  els.jobInspectorPane.querySelectorAll("[data-dismiss-receipt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sc = btn.dataset.dismissReceipt;
      state.aiReceiptByJob.delete(aiTaskKey(job.id, sc));
      updateLiveAiBannerDom(job.id, sc);
    });
  });
  els.jobInspectorPane.querySelectorAll("[data-receipt-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.receiptJump;
      if (target === "intel") {
        document.getElementById("itab-intel")?.click();
        return;
      }
      document.getElementById("itab-match")?.click();
      const map = { analysis: "insp-ai-analysis-card", eval: "insp-ai-analysis-card", greeting: "insp-greet-card", probe: "insp-probe-card" };
      const el = document.getElementById(map[target] || "");
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        el.classList.remove("ai-just-updated");
        void el.offsetWidth;
        el.classList.add("ai-just-updated");
        setTimeout(() => el.classList.remove("ai-just-updated"), 1400);
      }
    });
  });

  // Wire structured JD expand/collapse & copy
  document.getElementById("insp-toggle-jd")?.addEventListener("click", () => {
    const bodyEl = document.getElementById("insp-jd-body");
    const btnEl = document.getElementById("insp-toggle-jd");
    if (!bodyEl || !btnEl) return;
    const expanded = state.expandedJdIds.has(job.id);
    if (expanded) {
      state.expandedJdIds.delete(job.id);
      bodyEl.classList.add("is-collapsed");
      btnEl.textContent = t("jd.expand", `展开完整 JD（共 ${jdParsed.itemCount} 条）▾`, { n: jdParsed.itemCount });
    } else {
      state.expandedJdIds.add(job.id);
      bodyEl.classList.remove("is-collapsed");
      btnEl.textContent = t("jd.collapse", "收起 JD ▴");
    }
  });
  document.getElementById("insp-copy-jd")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(job.jd_text || "");
      const btn = document.getElementById("insp-copy-jd");
      if (btn) {
        btn.textContent = t("common.copied", "已复制");
        setTimeout(() => { btn.textContent = t("jd.copy", "复制 JD"); }, 1200);
      }
      els.liveLogLatest.textContent = t("action.copyJd", "已复制岗位 JD 到剪贴板");
    } catch {}
  });

  els.jobInspectorPane.querySelectorAll("[data-quick-greeting]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const text = quickGreetings[Number(btn.dataset.quickGreeting)];
      if (!text) return;
      greetingEl.value = text;
      showGreetingLength(text);
    });
  });

  const setScopeButtonsBusy = (scope, busy) => {
    if (state.selectedJobId !== job.id) return;
    if (scope === "analysis") {
      const analyzeBtn = document.getElementById("insp-ai-analyze");
      const reanalyzeBtn = document.getElementById("insp-ai-reanalyze");
      const probeGenBtn = document.getElementById("insp-probe-gen-btn");
      if (analyzeBtn) {
        analyzeBtn.disabled = busy;
        analyzeBtn.textContent = busy ? t("insp.analyzing", "分析中...") : (aiEnriched ? t("insp.reanalyze", "AI 重新分析") : t("insp.analyze", "AI 深度分析"));
      }
      if (reanalyzeBtn) {
        reanalyzeBtn.disabled = busy;
        reanalyzeBtn.textContent = busy ? t("insp.analyzing", "分析中...") : t("insp.reanalyzeOnly", "重新分析");
      }
      if (probeGenBtn) {
        probeGenBtn.disabled = busy;
        probeGenBtn.textContent = busy ? t("insp.analyzing", "分析中...") : t("insp.probeGen", "立即分析");
      }
    } else if (scope === "greeting") {
      const regenBtn = document.getElementById("insp-regen-greeting");
      if (regenBtn) {
        regenBtn.disabled = busy;
        regenBtn.textContent = busy ? t("greet.regenBusy", "生成中...") : (greetingEl?.value ? t("greet.regenAgain", "AI 换一版") : t("greet.regenNew", "AI 生成"));
      }
    } else if (scope === "intel") {
      const intelBtn = document.getElementById("insp-refresh-intel");
      const rawIntelBtn = document.getElementById("insp-fetch-raw-intel");
      if (intelBtn) {
        intelBtn.disabled = busy;
        intelBtn.textContent = busy ? t("intel.ai.runningBtn", "联网提炼中...") : (isIntelAiReady ? t("intel.ai.rerunBtn", "重新联网背调并 AI 提炼") : t("intel.ai.runBtn", "联网背调并 AI 提炼"));
      }
      if (rawIntelBtn) rawIntelBtn.disabled = busy;
    }
  };

  const runAiScope = async ({ scope = "analysis", runWebSearch = false, label = "" } = {}) => {
    const taskJobId = job.id;
    const key = aiTaskKey(taskJobId, scope);
    if (state.aiTaskByJob.has(key)) return; // Already running this exact scope on this job
    const cfgByScope = {
      analysis: {
        title: t("aiTask.analysis.title", "AI 岗位深度分析进行中（仅评分与追问）"),
        steps: [t("aiTask.analysis.step1", "读取简历与岗位 JD"), t("aiTask.analysis.step2", "大模型评估匹配度与生成 3 条追问")],
        stepDelays: [400],
      },
      intel: {
        title: t("aiTask.intel.title", "企业背调联网检索与 AI 提炼进行中（仅企业背调）"),
        steps: [t("aiTask.intel.step1", "联网抓取工商与公开口碑"), t("aiTask.intel.step2", "过滤噪声来源"), t("aiTask.intel.step3", "大模型提炼企业背调报告")],
        stepDelays: [2400, 5200],
        workerLabel: label || t("aiTask.intel.workerLabel", "正在联网检索企业工商与口碑..."),
      },
      greeting: {
        title: t("aiTask.greeting.title", "AI 定制打招呼语生成中（仅招呼语）"),
        steps: [t("aiTask.greeting.step1", "读取简历核心经历与 JD"), t("aiTask.greeting.step2", "大模型生成 目标 90～100 格的岗位招呼草稿")],
        stepDelays: [300],
      },
    };
    const cfg = cfgByScope[scope] || cfgByScope.analysis;
    const prevGreetingSnapshot = scope === "greeting" ? String(document.getElementById("insp-greeting")?.value || job.custom_greeting || "") : null;
    const startedAt = Date.now();
    startAiJobTask(taskJobId, scope, {
      title: cfg.title,
      steps: cfg.steps,
      stepDelays: cfg.stepDelays,
    });
    setScopeButtonsBusy(scope, true);
    // Only Ego web-search uses the browser worker; pure LLM HTTP calls run fully concurrently without locking toolbar!
    const usesEgoWorker = scope === "intel" && runWebSearch;
    if (usesEgoWorker) setWorkerBusy(true, cfg.workerLabel);
    try {
      const res = await api(`/api/jobs/${taskJobId}/ai-enrich`, {
        method: "POST",
        body: JSON.stringify({ scope, runWebSearch, forceIntelRefresh: runWebSearch }),
      });
      const next = res?.job || res;
      if (next && typeof next === "object" && next.id) {
        const existing = state.jobDetailCache.get(taskJobId) || job;
        const resolvedIntel = (next.intel && Object.keys(next.intel).length)
          ? next.intel
          : ((next.intel_json && Object.keys(next.intel_json).length) ? next.intel_json : existing.intel);
        // Merge ONLY the updated scope cleanly onto cached detail so concurrent tasks never clobber each other!
        const mergedDetail = { ...existing };
        if (scope === "intel") {
          mergedDetail.intel = resolvedIntel;
          mergedDetail.intel_json = resolvedIntel;
          mergedDetail.intel_summary = next.intel_summary ?? mergedDetail.intel_summary;
        } else if (scope === "greeting") {
          mergedDetail.custom_greeting = next.custom_greeting ?? mergedDetail.custom_greeting;
          mergedDetail.match = {
            ...(existing.match || {}),
            ai_greeting_generated: next.match?.ai_greeting_generated,
            ai_greeting_fact_guard: next.match?.ai_greeting_fact_guard,
            ai_greeting_model: next.match?.ai_greeting_model,
            ai_greeting_updated_at: next.match?.ai_greeting_updated_at,
            ai_greeting_elapsed_ms: next.match?.ai_greeting_elapsed_ms,
          };
        } else {
          mergedDetail.match_score = next.match_score ?? mergedDetail.match_score;
          mergedDetail.apply_advice = next.apply_advice ?? mergedDetail.apply_advice;
          mergedDetail.match = { ...(existing.match || {}), ...(next.match || {}) };
        }
        // Preserve in-progress user draft if user is currently editing greeting/notes while another scope finished
        if (state.selectedJobId === taskJobId) {
          if (scope !== "greeting") {
            const curGreet = document.getElementById("insp-greeting")?.value;
            if (curGreet != null) mergedDetail.custom_greeting = curGreet;
          }
          const curNotes = document.getElementById("insp-notes")?.value;
          if (curNotes != null) mergedDetail.notes = curNotes;
        }
        state.jobDetailCache.set(taskJobId, mergedDetail);

        const listIdx = (state.data?.jobs || []).findIndex((x) => x.id === taskJobId);
        if (listIdx >= 0) {
          if (scope === "intel") {
            state.data.jobs[listIdx].company_report_ready = resolvedIntel?.company_report?.generated_by === "llm";
          } else if (scope === "analysis") {
            state.data.jobs[listIdx] = {
              ...state.data.jobs[listIdx],
              match_score: next.match_score ?? state.data.jobs[listIdx].match_score,
              apply_advice: next.apply_advice ?? state.data.jobs[listIdx].apply_advice,
              ai_enriched: Boolean(next.match?.ai_enriched || next.ai_enriched),
              ai_verdict: next.match?.ai_verdict || next.ai_verdict || "",
              ai_match_reason: next.match?.ai_match_reason || next.ai_match_reason || "",
              match: { ...(state.data.jobs[listIdx].match || {}), ...(next.match || {}) },
            };
          }
        }
        const m = next.match || {};
        const rep = resolvedIntel?.company_report || {};
        if (scope === "intel") {
          const srcCnt = Array.isArray(rep.sources) ? rep.sources.length : 0;
          const flagCnt = Array.isArray(rep.red_flags) ? rep.red_flags.length : 0;
          state.aiReceiptByJob.set(key, {
            title: t("aiReceipt.intel.title", "企业背调 AI 提炼已完成（未改动岗位评分与招呼语）"),
            model: rep.ai_model || settings.llm_model || "",
            elapsedMs: rep.ai_elapsed_ms || (Date.now() - startedAt),
            updatedAt: rep.updated_at || new Date().toISOString(),
            items: [
              ...(flagCnt > 0 ? [{ label: t("aiReceipt.intel.flags", `识别 ${flagCnt} 条避雷提示`, { n: flagCnt }), target: "intel", tone: "warn" }] : []),
              ...(srcCnt > 0 ? [{ label: t("aiReceipt.intel.sources", `核验 ${srcCnt} 条公开来源`, { n: srcCnt }), target: "intel", tone: "ok" }] : []),
            ],
          });
          markJobSectionsUpdated(taskJobId, ["intel"]);
        } else if (scope === "greeting") {
          const nextGreeting = String(next.custom_greeting || "");
          if (prevGreetingSnapshot && prevGreetingSnapshot !== nextGreeting) {
            state.prevGreetingByJob.set(taskJobId, prevGreetingSnapshot);
          }
          const guardFailed = m.ai_greeting_fact_guard && m.ai_greeting_fact_guard.passed === false;
          state.aiReceiptByJob.set(key, {
            title: t("aiReceipt.greeting.title", "专属打招呼语已生成（未改动评分与背调）"),
            model: m.ai_greeting_model || settings.llm_model || "",
            elapsedMs: m.ai_greeting_elapsed_ms || (Date.now() - startedAt),
            updatedAt: m.ai_greeting_updated_at || new Date().toISOString(),
            items: [
              nextGreeting && !guardFailed
                ? { label: t("aiReceipt.greeting.done", `已生成 ${nextGreeting.length} 字（可点右上角「撤回上一版」）`, { n: nextGreeting.length }), target: "greeting", tone: "ok" }
                : { label: t("aiReceipt.greeting.guard", "触发事实防编造保护，已保留原草稿"), target: "greeting", tone: "warn" },
            ],
          });
          markJobSectionsUpdated(taskJobId, ["greeting"]);
        } else {
          const scoreOut = m.ai_score ?? next.match_score ?? 0;
          const verdictOut = m.ai_verdict || "";
          const probesOut = Array.isArray(m.ai_probe_questions) ? m.ai_probe_questions.length : 0;
          const deltaTxt = m.rule_score != null ? t("aiReceipt.analysis.delta", `（较初筛 ${scoreOut - Number(m.rule_score) >= 0 ? "+" : ""}${scoreOut - Number(m.rule_score)}）`, { d: scoreOut - Number(m.rule_score) }) : "";
          state.aiReceiptByJob.set(key, {
            title: t("aiReceipt.analysis.title", "AI 岗位深度分析已完成（未改动招呼语与背调）"),
            model: m.ai_model || settings.llm_model || "",
            elapsedMs: m.ai_elapsed_ms || (Date.now() - startedAt),
            updatedAt: m.ai_updated_at || new Date().toISOString(),
            items: [
              { label: t("aiReceipt.analysis.score", `岗位匹配分 ${scoreOut} 分${verdictOut ? ` · ${verdictOut}` : ""}${deltaTxt}`, { n: scoreOut, verdict: verdictOut ? ` · ${verdictOut}` : "", delta: deltaTxt }), target: "analysis", tone: "ok" },
              ...(probesOut > 0 ? [{ label: t("aiReceipt.analysis.probes", `生成 ${probesOut} 条针对性追问`, { n: probesOut }), target: "probe", tone: "ok" }] : []),
            ],
          });
          markJobSectionsUpdated(taskJobId, ["analysis"]);
        }
      }
      stopAiJobTask(taskJobId, scope);
      renderJobList();
      if (state.selectedJobId === taskJobId) {
        await renderInspector(false);
      }
      els.liveLogLatest.textContent = scope === "intel"
        ? t("ai.liveLog.intelDone", "企业背调 AI 提炼已完成")
        : (scope === "greeting" ? t("ai.liveLog.greetingDone", "专属打招呼语已更新") : t("ai.liveLog.analysisDone", "AI 岗位深度分析已完成"));
    } catch (err) {
      stopAiJobTask(taskJobId, scope);
      updateLiveAiBannerDom(taskJobId, scope);
      setScopeButtonsBusy(scope, false);
      appAlert(err.message, { type: "error" });
    } finally {
      if (usesEgoWorker) setWorkerBusy(false);
    }
  };

  document.getElementById("insp-ai-analyze")?.addEventListener("click", () => runAiScope({ scope: "analysis" }));
  document.getElementById("insp-ai-reanalyze")?.addEventListener("click", () => runAiScope({ scope: "analysis" }));
  document.getElementById("insp-probe-gen-btn")?.addEventListener("click", () => runAiScope({ scope: "analysis" }));
  document.getElementById("insp-goto-ai-settings")?.addEventListener("click", () => switchView("settings"));
  document.getElementById("insp-intel-goto-ai")?.addEventListener("click", () => switchView("settings"));
  document.getElementById("insp-goto-greeting-settings")?.addEventListener("click", () => switchView("settings"));

  document.getElementById("insp-regen-greeting")?.addEventListener("click", () => runAiScope({ scope: "greeting" }));

  document.getElementById("insp-undo-greeting")?.addEventListener("click", async () => {
    const prevText = state.prevGreetingByJob.get(job.id);
    if (prevText == null) return;
    state.prevGreetingByJob.delete(job.id);
    greetingEl.value = prevText;
    showGreetingLength(prevText);
    const cached = state.jobDetailCache.get(job.id);
    if (cached) cached.custom_greeting = prevText;
    try {
      await api(`/api/jobs/${job.id}`, {
        method: "PATCH",
        body: JSON.stringify({ custom_greeting: prevText }),
      });
    } catch {}
    await renderInspector(false);
    els.liveLogLatest.textContent = t("action.greetingRestored", "已撤回并恢复上一版打招呼语");
  });

  document.getElementById("insp-copy-greeting")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(greetingEl.value);
      els.liveLogLatest.textContent = t("action.copyGreeting", "已复制打招呼内容到剪贴板");
    } catch {}
  });

  document.getElementById("insp-preview-img-btn")?.addEventListener("click", () => {
    els.imagePreviewFull.src = resumeImg.url;
    els.imagePreviewModal.showModal();
    els.imagePreviewModal.querySelector(".image-lightbox-body")?.scrollTo(0, 0);
  });

  document.getElementById("insp-goto-resume-upload")?.addEventListener("click", () => {
    switchView("resumes");
  });

  document.getElementById("insp-copy-probe")?.addEventListener("click", async () => {
    const txt = [...document.querySelectorAll("#insp-probe-text .probe-text")].map((el, i) => `${i + 1}. ${el.textContent.trim()}`).join("\n");
    try {
      await navigator.clipboard.writeText(txt);
      els.liveLogLatest.textContent = t("action.copyProbeAll", "已复制全部针对性追问到剪贴板");
    } catch {}
  });

  els.jobInspectorPane.querySelectorAll("[data-copy-probe-idx]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const q = probeQuestions[Number(btn.dataset.copyProbeIdx)];
      if (!q) return;
      try {
        await navigator.clipboard.writeText(q);
        btn.textContent = t("common.copied", "已复制");
        setTimeout(() => { btn.textContent = t("insp.copy", "复制"); }, 1200);
        els.liveLogLatest.textContent = t("action.copyProbeOne", "已复制该条追问到剪贴板");
      } catch {}
    });
  });

  document.getElementById("insp-save-notes").addEventListener("click", async () => {
    const notes = document.getElementById("insp-notes").value;
    const greeting = greetingEl.value.trim();
    const listItem = (state.data?.jobs || []).find((x) => x.id === job.id);
    if (listItem) listItem.notes = notes;
    const cached = state.jobDetailCache.get(job.id);
    if (cached) {
      cached.notes = notes;
      cached.custom_greeting = greeting;
    }
    await api(`/api/jobs/${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ notes, custom_greeting: greeting }),
    });
    els.liveLogLatest.textContent = t("action.notesSaved", "已保存岗位备注");
  });

  document.getElementById("insp-open-followup")?.addEventListener("click", () => {
    openFollowupModal(job.id, document.getElementById("insp-profile-select")?.value || preferredProfile);
  });

  document.getElementById("insp-fav-btn")?.addEventListener("click", () => {
    toggleJobFavorite(job.id);
  });

  document.getElementById("insp-open-chrome")?.addEventListener("click", async () => {
    try {
      const res = await api(`/api/jobs/${job.id}/open-chrome`, { method: "POST", body: "{}" });
      els.liveLogLatest.textContent = t("action.chromeOpened", `已用 ${res.browser || "Google Chrome"} 打开「${job.company_name} · ${job.job_title}」`, { browser: res.browser || "Google Chrome", company: job.company_name, job: job.job_title });
    } catch (err) {
      appAlert(err.message, { type: "error" });
    }
  });

  document.getElementById("insp-open-page").addEventListener("click", async () => {
    const profileId = document.getElementById("insp-profile-select").value;
    setWorkerBusy(true, t("action.egoOpening", `正在用 ${profileId} 打开岗位原网页...`, { id: profileId }));
    try {
      await api(`/api/jobs/${job.id}/open`, { method: "POST", body: JSON.stringify({ profileId }) });
      els.liveLogLatest.textContent = t("action.egoOpened", `已在 Ego (${profileId}) 打开岗位详情页`, { id: profileId });
    } catch (err) {
      appAlert(err.message, { type: "error" });
    } finally {
      setWorkerBusy(false);
    }
  });

  document.getElementById("insp-ban-btn").addEventListener("click", async () => {
    if (!(await appConfirm(t("blacklist.confirm", `确定将「${job.company_name}」加入黑名单屏蔽吗？`, { company: job.company_name }), { title: t("blacklist.confirmTitle", "加入企业黑名单"), okText: t("blacklist.confirmOk", "确认拉黑"), danger: true }))) return;
    await api("/api/blacklist", { method: "POST", body: JSON.stringify({ company_name: job.company_name, reason: t("blacklist.reason", "工作台拉黑") }) });
    await refreshState();
  });

  document.getElementById("insp-restore-btn")?.addEventListener("click", () => {
    moveJobFilterStatus(job.id, "PASS");
  });

  document.getElementById("insp-filter-out-btn")?.addEventListener("click", () => {
    moveJobFilterStatus(job.id, "FILTERED");
  });

  document.getElementById("insp-fetch-raw-intel")?.addEventListener("click", async () => {
    const btn = document.getElementById("insp-fetch-raw-intel");
    if (btn) { btn.disabled = true; btn.textContent = t("action.rawIntelBusy", "抓取中..."); }
    setWorkerBusy(true, t("action.rawIntelFetching", "正在联网抓取原始工商、参保与口碑片段（0 Token）..."));
    try {
      const res = await api(`/api/jobs/${job.id}/intel`, { method: "POST" });
      if (res?.job?.id) state.jobDetailCache.set(job.id, res.job);
      if (res?.state) state.data = res.state;
      await renderInspector(false);
      els.liveLogLatest.textContent = t("action.rawIntelDone", "已刷新原始工商与网页口碑资料（未消耗 AI Token）");
    } catch (err) {
      appAlert(err.message, { type: "error" });
    } finally {
      setWorkerBusy(false);
    }
  });

  document.getElementById("insp-refresh-intel")?.addEventListener("click", async () => {
    await runAiScope({ scope: "intel", runWebSearch: true });
  });

  document.getElementById("insp-calc-commute")?.addEventListener("click", async () => {
    const btn = document.getElementById("insp-calc-commute");
    const hintEl = document.getElementById("insp-commute-hint");
    if (btn) { btn.disabled = true; btn.textContent = t("insp.calcCommuteBusy", "测算中..."); }
    setWorkerBusy(true, t("action.amapCalcBusy", "正在通过高德官方 API 测算通勤耗时..."));
    try {
      const res = await api(`/api/jobs/${job.id}/commute`, { method: "POST" });
      if (res?.job?.id) state.jobDetailCache.set(job.id, res.job);
      if (res?.state) state.data = res.state;
      renderJobList();
      await renderInspector(false);
      els.liveLogLatest.textContent = res?.job?.commute?.summary || t("insp.calcDone", "已完成通勤测算");
    } catch (err) {
      const msg = String(err?.message || t("action.calcCommuteFail", "测算通勤失败"));
      if (hintEl && (msg.includes("高德") || msg.includes("验证码"))) {
        hintEl.hidden = false;
        hintEl.innerHTML = `<span>${esc(msg)}</span><button type="button" class="btn-text" id="insp-goto-amap-settings">${t("action.gotoAmapKey", "前往填高德 Key →")}</button>`;
        document.getElementById("insp-goto-amap-settings")?.addEventListener("click", () => switchView("settings"));
      } else {
        showToast(msg, { type: "info" });
      }
      if (btn) { btn.disabled = false; btn.textContent = t("insp.calcCommute", "测算通勤"); }
    } finally {
      setWorkerBusy(false);
    }
  });

  const executeDelivery = async ({ onlySendImage = false, manualMark = false } = {}) => {
    const profileId = document.getElementById("insp-profile-select").value;
    if (!manualMark && currentPlat !== "boss" && currentPlat !== "zhaopin") {
      try {
        if (greetingEl.value.trim()) await navigator.clipboard.writeText(greetingEl.value.trim()).catch(() => {});
        await api(`/api/jobs/${job.id}/open-chrome`, { method: "POST", body: "{}" });
        showToast(t("greet.openedExternalToast", "已打开原网页并复制自荐语，投完后可点「标记已投递」"), { type: "info" });
      } catch (err) {
        appAlert(err.message, { type: "error" });
      }
      return;
    }
    const sameRepeat = !onlySendImage && !manualMark && (CONTACTED_STATUSES.has(job.status) || Boolean(sameAccountHistory));
    const crossRepeat = !onlySendImage && !manualMark && !sameRepeat && crossPlatformHistory.length > 0;
    if (sameRepeat && !(await appConfirm(t("deliver.repeatConfirm", `当前账号（${profileDisplayName(profileId)}）此前已对「${job.company_name}」沟通过，确认还要再次发送打招呼语吗？`, { account: profileDisplayName(profileId), company: job.company_name }), { title: t("deliver.repeatTitle", "防重复提醒"), okText: t("deliver.repeatOk", "仍要发送") }))) {
      return;
    }
    if (crossRepeat && !(await appConfirm(t("deliver.crossConfirm", `该公司「${job.company_name}」此前已在【${crossPlatNames.join("、")}】投递过，确认还要跨平台补投吗？`, { company: job.company_name, platforms: crossPlatNames.join("、") }), { title: t("deliver.crossTitle", "跨平台防重复提醒"), okText: t("deliver.crossOk", "继续投递") }))) {
      return;
    }
    if (!onlySendImage && !manualMark && currentPlat === "boss" && !greetingEl.value.trim()) {
      showToast(t("deliver.noGreetingToast", "请先输入打招呼内容"), { type: "warn" });
      greetingEl.focus();
      return;
    }
    const autoSend = onlySendImage ? true : autoSendChk.checked;
    const sendImageResume = onlySendImage ? true : (sendImgChk.checked && resumeImg.exists);

    mainDeliverBtn.disabled = true;
    if (!manualMark) {
      setWorkerBusy(true, onlySendImage ? t("action.sendImgBusy", `正在用 ${profileId} 补发高清图片简历...`, { id: profileId }) : t("action.deliverBusy", `正在用 ${profileId} 自动打招呼...`, { id: profileId }));
    }
    try {
      const res = await api(`/api/jobs/${job.id}/deliver`, {
        method: "POST",
        body: JSON.stringify({
          profileId,
          greetingText: greetingEl.value.trim(),
          autoSend,
          sendImageResume,
          onlySendImage,
          manualMark,
          forceRepeat: Boolean(sameRepeat || crossRepeat),
        }),
      });
      if (res.status === "VERIFICATION_REQUIRED") {
        showVerifyBanner(res);
      } else {
        els.liveLogLatest.textContent = res.delivery?.message || t("action.deliverDone", "已完成打招呼操作");
        if (manualMark) showToast(t("greet.markedToast", "已标记为已投递并纳入跨平台防重"), { type: "success" });
        if (res.delivery?.status === "SENT_TEXT_PENDING_IMAGE" && resumeImg.exists) {
          await copyResumeImageToClipboard().catch(() => {});
        }
      }
      await refreshState();
      await renderInspector(true);
    } catch (err) {
      appAlert(err.message, { type: "error" });
    } finally {
      setWorkerBusy(false);
      mainDeliverBtn.disabled = false;
    }
  };

  mainDeliverBtn.addEventListener("click", () => executeDelivery({ onlySendImage: false }));
  document.getElementById("insp-mark-delivered")?.addEventListener("click", () => executeDelivery({ manualMark: true }));
  document.getElementById("insp-send-img-only")?.addEventListener("click", () => executeDelivery({ onlySendImage: true }));
  document.getElementById("insp-find-official")?.addEventListener("click", async () => {
    const btn = document.getElementById("insp-find-official");
    const box = document.getElementById("insp-official-result");
    if (!btn || !box) return;
    btn.disabled = true;
    btn.textContent = t("greet.findingOfficial", "搜索中...");
    try {
      const res = await api(`/api/jobs/${job.id}/official-contact`, { method: "POST" });
      const urls = res.officialUrls || [];
      const emails = res.emails || [];
      const parts = [];
      if (emails.length) {
        parts.push(`<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;"><strong>HR 邮箱：</strong>${emails.map((em) => `<button type="button" class="btn btn-secondary btn-xs" data-copy-email="${esc(em)}">${esc(em)}</button>`).join("")}${res.mailtoUrl ? `<button type="button" class="btn btn-primary btn-xs" id="insp-open-mailto">${t("greet.openMailClient", "拉起邮件客户端")}</button>` : ""}<button type="button" class="btn btn-ghost btn-xs" id="insp-copy-mail-draft">${t("greet.copyMail", "复制主题与正文")}</button></div>`);
      }
      if (urls.length) {
        parts.push(`<div style="display:flex;flex-direction:column;gap:4px;"><strong>官网/招聘入口：</strong>${urls.slice(0, 3).map((u) => `<button type="button" class="btn-text" style="text-align:left;" data-open-official-url="${esc(u.url)}">↗ ${esc(u.title || u.url)}</button>`).join("")}</div>`);
      }
      if (!emails.length && !urls.length) {
        parts.push(`<div>${t("greet.officialEmpty", "未直接匹配到官网或邮箱，可打开搜索页人工核对。")} ${res.searchUrl ? `<button type="button" class="btn-text" data-open-official-url="${esc(res.searchUrl)}">↗ 百度搜索官网</button>` : ""}</div>`);
      }
      box.innerHTML = parts.join("");
      box.hidden = false;
      box.style.display = "flex";
      box.querySelectorAll("[data-copy-email]").forEach((b) => {
        b.addEventListener("click", async () => {
          await navigator.clipboard.writeText(b.dataset.copyEmail || "").catch(() => {});
          showToast(`已复制邮箱 ${b.dataset.copyEmail}`, { type: "ok" });
        });
      });
      box.querySelectorAll("[data-open-official-url]").forEach((b) => {
        b.addEventListener("click", () => openExternalUrl(b.dataset.openOfficialUrl));
      });
      document.getElementById("insp-open-mailto")?.addEventListener("click", () => openExternalUrl(res.mailtoUrl));
      document.getElementById("insp-copy-mail-draft")?.addEventListener("click", async () => {
        await navigator.clipboard.writeText(`${res.subject}\n\n${res.mailBody}`).catch(() => {});
        showToast("已复制邮件主题与正文", { type: "ok" });
      });
    } catch (err) {
      showToast(err.message || "检索官网失败", { type: "err" });
    } finally {
      btn.disabled = false;
      btn.textContent = t("greet.findOfficial", "搜官网/邮箱");
    }
  });
}

// ============================================================================
// VIEW 2: Boss-Style Online Resume + Modal Editor + Image Resume Sidebar
// ============================================================================
function renderResumes() {
  const { resumes, tracks, settings, resume_image: resumeImg = { exists: false } } = state.data;
  const primaryKey = settings?.primary_resume_track || "A";
  const r = resumes.find((x) => x.track_key === primaryKey) || resumes[0] || {
    track_key: "A",
    candidate_name: t("resume.candidate", "候选人"),
    years_label: t("resume.year1", "1年经验"),
    summary: "",
    skills: [],
    experiences: [],
    projects: [],
    education: [],
  };
  const profilesList = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: profileListName(t.profile_name) }))
    : (state.egoProfiles.length ? state.egoProfiles : [{ id: getPrimaryProfileId(), name: t("common.mainAccount", "主力账号") }]);

  const avatarChar = (r.candidate_name || t("resume.avatarFallback", "简")).trim().slice(0, 1);
  const degreeTxt = r.education?.[0]?.degree || t("resume.degreeDefault", "本科");
  const kbTxt = resumeImg.exists ? `${Math.max(1, Math.round((resumeImg.bytes || 0) / 1024))} KB` : "";

  els.resumesContainer.innerHTML = `
    <!-- Left: Boss-style Online Resume Sheet -->
    <div class="boss-resume-sheet">
      <div class="boss-sheet-topbar">
        <span class="boss-sheet-topbar-title">${t("resume.sheetTitle", `我的在线简历 · 最近同步 ${esc(r.synced_at ? fmtTime(r.synced_at) : "本地保存")}`, { time: esc(r.synced_at ? fmtTime(r.synced_at) : t("resume.syncedLocal", "本地保存")) })}</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <select id="boss-sync-profile-sel" class="input-compact" aria-label="${esc(t("resume.syncAria", "选择Boss账号读取"))}">
            ${profilesList.map((p) => `<option value="${esc(p.id)}">${t("resume.pullFrom", `从 ${esc(p.name)} (${esc(p.id)}) 拉取`, { name: esc(p.name), id: esc(p.id) })}</option>`).join("")}
          </select>
          <button type="button" class="btn btn-secondary btn-xs" id="btn-boss-sync-now">${t("resume.syncNow", "从 Boss 同步最新")}</button>
          <button type="button" class="btn btn-ghost btn-xs" id="btn-rescore-from-resume">${t("resume.rescoreAll", "重算全部岗位匹配分")}</button>
        </div>
      </div>

      <div class="boss-sheet-body">
        <!-- 1. Base Info Hero -->
        <section class="boss-hero">
          <div class="boss-hero-main">
            <div class="boss-hero-name-row">
              <h2 class="boss-hero-name">${esc(r.candidate_name || t("resume.nameEmpty", "未填写姓名"))}</h2>
              <button type="button" class="boss-link-btn" data-edit-sec="base">${t("resume.edit", "编辑")}</button>
            </div>
            <div class="boss-hero-meta">
              <span>${esc(r.years_label || t("resume.year1", "1年经验"))}</span>
              <span>·</span>
              <span>${esc(degreeTxt)}</span>
              <span>·</span>
              <span>${t("resume.jobStatus", "在职 · 考虑机会 · 最快一周到岗")}</span>
            </div>
          </div>
          <div class="boss-avatar" aria-hidden="true">${esc(avatarChar)}</div>
        </section>

        <!-- 2. Summary / Advantage -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">${t("resume.advantage", "个人优势")}</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="summary">${t("resume.edit", "编辑")}</button>
          </div>
          <div class="boss-summary-text">${esc(r.summary || t("resume.advantageEmpty", "点击右上角「编辑」补充个人核心优势，或直接从 Boss 同步。"))}</div>
        </section>

        <!-- 3. Skills -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">${t("resume.skills", "核心技能标签")}</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="skills">${t("resume.edit", "编辑")}</button>
          </div>
          <div class="boss-skill-pills">
            ${(r.skills || []).length
              ? r.skills.map((s) => `<span class="boss-skill-pill">${esc(s)}</span>`).join("")
              : `<span class="muted">${t("resume.skillsEmpty", "暂无技能标签")}</span>`}
          </div>
        </section>

        <!-- 4. Work Experience -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">${t("resume.work", "工作经历")}</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="work-add">${t("resume.workAdd", "+ 添加工作经历")}</button>
          </div>
          <div class="boss-entry-list">
            ${(r.experiences || []).length
              ? r.experiences.map((e, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(e.company || t("resume.companyEmpty", "未命名公司"))}</span>
                      <span class="boss-entry-role">${esc(e.role || "")}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(e.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="work" data-idx="${idx}">${t("resume.edit", "编辑")}</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="work" data-idx="${idx}">${t("resume.delete", "删除")}</button>
                    </div>
                  </div>
                  <div class="boss-entry-desc">${esc(e.content || "")}</div>
                </div>
              `).join("")
              : `<div class="muted">${t("resume.workEmpty", "暂无工作经历")}</div>`}
          </div>
        </section>

        <!-- 5. Project Experience -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">${t("resume.projects", "项目经历")}</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="proj-add">${t("resume.projAdd", "+ 添加项目经历")}</button>
          </div>
          <div class="boss-entry-list">
            ${(r.projects || []).length
              ? r.projects.map((p, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(p.name || t("resume.projectEmpty", "未命名项目"))}</span>
                      <span class="boss-entry-role">${esc(p.role || "")}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(p.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="proj" data-idx="${idx}">${t("resume.edit", "编辑")}</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="proj" data-idx="${idx}">${t("resume.delete", "删除")}</button>
                    </div>
                  </div>
                  <div class="boss-entry-desc">${esc(p.content || "")}</div>
                </div>
              `).join("")
              : `<div class="muted">${t("resume.projEmpty", "暂无项目经历")}</div>`}
          </div>
        </section>

        <!-- 6. Education -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">${t("resume.edu", "教育经历")}</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="edu-add">${t("resume.eduAdd", "+ 添加教育经历")}</button>
          </div>
          <div class="boss-entry-list">
            ${(r.education || []).length
              ? r.education.map((ed, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(ed.school || t("resume.schoolEmpty", "学校名称"))}</span>
                      <span class="boss-entry-role">${esc([ed.major, ed.degree].filter(Boolean).join(" · "))}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(ed.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="edu" data-idx="${idx}">${t("resume.edit", "编辑")}</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="edu" data-idx="${idx}">${t("resume.delete", "删除")}</button>
                    </div>
                  </div>
                  ${ed.content ? `<div class="boss-entry-desc">${esc(ed.content)}</div>` : ""}
                </div>
              `).join("")
              : `<div class="muted">${t("resume.eduEmpty", "暂无教育经历")}</div>`}
          </div>
        </section>
      </div>
    </div>

    <!-- Right: Attachment & Image Resume Sidebar -->
    <aside class="boss-resume-sider">
      <div class="boss-sider-card">
        <h3>
          <span>${t("resume.imgTitle", "图片简历（打招呼专用）")}</span>
          ${resumeImg.exists ? `<span class="zone-tag zone-GREEN">${t("resume.imgReady", "已就绪")}</span>` : `<span class="zone-tag zone-YELLOW">${t("resume.imgPending", "待上传")}</span>`}
        </h3>
        <p class="muted">${t("resume.imgDesc", "上传 PDF 简历或图片后，系统自动生成高清长图简历；点击打招呼时可一键发给 HR。")}</p>

        ${resumeImg.exists
          ? `
            <div class="boss-img-preview-box" id="sider-img-zoom" title="${esc(t("resume.imgZoomTitle", "点击放大查看高清图片简历"))}">
              <img id="sider-img-thumb" src="" alt="当前图片简历预览">
              <span class="boss-img-preview-hint">${t("resume.imgZoomHint", `点击放大 (${esc(kbTxt)})`, { kb: esc(kbTxt) })}</span>
            </div>
          `
          : `<div class="empty-state" style="padding:24px 12px;border:1px dashed var(--border-line);border-radius:8px;">${t("resume.imgEmpty", "尚未配置图片简历")}</div>`}

        <input type="file" id="resume-asset-file-input" accept=".pdf,.png,.jpg,.jpeg,.webp" hidden>
        <div class="stack-sm">
          <button type="button" class="btn btn-boss btn-sm" id="btn-upload-resume-asset">${t("resume.uploadBtn", "上传 PDF / 图片简历")}</button>
          ${resumeImg.exists ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-copy-resume-img">${t("resume.copyImg", "复制图片到剪贴板")}</button>` : ""}
          <button type="button" class="btn btn-ghost btn-xs" id="btn-render-from-online">${t("resume.renderOnline", "由左侧在线简历生成长图")}</button>
        </div>
      </div>

      <div class="boss-sider-card">
        <h3>${t("resume.whyImg", "为什么用图片简历？")}</h3>
        <p class="muted" style="line-height:1.65;">
          ${t("resume.whyImgDesc", "Boss 直聘默认需对方点同意才能发 PDF 附件；而聊天窗口的「发送图片」在对方主动打招呼或回复后可直接发出高清大图，HR 手机端点开即看、无需下载，回复率更高。")}
        </p>
      </div>
    </aside>
  `;

  // Sync from Boss
  document.getElementById("btn-boss-sync-now").addEventListener("click", async () => {
    const profileId = document.getElementById("boss-sync-profile-sel").value;
    setWorkerBusy(true, t("resume.syncing", `正在从 ${profileId} 同步线上简历...`, { id: profileId }));
    try {
      const res = await api(`/api/resumes/${r.track_key}/sync`, {
        method: "POST",
        body: JSON.stringify({ profileId }),
      });
      if (res.status === "VERIFICATION_REQUIRED") {
        showVerifyBanner(res);
      } else if (res.resume) {
        els.liveLogLatest.textContent = t("resume.syncDone", `已从 ${profileId} 同步最新在线简历`, { id: profileId });
      }
      await refreshState();
    } catch (err) {
      appAlert(err.message, { type: "error" });
    } finally {
      setWorkerBusy(false);
    }
  });

  document.getElementById("btn-rescore-from-resume").addEventListener("click", reEvaluateAll);

  // Image zoom & upload & copy
  if (resumeImg.exists) {
    const thumbEl = document.getElementById("sider-img-thumb");
    loadResumeImageSrc(resumeImg).then((src) => {
      if (thumbEl && src) thumbEl.src = src;
    }).catch(() => {});
  }

  document.getElementById("sider-img-zoom")?.addEventListener("click", async () => {
    const src = await loadResumeImageSrc(resumeImg).catch(() => "");
    if (!src) return;
    els.imagePreviewFull.src = src;
    els.imagePreviewModal.showModal();
    els.imagePreviewModal.querySelector(".image-lightbox-body")?.scrollTo(0, 0);
  });

  const fileInp = document.getElementById("resume-asset-file-input");
  document.getElementById("btn-upload-resume-asset").addEventListener("click", () => fileInp.click());

  fileInp.addEventListener("change", async () => {
    const file = fileInp.files?.[0];
    if (!file) return;
    setWorkerBusy(true, t("resume.uploadProcessing", `正在处理「${file.name}」并生成高清图片简历...`, { name: file.name }));
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(t("resume.fileError", "读取本地文件失败")));
        reader.readAsDataURL(file);
      });
      await api("/api/resume-assets/upload", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, dataBase64 }),
      });
      await refreshState();
      els.liveLogLatest.textContent = t("resume.uploadDone", `已更新高清图片简历（${file.name}）`, { name: file.name });
    } catch (err) {
      appAlert(t("resume.uploadFail", `上传生成失败：${err.message}`, { msg: err.message }), { title: t("resume.uploadFailTitle", "上传生成失败"), type: "error" });
    } finally {
      fileInp.value = "";
      setWorkerBusy(false);
    }
  });

  document.getElementById("btn-copy-resume-img")?.addEventListener("click", async () => {
    try {
      await copyResumeImageToClipboard();
      els.liveLogLatest.textContent = t("resume.copyImgDone", "已复制高清图片简历到剪贴板");
    } catch (err) {
      appAlert(err.message, { type: "error" });
    }
  });

  document.getElementById("btn-render-from-online").addEventListener("click", async () => {
    setWorkerBusy(true, t("resume.rendering", "正在渲染高清长图简历..."));
    try {
      await api("/api/resume-assets/generate-from-online", { method: "POST", body: JSON.stringify({}) });
      await refreshState();
      els.liveLogLatest.textContent = t("resume.renderDone", "已生成高清图片简历");
    } catch (err) {
      appAlert(err.message, { type: "error" });
    } finally {
      setWorkerBusy(false);
    }
  });

  // Edit / Delete section handlers (zero raw JSON!)
  els.resumesContainer.querySelectorAll("[data-edit-sec]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openResumeSectionModal(r, btn.dataset.editSec, btn.dataset.idx != null ? Number(btn.dataset.idx) : null);
    });
  });

  els.resumesContainer.querySelectorAll("[data-del-sec]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sec = btn.dataset.delSec;
      const idx = Number(btn.dataset.idx);
      if (!(await appConfirm(t("resume.delConfirm", "确定删除这一条记录吗？"), { title: t("resume.delConfirmTitle", "删除简历记录"), okText: t("resume.delOk", "确认删除"), danger: true }))) return;
      const next = structuredCloneResume(r);
      if (sec === "work") next.experiences.splice(idx, 1);
      if (sec === "proj") next.projects.splice(idx, 1);
      if (sec === "edu") next.education.splice(idx, 1);
      await persistUnifiedResume(next);
    });
  });
}

function structuredCloneResume(r) {
  return {
    candidate_name: r.candidate_name || "",
    years_label: r.years_label || t("resume.year1", "1年经验"),
    summary: r.summary || "",
    skills: [...(r.skills || [])],
    experiences: (r.experiences || []).map((x) => ({ ...x })),
    projects: (r.projects || []).map((x) => ({ ...x })),
    education: (r.education || []).map((x) => ({ ...x })),
    raw_text: r.raw_text || "",
  };
}

async function persistUnifiedResume(payload) {
  await api("/api/resumes/A", { method: "POST", body: JSON.stringify(payload) });
  await api("/api/resumes/B", { method: "POST", body: JSON.stringify(payload) }).catch(() => {});
  await refreshState();
  els.liveLogLatest.textContent = t("resume.saved", "已保存简历更新");
}

function openResumeSectionModal(r, type, idx = null) {
  state.editingResumeCtx = { r: structuredCloneResume(r), type, idx };
  let title = t("resumeModal.editTitle", "编辑简历");
  let fieldsHtml = "";

  if (type === "base") {
    title = t("resumeModal.editBase", "编辑基本信息");
    fieldsHtml = `
      <label class="field"><span>${t("resumeModal.name", "姓名")}</span><input type="text" name="candidate_name" value="${esc(r.candidate_name || "")}" required autofocus></label>
      <label class="field"><span>${t("resumeModal.yearsLabel", "工作经验标签（如：1年经验 / 25届应届生）")}</span><input type="text" name="years_label" value="${esc(r.years_label || "")}" required></label>
    `;
  } else if (type === "summary") {
    title = t("resumeModal.editAdvantage", "编辑个人优势");
    fieldsHtml = `
      <label class="field"><span>${t("resumeModal.advantageLabel", "个人优势（建议分点换行填写）")}</span><textarea name="summary" rows="7" required autofocus>${esc(r.summary || "")}</textarea></label>
    `;
  } else if (type === "skills") {
    title = t("resumeModal.editSkills", "编辑核心技能标签");
    fieldsHtml = `
      <label class="field"><span>${t("resumeModal.skillsLabel", "技能标签（用逗号或顿号分隔）")}</span><input type="text" name="skills" value="${esc((r.skills || []).join("、"))}" placeholder="Python、Pytest、HTTPX、RAG、Docker" autofocus></label>
    `;
  } else if (type === "work" || type === "work-add") {
    const item = idx != null ? (r.experiences?.[idx] || {}) : { company: "", role: "", period: t("resumeModal.periodNow", "2025.06-至今"), content: "" };
    title = type === "work-add" ? t("resumeModal.addWork", "添加工作经历") : t("resumeModal.editWork", "编辑工作经历");
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>${t("resumeModal.company", "公司名称")}</span><input type="text" name="company" value="${esc(item.company || "")}" placeholder="${esc(t("resumeModal.companyPlaceholder", "示例科技有限公司"))}" required autofocus></label>
        <label class="field"><span>${t("resumeModal.role", "职位名称")}</span><input type="text" name="role" value="${esc(item.role || "")}" placeholder="${esc(t("resumeModal.rolePlaceholder", "AI应用测试工程师"))}" required></label>
      </div>
      <label class="field"><span>${t("resumeModal.period", "在职时间")}</span><input type="text" name="period" value="${esc(item.period || "")}" placeholder="${esc(t("resumeModal.periodPlaceholder", "2025.06-至今"))}" required></label>
      <label class="field"><span>${t("resumeModal.workContent", "工作内容与成果")}</span><textarea name="content" rows="6" required>${esc(item.content || "")}</textarea></label>
    `;
  } else if (type === "proj" || type === "proj-add") {
    const item = idx != null ? (r.projects?.[idx] || {}) : { name: "", role: "", period: t("resumeModal.periodNow", "2025.06-至今"), content: "" };
    title = type === "proj-add" ? t("resumeModal.addProj", "添加项目经历") : t("resumeModal.editProj", "编辑项目经历");
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>${t("resumeModal.projName", "项目名称")}</span><input type="text" name="name" value="${esc(item.name || "")}" required autofocus></label>
        <label class="field"><span>${t("resumeModal.projRole", "担任角色")}</span><input type="text" name="role" value="${esc(item.role || "")}" placeholder="${esc(t("resumeModal.projRolePlaceholder", "核心QA负责人"))}" required></label>
      </div>
      <label class="field"><span>${t("resumeModal.projPeriod", "项目时间")}</span><input type="text" name="period" value="${esc(item.period || "")}" placeholder="${esc(t("resumeModal.periodPlaceholder", "2025.06-至今"))}" required></label>
      <label class="field"><span>${t("resumeModal.projContent", "项目描述与职责成果")}</span><textarea name="content" rows="7" required>${esc(item.content || "")}</textarea></label>
    `;
  } else if (type === "edu" || type === "edu-add") {
    const item = idx != null ? (r.education?.[idx] || {}) : { school: "", major: "", degree: t("resumeModal.degreeDefault", "本科"), period: t("resumeModal.eduPeriodNow", "2021-2025"), content: "" };
    title = type === "edu-add" ? t("resumeModal.addEdu", "添加教育经历") : t("resumeModal.editEdu", "编辑教育经历");
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>${t("resumeModal.school", "学校名称")}</span><input type="text" name="school" value="${esc(item.school || "")}" required autofocus></label>
        <label class="field"><span>${t("resumeModal.major", "专业")}</span><input type="text" name="major" value="${esc(item.major || "")}" required></label>
        <label class="field"><span>${t("resumeModal.degree", "学历")}</span><input type="text" name="degree" value="${esc(item.degree || t("resumeModal.degreeDefault", "本科"))}" required></label>
        <label class="field"><span>${t("resumeModal.eduPeriod", "时间段")}</span><input type="text" name="period" value="${esc(item.period || t("resumeModal.eduPeriodNow", "2021-2025"))}" required></label>
      </div>
      <label class="field"><span>${t("resumeModal.eduContent", "在校经历 / 主修课程与荣誉（选填）")}</span><textarea name="content" rows="4">${esc(item.content || "")}</textarea></label>
    `;
  }

  els.resumeEditTitle.textContent = title;
  els.resumeEditFields.innerHTML = fieldsHtml;
  els.resumeEditModal.showModal();
}

els.resumeEditForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const ctx = state.editingResumeCtx;
  if (!ctx) return;
  const fd = new FormData(els.resumeEditForm);
  const v = Object.fromEntries(fd.entries());
  const next = ctx.r;

  if (ctx.type === "base") {
    next.candidate_name = String(v.candidate_name || "").trim();
    next.years_label = String(v.years_label || "").trim();
  } else if (ctx.type === "summary") {
    next.summary = String(v.summary || "").trim();
  } else if (ctx.type === "skills") {
    next.skills = String(v.skills || "").split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean);
  } else if (ctx.type === "work" || ctx.type === "work-add") {
    const entry = {
      company: String(v.company || "").trim(),
      role: String(v.role || "").trim(),
      period: String(v.period || "").trim(),
      content: String(v.content || "").trim(),
    };
    if (ctx.type === "work-add") next.experiences.unshift(entry);
    else next.experiences[ctx.idx] = entry;
  } else if (ctx.type === "proj" || ctx.type === "proj-add") {
    const entry = {
      name: String(v.name || "").trim(),
      role: String(v.role || "").trim(),
      period: String(v.period || "").trim(),
      content: String(v.content || "").trim(),
    };
    if (ctx.type === "proj-add") next.projects.unshift(entry);
    else next.projects[ctx.idx] = entry;
  } else if (ctx.type === "edu" || ctx.type === "edu-add") {
    const entry = {
      school: String(v.school || "").trim(),
      major: String(v.major || "").trim(),
      degree: String(v.degree || "").trim(),
      period: String(v.period || "").trim(),
      content: String(v.content || "").trim(),
    };
    if (ctx.type === "edu-add") next.education.push(entry);
    else next.education[ctx.idx] = entry;
  }

  els.resumeEditModal.close();
  await persistUnifiedResume(next);
});

// ============================================================================
// VIEW 3 & VIEW 4: Telemetry, Blacklist & Clean Settings
// ============================================================================
function switchFunnelTab(tabKey) {
  state.funnelTab = tabKey || "drill";
  document.querySelectorAll("[data-funnel-tab]").forEach((btn) => {
    const active = btn.dataset.funnelTab === state.funnelTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  ["drill", "platforms", "blacklist"].forEach((k) => {
    const panel = document.getElementById(`funnel-panel-${k}`);
    if (panel) panel.hidden = k !== state.funnelTab;
  });
}

document.querySelectorAll("[data-funnel-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchFunnelTab(btn.dataset.funnelTab));
});

els.telemetryKwSearch?.addEventListener("input", () => {
  state.telemetryKwSearch = els.telemetryKwSearch.value.trim().toLowerCase();
  renderTelemetryDetailPane();
});

document.querySelectorAll("[data-kw-sort]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.telemetryKwSort = btn.dataset.kwSort || "kept";
    document.querySelectorAll("[data-kw-sort]").forEach((b) => b.classList.toggle("active", b === btn));
    renderTelemetryDetailPane();
  });
});

if (els.telemetryDayList && els.telemetryDayList.dataset.bound !== "1") {
  els.telemetryDayList.dataset.bound = "1";
  els.telemetryDayList.addEventListener("click", (e) => {
    const item = e.target.closest("[data-pick-day]");
    if (!item) return;
    state.telemetrySelectedDate = item.dataset.pickDay;
    renderTelemetryDayList();
    renderTelemetryDetailPane();
  });
}

if (els.keywordStatsTableBody && els.keywordStatsTableBody.dataset.bound !== "1") {
  els.keywordStatsTableBody.dataset.bound = "1";
  els.keywordStatsTableBody.addEventListener("click", (e) => {
    const jump = e.target.closest("[data-jump-kw]");
    if (!jump) return;
    const kw = jump.dataset.jumpKw || "";
    if (!kw || kw === "未知来源") return;
    state.searchText = kw.toLowerCase();
    state.searchScope = "all";
    state.currentPage = 1;
    if (els.jobSearchInput) els.jobSearchInput.value = kw;
    syncSearchScopeBtn();
    switchView("jobs");
    renderJobList(true);
    renderInspector(false);
    els.liveLogLatest.textContent = t("patrol.jumpFiltered", `已按巡检关键词「${kw}」筛选岗位（含来源词与全文）`, { kw });
  });
}

function renderFunnel() {
  const f = state.data?.funnel;
  if (!f) return;
  const replyRate = f.delivered > 0 ? Math.round((f.replied / f.delivered) * 100) : 0;
  const ivRate = f.delivered > 0 ? Math.round((f.interviews / f.delivered) * 100) : 0;
  if (els.funnelCards) {
    els.funnelCards.innerHTML = `
      <span class="meta-pill">${t("funnel.kpi.kept", `精选保留 ${esc(f.eligible_jobs ?? f.total_jobs)} / ${esc(f.total_jobs)}`, { a: esc(f.eligible_jobs ?? f.total_jobs), b: esc(f.total_jobs) })}</span>
      <span class="meta-pill">${t("funnel.kpi.highMatch", `高匹配 ${esc(f.direct_apply ?? 0)}`, { n: esc(f.direct_apply ?? 0) })}</span>
      <span class="meta-pill">${t("funnel.kpi.delivered", `已投 ${esc(f.delivered ?? 0)} · 回复 ${esc(f.replied ?? 0)} (${replyRate}%) · 面试 ${esc(f.interviews ?? 0)} (${ivRate}%)`, { n: esc(f.delivered ?? 0), r: esc(f.replied ?? 0), p: replyRate, i: esc(f.interviews ?? 0), q: ivRate })}</span>
    `;
  }

  if (els.platformFunnelStrip) {
    const byPlat = Array.isArray(f.by_platform) ? f.by_platform : [];
    els.platformFunnelStrip.innerHTML = byPlat
      .map((p) => `
        <div class="funnel-card plat-funnel-card">
          <div class="plat-funnel-head">
            ${platformBadgeHtml(p.platform)}
            <span class="muted plat-funnel-rate">${t("funnel.plat.replyRate", `回复率 ${esc(p.reply_rate ?? 0)}%`, { n: esc(p.reply_rate ?? 0) })}</span>
          </div>
          <div class="plat-funnel-metric">${t("funnel.plat.delivered", `已投 ${esc(p.delivered ?? 0)}${p.drafts ? ` · 草稿 ${esc(p.drafts)}` : ""}`, { n: esc(p.delivered ?? 0), m: p.drafts ? esc(p.drafts) : "" })}</div>
          <div class="muted plat-funnel-sub">${t("funnel.plat.sub", `回复 ${esc(p.replied ?? 0)} · 面试 ${esc(p.interviews ?? 0)}${p.unread ? ` · 未读 ${esc(p.unread)}` : ""}`, { r: esc(p.replied ?? 0), i: esc(p.interviews ?? 0), u: p.unread ? esc(p.unread) : "" })}</div>
        </div>
      `)
      .join("");
  }

  if (els.cntBlacklist) {
    els.cntBlacklist.textContent = String((state.data?.blacklist || []).length);
  }
  switchFunnelTab(state.funnelTab);
  renderScrapeTelemetry();
}

function getTelemetryActiveDate() {
  const days = state.data?.scrape_telemetry?.by_day || [];
  if (state.telemetrySelectedDate === "ALL") return "ALL";
  if (state.telemetrySelectedDate && days.some((d) => d.run_date === state.telemetrySelectedDate)) {
    return state.telemetrySelectedDate;
  }
  return days.length ? days[0].run_date : "ALL";
}

function renderTelemetryDayList() {
  if (!els.telemetryDayList) return;
  const st = state.data?.scrape_telemetry;
  if (!st) return;
  const days = st.by_day || [];
  const activeDate = getTelemetryActiveDate();
  state.telemetrySelectedDate = activeDate;
  const allKwsCount = (st.by_keyword || []).length;
  const totalRate = st.total_jobs > 0 ? Math.round((st.total_kept / st.total_jobs) * 100) : 0;

  const allItemHtml = `
    <button type="button" class="day-item ${activeDate === "ALL" ? "active" : ""}" role="option" aria-selected="${activeDate === "ALL"}" data-pick-day="ALL">
      <div class="day-item-top">
        <strong>${t("funnel.days.allLabel", "全部日期汇总")}</strong>
        <span class="day-kw-badge">${t("funnel.days.kwBadge", `${allKwsCount} 词`, { n: allKwsCount })}</span>
      </div>
      <div class="day-item-stats">
        <span>${t("funnel.days.scraped", `抓 ${esc(st.total_jobs)}`, { n: esc(st.total_jobs) })}</span>
        <span class="num-kept">${t("funnel.days.kept", `留 ${esc(st.total_kept)}`, { n: esc(st.total_kept) })}</span>
        <span class="muted">${t("funnel.days.retention", `留存 ${totalRate}%`, { p: totalRate })}</span>
      </div>
    </button>
  `;

  const dayItemsHtml = days.map((d) => {
    const selected = activeDate === d.run_date;
    const rate = d.new_count > 0 ? Math.round((d.kept_count / d.new_count) * 100) : 0;
    const kwCount = d.keyword_count ?? (Array.isArray(d.keywords) ? d.keywords.length : 0);
    const preview = Array.isArray(d.keywords_preview) && d.keywords_preview.length
      ? d.keywords_preview
      : (Array.isArray(d.keywords) ? d.keywords.slice(0, 3).map((x) => x.keyword) : []);
    const moreCnt = Math.max(0, kwCount - preview.length);
    return `
      <button type="button" class="day-item ${selected ? "active" : ""}" role="option" aria-selected="${selected}" data-pick-day="${esc(d.run_date)}">
        <div class="day-item-top">
          <strong>${esc(d.run_date)}</strong>
          <span class="day-kw-badge">${t("funnel.days.kwBadge", `${kwCount} 词`, { n: kwCount })}</span>
        </div>
        <div class="day-item-stats">
          <span>${t("funnel.days.newScraped", `新抓 ${esc(d.new_count)}`, { n: esc(d.new_count) })}</span>
          <span class="num-kept">${t("funnel.days.kept", `留 ${esc(d.kept_count)}`, { n: esc(d.kept_count) })}</span>
          <span class="num-filt">${t("funnel.days.filtered", `滤 ${esc(d.filtered_count)}`, { n: esc(d.filtered_count) })}</span>
          <span class="muted">${rate}%</span>
        </div>
        ${preview.length ? `
          <div class="day-kw-preview">
            ${preview.map((kw) => `<span class="day-kw-chip">${esc(kwDisplayName(kw))}</span>`).join("")}
            ${moreCnt > 0 ? `<span class="day-kw-more">+${moreCnt}</span>` : ""}
          </div>` : ""}
      </button>
    `;
  }).join("");

  els.telemetryDayList.innerHTML = allItemHtml + (dayItemsHtml || `<div class="empty-state" style="padding:20px;">${t("telemetry.daysEmpty", "暂无按日抓取记录。")}</div>`);
}

function renderTelemetryDetailPane() {
  const st = state.data?.scrape_telemetry;
  const runs = state.data?.patrol_runs || [];
  if (!st || !els.keywordStatsTableBody) return;

  const activeDate = getTelemetryActiveDate();
  const days = st.by_day || [];
  const dayObj = activeDate === "ALL" ? null : days.find((d) => d.run_date === activeDate);
  let kws = dayObj
    ? (Array.isArray(dayObj.keywords) ? [...dayObj.keywords] : [])
    : [...(st.by_keyword || [])];

  if (els.telemetryDetailTitle) {
    els.telemetryDetailTitle.textContent = dayObj
      ? t("funnel.drill.detailTitleDay", `${dayObj.run_date} · 当日搜索关键词（共 ${kws.length} 词）`, { date: dayObj.run_date, n: kws.length })
      : t("funnel.drill.detailTitleAll", `全部日期汇总 · 岗位关键词产出（共 ${kws.length} 词）`, { n: kws.length });
  }
  if (els.telemetryDetailSub) {
    if (dayObj) {
      const rate = dayObj.new_count > 0 ? Math.round((dayObj.kept_count / dayObj.new_count) * 100) : 0;
      els.telemetryDetailSub.textContent = t("funnel.drill.detailSubDay", `当日新抓 ${dayObj.new_count} · 精选 ${dayObj.kept_count} · 留存 ${rate}%`, { n: dayObj.new_count, m: dayObj.kept_count, p: rate });
    } else {
      const rate = st.total_jobs > 0 ? Math.round((st.total_kept / st.total_jobs) * 100) : 0;
      els.telemetryDetailSub.textContent = t("funnel.drill.detailSubAll", `累计 ${st.total_jobs} · 精选 ${st.total_kept} · 留存 ${rate}%`, { n: st.total_jobs, m: st.total_kept, p: rate });
    }
  }

  // Show patrol run badges for the selected day (or latest 4 runs for ALL)
  if (els.telemetryDayRuns) {
    const matchedRuns = dayObj
      ? runs.filter((r) => r.run_date === dayObj.run_date)
      : runs.slice(0, 4);
    if (matchedRuns.length) {
      els.telemetryDayRuns.hidden = false;
      els.telemetryDayRuns.innerHTML = `<span class="runs-strip-label">${dayObj ? t("funnel.runs.dayLabel", "当日批次") : t("funnel.runs.recentLabel", "最近批次")}</span>` + matchedRuns.map((r) => {
        const modeText = r.mode === "SINGLE" ? t("funnel.runs.modeSingle", "单词快采") : t("funnel.runs.modeDaily", "每日巡检");
        const timeShort = r.finished_at ? (dayObj ? fmtShortClock(r.finished_at) : fmtDayClock(r.finished_at)) : r.run_date;
        const quotaTxt = r.planned_quota ? `${r.scanned_count}/${r.planned_quota}` : `${r.scanned_count}`;
        return `<span class="run-pill"><strong>${esc(timeShort)}</strong> ${esc(modeText)} · ${t("funnel.runs.scan", `扫 ${esc(quotaTxt)} / 留 ${esc(r.kept_count)}`, { q: esc(quotaTxt), n: esc(r.kept_count) })}</span>`;
      }).join("");
    } else {
      els.telemetryDayRuns.hidden = true;
      els.telemetryDayRuns.innerHTML = "";
    }
  }

  if (state.telemetryKwSearch) {
    kws = kws.filter((k) => String(k.keyword || "").toLowerCase().includes(state.telemetryKwSearch));
  }
  if (state.telemetryKwSort === "rate") {
    kws.sort((a, b) => {
      const ra = a.total > 0 ? a.kept / a.total : 0;
      const rb = b.total > 0 ? b.kept / b.total : 0;
      return rb - ra || (b.kept - a.kept);
    });
  } else {
    kws.sort((a, b) => (b.kept - a.kept) || (b.total - a.total));
  }

  els.keywordStatsTableBody.innerHTML = kws.length
    ? kws.map((k) => {
        const pct = k.total > 0 ? Math.round((k.kept / k.total) * 100) : 0;
        const canJump = k.keyword && k.keyword !== "未知来源";
        return `
          <tr>
            <td><strong>${esc(kwDisplayName(k.keyword))}</strong></td>
            <td>${esc(k.total)}</td>
            <td class="num-kept">${esc(k.kept)}</td>
            <td class="num-filt">${esc(k.filtered)}</td>
            <td>
              <div class="rate-cell">
                <span class="rate-bar"><i style="width:${pct}%"></i></span>
                <span class="rate-num">${pct}%</span>
              </div>
            </td>
            <td style="text-align:right;">
              ${canJump ? `<button type="button" class="kw-jump-btn" data-jump-kw="${esc(k.keyword)}">${t("funnel.viewJobs", "看岗 →")}</button>` : `<span class="muted">-</span>`}
            </td>
          </tr>
        `;
      }).join("")
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">${t("telemetry.kwEmpty", "该筛选下暂无关键词记录。")}</td></tr>`;
}

function renderScrapeTelemetry() {
  const st = state.data?.scrape_telemetry;
  const f = state.data?.funnel || {};
  if (!st || !els.patrolKpiStrip) return;

  const quotaBadge = st.today_quota_filled
    ? `<span class="zone-tag zone-GREEN">${t("telemetry.kpi.quotaDone", "已满")}</span>`
    : st.today_ran
      ? `<span class="zone-tag zone-YELLOW">${t("telemetry.kpi.running", "进行中")}</span>`
      : `<span class="meta-pill">${t("telemetry.kpi.pending", "待巡检")}</span>`;
  const replyRate = f.delivered > 0 ? Math.round((f.replied / f.delivered) * 100) : 0;
  const keepRate = st.total_jobs > 0 ? Math.round((st.total_kept / st.total_jobs) * 100) : 0;

  els.patrolKpiStrip.innerHTML = `
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("telemetry.kpi.patrolProgress", "今日巡检进度")}</strong>${quotaBadge}</div>
      <div class="kpi-num">${esc(st.today_patrol_scanned)} / ${esc(st.planned_quota)}</div>
      <div class="kpi-sub">${t("telemetry.kpi.patrolSub", `${esc(st.keyword_count)} 词 × ${esc(st.max_per_keyword)} 条/词`, { n: esc(st.keyword_count), m: esc(st.max_per_keyword) })}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("telemetry.kpi.newToday", "今日新发现")}</strong></div>
      <div class="kpi-num">${t("telemetry.kpi.newTodayNum", `抓 ${esc(st.today_new_count)} · 留 ${esc(st.today_new_kept)}`, { n: esc(st.today_new_count), m: esc(st.today_new_kept) })}</div>
      <div class="kpi-sub">${t("telemetry.kpi.newTodaySub", `自动过滤 ${esc(st.today_new_filtered)} 条`, { n: esc(st.today_new_filtered) })}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("telemetry.kpi.dedupePool", "历史精选去重池")}</strong></div>
      <div class="kpi-num">${esc(st.total_kept)} / ${esc(st.total_jobs)}</div>
      <div class="kpi-sub">${t("telemetry.kpi.dedupePoolSub", `留存率 ${keepRate}% · 理想薪资 ${esc(st.salary_ideal_count)} 条`, { p: keepRate, n: esc(st.salary_ideal_count) })}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("telemetry.kpi.conversion", "全平台投递转化")}</strong></div>
      <div class="kpi-num">${t("telemetry.kpi.conversionNum", `已投 ${esc(f.delivered ?? 0)} · 回 ${esc(f.replied ?? 0)}`, { n: esc(f.delivered ?? 0), m: esc(f.replied ?? 0) })}</div>
      <div class="kpi-sub">${t("telemetry.kpi.conversionSub", `回复率 ${replyRate}% · 约面/笔试 ${esc(f.interviews ?? 0)}`, { p: replyRate, n: esc(f.interviews ?? 0) })}</div>
    </div>
  `;

  renderTelemetryDayList();
  renderTelemetryDetailPane();
}

function renderBlacklist() {
  const items = state.data?.blacklist || [];
  if (els.cntBlacklist) els.cntBlacklist.textContent = String(items.length);
  if (items.length === 0) {
    els.blacklistItems.innerHTML = `<span class="muted">${t("blacklist.empty", "暂无黑名单公司。")}</span>`;
    return;
  }
  els.blacklistItems.innerHTML = items
    .map((b) => `<span class="blacklist-pill"><span>${esc(b.company_name)}</span><button type="button" data-del-blacklist="${b.id}" aria-label="${esc(t("funnel.blacklist.remove", "移除"))}">×</button></span>`)
    .join("");
  els.blacklistItems.querySelectorAll("[data-del-blacklist]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/blacklist/${btn.dataset.delBlacklist}`, { method: "DELETE" });
      await refreshState();
    });
  });
}

function renderSettings() {
  const { tracks, settings } = state.data;
  const profilesList = state.egoProfiles.length
    ? state.egoProfiles
    : tracks.map((t) => ({ id: t.profile_id, name: profileListName(t.profile_name) }));

  els.tracksConfigList.innerHTML = tracks
    .map(
      (trk) => `
      <div class="log-item">
        <div class="form-grid">
          <div class="field">
            <span>${t("settings.track.name", "Boss 主力账号备注名")} ${trk.breaker_active ? `<strong style="color:var(--red-fg)">${t("settings.track.paused", "(今日防封暂停)")}</strong>` : ""}</span>
            <input type="text" value="${esc(trk.profile_name)}" data-track-name="${esc(trk.track_key)}">
          </div>
          <label class="field">
            <span>${t("settings.track.profile", "绑定 Ego 浏览器配置")}</span>
            <select data-track-profile="${esc(trk.track_key)}">
              ${profilesList.map((p) => `<option value="${esc(p.id)}" data-name="${esc(p.name)}" ${p.id === trk.profile_id ? "selected" : ""}>${esc(profileListName(p.name))} (${esc(p.id)})</option>`).join("")}
            </select>
          </label>
          <label class="field">
            <span>${t("settings.track.limit", "每日打招呼安全上限（最高 150）")}</span>
            <input type="number" min="1" max="150" value="${esc(trk.daily_limit || 150)}" data-track-limit="${esc(trk.track_key)}">
          </label>
          <div class="right-row">
            <button type="button" class="btn btn-secondary btn-xs" data-save-track="${esc(trk.track_key)}">${t("settings.track.save", "保存账号配置")}</button>
            ${trk.breaker_active ? `<button type="button" class="btn btn-ghost btn-xs" data-clear-breaker="${esc(trk.track_key)}">${t("settings.track.resume", "恢复使用")}</button>` : ""}
          </div>
        </div>
      </div>
    `
    )
    .join("");

  els.tracksConfigList.querySelectorAll("[data-save-track]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const k = btn.dataset.saveTrack;
      const sel = els.tracksConfigList.querySelector(`[data-track-profile="${k}"]`);
      const nameInput = els.tracksConfigList.querySelector(`[data-track-name="${k}"]`);
      const opt = sel.selectedOptions[0];
      const limit = Math.max(1, Math.min(150, Number(els.tracksConfigList.querySelector(`[data-track-limit="${k}"]`).value) || 150));
      await api(`/api/tracks/${k}`, {
        method: "POST",
        body: JSON.stringify({
          profile_id: sel.value,
          profile_name: nameInput.value.trim() || opt?.dataset?.name || sel.value,
          daily_limit: limit,
        }),
      });
      await refreshState();
      els.liveLogLatest.textContent = t("settings.aiSavedLog", "已更新 Boss 账号绑定");
    });
  });

  els.tracksConfigList.querySelectorAll("[data-clear-breaker]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/tracks/${btn.dataset.clearBreaker}/clear-breaker`, { method: "POST" });
      await refreshState();
    });
  });

  if (els.platformLimitsGrid) {
    const pq = state.data?.platform_quotas || {};
    const pStates = state.data?.platforms_status || [];
    const cfgRows = [
      { key: "boss", name: t("plat.boss", "Boss直聘"), def: 150, max: 150, hint: t("settings.platLimits.bossHint", "常规账号每日打招呼建议 100–150 次，默认安全上限 150") },
      { key: "zhaopin", name: t("plat.zhaopin", "智联招聘"), def: 50, max: 100, hint: t("settings.platLimits.zhaopinHint", "官方日投约 100 份，默认安全上限 50") },
      { key: "job51", name: "51job", def: 40, max: 80, hint: t("settings.platLimits.job51Hint", "前程无忧易触发滑块，默认安全上限 40") },
      { key: "nowcoder", name: t("plat.nowcoder", "牛客网"), def: 30, max: 60, hint: t("settings.platLimits.nowcoderHint", "大厂校招/社招频控较严，默认安全上限 30") },
      { key: "liepin", name: t("plat.liepin.short", "猎聘"), def: 40, max: 80, hint: t("settings.platLimits.liepinHint", "猎聘日常投递/沟通建议控制在 40 次内，默认安全上限 40") },
    ];
    els.platformLimitsGrid.innerHTML = cfgRows.map((r) => {
      const q = pq[r.key] || { used: 0, limit: r.def };
      const ps = pStates.find((s) => s.platform === r.key);
      const broken = Boolean(ps?.breaker_active);
      return `
        <div class="platform-limits-row">
          <div>
            <strong>${esc(r.name)}</strong>
            <div class="muted" style="font-size:11px;">${t("settings.platLimits.todayUsed", `今日已投 ${q.used} / ${q.limit}`, { used: q.used, limit: q.limit })}${broken ? ` · <span style="color:var(--red-fg)">${t("settings.track.paused", "(今日防封暂停)")}</span>` : ""}</div>
          </div>
          <label class="inline-ctrl" style="gap:8px;">
            <span class="muted">${esc(r.hint)}</span>
            <input type="number" min="1" max="${r.max}" value="${esc(q.limit || r.def)}" data-plat-limit="${r.key}" class="input-compact" style="width:78px;">
          </label>
          <div style="display:flex;gap:6px;">
            ${broken ? `<button type="button" class="btn btn-ghost btn-xs" data-plat-clear="${r.key}">${t("settings.track.resume", "恢复使用")}</button>` : ""}
          </div>
        </div>
      `;
    }).join("") + `
      <div class="right-row" style="margin-top:4px;">
        <button type="button" class="btn btn-secondary btn-xs" id="btn-save-plat-limits">${t("settings.platLimits.save", "保存渠道安全限额")}</button>
      </div>
    `;
    els.platformLimitsGrid.querySelector("#btn-save-plat-limits")?.addEventListener("click", async () => {
      const limits = {};
      els.platformLimitsGrid.querySelectorAll("[data-plat-limit]").forEach((inp) => {
        const k = inp.dataset.platLimit;
        const max = Number(inp.max) || 100;
        limits[k] = Math.max(1, Math.min(max, Number(inp.value) || 30));
      });
      await api("/api/settings", { method: "POST", body: JSON.stringify({ platform_daily_limits: JSON.stringify(limits) }) });
      if (limits.boss && tracks[0]) {
        await api(`/api/tracks/${tracks[0].track_key || "A"}`, {
          method: "POST",
          body: JSON.stringify({
            profile_id: tracks[0].profile_id,
            profile_name: tracks[0].profile_name,
            daily_limit: limits.boss,
          }),
        }).catch(() => {});
      }
      await refreshState();
      showToast(t("settings.platLimits.saved", "已更新各渠道每日投递安全上限"), { type: "success" });
    });
    els.platformLimitsGrid.querySelectorAll("[data-plat-clear]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/platforms/${btn.dataset.platClear}/clear-breaker`, { method: "POST" });
        await refreshState();
      });
    });
  }

  const form = els.settingsForm;
  const presets = state.data?.profile_presets || [];
  const riskModes = state.data?.risk_modes || [];
  const expModes = state.data?.exp_modes || [];
  const llmPresets = state.data?.llm_presets || [];

  if (form.job_profile_preset && presets.length) {
    form.job_profile_preset.innerHTML = presets
      .map((p) => `<option value="${esc(p.key)}">${esc(presetLabel(p))}</option>`)
      .join("");
  }
  if (form.company_risk_mode && riskModes.length) {
    form.company_risk_mode.innerHTML = riskModes
      .map((m) => `<option value="${esc(m.key)}">${esc(riskLabel(m))}</option>`)
      .join("");
  }
  if (form.filter_exp_mode && expModes.length) {
    form.filter_exp_mode.innerHTML = expModes
      .map((m) => `<option value="${esc(m.key)}">${esc(expLabel(m))}</option>`)
      .join("");
  }
  const llmPresetSel = document.getElementById("llm-provider-preset");
  if (llmPresetSel && llmPresets.length) {
    llmPresetSel.innerHTML = `<option value="">${t("settings.llmPresetPlaceholder", "快速切换模型预设...")}</option>`
      + llmPresets.map((p) => `<option value="${esc(p.key)}">${esc(llmPresetLabel(p))}</option>`).join("");
    if (llmPresetSel.dataset.bound !== "1") {
      llmPresetSel.dataset.bound = "1";
      llmPresetSel.addEventListener("change", () => {
        const picked = (state.data?.llm_presets || []).find((x) => x.key === llmPresetSel.value);
        if (!picked) return;
        if (picked.base_url) {
          form.llm_base_url.value = picked.base_url;
          form.llm_base_url.dataset.dirty = "1";
        }
        if (picked.model) {
          form.llm_model.value = picked.model;
          form.llm_model.dataset.dirty = "1";
        }
      });
    }
  }

  if (form.job_profile_preset) form.job_profile_preset.value = settings.job_profile_preset || "general";
  if (form.company_risk_mode) {
    const modeKeys = riskModes.map((m) => m.key);
    form.company_risk_mode.value = modeKeys.includes(settings.company_risk_mode) ? settings.company_risk_mode : (modeKeys[0] || "balanced");
  }
  form.watchlist_text.value = state.watchlist.join("、");
  if (form.expected_cities_text) {
    try {
      const cArr = JSON.parse(settings.expected_cities || "[]");
      form.expected_cities_text.value = Array.isArray(cArr) ? cArr.join("、") : "";
    } catch {
      form.expected_cities_text.value = String(settings.expected_cities || "");
    }
  }
  form.home_address.value = settings.home_address || "";
  form.home_city.value = settings.home_city || "";
  if (form.commute_mode) form.commute_mode.value = ["transit", "bike", "drive"].includes(settings.commute_mode) ? settings.commute_mode : "transit";
  if (form.custom_include_keywords) form.custom_include_keywords.value = settings.custom_include_keywords || "";
  if (form.custom_exclude_keywords) form.custom_exclude_keywords.value = settings.custom_exclude_keywords || "";
  if (form.custom_smart_tags_text) {
    form.custom_smart_tags_text.value = getUserCustomTags().map((t) => `${t.label}: ${t.keywords.join(", ")}`).join("\n");
  }
  const quickGreetings = getUserQuickGreetings();
  for (let i = 1; i <= 3; i++) {
    const el = form[`user_quick_greeting_${i}`];
    if (el) el.value = quickGreetings[i - 1] || "";
  }
  const autoAiMode = ["false", "selective", "true"].includes(settings.auto_ai_enrich_on_scrape)
    ? settings.auto_ai_enrich_on_scrape
    : "false";
  if (form.auto_ai_enrich_on_scrape) form.auto_ai_enrich_on_scrape.value = autoAiMode;
  if (els.patrolAutoAi) els.patrolAutoAi.value = autoAiMode;
  if (form.reply_sync_enabled) form.reply_sync_enabled.value = settings.reply_sync_enabled ?? "false";
  if (form.reply_sync_interval_min) form.reply_sync_interval_min.value = settings.reply_sync_interval_min || "15";
  if (form.reply_sync_mode) form.reply_sync_mode.value = settings.reply_sync_mode === "full" ? "full" : "incremental";
  if (form.reply_sync_active_hours) form.reply_sync_active_hours.value = settings.reply_sync_active_hours || "09:00-21:30";
  const syncBadge = document.getElementById("reply-sync-badge");
  if (syncBadge) {
    const on = settings.reply_sync_enabled === "true";
    syncBadge.className = `zone-tag ${on ? "zone-GREEN" : "zone-SKIP"}`;
    syncBadge.textContent = on ? t("settings.badge.replyOn", "已开启") : t("settings.badge.replyOff", "已关闭");
  }
  const syncStatus = document.getElementById("reply-sync-status");
  if (syncStatus) {
    const lastAt = settings.last_reply_sync_at;
    const summary = settings.last_reply_sync_summary;
    syncStatus.textContent = lastAt
      ? t("settings.lastSyncAt", `上次自动同步：${fmtTime(lastAt)}${summary ? ` · ${summary}` : ""}`, { time: fmtTime(lastAt) })
      : t("settings.lastSync", "上次自动同步：暂无");
  }
  if (form.deliver_auto_send) form.deliver_auto_send.value = settings.deliver_auto_send ?? "true";
  if (form.deliver_send_image) form.deliver_send_image.value = settings.deliver_send_image ?? "true";
  if (form.scrape_max_jobs) form.scrape_max_jobs.value = settings.scrape_max_jobs || "10";
  form.daily_check_enabled.value = settings.daily_check_enabled || "true";
  form.daily_check_time.value = settings.daily_check_time || "09:30";
  form.scan_mode.value = "single";
  form.filter_exp_mode.value = settings.filter_exp_mode || "all";
  form.filter_exclude_intern.value = settings.filter_exclude_intern || "true";
  if (form.filter_exclude_off_domain) {
    form.filter_exclude_off_domain.value = settings.filter_exclude_off_domain ?? (settings.filter_exclude_non_qa === "false" ? "false" : "true");
  }
  if (form.filter_min_salary_k) form.filter_min_salary_k.value = settings.filter_min_salary_k ?? "0";
  const quick = quickPreferences(settings);
  form.quick_customer.value = String(quick.customer);
  form.quick_score_min.value = quick.high;
  form.quick_salary.value = settings.quick_salary === "false" ? "false" : "auto";
  if (form.target_salary_min_k) form.target_salary_min_k.value = settings.target_salary_min_k ?? "0";
  if (form.target_salary_max_k) form.target_salary_max_k.value = settings.target_salary_max_k ?? "0";
  if (form.filter_exclude_remote) form.filter_exclude_remote.value = settings.filter_exclude_remote || "false";
  if (form.boss_native_filter) form.boss_native_filter.value = settings.boss_native_filter || "true";
  if (form.boss_salary_filter) form.boss_salary_filter.value = settings.boss_salary_filter || "";
  form.delay_min_ms.value = settings.delay_min_ms || "4500";
  form.delay_max_ms.value = settings.delay_max_ms || "8500";
  form.auto_web_search.value = settings.auto_web_search || "true";
  form.auto_check_update.value = settings.auto_check_update || "true";
  if (form.ego_browser_path) form.ego_browser_path.value = settings.ego_browser_path || "";
  form.github_repo.value = settings.github_repo || "ShawnLi-code/OfferRouter";
  const setFieldIfClean = (el, val) => {
    if (!el) return;
    if (document.activeElement === el || el.dataset.dirty === "1") return;
    el.value = val;
  };
  setFieldIfClean(form.llm_base_url, settings.llm_base_url || "https://api.deepseek.com/v1");
  setFieldIfClean(form.llm_model, settings.llm_model || "deepseek-chat");
  setFieldIfClean(form.llm_api_key, settings.llm_api_key || "");
  setFieldIfClean(form.amap_api_key, settings.amap_api_key || "");
  setFieldIfClean(form.followup_reply_prompt, settings.followup_reply_prompt || state.data?.defaultFollowupPrompt || "");
  const badge = document.getElementById("llm-config-badge");
  if (badge) {
    const ready = Boolean(state.data?.llmConfigured);
    badge.className = `zone-tag ${ready ? "zone-GREEN" : "zone-SKIP"}`;
    badge.textContent = ready ? t("settings.badge.configured", "已配置") : t("settings.badge.unconfigured", "未配置");
  }
  if (settings.min_hr_active && els.scrapeHrActive) els.scrapeHrActive.value = settings.min_hr_active;
  const langSel = document.getElementById("ui-locale-select");
  if (langSel) langSel.value = state.data?.ui_locale || "auto";
}

// Evaluated at render time so a late locale switch relabels stages too
// (a static object would freeze the module-load locale).
const BOSS_STAGE_KEYS = ["NEW_GREET", "CHATTING", "EXCHANGED", "INTERVIEW", "DRAFT", "NOT_INTERESTED"];
const BOSS_STAGE_ZH = {
  NEW_GREET: "新招呼",
  CHATTING: "仅沟通",
  EXCHANGED: "有交换",
  INTERVIEW: "面试/通知",
  DRAFT: "草稿待发",
  NOT_INTERESTED: "不合适",
};
function bossStageLabel(key) {
  return t(`stage.${key}`, BOSS_STAGE_ZH[key] || key || "");
}

function buildConversationLedger() {
  const logs = (state.data?.logs || []).filter((l) => l.status === "DELIVERED" || l.status === "DRAFT" || l.status === "SENT");
  const jobsList = state.data?.jobs || [];
  const jobsMap = new Map(jobsList.map((j) => [j.id, j]));
  const groups = new Map();

  for (const l of logs) {
    const key = l.job_id ? `job:${l.job_id}` : `comp:${l.platform || "boss"}:${l.normalized_company || l.company_name}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }

  // 兜底纳入仅有 jobs 记录但尚无 log 的多平台已投/草稿岗位
  for (const j of jobsList) {
    const plat = j.platform || "boss";
    if (plat === "boss") continue;
    if (!["DRAFT", "DELIVERED", "REPLIED", "INTERVIEW", "REJECTED"].includes(j.status)) continue;
    const key = `job:${j.id}`;
    if (!groups.has(key)) {
      groups.set(key, [{
        job_id: j.id,
        company_name: j.company_name,
        normalized_company: j.normalized_company || j.company_name,
        job_title: j.job_title,
        salary_range: j.salary_range || "",
        platform: plat,
        platform_stage: j.platform_stage || "",
        job_url: j.job_url || "",
        profile_id: j.assigned_profile_id || j.source_profile_id || getPrimaryProfileId(),
        action: j.status === "DRAFT" ? "EMAIL_DRAFT_IMPORT" : "PLATFORM_IMPORT",
        greeting_text: j.custom_greeting || "",
        text_sent: j.status !== "DRAFT",
        image_sent: false,
        status: j.status === "DRAFT" ? "DRAFT" : "DELIVERED",
        detail: j.notes || "",
        created_at: j.updated_at || j.created_at,
      }]);
    }
  }

  const items = [];
  for (const [, rows] of groups) {
    const latest = rows[0];
    const job = latest.job_id ? jobsMap.get(latest.job_id) : null;
    const platform = latest.platform || job?.platform || "boss";
    const isDraft = job?.status === "DRAFT" || (!job && latest.status === "DRAFT");
    const msgs = Array.isArray(job?.chat_messages) ? job.chat_messages.filter((m) => m && m.text) : [];
    const hasMeInThread = msgs.some((m) => m.sender === "ME");
    const hasHrInThread = msgs.some((m) => m.sender === "HR");
    const sentByMeViaApp = rows.some((r) => ["AUTO_SEND", "PREFILL_HANDOFF", "FOLLOWUP_REPLY", "BOSS_ALREADY_CONTACTED", "MANUAL_SYNC", "PLATFORM_IMPORT", "PLATFORM_SYNC"].includes(r.action));
    const sentByMe = !isDraft && (hasMeInThread || sentByMeViaApp || (!hasHrInThread && rows.some((r) => r.text_sent)));
    const hasHrMsg = hasHrInThread || rows.some((r) => String(r.detail || "").includes("HR已回复")) || job?.status === "REPLIED" || job?.status === "INTERVIEW";
    const hrInitiated = !isDraft && !sentByMe && hasHrMsg;
    const mutualReplied = sentByMe && hasHrMsg;

    const hasImg = rows.some((r) => r.image_sent || r.image_status === "SENT") || job?.tailored_resume?.image_delivery === "SENT";
    const hasText = sentByMe;

    let lastSender = "ME";
    let lastText = "";
    if (msgs.length > 0) {
      const lastMsg = msgs[msgs.length - 1];
      // Keep the real sender: only an explicit HR message counts as HR, not "not ME".
      lastSender = lastMsg.sender === "HR" ? "HR" : (lastMsg.sender === "ME" ? "ME" : "SYSTEM");
      lastText = lastMsg.text;
    } else {
      lastSender = latest.action === "FOLLOWUP_REPLY" || latest.action === "AUTO_SEND" || isDraft ? "ME" : (hasHrMsg ? "HR" : "ME");
      lastText = latest.greeting_text || job?.custom_greeting || "";
    }

    let bossStage = isDraft ? "DRAFT" : (job?.boss_stage || "");
    if (!bossStage) {
      if (job?.status === "INTERVIEW") bossStage = "INTERVIEW";
      else if (job?.status === "REJECTED") bossStage = "NOT_INTERESTED";
      else if (/暂不合适|已招满|暂不考虑|感谢投递/.test(lastText)) bossStage = "NOT_INTERESTED";
      else if (hrInitiated) bossStage = "NEW_GREET";
      else bossStage = "CHATTING";
    }

    items.push({
      job_id: latest.job_id,
      platform,
      platform_stage: job?.platform_stage || latest.platform_stage || "",
      job_url: job?.job_url || latest.job_url || "",
      isDraft,
      company_name: latest.company_name,
      normalized_company: latest.normalized_company || latest.company_name,
      job_title: latest.job_title || job?.job_title || "",
      salary_range: latest.salary_range || job?.salary_range || "",
      profile_id: latest.profile_id || getPrimaryProfileId(),
      created_at: latest.created_at,
      detail: latest.detail || "",
      msgCount: msgs.length || rows.length,
      unreadCount: Number(job?.boss_unread_count || 0),
      bossStage,
      sentByMe,
      hasHrMsg,
      hrInitiated,
      mutualReplied,
      hasImg,
      hasText,
      lastSender,
      lastText,
      isJustSynced: Boolean(latest.job_id && state.justSyncedJobIds.has(latest.job_id)),
    });
  }
  items.sort((a, b) => {
    if (a.isJustSynced !== b.isJustSynced) return a.isJustSynced ? -1 : 1;
    const ta = String(a.created_at || "");
    const tb = String(b.created_at || "");
    return tb.localeCompare(ta);
  });
  return items;
}

function deliveryConvBadgesHtml(c) {
  const platBadge = platformBadgeHtml(c.platform || "boss");
  const syncBadge = c.isJustSynced ? `<span class="just-synced-pill"><span class="just-synced-dot" aria-hidden="true"></span>${t("deliv.badge.justSynced", "刚刚同步")}</span>` : "";
  const unreadHtml = c.unreadCount > 0 ? `<span class="zone-tag zone-RED">${t("deliv.badge.unread", `未读 ${esc(c.unreadCount)}`, { n: esc(c.unreadCount) })}</span>` : "";
  const stageColor = c.bossStage === "INTERVIEW" || c.bossStage === "EXCHANGED"
    ? "zone-GREEN"
    : c.bossStage === "NEW_GREET" || c.bossStage === "DRAFT"
      ? "zone-YELLOW"
      : c.bossStage === "NOT_INTERESTED"
        ? "zone-RED"
        : "zone-GREEN";
  const stageText = c.platform !== "boss" && c.platform_stage
    ? c.platform_stage
    : (c.bossStage ? bossStageLabel(c.bossStage) : t("stage.default", "跟进中"));
  const stageBadge = `<span class="zone-tag ${stageColor}">${esc(stageText)}</span>`;
  let materialBadge = "";
  if (c.isDraft) {
    materialBadge = `<span class="meta-pill">${t("stage.DRAFT", "草稿待发")}</span>`;
  } else if ((c.platform || "boss") === "boss") {
    materialBadge = c.hasImg
      ? `<span class="zone-tag zone-GREEN">${t("deliv.badge.textImg", "已发送文字+图片")}</span>`
      : c.hasText
        ? `<span class="meta-pill">${t("deliv.badge.text", "已发送文字")}</span>`
        : `<span class="meta-pill">${t("deliv.badge.hrInitiated", "HR主动发来")}</span>`;
  }

  return `${syncBadge} ${platBadge} ${unreadHtml} ${stageBadge} ${materialBadge}`.trim();
}

function renderPlatformHealthStrip() {
  if (!els.platformHealthStrip) return;
  const list = Array.isArray(state.data?.platforms_status) ? state.data.platforms_status : [];
  if (list.length === 0) {
    els.platformHealthStrip.hidden = true;
    return;
  }
  els.platformHealthStrip.hidden = false;
  const unnotified = Array.isArray(state.data?.unnotified_events) ? state.data.unnotified_events : [];
  els.platformHealthStrip.innerHTML = list
    .map((ps) => {
      const broken = Boolean(ps.breaker_active);
      const dotCls = broken || ps.status === "ERROR" || ps.status === "AUTH_EXPIRED" || ps.status === "VERIFICATION_REQUIRED"
        ? "dot-red"
        : ps.status === "OK"
          ? "dot-green"
          : "dot-gray";
      const statusText = broken
        ? t("deliv.health.broken", `熔断：${(ps.breaker_reason || ps.status).slice(0, 18)}`, { reason: (ps.breaker_reason || ps.status).slice(0, 18) })
        : ps.status === "OK"
          ? t("deliv.health.okTime", `正常 ${ps.last_ok_at ? fmtDayClock(ps.last_ok_at) : ""}`, { time: ps.last_ok_at ? fmtDayClock(ps.last_ok_at) : "" })
          : ps.status === "ERROR"
            ? t("deliv.health.error", "上次异常")
            : t("deliv.health.pending", "待同步");
      return `
        <div class="plat-health-pill ${broken ? "is-broken" : ""}" title="${esc(ps.breaker_reason || platformFullLabel(ps.platform))}">
          <span class="plat-dot ${dotCls}" aria-hidden="true"></span>
          <strong>${esc(platformShortLabel(ps.platform))}</strong>
          <span class="muted">${esc(statusText)}</span>
          ${broken ? `<button type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;font-size:11px;" data-clear-plat-breaker="${esc(ps.platform)}">${t("deliv.health.clear", "解熔断")}</button>` : ""}
        </div>
      `;
    })
    .join("")
    + (unnotified.length > 0 ? `<span class="zone-tag zone-YELLOW" style="margin-left:auto;">${t("deliv.health.unnotified", `${esc(unnotified.length)} 条未确认新动态`, { n: esc(unnotified.length) })}</span>` : "");

  els.platformHealthStrip.querySelectorAll("[data-clear-plat-breaker]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/platforms/${encodeURIComponent(btn.dataset.clearPlatBreaker)}/clear-breaker`, { method: "POST", body: "{}" });
        await refreshState();
      } catch (err) {
        appAlert(err.message, { type: "error" });
      }
    });
  });
}

function renderDeliveries() {
  if (!els.deliveriesList || !els.deliveryKpiStrip) return;
  renderPlatformHealthStrip();
  const convs = buildConversationLedger();
  const profFilter = state.deliveryProfile || getPrimaryProfileId();
  const profConvs = convs.filter((c) => profFilter === "ALL" || c.profile_id === profFilter);
  const uniqueCompanies = new Set(profConvs.map((c) => c.normalized_company || c.company_name)).size;
  const textOnlyCount = profConvs.filter((c) => (c.platform || "boss") === "boss" && c.hasText && !c.hasImg).length;
  const textAndImgCount = profConvs.filter((c) => (c.platform || "boss") === "boss" && c.hasText && c.hasImg).length;
  const nonBossCount = profConvs.filter((c) => (c.platform || "boss") !== "boss" && !c.isDraft).length;
  const draftCount = profConvs.filter((c) => c.isDraft).length;
  const unreadTotal = profConvs.filter((c) => c.unreadCount > 0).length;
  const newGreetCount = profConvs.filter((c) => c.bossStage === "NEW_GREET").length;
  const exchangedCount = profConvs.filter((c) => c.bossStage === "EXCHANGED").length;
  const interviewCount = profConvs.filter((c) => c.bossStage === "INTERVIEW").length;
  const notIntCount = profConvs.filter((c) => c.bossStage === "NOT_INTERESTED").length;

  els.deliveryKpiStrip.innerHTML = `
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("deliv.kpi.ledger", "全平台会话与投递")}</strong></div>
      <div class="kpi-num">${esc(profConvs.length)} ${t("common.countUnit", "条")} <span class="kpi-inline-note">${t("deliv.kpi.ledgerNote", `(${esc(uniqueCompanies)} 家去重企业)`, { n: esc(uniqueCompanies) })}</span></div>
      <div class="kpi-sub">${t("deliv.kpi.ledgerSub", `非Boss已投 ${esc(nonBossCount)} · 邮件草稿 ${esc(draftCount)}`, { n: esc(nonBossCount), m: esc(draftCount) })}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("deliv.kpi.unread", "未读 / 新招呼")}</strong></div>
      <div class="kpi-num is-warn">${t("deliv.kpi.unreadNum", `未读 ${esc(unreadTotal)} · 新招呼 ${esc(newGreetCount)}`, { n: esc(unreadTotal), m: esc(newGreetCount) })}</div>
      <div class="kpi-sub">${t("deliv.kpi.unreadSub", "支持一键只读同步 5 平台")}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("deliv.kpi.boss", "Boss 文字 / 图片")}</strong></div>
      <div class="kpi-num is-accent">${t("deliv.kpi.bossNum", `仅文字 ${esc(textOnlyCount)} · 文字+图片 ${esc(textAndImgCount)}`, { n: esc(textOnlyCount), m: esc(textAndImgCount) })}</div>
      <div class="kpi-sub">${t("deliv.kpi.bossSub", "跨平台企业自动标黄去重")}</div>
    </div>
    <div class="funnel-card kpi-card">
      <div class="kpi-head"><strong>${t("deliv.kpi.stages", "进展节点")}</strong></div>
      <div class="kpi-num is-good">${t("deliv.kpi.stagesNum", `有交换 ${esc(exchangedCount)} · 面试/通知 ${esc(interviewCount)}`, { n: esc(exchangedCount), m: esc(interviewCount) })}</div>
      <div class="kpi-sub">${t("deliv.kpi.stagesSub", `不合适 ${esc(notIntCount)} 个`, { n: esc(notIntCount) })}</div>
    </div>
  `;

  if (els.deliveryProfileFilter) {
    const profiles = [...new Set(convs.map((c) => c.profile_id).filter(Boolean))];
    const prev = state.deliveryProfile || getPrimaryProfileId();
    els.deliveryProfileFilter.innerHTML = `<option value="ALL">${t("deliv.account.all", "全部账号")}</option>`
      + profiles.map((pid) => `<option value="${esc(pid)}" ${prev === pid ? "selected" : ""}>${esc(profileDisplayName(pid))}</option>`).join("");
  }

  const setCount = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = String(n); };
  setCount("pcnt-all", profConvs.length);
  setCount("pcnt-boss", profConvs.filter((c) => (c.platform || "boss") === "boss").length);
  setCount("pcnt-zhaopin", profConvs.filter((c) => c.platform === "zhaopin").length);
  setCount("pcnt-job51", profConvs.filter((c) => c.platform === "job51").length);
  setCount("pcnt-nowcoder", profConvs.filter((c) => c.platform === "nowcoder").length);
  setCount("pcnt-liepin", profConvs.filter((c) => c.platform === "liepin").length);
  setCount("pcnt-official", profConvs.filter((c) => c.platform === "official").length);
  setCount("pcnt-email163", profConvs.filter((c) => c.platform === "email163").length);

  if (els.deliveryTodoStrip) {
    const todos = profConvs.filter((c) => c.bossStage === "INTERVIEW" || /笔试|测评|面试/.test(`${c.platform_stage} ${c.lastText}`)).slice(0, 3);
    if (todos.length > 0) {
      els.deliveryTodoStrip.hidden = false;
      const summary = todos.map((c) => `【${platformShortLabel(c.platform)} · ${c.company_name}】${c.platform_stage || bossStageLabel(c.bossStage)}`).join(" ｜ ");
      els.deliveryTodoStrip.innerHTML = `<span><strong>${t("deliv.todoTitle", "近期笔面试待办：")}</strong>${esc(summary)}</span>`;
    } else {
      els.deliveryTodoStrip.hidden = true;
    }
  }

  const q = state.deliverySearch.trim().toLowerCase();
  const baseFiltered = profConvs.filter((c) => {
    if (state.deliveryPlatform !== "ALL" && (c.platform || "boss") !== state.deliveryPlatform) return false;
    if (state.deliveryMaterial === "TEXT_ONLY" && !(c.hasText && !c.hasImg)) return false;
    if (state.deliveryMaterial === "WITH_IMAGE" && !(c.hasText && c.hasImg)) return false;
    if (q) {
      const hay = `${c.company_name} ${c.job_title} ${platformFullLabel(c.platform)} ${c.platform_stage} ${profileDisplayName(c.profile_id)} ${c.lastText} ${c.detail}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  setCount("dcnt-all", baseFiltered.length);
  setCount("dcnt-unread", baseFiltered.filter((c) => c.unreadCount > 0).length);
  setCount("dcnt-new-greet", baseFiltered.filter((c) => c.bossStage === "NEW_GREET").length);
  setCount("dcnt-chatting", baseFiltered.filter((c) => c.bossStage === "CHATTING").length);
  setCount("dcnt-exchanged", baseFiltered.filter((c) => c.bossStage === "EXCHANGED").length);
  setCount("dcnt-interview", baseFiltered.filter((c) => c.bossStage === "INTERVIEW").length);
  setCount("dcnt-draft", baseFiltered.filter((c) => c.bossStage === "DRAFT" || c.isDraft).length);
  setCount("dcnt-not-interested", baseFiltered.filter((c) => c.bossStage === "NOT_INTERESTED").length);

  const stageMatches = (c) => {
    if (state.deliveryFilter === "UNREAD") return c.unreadCount > 0;
    if (state.deliveryFilter === "DRAFT") return c.isDraft || c.bossStage === "DRAFT";
    if (["NEW_GREET", "CHATTING", "EXCHANGED", "INTERVIEW", "NOT_INTERESTED"].includes(state.deliveryFilter)) {
      return c.bossStage === state.deliveryFilter;
    }
    return true;
  };
  let filtered = baseFiltered.filter(stageMatches);
  if (filtered.length === 0 && state.deliveryFilter !== "ALL" && baseFiltered.length > 0) {
    state.deliveryFilter = "ALL";
    document.querySelectorAll(".seg-btn[data-delivery-filter]").forEach((b) => {
      b.classList.toggle("active", b.dataset.deliveryFilter === "ALL");
    });
    filtered = baseFiltered;
  }

  if (filtered.length === 0) {
    els.deliveriesList.innerHTML = `<p class="muted">${t("deliveries.emptyFiltered", "当前平台/标签下暂无记录。")}</p>`;
    return;
  }

  const hasResumeImg = Boolean(state.data?.resume_image?.exists);
  const syncBannerHtml = state.lastSyncSummary
    ? `
      <div class="sync-summary-banner" id="sync-summary-banner">
        <div class="sync-summary-banner-left">
          <span class="just-synced-pill"><span class="just-synced-dot" aria-hidden="true"></span>${esc(state.lastSyncSummary.label)}</span>
          <span>${esc(state.lastSyncSummary.text)}</span>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" id="btn-clear-sync-hl">${t("deliv.clearHighlight", "清除高亮")}</button>
      </div>
    `
    : "";
  els.deliveriesList.innerHTML = syncBannerHtml + filtered
    .map((c) => {
      const isBoss = (c.platform || "boss") === "boss";
      const canSendImg = Boolean(isBoss && c.job_id && hasResumeImg && !c.hasImg);
      const quoteLabel = c.isDraft
        ? t("deliv.quote.draft", "邮件草稿主题：")
        : c.lastSender === "ME"
          ? t("deliv.quote.me", "我方最近发出：")
          : c.hrInitiated
            ? t("deliv.quote.hr", "HR主动发来：")
            : t("deliv.quote.other", "对方最新动态：");
      return `
        <article class="delivery-card ${c.isJustSynced ? "is-just-synced" : ""}">
          <div class="delivery-card-head">
            <div>
              <strong>${esc(c.company_name)}</strong>${c.job_title ? ` · <span>${esc(c.job_title)}</span>` : ""}
              ${c.salary_range ? ` <span class="meta-pill">${esc(c.salary_range)}</span>` : ""}
              <span class="muted" style="margin-left:6px;">${esc(profileDisplayName(c.profile_id))} · ${esc(fmtTime(c.created_at))}${c.msgCount > 1 ? ` · ${t("deliv.msgCount", `共${esc(c.msgCount)}条动态`, { n: esc(c.msgCount) })}` : ""}</span>
            </div>
            <div class="delivery-card-badges">
              ${deliveryConvBadgesHtml(c)}
              ${c.job_id ? `
                <select class="input-compact" style="padding:2px 6px;font-size:11.5px;" data-conv-stage="${c.job_id}" aria-label="${esc(t("deliv.stageSelectAria", "切换对话阶段"))}">
                  ${BOSS_STAGE_KEYS.map((k) => `<option value="${k}" ${c.bossStage === k ? "selected" : ""}>${bossStageLabel(k)}</option>`).join("")}
                </select>
              ` : ""}
            </div>
          </div>
          ${c.lastText ? `<div class="delivery-quote"><strong style="color:${c.lastSender === "HR" ? "var(--green-fg)" : "var(--accent-teal)"};">${quoteLabel}</strong>${esc(c.lastText)}</div>` : ""}
          <div class="delivery-card-actions">
            <span class="muted" style="font-size:12px;">${esc(c.detail || "")}</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${c.job_id ? `<button type="button" class="btn btn-primary btn-xs" data-deliv-followup="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">${isBoss ? t("deliv.action.followup", "连续沟通") : t("deliv.action.nonBossFollowup", "查看动态/生成回复")}</button>` : ""}
              ${c.job_id ? `<button type="button" class="btn btn-secondary btn-xs" data-deliv-jump="${c.job_id}">${t("deliv.action.viewJob", "查看岗位详情")}</button>` : ""}
              ${canSendImg ? `<button type="button" class="btn btn-secondary btn-xs" data-deliv-send-img="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">${t("deliv.action.sendImg", "发送图片简历")}</button>` : ""}
              ${isBoss && c.job_id ? `<button type="button" class="btn btn-ghost btn-xs" data-deliv-open="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">${t("deliv.action.egoOpen", "在 Ego 打开")}</button>` : ""}
              ${!isBoss && c.job_url ? `<a class="btn btn-ghost btn-xs" href="${esc(c.job_url)}" data-open-https="${esc(c.job_url)}" target="_blank" rel="noopener noreferrer">${t("deliv.action.platOpen", "原平台打开")}</a>` : ""}
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  els.deliveriesList.querySelector("#btn-clear-sync-hl")?.addEventListener("click", () => {
    state.justSyncedJobIds.clear();
    state.lastSyncSummary = null;
    renderDeliveries();
  });

  els.deliveriesList.querySelectorAll("[data-conv-stage]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      await api(`/api/jobs/${sel.dataset.convStage}`, {
        method: "PATCH",
        body: JSON.stringify({ boss_stage: sel.value }),
      });
      await refreshState();
    });
  });

  els.deliveriesList.querySelectorAll("[data-open-https]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openExternalHttpsUrl(link.dataset.openHttps);
    });
  });

  els.deliveriesList.querySelectorAll("[data-deliv-followup]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openFollowupModal(Number(btn.dataset.delivFollowup), btn.dataset.delivProfile);
    });
  });

  els.deliveriesList.querySelectorAll("[data-deliv-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedJobId = Number(btn.dataset.delivJump);
      switchView("jobs");
      renderJobList();
      renderInspector(true);
    });
  });

  els.deliveriesList.querySelectorAll("[data-deliv-open]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/jobs/${btn.dataset.delivOpen}/open`, {
        method: "POST",
        body: JSON.stringify({ profileId: btn.dataset.delivProfile }),
      }).catch((err) => appAlert(err.message, { type: "error" }));
    });
  });

  els.deliveriesList.querySelectorAll("[data-deliv-send-img]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const jobId = btn.dataset.delivSendImg;
      const pid = btn.dataset.delivProfile;
      setWorkerBusy(true, t("action.sendImgBusy", `正在用 ${pid} 补发高清图片简历...`, { id: pid }));
      try {
        const res = await api(`/api/jobs/${jobId}/deliver`, {
          method: "POST",
          body: JSON.stringify({ profileId: pid, onlySendImage: true, autoSend: true, sendImageResume: true }),
        });
        if (res.status === "VERIFICATION_REQUIRED") showVerifyBanner(res);
        else els.liveLogLatest.textContent = res.delivery?.message || t("action.sendImgDone", "已完成补发图片尝试");
        await refreshState();
      } catch (err) {
        appAlert(err.message, { type: "error" });
      } finally {
        setWorkerBusy(false);
      }
    });
  });
}

function renderDeliveryLogs() {
  const convs = buildConversationLedger();
  if (convs.length === 0) {
    els.deliveryLogsList.innerHTML = `<p class="muted">${t("deliveries.empty", "暂无沟通记录。")}</p>`;
    return;
  }
  els.deliveryLogsList.innerHTML = convs
    .slice(0, 30)
    .map((c) => `
      <div class="log-item">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <span><strong>${esc(c.company_name)}</strong>${c.job_title ? ` · ${esc(c.job_title)}` : ""} · ${esc(profileDisplayName(c.profile_id))}</span>
          <span>${deliveryConvBadgesHtml(c)}</span>
        </div>
        <div class="muted">${esc(fmtTime(c.created_at))} — ${esc(c.lastText ? c.lastText.slice(0, 80) : c.detail)}</div>
      </div>
    `)
    .join("");
}

document.querySelectorAll(".plat-pill[data-delivery-platform]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".plat-pill[data-delivery-platform]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.deliveryPlatform = btn.dataset.deliveryPlatform || "ALL";
    renderDeliveries();
  });
});

document.querySelectorAll(".seg-btn[data-delivery-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".seg-btn[data-delivery-filter]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.deliveryFilter = btn.dataset.deliveryFilter;
    renderDeliveries();
  });
});

els.btnSyncAllPlatforms?.addEventListener("click", async () => {
  setWorkerBusy(true, t("sync.all.busy", "正在只读同步 5 平台（Boss/智联/51job/牛客/163邮箱）..."));
  try {
    const res = await api("/api/deliveries/sync-platforms", {
      method: "POST",
      body: JSON.stringify({ mode: "interactive" }),
    });
    const newCnt = (res.new_events || []).length;
    const updIds = [
      ...(Array.isArray(res.updated_job_ids) ? res.updated_job_ids : []),
      ...(Array.isArray(res.new_events) ? res.new_events.map((e) => e.job_id).filter(Boolean) : []),
    ];
    state.justSyncedJobIds = new Set(updIds);
    const brokenList = Object.entries(res.platform_results || {})
      .filter(([, r]) => r.status === "VERIFICATION_REQUIRED" || r.status === "AUTH_EXPIRED")
      .map(([p, r]) => `${platformShortLabel(p)}(${r.status === "AUTH_EXPIRED" ? t("sync.all.needReauth", "需重登") : t("sync.all.needVerify", "需验证")})`);
    const summaryParts = [];
    if (newCnt > 0) summaryParts.push(t("sync.all.newEvents", `发现 ${newCnt} 条新动态/回复`, { n: newCnt }));
    else if (updIds.length > 0) summaryParts.push(t("sync.all.updated", `更新 ${updIds.length} 条会话记录`, { n: updIds.length }));
    else summaryParts.push(t("sync.all.upToDate", "各平台均已是最新状态"));
    if (brokenList.length > 0) summaryParts.push(t("sync.all.broken", `单平台熔断：${brokenList.join("、")}`, { list: brokenList.join("、") }));
    const msg = t("sync.all.done", `全平台只读同步完成：${summaryParts.join("；")}`, { summary: summaryParts.join("；") });
    state.lastSyncSummary = {
      label: t("sync.all.label", "全平台同步"),
      text: updIds.length > 0 ? t("sync.all.highlight", `已置顶高亮 ${updIds.length} 条刚刚同步/更新的会话（${summaryParts.join("；")}）`, { n: updIds.length, summary: summaryParts.join("；") }) : msg,
    };
    if (updIds.length > 0) {
      state.deliveryPlatform = "ALL";
      state.deliveryFilter = "ALL";
      document.querySelectorAll(".plat-pill[data-delivery-platform]").forEach((b) => b.classList.toggle("active", b.dataset.deliveryPlatform === "ALL"));
      document.querySelectorAll(".seg-btn[data-delivery-filter]").forEach((b) => b.classList.toggle("active", b.dataset.deliveryFilter === "ALL"));
    }
    els.liveLogLatest.textContent = msg;
    showToast(msg, { type: updIds.length > 0 ? "success" : "info" });
    await refreshState();
  } catch (err) {
    appAlert(err.message.includes("Not found") ? t("sync.all.stale", "当前运行中的旧版服务尚未切服重启，待重启后即可启用全平台同步。") : err.message, { title: t("sync.all.toastTitle", "全平台同步提示"), type: "error" });
  } finally {
    setWorkerBusy(false);
  }
});

els.deliveryMaterialFilter?.addEventListener("change", () => {
  state.deliveryMaterial = els.deliveryMaterialFilter.value;
  renderDeliveries();
});

els.deliveryProfileFilter?.addEventListener("change", () => {
  state.deliveryProfile = els.deliveryProfileFilter.value;
  renderDeliveries();
});

els.deliverySearchInput?.addEventListener("input", () => {
  state.deliverySearch = els.deliverySearchInput.value;
  renderDeliveries();
});

els.btnSyncBossChats?.addEventListener("click", async () => {
  setWorkerBusy(true, t("sync.boss.busy", "正在从 Boss 聊天列表同步最新对话与 HR 回复..."));
  try {
    const res = await api("/api/deliveries/sync-boss", { method: "POST", body: JSON.stringify({}) });
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
    } else {
      const nNew = res.syncedCount || 0;
      const nUpd = res.updatedCount || 0;
      const updIds = [
        ...(Array.isArray(res.updatedJobIds) ? res.updatedJobIds : []),
        ...(Array.isArray(res.newEvents) ? res.newEvents.map((e) => e.job_id).filter(Boolean) : []),
      ];
      state.justSyncedJobIds = new Set(updIds);
      const names = (res.matchedCompanies || []).slice(0, 4).join("、");
      const msg = (nNew > 0 || nUpd > 0)
        ? t("sync.boss.done", `Boss 同步完成：新增 ${nNew} 条、更新 ${nUpd} 条（${names || t("sync.boss.ledgerUpdated", "已更新台账")}）`, { n: nNew, m: nUpd, names: names || t("sync.boss.ledgerUpdated", "已更新台账") })
        : t("sync.boss.upToDate", "同步完成，已是最新状态；如需看完整多轮聊天记录，点卡片上的「连续沟通」即可自动拉取。");
      state.lastSyncSummary = {
        label: t("sync.boss.label", "仅同步 Boss"),
        text: updIds.length > 0
          ? t("sync.boss.highlight", `本次同步置顶高亮 ${updIds.length} 条会话：${names || msg}`, { n: updIds.length, summary: names || msg })
          : msg,
      };
      if (updIds.length > 0) {
        state.deliveryPlatform = "ALL";
        state.deliveryFilter = "ALL";
        document.querySelectorAll(".plat-pill[data-delivery-platform]").forEach((b) => b.classList.toggle("active", b.dataset.deliveryPlatform === "ALL"));
        document.querySelectorAll(".seg-btn[data-delivery-filter]").forEach((b) => b.classList.toggle("active", b.dataset.deliveryFilter === "ALL"));
      }
      els.liveLogLatest.textContent = msg;
      showToast(msg, { type: updIds.length > 0 ? "success" : "info" });
    }
    await refreshState();
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    setWorkerBusy(false);
  }
});

// ============================================================================
// Continuous Follow-up & Multi-Turn Reply Advisor
// ============================================================================
function renderFollowupModalBody() {
  const job = (state.data?.jobs || []).find((j) => j.id === state.followupJobId);
  if (!job) return;
  const isBoss = (job.platform || "boss") === "boss";
  const msgs = state.followupMessages || [];
  const hasImgAsset = Boolean(state.data?.resume_image?.exists);

  els.followupModalSub.textContent = t("followup.sub", `[${platformFullLabel(job.platform)}] ${job.company_name} · ${job.job_title} · 当前状态：${job.platform_stage || statusLabel(job.status) || job.status}`, { platform: platformFullLabel(job.platform), company: job.company_name, job: job.job_title, stage: job.platform_stage || statusLabel(job.status) || job.status });
  if (els.followupSyncBtn) els.followupSyncBtn.hidden = !isBoss;
  if (els.followupSendBtn) els.followupSendBtn.hidden = !isBoss;
  if (els.followupSendImgWrap) els.followupSendImgWrap.hidden = !isBoss;
  if (els.followupOpenExtLink) {
    const hasUrl = !isBoss && Boolean(job.job_url && /^https:\/\//i.test(job.job_url));
    els.followupOpenExtLink.hidden = !hasUrl;
    if (hasUrl) els.followupOpenExtLink.href = job.job_url;
  }
  els.followupImgUnlockPill.textContent = !isBoss
    ? t("followup.readonlyMode", `${platformShortLabel(job.platform)} 只读监控模式（复制后去原平台回复）`, { plat: platformShortLabel(job.platform) })
    : !hasImgAsset
      ? t("followup.noImgAsset", "未配置图片简历")
      : state.followupCanSendImg
        ? t("followup.imgUnlocked", "Boss已解锁发图")
        : msgs.some((m) => m.sender === "HR")
          ? t("followup.imgHrReplied", "HR已回，可尝试发图")
          : t("followup.imgLocked", "对方回复前 Boss 暂锁首图");

  if (msgs.length === 0) {
    els.followupChatThread.innerHTML = isBoss
      ? `<div class="muted" style="text-align:center;margin:auto;padding:24px 12px;font-size:12.5px;">${t("followup.emptyBoss", "暂无本地缓存对话，点击右上角「拉取最新 Boss 对话」或在下方粘贴 HR 回复。")}</div>`
      : `<div class="muted" style="text-align:center;margin:auto;padding:24px 12px;font-size:12.5px;">${t("followup.emptyNonBoss", `当前为 ${esc(platformFullLabel(job.platform))} 只读记录（状态：${esc(job.platform_stage || statusLabel(job.status) || job.status)}）。`, { plat: esc(platformFullLabel(job.platform)), stage: esc(job.platform_stage || statusLabel(job.status) || job.status) })}${job.custom_greeting ? t("followup.emptyNonBossGreeting", `<div style="margin-top:8px;text-align:left;"><strong>投递/邮件主题：</strong>${esc(job.custom_greeting)}</div>`, { greeting: esc(job.custom_greeting) }) : ""}${t("followup.emptyNonBossSuffix", "可在下方粘贴 HR 回复生成参考回复。")}</div>`;
  } else {
    // Deduplicate consecutive identical messages (e.g. synced timestamp + "最新" duplicate)
    const dedupedMsgs = [];
    for (const m of msgs) {
      const cleanBody = String(m.text || "").replace(/\r\n/g, "\n").trim();
      const prev = dedupedMsgs[dedupedMsgs.length - 1];
      if (
        prev &&
        prev.sender === m.sender &&
        !m.imageUrl &&
        !prev.imageUrl &&
        cleanBody &&
        cleanBody === String(prev.text || "").replace(/\r\n/g, "\n").trim()
      ) {
        if ((!prev.time || prev.time === "最新") && m.time && m.time !== "最新") {
          prev.time = m.time;
        }
        continue;
      }
      dedupedMsgs.push({ ...m, text: cleanBody });
    }

    els.followupChatThread.innerHTML = dedupedMsgs
      .map((m) => {
        const cleanBody = m.text;
        const isImgPlaceholder = /^\[图片(?:消息|简历)?\]$/.test(cleanBody);
        const isImg = Boolean(m.imageUrl || m.kind === "image" || isImgPlaceholder);
        const isResume = Boolean(m.kind === "resume" || /附件简历|微简历|已发送.*简历/i.test(cleanBody));
        const senderLabel = m.sender === "ME" ? t("followup.sender.me", "我") : (m.sender === "HR" ? t("followup.sender.hr", "HR") : t("followup.sender.system", "系统"));
        const rowCls = m.sender === "ME" ? "is-me" : (m.sender === "HR" ? "is-hr" : "is-system");
        const bubbleCls = m.sender === "ME" ? "chat-bubble-me" : (m.sender === "HR" ? "chat-bubble-hr" : "chat-bubble-system");
        const resumeUrl = hasImgAsset ? (_resumeImgCache.dataUrl || (!isTauriRuntime() ? state.data.resume_image.url : "")) : "";
        const needsLocalImg = isImg && (m.imageUrl === "/api/resume-image" || (!m.imageUrl && m.sender === "ME"));
        const primaryImgSrc = needsLocalImg ? resumeUrl : (m.imageUrl || (m.sender === "ME" ? resumeUrl : ""));
        const fallbackAttr = (m.sender === "ME" && resumeUrl && primaryImgSrc !== resumeUrl)
          ? ` data-fallback="${esc(resumeUrl)}"`
          : "";
        const localAttr = needsLocalImg ? ` data-local-resume-img="1"` : "";
        const imgHtml = isImg && (primaryImgSrc || needsLocalImg)
          ? `<div class="chat-bubble-img-wrap"><img class="chat-bubble-img" src="${esc(primaryImgSrc)}" referrerpolicy="no-referrer" alt="聊天图片"${fallbackAttr}${localAttr} data-preview-chat-img></div>`
          : isImg
            ? `<div class="muted" style="font-size:12px;">${t("followup.imgNotLoaded", "[图片未加载，点右上角「拉取最新 Boss 对话」查看]")}</div>`
            : "";
        const resumeBadgeHtml = isResume && !isImg
          ? `<div class="chat-bubble-attach">${t("followup.attachResume", `附件简历 · ${esc(cleanBody.replace(/^\[|\]$/g, "") || t("followup.attachResumeSent", "已发送附件简历"))}`, { name: esc(cleanBody.replace(/^\[|\]$/g, "") || t("followup.attachResumeSent", "已发送附件简历")) })}</div>`
          : "";
        const showText = cleanBody && !(isImg && isImgPlaceholder) && !resumeBadgeHtml;
        const timeText = m.time ? esc(m.time) : "";
        return `<div class="chat-msg-row ${rowCls}"><div class="chat-bubble-meta">${senderLabel}${timeText ? ` · ${timeText}` : ""}</div><div class="chat-bubble ${bubbleCls}">${showText ? `<div class="chat-bubble-text">${esc(cleanBody)}</div>` : ""}${resumeBadgeHtml}${imgHtml}</div></div>`;
      })
      .join("");
    if (hasImgAsset) {
      els.followupChatThread.querySelectorAll("[data-local-resume-img]").forEach((img) => {
        loadResumeImageSrc(state.data.resume_image).then((s) => { if (s) img.src = s; }).catch(() => {});
      });
    }
    els.followupChatThread.querySelectorAll("[data-preview-chat-img]").forEach((img) => {
      img.addEventListener("load", () => {
        els.followupChatThread.scrollTop = els.followupChatThread.scrollHeight;
      });
      img.addEventListener("error", () => {
        if (img.dataset.fallback) {
          img.src = img.dataset.fallback;
          img.removeAttribute("data-fallback");
        }
      });
      img.addEventListener("click", () => {
        if (!els.imagePreviewModal || !els.imagePreviewFull) return;
        els.imagePreviewFull.src = img.currentSrc || img.src;
        els.imagePreviewModal.showModal();
        els.imagePreviewModal.querySelector(".image-lightbox-body")?.scrollTo(0, 0);
      });
    });
    els.followupChatThread.scrollTop = els.followupChatThread.scrollHeight;
  }

  const adv = state.followupAdvice;
  if (adv) {
    els.followupIntentTitle.textContent = t("followup.intent", `对方意图：${adv.intent_label || t("followup.intentPendingLabel", "待分析")}`, { label: adv.intent_label || t("followup.intentPendingLabel", "待分析") });
    if (els.followupModelBadge) {
      if (adv.used_llm) {
        const elapsedTxt = formatElapsedSec(adv.elapsed_ms);
        const modelShort = String(adv.llm_model || "").trim();
        els.followupModelBadge.hidden = false;
        els.followupModelBadge.textContent = [modelShort ? t("followup.aiBadgeModel", `AI · ${modelShort}`, { model: modelShort }) : t("followup.aiBadge", "AI 定制"), elapsedTxt].filter(Boolean).join(" · ");
        els.followupModelBadge.title = adv.llm_model ? t("followup.aiBadgeTitleModel", `模型：${adv.llm_model}${elapsedTxt ? `（耗时 ${elapsedTxt}）` : ""}`, { model: adv.llm_model, elapsed: elapsedTxt ? `（耗时 ${elapsedTxt}）` : "" }) : t("followup.aiBadgeTitleLive", "AI 实时定制");
      } else {
        els.followupModelBadge.hidden = true;
      }
    }
    els.followupStrategyTip.innerHTML = esc(adv.strategy_tip || "");
    if (els.followupTraceMeta) {
      const traceParts = [];
      if (adv.based_on_hr_msg) traceParts.push(t("followup.trace.hrMsg", `针对 HR 消息「${adv.based_on_hr_msg}」`, { msg: adv.based_on_hr_msg }));
      if (adv.generated_at) traceParts.push(t("followup.trace.generatedAt", `生成于 ${fmtShortClock(adv.generated_at)}`, { t: fmtShortClock(adv.generated_at) }));
      if (traceParts.length && adv.used_llm) {
        els.followupTraceMeta.hidden = false;
        els.followupTraceMeta.textContent = traceParts.join(" · ");
      } else {
        els.followupTraceMeta.hidden = true;
        els.followupTraceMeta.textContent = "";
      }
    }
    const curText = els.followupReplyTextarea.value.trim();
    const templates = Array.isArray(adv.templates) ? adv.templates : [];
    const quickGreetings = getUserQuickGreetings();
    const noTemplate = templates.length === 0;
    // 后端明确要求模型且未给模板时：安静地提示，不报错、不塞假模板。
    const quietHint = adv.requires_llm && noTemplate
      ? `<div class="inline-note"><span>${t("followup.noModelHint", "未配置 AI 模型，可直接手写回复或点击个人常用语")}</span><button type="button" class="btn-text" id="followup-goto-settings-btn">${t("followup.gotoSettings", "前往设置")}</button></div>`
      : "";
    els.followupTemplatesList.innerHTML = quietHint
      + templates
        .map((t, idx) => `
        <button type="button" class="reply-tpl-card ${curText === t.text ? "active" : ""}" data-followup-tpl="${idx}">
          <div class="reply-tpl-head">
            <span>${esc(t.label)}</span>
            <span class="meta-pill">${esc(t.tag || t("followup.tplTag", "参考"))}</span>
          </div>
          <div class="muted" style="font-size:12px;line-height:1.45;">${esc(t.text)}</div>
        </button>
      `)
        .join("")
      + (noTemplate && quickGreetings.length
        ? `<div class="quick-greetings">${quickGreetings.map((t, i) => `<button type="button" class="btn btn-secondary btn-xs" data-followup-quick="${i}">${esc(t)}</button>`).join("")}</div>`
        : "");
    document.getElementById("followup-goto-settings-btn")?.addEventListener("click", () => {
      els.followupModal?.close();
      switchView("settings");
    });
    els.followupTemplatesList.querySelectorAll("[data-followup-tpl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tpl = templates[Number(btn.dataset.followupTpl)];
        if (!tpl) return;
        els.followupReplyTextarea.value = tpl.text;
        els.followupReplyLen.textContent = String(tpl.text.length);
        els.followupTemplatesList.querySelectorAll("[data-followup-tpl]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });
    els.followupTemplatesList.querySelectorAll("[data-followup-quick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const text = quickGreetings[Number(btn.dataset.followupQuick)];
        if (!text) return;
        els.followupReplyTextarea.value = text;
        els.followupReplyLen.textContent = String(text.length);
      });
    });
  }

  els.followupSendImgChk.disabled = !hasImgAsset;
  if (els.followupPreviewImgBtn) els.followupPreviewImgBtn.hidden = !hasImgAsset;
  if (!hasImgAsset) els.followupSendImgChk.checked = false;
}

function setFollowupAiProgress(running, { title = t("followup.aiProgress.defaultTitle", "AI 正在生成参考回复"), steps = [t("followup.aiProgress.defaultStep1", "分析 HR 最新消息意图"), t("followup.aiProgress.defaultStep2", "结合简历事实生成参考回复")] } = {}) {
  if (state.followupAiTimerId) {
    clearInterval(state.followupAiTimerId);
    state.followupAiTimerId = null;
  }
  const box = els.followupAiProgress;
  if (!running) {
    if (box) {
      box.hidden = true;
      box.innerHTML = "";
    }
    if (els.followupRecalcBtn) {
      els.followupRecalcBtn.disabled = false;
      els.followupRecalcBtn.textContent = t("followup.recalc", "重新生成");
    }
    return;
  }
  const startedAt = Date.now();
  const model = String(state.data?.settings?.llm_model || "").trim();
  const task = { title, model, steps, stepIdx: 0, startedAt };
  if (els.followupRecalcBtn) {
    els.followupRecalcBtn.disabled = true;
    els.followupRecalcBtn.textContent = t("followup.aiProgress.busy", "生成中...");
  }
  if (box) {
    box.hidden = false;
    box.innerHTML = `
      <div class="ai-run-top">
        <span class="ai-run-title-wrap">
          <span class="ai-pulse-dot" aria-hidden="true"></span>
          <strong>${esc(task.title)}</strong>
          ${task.model ? `<span class="ai-model-chip">${esc(task.model)}</span>` : ""}
        </span>
        <span class="ai-run-timer" data-f-timer>0.0s</span>
      </div>
      <div class="ai-run-steps">
        ${task.steps.map((s, i) => `<span class="ai-step ${i === 0 ? "is-active" : "is-pending"}" data-f-step="${i}"><span class="ai-step-idx">${i + 1}</span>${esc(s)}</span>`).join(`<span class="ai-step-arrow" aria-hidden="true">›</span>`)}
      </div>
    `;
    state.followupAiTimerId = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const tEl = box.querySelector("[data-f-timer]");
      if (tEl) tEl.textContent = `${(elapsed / 1000).toFixed(1)}s`;
      const stepIdx = elapsed >= 650 ? Math.min(steps.length - 1, 1) : 0;
      box.querySelectorAll("[data-f-step]").forEach((el) => {
        const idx = Number(el.dataset.fStep);
        el.classList.toggle("is-done", idx < stepIdx);
        el.classList.toggle("is-active", idx === stepIdx);
        el.classList.toggle("is-pending", idx > stepIdx);
        const idxEl = el.querySelector(".ai-step-idx");
        if (idxEl) idxEl.textContent = idx < stepIdx ? "✓" : String(idx + 1);
      });
    }, 150);
  }
}

function pulseFollowupReplies() {
  const list = els.followupTemplatesList;
  if (!list) return;
  list.classList.remove("ai-just-updated");
  void list.offsetWidth;
  list.classList.add("ai-just-updated");
  setTimeout(() => list.classList.remove("ai-just-updated"), 1500);
}

async function openFollowupModal(jobId, profileId) {
  const job = (state.data?.jobs || []).find((j) => j.id === jobId);
  if (!job) return;
  state.followupJobId = jobId;
  state.followupProfileId = profileId || getPrimaryProfileId();
  state.followupMessages = Array.isArray(job.chat_messages) ? [...job.chat_messages] : [];
  state.followupCanSendImg = false;
  state.followupAdvice = null;
  els.followupManualHrInput.value = "";
  els.followupReplyTextarea.value = "";
  els.followupReplyLen.textContent = "0";
  els.followupSendImgChk.checked = false;
  if (els.followupTraceMeta) {
    els.followupTraceMeta.hidden = true;
    els.followupTraceMeta.textContent = "";
  }

  renderFollowupModalBody();
  if (!els.followupModal.open) els.followupModal.showModal();

  // 若为 Boss 且本地只有 0~1 条记录，自动同步一次真实 Boss 对话记录；非 Boss 保持纯只读
  if ((job.platform || "boss") === "boss" && state.followupMessages.length < 2) {
    await syncFollowupFromBoss({ silentNotFound: true });
    return;
  }

  setFollowupAiProgress(true, {
    title: t("followup.aiProgress.openTitle", "AI 正在分析对话并生成参考回复"),
    steps: [t("followup.aiProgress.openStep1", "识别 HR 最新意图"), t("followup.aiProgress.openStep2", "结合简历事实定制参考回复")],
  });
  try {
    const res = await api(`/api/jobs/${jobId}/chat/suggest`, {
      method: "POST",
      body: JSON.stringify({ profileId: state.followupProfileId, messages: state.followupMessages }),
    });
    state.followupAdvice = res.advice;
    if (res.advice?.templates?.[0] && !els.followupReplyTextarea.value) {
      els.followupReplyTextarea.value = res.advice.templates[0].text;
      els.followupReplyLen.textContent = String(res.advice.templates[0].text.length);
    }
    renderFollowupModalBody();
    pulseFollowupReplies();
  } catch (err) {
    els.followupStrategyTip.textContent = t("followup.strategyError", `生成模板失败：${err.message}`, { msg: err.message });
  } finally {
    setFollowupAiProgress(false);
  }
}

async function syncFollowupFromBoss({ silentNotFound = false } = {}) {
  if (!state.followupJobId) return;
  els.followupSyncBtn.disabled = true;
  els.followupStrategyTip.textContent = t("followup.syncBusy", "正在自动拉取 Boss 实时完整对话并生成参考回复...");
  setFollowupAiProgress(true, {
    title: t("followup.aiProgress.syncTitle", "同步 Boss 实时对话并生成回复"),
    steps: [t("followup.aiProgress.syncStep1", "从 Boss 拉取完整聊天记录"), t("followup.aiProgress.syncStep2", "AI 分析意图并定制参考回复")],
  });
  setWorkerBusy(true, t("followup.syncBusyWorker", "正在从 Boss 拉取真实对话记录并生成参考回复..."));
  try {
    const res = await api(`/api/jobs/${state.followupJobId}/chat/sync`, {
      method: "POST",
      body: JSON.stringify({ profileId: state.followupProfileId, customHint: els.followupManualHrInput.value.trim() }),
    });
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
      return;
    }
    if (!silentNotFound && res.chatStatus === "NOT_FOUND" && res.message) {
      showToast(res.message, { type: "success" });
    }
    state.followupMessages = res.messages || [];
    state.followupCanSendImg = Boolean(res.canSendImage);
    state.followupAdvice = res.advice || state.followupAdvice;
    if (res.advice?.templates?.[0]) {
      els.followupReplyTextarea.value = res.advice.templates[0].text;
      els.followupReplyLen.textContent = String(res.advice.templates[0].text.length);
    }
    if (state.followupCanSendImg && state.data?.resume_image?.exists) {
      els.followupSendImgChk.checked = true;
    }
    await refreshState();
    renderFollowupModalBody();
    pulseFollowupReplies();
  } catch (err) {
    if (!silentNotFound) appAlert(localizeEgoError(err.message), { type: "error" });
    else els.followupStrategyTip.textContent = t("followup.syncFail", `拉取实时对话失败：${err.message}`, { msg: localizeEgoError(err.message) });
  } finally {
    els.followupSyncBtn.disabled = false;
    setFollowupAiProgress(false);
    setWorkerBusy(false);
  }
}

els.followupReplyTextarea?.addEventListener("input", () => {
  els.followupReplyLen.textContent = String(els.followupReplyTextarea.value.length);
});

els.followupSyncBtn?.addEventListener("click", () => syncFollowupFromBoss({ silentNotFound: false }));

els.followupRecalcBtn?.addEventListener("click", async () => {
  if (!state.followupJobId) return;
  const manualLine = els.followupManualHrInput.value.trim();
  const nextMsgs = manualLine
    ? [...(state.followupMessages || []), { sender: "HR", time: t("followup.msgJustNow", "刚才"), text: manualLine }]
    : (state.followupMessages || []);
  state.followupMessages = nextMsgs;
  els.followupManualHrInput.value = "";
  renderFollowupModalBody();
  setFollowupAiProgress(true, {
    title: t("followup.aiProgress.recalcTitle", "AI 正在重新定制参考回复"),
    steps: [t("followup.aiProgress.recalcStep1", "读取最新对话上下文"), t("followup.aiProgress.recalcStep2", "大模型生成高匹配度回复方案")],
  });
  try {
    const res = await api(`/api/jobs/${state.followupJobId}/chat/suggest`, {
      method: "POST",
      body: JSON.stringify({ profileId: state.followupProfileId, messages: nextMsgs, customHint: manualLine }),
    });
    state.followupAdvice = res.advice;
    if (res.advice?.templates?.[0]) {
      els.followupReplyTextarea.value = res.advice.templates[0].text;
      els.followupReplyLen.textContent = String(res.advice.templates[0].text.length);
    }
    renderFollowupModalBody();
    pulseFollowupReplies();
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    setFollowupAiProgress(false);
  }
});

els.followupCopyBtn?.addEventListener("click", async () => {
  const txt = els.followupReplyTextarea.value.trim();
  if (!txt) return;
  await navigator.clipboard.writeText(txt);
  els.followupCopyBtn.textContent = t("common.copied", "已复制");
  setTimeout(() => { els.followupCopyBtn.textContent = t("followup.copyReplyBtn", "复制回复"); }, 1400);
});

els.followupPreviewImgBtn?.addEventListener("click", async () => {
  if (!state.data?.resume_image?.exists || !els.imagePreviewModal || !els.imagePreviewFull) return;
  const src = await loadResumeImageSrc(state.data.resume_image).catch(() => "");
  if (!src) return;
  els.imagePreviewFull.src = src;
  els.imagePreviewModal.showModal();
  els.imagePreviewModal.querySelector(".image-lightbox-body")?.scrollTo(0, 0);
});

els.followupSendBtn?.addEventListener("click", async () => {
  if (!state.followupJobId) return;
  const replyText = els.followupReplyTextarea.value.trim();
  const sendImageResume = Boolean(els.followupSendImgChk.checked);
  if (!replyText && !sendImageResume) return showToast(t("followup.sendEmpty", "请先选择或输入回复内容，或勾选图片简历"), { type: "warn" });
  els.followupSendBtn.disabled = true;
  setWorkerBusy(true, t("followup.sendBusy", "正在通过 Ego 发送跟进回复..."));
  try {
    const res = await api(`/api/jobs/${state.followupJobId}/chat/send`, {
      method: "POST",
      body: JSON.stringify({
        profileId: state.followupProfileId,
        replyText,
        sendImageResume,
      }),
    });
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
      return;
    }
    state.followupMessages = res.messages || state.followupMessages;
    state.followupAdvice = res.advice || state.followupAdvice;
    els.followupReplyTextarea.value = "";
    els.followupReplyLen.textContent = "0";
    els.liveLogLatest.textContent = res.delivery?.message || t("followup.sendDone", "已发送回复");
    await refreshState();
    renderFollowupModalBody();
    showToast(res.delivery?.message || t("followup.sendDone", "已发送回复"), { type: "success" });
  } catch (err) {
    appAlert(localizeEgoError(err.message), { type: "error" });
  } finally {
    els.followupSendBtn.disabled = false;
    setWorkerBusy(false);
  }
});

// ============================================================================
// Batch Multi-Select & Template-Style One-Click Delivery
// ============================================================================
els.btnToggleBatch?.addEventListener("click", () => {
  if (state.batchRunning) return;
  state.batchMode = !state.batchMode;
  if (!state.batchMode) state.batchQuickLimit = null;
  updateBatchBarUi();
  renderJobList();
});

document.querySelectorAll("[data-batch-top]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (state.batchRunning) return;
    const limit = Math.max(1, Number(btn.dataset.batchTop) || 20);
    const picked = getBatchSelectableJobs().slice(0, limit);
    state.batchSelectedIds = new Set(picked.map((j) => j.id));
    state.batchQuickLimit = limit;
    updateBatchBarUi();
    renderJobList();
    els.liveLogLatest.textContent = picked.length > 0
      ? t("batchflow.picked", `已按当前排序选中前 ${picked.length} 个待沟通岗位`, { n: picked.length })
      : t("batchflow.pickedNone", "当前筛选条件下暂无可批量打招呼的待沟通岗位");
  });
});

els.btnBatchSelectNew?.addEventListener("click", () => {
  if (state.batchRunning) return;
  const selectable = getBatchSelectableJobs();
  for (const j of selectable) {
    state.batchSelectedIds.add(j.id);
  }
  state.batchQuickLimit = null;
  updateBatchBarUi();
  renderJobList();
});

els.btnBatchFavorite?.addEventListener("click", async () => {
  if (state.batchRunning || state.batchSelectedIds.size === 0) return;
  const ids = [...state.batchSelectedIds];
  try {
    const res = await api("/api/jobs/batch-favorite", {
      method: "POST",
      body: JSON.stringify({ jobIds: ids, is_favorite: true }),
    });
    if (res.state) {
      state.data = res.state;
      renderAll();
    } else {
      await refreshState();
    }
    els.liveLogLatest.textContent = t("batchflow.favorited", `已批量收藏 ${res.updated ?? ids.length} 个岗位，可在「已收藏」分类中查看`, { n: res.updated ?? ids.length });
  } catch (err) {
    appAlert(t("batchflow.favFail", `批量收藏失败：${err.message}`, { msg: err.message }), { title: t("batchflow.favFailTitle", "批量收藏失败"), type: "error" });
  }
});

els.btnBatchClear?.addEventListener("click", () => {
  if (state.batchRunning) return;
  state.batchSelectedIds.clear();
  state.batchQuickLimit = null;
  updateBatchBarUi();
  renderJobList();
});

els.btnBatchStop?.addEventListener("click", () => {
  state.batchAbortRequested = true;
  if (els.batchProgressText) {
    els.batchProgressText.hidden = false;
    els.batchProgressText.textContent = t("batchflow.stopping", "正在停止批量投递，当前条完成后将中止队列...");
  }
});

els.btnBatchDeliver?.addEventListener("click", async () => {
  if (state.batchRunning || state.batchSelectedIds.size === 0) return;
  const visibleOrdered = getFilteredSortedJobs().filter((j) => state.batchSelectedIds.has(j.id));
  const seenIds = new Set(visibleOrdered.map((j) => j.id));
  const extraTargets = [...state.batchSelectedIds]
    .filter((id) => !seenIds.has(id))
    .map((id) => (state.data?.jobs || []).find((j) => j.id === id))
    .filter(Boolean);
  const targets = [...visibleOrdered, ...extraTargets];
  if (targets.length === 0) return;

  // 未配置模型时不下发 templateStyle，避免后端套用系统模板；改为统一发送手写内容。
  const llmReady = Boolean(state.data?.llmConfigured);
  const templateStyle = llmReady ? (els.batchTemplateStyle?.value || "auto") : "";
  const greetingText = llmReady ? "" : String(els.batchGreetingInput?.value || "").trim();
  const profileId = els.batchProfileSelect?.value || getPrimaryProfileId();
  const sendImageResume = Boolean(els.batchSendImgChk?.checked && state.data?.resume_image?.exists);

  if (!llmReady && !greetingText) {
    showToast(t("batchflow.noGreeting", "未配置 AI 模型，请先填写批量使用的打招呼内容"), { type: "warn" });
    els.batchGreetingInput?.focus();
    return;
  }
  if (!(await appConfirm(t("batchflow.confirm", `确认批量打招呼这 ${targets.length} 个岗位吗？\n\n系统会自动低速间隔 4.5~7.5 秒发送，遇到已沟通过或黑名单公司将自动跳过，遇到验证立即暂停。`, { n: targets.length }), { title: t("batchflow.confirmTitle", "确认批量投递"), okText: t("batchflow.confirmOk", "开始发送"), type: "info" }))) {
    return;
  }

  state.batchRunning = true;
  state.batchAbortRequested = false;
  updateBatchBarUi();
  if (els.batchProgressText) els.batchProgressText.hidden = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let okCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let verifyHalted = false;

  try {
    for (let i = 0; i < targets.length; i++) {
      if (state.batchAbortRequested) break;
      const latestJob = (state.data?.jobs || []).find((x) => x.id === targets[i].id) || targets[i];
      const stepLabel = `[${i + 1}/${targets.length}] ${latestJob.company_name} · ${latestJob.job_title}`;
      const sameAccountContacted = (latestJob.company_history || []).some((h) => !h.profile_id || h.profile_id === profileId);

      if (latestJob.blacklisted || CONTACTED_STATUSES.has(latestJob.status) || sameAccountContacted) {
        skippedCount++;
        state.batchSelectedIds.delete(latestJob.id);
        if (els.batchProgressText) els.batchProgressText.textContent = t("batchflow.progressSkipped", `${stepLabel}：黑名单或此前已沟通，已自动防重跳过`, { step: stepLabel });
        continue;
      }

      setWorkerBusy(true, t("batchflow.busyLabel", `批量打招呼 ${stepLabel} (${profileId})`, { step: stepLabel, account: profileId }));
      if (els.batchProgressText) els.batchProgressText.textContent = t("batchflow.progressSending", `正在投递 ${stepLabel}（账号：${profileDisplayName(profileId)}）...`, { step: stepLabel, account: profileDisplayName(profileId) });

      try {
        const res = await api(`/api/jobs/${latestJob.id}/deliver`, {
          method: "POST",
          body: JSON.stringify({
            profileId,
            ...(templateStyle ? { templateStyle } : {}),
            ...(greetingText ? { greetingText } : {}),
            autoSend: true,
            sendImageResume,
          }),
        });
        if (res.status === "VERIFICATION_REQUIRED") {
          verifyHalted = true;
          showVerifyBanner(res);
          if (els.batchProgressText) els.batchProgressText.textContent = t("batchflow.progressVerify", `${stepLabel} 触发验证，已停止队列保护账号`, { step: stepLabel });
          break;
        }
        okCount++;
        state.batchSelectedIds.delete(latestJob.id);
        els.liveLogLatest.textContent = t("batchflow.progressStep", `${stepLabel}：${res.delivery?.message || t("batchflow.sentDefault", "已发出")}`, { step: stepLabel, result: res.delivery?.message || t("batchflow.sentDefault", "已发出") });
        await refreshState();
      } catch (err) {
        if (/防重复|黑名单/.test(err.message)) {
          skippedCount++;
          state.batchSelectedIds.delete(latestJob.id);
        } else {
          failedCount++;
          if (els.batchProgressText) els.batchProgressText.textContent = t("batchflow.progressFail", `${stepLabel} 失败：${err.message}`, { step: stepLabel, msg: err.message });
          if (/防封熔断|安全上限/.test(err.message)) break;
        }
      }

      if (i < targets.length - 1 && !state.batchAbortRequested && !verifyHalted) {
        const waitMs = 4500 + Math.floor(Math.random() * 3000);
        if (els.batchProgressText) els.batchProgressText.textContent = t("batchflow.progressWait", `已完成 ${okCount} 条，防风控冷却 ${(waitMs / 1000).toFixed(1)}s 后继续下一条...`, { n: okCount, s: (waitMs / 1000).toFixed(1) });
        await sleep(waitMs);
      }
    }
  } finally {
    state.batchRunning = false;
    state.batchQuickLimit = null;
    setWorkerBusy(false);
    await refreshState();
    const summary = verifyHalted
      ? t("batchflow.summaryVerify", `批量队列因安全验证已暂停：成功 ${okCount} 条、防重跳过 ${skippedCount} 条`, { ok: okCount, skip: skippedCount })
      : state.batchAbortRequested
        ? t("batchflow.summaryAborted", `已手动停止批量投递：成功 ${okCount} 条、跳过 ${skippedCount} 条、失败 ${failedCount} 条`, { ok: okCount, skip: skippedCount, fail: failedCount })
        : t("batchflow.summaryDone", `批量投递完成：成功 ${okCount} 条、防重/黑名单跳过 ${skippedCount} 条、失败 ${failedCount} 条${failedCount > 0 ? "\n\n可在「沟通跟进」查看每条原因。" : ""}`, { ok: okCount, skip: skippedCount, fail: failedCount, suffix: failedCount > 0 ? t("batchflow.summarySuffix", "\n\n可在「沟通跟进」查看每条原因。") : "" });
    if (els.batchProgressText) els.batchProgressText.textContent = summary;
    els.liveLogLatest.textContent = summary;
    appAlert(summary, { title: t("batchflow.doneTitle", "批量打招呼完成"), type: "success" });
  }
});

// Watchlist drawer handlers
els.btnAddWatchlist.addEventListener("click", () => {
  const kw = els.newWatchlistKw.value.trim();
  if (!kw) return;
  if (!state.watchlist.includes(kw)) state.watchlist.push(kw);
  state.selectedWatchlist.add(kw);
  els.newWatchlistKw.value = "";
  renderWatchlistChips();
});

els.newWatchlistKw?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.btnAddWatchlist?.click();
  }
});

els.btnSaveWatchlist.addEventListener("click", async () => {
  await api("/api/settings", {
    method: "POST",
    body: JSON.stringify({ watchlist_keywords: JSON.stringify(state.watchlist) }),
  });
  await refreshState();
  els.liveLogLatest.textContent = t("patrol.savedDefaultWords", `已保存 ${state.watchlist.length} 个默认巡检词`, { n: state.watchlist.length });
});

// Safe minimal Markdown -> HTML renderer for in-app Release Notes (strictly XSS-escaped)
function formatInlineMd(raw) {
  let s = esc(raw || "");
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return s;
}

function renderReleaseNotesHtml(rawMd) {
  const text = String(rawMd || "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";
  const lines = text.split("\n");
  const blocks = [];
  let listItems = [];
  let quoteLines = [];

  const flushList = () => {
    if (!listItems.length) return;
    blocks.push(`<ul class="upd-md-list">${listItems.map((li) => `<li>${formatInlineMd(li)}</li>`).join("")}</ul>`);
    listItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    blocks.push(`<div class="upd-md-quote">${quoteLines.map((q) => formatInlineMd(q)).join("<br>")}</div>`);
    quoteLines = [];
  };

  // If real changelog headings exist (Added/Fixed/Changed/Performance/新增/修复/优化),
  // hide verbose static installer instructions inside the in-app updater dialog.
  const hasRealChangelog = /^###\s+(Added|Fixed|Changed|Performance|新增|修复|优化|变更)/im.test(text);
  let skippingInstallSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      flushQuote();
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      flushList();
      flushQuote();
      const title = hMatch[2].trim();
      if (hasRealChangelog && /^(下载对应安装包|使用前仅需一步)/.test(title)) {
        skippingInstallSection = true;
        continue;
      }
      skippingInstallSection = false;
      const lvl = hMatch[1].length <= 2 ? "h4" : "h5";
      const labelMap = { Added: t("update.notes.added", "新增功能"), Fixed: t("update.notes.fixed", "问题修复"), Changed: t("update.notes.changed", "体验优化"), Performance: t("update.notes.performance", "性能优化") };
      const cleanTitle = labelMap[title] || title;
      blocks.push(`<${lvl} class="upd-md-${lvl}">${formatInlineMd(cleanTitle)}</${lvl}>`);
      continue;
    }
    if (skippingInstallSection) continue;

    const liMatch = line.match(/^[-*]\s+(.+)$/);
    if (liMatch) {
      flushQuote();
      listItems.push(liMatch[1].trim());
      continue;
    }
    const qMatch = line.match(/^>\s*(.+)$/);
    if (qMatch) {
      flushList();
      quoteLines.push(qMatch[1].trim());
      continue;
    }
    flushList();
    flushQuote();
    blocks.push(`<p class="upd-md-p">${formatInlineMd(line)}</p>`);
  }
  flushList();
  flushQuote();
  return blocks.join("");
}

function formatBytesMb(bytes) {
  const n = Number(bytes || 0);
  if (!n || n <= 0) return "";
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// GitHub Update Flow
async function checkUpdates({ openModal = false, silent = false } = {}) {
  if (openModal) {
    els.updateStatusText.textContent = t("update.checking", "正在检查最新版本...");
    if (els.updateStateBadge) els.updateStateBadge.hidden = true;
    if (els.updateMetaRow) els.updateMetaRow.textContent = t("update.connecting", "正在连接 GitHub Releases 清单...");
    if (els.updateNotesWrap) els.updateNotesWrap.hidden = true;
    els.updateNotesBox.innerHTML = "";
    els.updateProgressWrap.hidden = true;
    els.btnApplyUpdate.hidden = true;
    if (els.btnRecheckUpdate) els.btnRecheckUpdate.disabled = true;
    if (!els.updateModal.open) els.updateModal.showModal();
  }
  try {
    const info = await api("/api/update/check");
    state.latestUpdate = info;
    const safeReleaseUrl =
      typeof info.release_url === "string" && info.release_url.startsWith("https://")
        ? info.release_url
        : "https://github.com/ShawnLi-code/OfferRouter/releases";
    els.updateReleaseLink.href = safeReleaseUrl;
    const canOfferUpdate = Boolean(info.has_update && info.asset?.download_url);
    if (canOfferUpdate) {
      els.updateBannerTitle.textContent = t("update.bannerNew", `发现新版本 v${info.latest_version}（当前 v${info.current_version}）`, { latest: info.latest_version, current: info.current_version });
      els.updateBannerDesc.textContent = t("update.bannerAsset", `可一键下载安装 (${info.asset.name})`, { name: info.asset.name });
      els.updateBanner.hidden = false;
    } else {
      els.updateBanner.hidden = true;
    }
    if (openModal || !silent) {
      const curVer = info.current_version || state.data?.version || "";
      const latVer = info.latest_version || curVer;
      const waitingForPlatform = Boolean(info.waiting_for_platform && !canOfferUpdate);
      els.updateStatusText.textContent = canOfferUpdate
        ? t("update.statusNew", `发现新版本 v${latVer}`, { ver: latVer })
        : waitingForPlatform
          ? t("update.statusWaiting", `新版本 v${latVer} 尚未提供当前平台安装包，暂不提示更新`, { ver: latVer })
          : t("update.statusLatest", `当前已是最新版本 v${curVer}`, { ver: curVer });

      if (els.updateStateBadge) {
        els.updateStateBadge.hidden = false;
        els.updateStateBadge.textContent = canOfferUpdate
          ? t("update.badge.available", "可更新")
          : waitingForPlatform
            ? t("update.badge.waiting", "等待适配")
            : t("update.badge.latest", "已是最新");
        els.updateStateBadge.className = `update-state-badge ${canOfferUpdate ? "is-available" : "is-latest"}`;
      }

      if (els.updateMetaRow) {
        const modeLabel = info.install_mode === "portable"
          ? t("update.mode.portable", "便携单文件版")
          : info.install_mode === "installer"
            ? t("update.mode.installer", "标准安装版")
            : info.install_mode === "dmg"
              ? t("update.mode.dmg", "macOS 应用")
              : t("update.mode.desktop", "桌面客户端");
        const parts = [t("update.meta.current", `当前 v${curVer}`, { ver: curVer })];
        if (latVer && latVer !== curVer) parts.push(t("update.meta.online", `线上 v${latVer}`, { ver: latVer }));
        if (info.published_at) parts.push(t("update.meta.published", `发布于 ${String(info.published_at).slice(0, 10)}`, { date: String(info.published_at).slice(0, 10) }));
        if (info.asset?.size) parts.push(`${modeLabel} · ${formatBytesMb(info.asset.size)}`);
        else parts.push(modeLabel);
        els.updateMetaRow.textContent = parts.join(" · ");
      }

      // The remote release body is Chinese; EN UI prefers the locale-keyed English
      // notes for the same version, and only falls back to the remote body when the
      // version has no translation yet.
      const releaseNotes = (getUiLocale() === "en" && RELEASE_NOTES_EN[latVer]) || info.release_notes;
      if (releaseNotes) {
        els.updateNotesBox.innerHTML = renderReleaseNotesHtml(releaseNotes);
        if (els.updateNotesTag) els.updateNotesTag.textContent = latVer ? `v${latVer}` : "";
        if (els.updateNotesWrap) els.updateNotesWrap.hidden = false;
      } else if (els.updateNotesWrap) {
        els.updateNotesWrap.hidden = true;
      }

      const canApply = canOfferUpdate;
      els.btnApplyUpdate.hidden = !canApply;
      if (canApply) {
        const mode = info.install_mode || "";
        els.btnApplyUpdate.textContent =
          mode === "portable"
            ? t("update.apply.portable", "立即下载并原地替换重启")
            : mode === "installer"
              ? t("update.apply.installer", "立即下载并启动安装升级")
              : mode === "dmg"
                ? t("update.apply.dmg", "下载并打开新版 DMG")
                : t("update.apply.default", "下载新版更新包");
      }
      if (!els.updateModal.open && !silent) els.updateModal.showModal();
    }
  } catch (err) {
    if (openModal) {
      els.updateStatusText.textContent = t("update.checkFailed", "检查更新失败");
      if (els.updateStateBadge) {
        els.updateStateBadge.hidden = false;
        els.updateStateBadge.textContent = t("update.badge.error", "网络异常");
        els.updateStateBadge.className = "update-state-badge is-error";
      }
      if (els.updateMetaRow) els.updateMetaRow.textContent = err.message || t("update.checkFailMeta", "无法连接 GitHub Releases");
    }
  } finally {
    if (els.btnRecheckUpdate) els.btnRecheckUpdate.disabled = false;
  }
}

els.btnCheckUpdate.addEventListener("click", () => checkUpdates({ openModal: true }));
els.btnRecheckUpdate?.addEventListener("click", () => checkUpdates({ openModal: true }));
els.btnOpenUpdateModal.addEventListener("click", () => checkUpdates({ openModal: true }));
els.btnDismissUpdateBanner.addEventListener("click", () => { els.updateBanner.hidden = true; });
els.updateReleaseLink?.addEventListener("click", (e) => {
  const href = els.updateReleaseLink.getAttribute("href") || "";
  if (href.startsWith("https://")) {
    e.preventDefault();
    openExternalHttpsUrl(href);
  }
});

els.btnApplyUpdate.addEventListener("click", async () => {
  const info = state.latestUpdate;
  if (!info?.has_update || !info?.asset?.download_url) return;
  els.btnApplyUpdate.disabled = true;
  els.updateProgressWrap.hidden = false;
  els.updateProgress.value = 0;
  els.updateProgressLabel.textContent = t("update.downloading", `正在下载 ${info.asset.name}...`, { name: info.asset.name });
  els.updateStatusText.textContent =
    info.install_mode === "portable"
      ? t("update.portableStatus", "正在下载新版便携程序，完成后自动退出、原地替换并重启（数据目录不受影响）...")
      : t("update.installerStatus", "正在下载更新包，完成后将自动启动安装...");
  try {
    const res = await api("/api/update/apply", {
      method: "POST",
      body: JSON.stringify({
        download_url: info.asset.download_url,
        file_name: info.asset.name,
        sha256: info.asset.sha256 || "",
      }),
    });
    els.updateProgress.value = 100;
    els.updateProgressLabel.textContent = t("update.progressDone", "下载完成 100%");
    els.updateStatusText.textContent =
      res.message || (res.should_exit ? t("update.readyExit", "更新包已就绪，正在退出并启动新版...") : t("update.downloaded", "更新包已下载并打开。"));
    if (!res.should_exit) {
      els.btnApplyUpdate.disabled = false;
    }
  } catch (err) {
    els.updateStatusText.textContent = t("update.fail", `更新失败：${err.message}`, { msg: err.message });
    els.btnApplyUpdate.disabled = false;
  }
});

// Patrol & Multi-platform chips & External Job Import
els.patrolPlatformChips?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-patrol-plat]");
  if (!btn) return;
  const plat = btn.dataset.patrolPlat;
  if (!plat) return;
  if (state.patrolPlatforms.has(plat)) {
    if (state.patrolPlatforms.size === 1) return showToast(t("patrol.minOnePlat", "请至少保留 1 个巡检渠道"), { type: "warn" });
    state.patrolPlatforms.delete(plat);
  } else {
    state.patrolPlatforms.add(plat);
  }
  els.patrolPlatformChips.querySelectorAll("[data-patrol-plat]").forEach((b) => {
    const active = state.patrolPlatforms.has(b.dataset.patrolPlat);
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
});

els.btnOpenImportJob?.addEventListener("click", () => {
  els.importJobForm?.reset();
  els.importJobModal?.showModal?.();
});
document.getElementById("btn-close-import-job")?.addEventListener("click", () => els.importJobModal?.close?.());
document.getElementById("btn-cancel-import-job")?.addEventListener("click", () => els.importJobModal?.close?.());
els.importJobForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const company = document.getElementById("imp-company")?.value.trim() || "";
  const title = document.getElementById("imp-title")?.value.trim() || "";
  if (!company || !title) return;
  const payload = {
    runWebSearch: false,
    useLlm: false,
    jobs: [{
      platform: document.getElementById("imp-platform")?.value || "official",
      company_name: company,
      job_title: title,
      city: document.getElementById("imp-city")?.value.trim() || "",
      salary_range: document.getElementById("imp-salary")?.value.trim() || "",
      job_url: document.getElementById("imp-url")?.value.trim() || "",
      jd: document.getElementById("imp-jd")?.value.trim() || "",
    }],
  };
  const res = await api("/api/jobs/import", { method: "POST", body: JSON.stringify(payload) });
  els.importJobModal?.close?.();
  await refreshState();
  const importedId = res?.jobs?.[0]?.id;
  if (importedId) {
    state.selectedJobId = importedId;
    renderJobList();
    await renderInspector(false);
  }
  showToast(t("import.successToast", "已收录岗位并完成初筛评分"), { type: "success" });
});

// One-time auto-greet consent, progress polling and skip/stop controls
let _autoGreetPollTimer = null;
let _autoGreetPollInFlight = false;

function keepAutoGreetButtonsEnabled() {
  if (els.btnAutoGreetSkip) els.btnAutoGreetSkip.disabled = false;
  if (els.btnAutoGreetStop) els.btnAutoGreetStop.disabled = false;
}

function renderAutoGreetStatus(st = {}) {
  const panel = els.autoGreetPanel || document.getElementById("auto-greet-panel");
  if (!panel) return;
  panel.hidden = false;
  const running = Boolean(st.running);
  const stopped = Boolean(st.stopped);
  if (els.autoGreetStatus) {
    els.autoGreetStatus.textContent = stopped
      ? t("autoGreet.stopped", "已请求停止/跳过")
      : running
        ? t("autoGreet.running", "自动首招呼进行中...")
        : t("autoGreet.done", "自动首招呼已结束");
  }
  const logs = Array.isArray(st.logs) ? st.logs : [];
  if (els.autoGreetLogs) {
    if (!logs.length) {
      els.autoGreetLogs.textContent = t("autoGreet.logsEmpty", "暂无日志");
    } else {
      els.autoGreetLogs.innerHTML = logs.map((line) => `<div class="auto-greet-log-line">${esc(String(line))}</div>`).join("");
      els.autoGreetLogs.scrollTop = els.autoGreetLogs.scrollHeight;
    }
  }
  keepAutoGreetButtonsEnabled();
}

async function pollAutoGreetStatus() {
  if (_autoGreetPollInFlight) return;
  _autoGreetPollInFlight = true;
  try {
    const st = await api("/api/auto-greet/status");
    renderAutoGreetStatus(st || {});
  } catch {
    // Status polling is best-effort; the original request still owns completion.
  } finally {
    _autoGreetPollInFlight = false;
  }
}

function startAutoGreetPolling() {
  if (_autoGreetPollTimer) clearInterval(_autoGreetPollTimer);
  renderAutoGreetStatus({ running: true, stopped: false, logs: [] });
  pollAutoGreetStatus();
  _autoGreetPollTimer = setInterval(pollAutoGreetStatus, 1000);
}

async function stopAutoGreetPolling() {
  if (_autoGreetPollTimer) {
    clearInterval(_autoGreetPollTimer);
    _autoGreetPollTimer = null;
  }
  await pollAutoGreetStatus();
}

async function runRequestWithAutoGreet(runRequest, autoGreet) {
  if (!autoGreet) return runRequest();
  startAutoGreetPolling();
  try {
    return await runRequest();
  } finally {
    await stopAutoGreetPolling();
  }
}

function syncAutoGreetUi() {
  const pairs = [
    [els.patrolAutoGreet, els.patrolGreetWrap, els.patrolGreetNote],
    [els.scrapeAutoGreet, els.scrapeGreetWrap, els.scrapeGreetNote],
  ];
  for (const [input, wrap, note] of pairs) {
    if (!input) continue;
    const on = Boolean(input.checked);
    wrap?.classList.toggle("is-on", on);
    if (note) note.textContent = on ? t("autoGreet.onNote", "仅本轮") : t("autoGreet.offNote", "默认关");
  }
}

function resetAutoGreetConsent(which = "all") {
  if ((which === "all" || which === "patrol") && els.patrolAutoGreet) els.patrolAutoGreet.checked = false;
  if ((which === "all" || which === "quick") && els.scrapeAutoGreet) els.scrapeAutoGreet.checked = false;
  syncAutoGreetUi();
}

async function confirmAutoGreetOnce(checkbox) {
  if (!checkbox?.checked) return { proceed: true, autoGreet: false };
  // One-time authorization: clear the checkbox before asking, never persist it.
  checkbox.checked = false;
  if (typeof syncAutoGreetUi === "function") syncAutoGreetUi();
  // A checkbox left inside a hidden tab or collapsed drawer must never carry consent into a run.
  if (checkbox.closest?.("[hidden]")) return { proceed: true, autoGreet: false };
  const ok = await appConfirm(
    t("autoGreet.confirmMessage", "仅本轮新增且符合当前筛选条件的 BOSS 岗位发送文字首招呼；需已安装 Node.js、OfferRouter AI CLI 并配置 group/free 路由；将点击「立即沟通」，可能外发；180秒间隔；不附简历；取消不发。"),
    {
      title: t("autoGreet.confirmTitle", "确认本轮自动首招呼"),
      okText: t("autoGreet.confirmOk", "确认并开始"),
      cancelText: t("autoGreet.confirmCancel", "取消不发"),
      danger: true,
    }
  );
  if (!ok) return { proceed: false, autoGreet: false };
  return { proceed: true, autoGreet: true };
}

async function requestAutoGreetStop(kind = "stop") {
  try {
    await api("/api/auto-greet/stop", {
      method: "POST",
      body: JSON.stringify({ action: kind }),
    });
    if (els.autoGreetStatus) els.autoGreetStatus.textContent = t("autoGreet.stopRequested", "已发送跳过/停止请求");
    await pollAutoGreetStatus();
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    keepAutoGreetButtonsEnabled();
  }
}

els.btnAutoGreetSkip?.addEventListener("click", () => requestAutoGreetStop("skip"));
els.btnAutoGreetStop?.addEventListener("click", () => requestAutoGreetStop("stop"));
els.patrolAutoGreet?.addEventListener("change", syncAutoGreetUi);
els.scrapeAutoGreet?.addEventListener("change", syncAutoGreetUi);

// Compact patrol drawer: regular / quick tabs, collapsible advanced options and quick suggestions
function setPatrolTab(tab, { focus = false } = {}) {
  if (tab !== "regular" && tab !== "quick") return;
  state.patrolTab = tab;
  const isRegular = tab === "regular";
  (els.patrolTabs || []).forEach((btn) => {
    const on = btn.dataset.patrolTab === tab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", String(on));
    btn.tabIndex = on ? 0 : -1;
  });
  if (els.patrolPanelRegular) els.patrolPanelRegular.hidden = !isRegular;
  if (els.patrolPanelQuick) els.patrolPanelQuick.hidden = isRegular;
  if (els.patrolHeadRegular) els.patrolHeadRegular.hidden = !isRegular;
  if (els.patrolHeadQuick) els.patrolHeadQuick.hidden = isRegular;
  if (els.patrolPlanHint) els.patrolPlanHint.hidden = !isRegular;
  if (els.patrolPlanHintQuick) els.patrolPlanHintQuick.hidden = isRegular;
  if (els.patrolGreetWrap) els.patrolGreetWrap.hidden = !isRegular;
  if (els.scrapeGreetWrap) els.scrapeGreetWrap.hidden = isRegular;
  if (els.btnPatrolRunDrawer) els.btnPatrolRunDrawer.hidden = !isRegular;
  if (els.btnScrape) els.btnScrape.hidden = isRegular;
  // Never let the hidden tab keep a one-time consent checked.
  resetAutoGreetConsent(isRegular ? "quick" : "patrol");
  updateQuickPlanHint();
  if (focus) (els.patrolTabs || []).find((b) => b.dataset.patrolTab === tab)?.focus?.({ preventScroll: true });
}

function syncPatrolAdvancedUi() {
  const open = Boolean(state.patrolAdvancedOpen);
  if (els.patrolAdvancedPanel) els.patrolAdvancedPanel.hidden = !open;
  if (els.btnPatrolAdvanced) {
    els.btnPatrolAdvanced.setAttribute("aria-expanded", String(open));
    els.btnPatrolAdvanced.classList.toggle("is-active", open);
  }
}

function setPatrolAdvanced(open) {
  state.patrolAdvancedOpen = Boolean(open);
  syncPatrolAdvancedUi();
}

els.patrolTabs?.forEach((btn) => {
  btn.addEventListener("click", () => setPatrolTab(btn.dataset.patrolTab, { focus: true }));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setPatrolTab(state.patrolTab === "regular" ? "quick" : "regular", { focus: true });
  });
});
els.btnPatrolAdvanced?.addEventListener("click", () => setPatrolAdvanced(!state.patrolAdvancedOpen));

function syncQuickSuggestionChips() {
  const q = (els.scrapeQuery?.value || "").trim();
  document.querySelectorAll(".mini-chip[data-quick-suggest]").forEach((btn) => {
    const on = q === btn.dataset.quickSuggest;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

document.querySelectorAll(".mini-chip[data-quick-suggest]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (els.scrapeQuery) {
      els.scrapeQuery.value = btn.dataset.quickSuggest || "";
      els.scrapeQuery.focus?.({ preventScroll: true });
    }
    syncQuickSuggestionChips();
    updateQuickPlanHint();
  });
});
els.scrapeQuery?.addEventListener("input", () => {
  syncQuickSuggestionChips();
  updateQuickPlanHint();
});

// Patrol & Quick Scrape & Re-score
els.btnPatrol.addEventListener("click", async () => {
  const keywords = [...state.selectedWatchlist];
  if (keywords.length === 0) return showToast(t("patrol.noWordsToast", "请至少勾选 1 个巡检岗位词"), { type: "warn" });
  const consent = await confirmAutoGreetOnce(els.patrolAutoGreet);
  if (!consent.proceed) return;
  const modeVal = els.scrapeMode.value || "";
  const scanMode = "single";
  const profileId = modeVal.startsWith("single:") ? modeVal.slice("single:".length) : getPrimaryProfileId();
  const platforms = [...state.patrolPlatforms];

  setWorkerBusy(true, t("patrol.busy", `正在低速巡检 ${keywords.length} 类岗位...`, { n: keywords.length }));
  try {
    const res = await runRequestWithAutoGreet(() => api("/api/jobs/patrol", {
      method: "POST",
      body: JSON.stringify({
        keywords,
        platforms,
        city: els.scrapeCity.value,
        minHrActive: els.scrapeHrActive.value,
        maxPerKeyword: Number(els.scrapeMax.value) || 10,
        scanMode,
        profileId,
        ...(consent.autoGreet ? { autoGreet: true } : {}),
      }),
    }), consent.autoGreet);
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
    } else {
      els.liveLogLatest.textContent = res.summary || t("patrol.doneLog", `巡检完成，新增/更新 ${res.savedCount} 条岗位`, { n: res.savedCount });
    }
    await refreshState();
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    setWorkerBusy(false);
  }
});

els.btnWatchlistAll?.addEventListener("click", () => {
  state.selectedWatchlist = new Set(state.watchlist);
  renderWatchlistChips();
});

els.btnWatchlistClear?.addEventListener("click", () => {
  state.selectedWatchlist.clear();
  renderWatchlistChips();
});

els.btnClosePatrolDrawer?.addEventListener("click", () => {
  closePatrolDrawer();
  els.btnTogglePatrolCfg?.focus?.({ preventScroll: true });
});

els.btnPatrolRunDrawer?.addEventListener("click", () => {
  if (state.selectedWatchlist.size === 0) return showToast(t("patrol.noWordsToast", "请至少勾选 1 个巡检岗位词"), { type: "warn" });
  // Trigger the run before collapsing so the visible one-time consent checkbox is read first.
  els.btnPatrol?.click();
  closePatrolDrawer();
});

els.btnScrape?.addEventListener("click", async () => {
  const query = els.scrapeQuery?.value.trim() || state.watchlist[0] || "";
  if (!query) {
    showToast(t("patrol.noQueryToast", "请先输入想搜索的岗位关键词（或在巡检词里添加岗位词）"), { type: "warn" });
    els.scrapeQuery?.focus();
    return;
  }
  const consent = await confirmAutoGreetOnce(els.scrapeAutoGreet);
  if (!consent.proceed) return;
  if (els.scrapeQuery && els.scrapeQuery.value.trim() !== query) els.scrapeQuery.value = query;
  syncQuickSuggestionChips();
  closePatrolDrawer();
  const modeVal = els.scrapeMode.value || "";
  const profileId = modeVal.startsWith("single:")
    ? modeVal.slice("single:".length)
    : getPrimaryProfileId();
  setWorkerBusy(true, t("patrol.scraping", `正在采集「${query}」...`, { query }));
  try {
    const res = await runRequestWithAutoGreet(() => api("/api/jobs/scrape", {
      method: "POST",
      body: JSON.stringify({
        query,
        city: els.scrapeCity.value,
        minHrActive: els.scrapeHrActive.value,
        maxJobs: Number(els.scrapeMax.value) || 10,
        profileId,
        ...(consent.autoGreet ? { autoGreet: true } : {}),
      }),
    }), consent.autoGreet);
    if (res.status === "VERIFICATION_REQUIRED") showVerifyBanner(res);
    await refreshState();
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    setWorkerBusy(false);
  }
});

els.scrapeQuery?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.btnScrape?.click();
  }
});

async function reEvaluateAll() {
  setWorkerBusy(true, t("patrol.rescoreBusy", "正在按最新简历重算全部岗位匹配分..."));
  try {
    const res = await api("/api/jobs/re-evaluate-all", { method: "POST" });
    await refreshState();
    els.liveLogLatest.textContent = t("patrol.rescoreDone", `已按最新简历重算全部 ${res.count} 条岗位（精选保留 ${res.passCount} 条）`, { n: res.count, m: res.passCount });
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    setWorkerBusy(false);
  }
}

els.btnRecalcAll.addEventListener("click", reEvaluateAll);

els.btnPurgeFiltered.addEventListener("click", async () => {
  const cnt = Number(els.cntFiltered.textContent || 0);
  if (!(await appConfirm(t("action.purgeConfirm", `确定清空这 ${cnt} 条已过滤的杂岗吗？`, { n: cnt }), { title: t("action.purgeTitle", "清空已过滤杂岗"), okText: t("action.purgeOk", "确认清空"), danger: true }))) return;
  await api("/api/jobs/purge-filtered", { method: "POST" });
  await refreshState();
});

els.btnCalcCommute.addEventListener("click", async () => {
  setWorkerBusy(true, t("action.calcCommuteBusy", "正在通过高德官方 API 批量测算通勤..."));
  try {
    const res = await api("/api/jobs/enrich-commute", { method: "POST", body: JSON.stringify({}) });
    await refreshState();
    els.liveLogLatest.textContent = t("action.calcCommuteDone", `同城测算 ${res.updated} 个，跳过 ${res.skipped || 0} 个`, { n: res.updated, skipped: res.skipped || 0 });
  } catch (err) {
    const msg = String(err?.message || t("action.calcCommuteFail", "通勤测算失败"));
    if (msg.includes("高德")) {
      if (await appConfirm(t("action.calcCommuteAmapConfirm", `${msg}\n\n是否立即前往「偏好设置」填写高德 Web 服务 Key？`, { msg }), { title: t("action.calcCommuteAmapTitle", "需要高德通勤 Key"), okText: t("action.calcCommuteAmapOk", "前往设置"), type: "info" })) {
        switchView("settings");
      }
    } else {
      appAlert(msg, { title: t("action.calcCommuteFailTitle", "批量测算通勤失败"), type: "error" });
    }
  } finally {
    setWorkerBusy(false);
  }
});

els.blacklistForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = els.blacklistInput.value.trim();
  if (!text) return;
  await api("/api/blacklist", { method: "POST", body: JSON.stringify({ text }) });
  els.blacklistInput.value = "";
  await refreshState();
});

els.settingsForm.addEventListener("click", (e) => {
  const link = e.target.closest("[data-open-https]");
  if (!link) return;
  e.preventDefault();
  openExternalHttpsUrl(link.dataset.openHttps);
});

els.settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(els.settingsForm);
  const rawObj = Object.fromEntries(fd.entries());
  const kwList = String(rawObj.watchlist_text || "")
    .split(/[\r\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  delete rawObj.watchlist_text;
  rawObj.watchlist_keywords = JSON.stringify([...new Set(kwList)]);

  const cityList = String(rawObj.expected_cities_text || "")
    .split(/[\r\n,，、\s]+/)
    .map((s) => s.replace(/市$/, "").trim())
    .filter(Boolean);
  delete rawObj.expected_cities_text;
  rawObj.expected_cities = JSON.stringify([...new Set(cityList)]);

  const tagLines = String(rawObj.custom_smart_tags_text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  delete rawObj.custom_smart_tags_text;
  const parsedTags = [];
  tagLines.forEach((line, idx) => {
    const pos = line.search(/[:：]/);
    if (pos <= 0) return;
    const label = line.slice(0, pos).trim();
    const keywords = line.slice(pos + 1).split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
    if (label && keywords.length > 0) {
      parsedTags.push({ id: `tag_${idx + 1}`, label, keywords });
    }
  });
  rawObj.custom_smart_tags = JSON.stringify(parsedTags);

  const quickList = [1, 2, 3]
    .map((i) => String(rawObj[`user_quick_greeting_${i}`] || "").trim())
    .filter(Boolean);
  for (let i = 1; i <= 3; i++) delete rawObj[`user_quick_greeting_${i}`];
  rawObj.user_quick_greetings = JSON.stringify(quickList);

  rawObj.filter_exclude_non_qa = rawObj.job_profile_preset === "qa_ai" && rawObj.filter_exclude_off_domain !== "false" ? "true" : "false";
  if (Number(rawObj.delay_min_ms) < 3000) rawObj.delay_min_ms = "3000";
  await api("/api/settings", { method: "POST", body: JSON.stringify(rawObj) });
  ["llm_base_url", "llm_model", "llm_api_key", "followup_reply_prompt", "amap_api_key"].forEach((name) => {
    if (els.settingsForm?.[name]) els.settingsForm[name].dataset.dirty = "0";
  });
  await refreshState();
  els.liveLogLatest.textContent = t("settings.saved", "设置已保存生效");
});

["llm_base_url", "llm_model", "llm_api_key", "followup_reply_prompt", "amap_api_key"].forEach((name) => {
  els.settingsForm?.[name]?.addEventListener("input", (e) => {
    e.target.dataset.dirty = "1";
  });
});

async function saveAiConfigOnly() {
  const form = els.settingsForm;
  if (!form) return;
  const payload = {
    llm_base_url: String(form.llm_base_url?.value || "").trim(),
    llm_model: String(form.llm_model?.value || "").trim(),
    llm_api_key: String(form.llm_api_key?.value || "").trim(),
    followup_reply_prompt: String(form.followup_reply_prompt?.value || ""),
  };
  await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
  ["llm_base_url", "llm_model", "llm_api_key", "followup_reply_prompt"].forEach((name) => {
    if (form[name]) form[name].dataset.dirty = "0";
  });
  await refreshState();
  els.liveLogLatest.textContent = t("settings.savedAi", "AI 模型配置与提示词已保存启用");
}

document.getElementById("btn-save-ai")?.addEventListener("click", async () => {
  const btn = document.getElementById("btn-save-ai");
  if (!btn) return;
  btn.disabled = true;
  try {
    await saveAiConfigOnly();
    showToast(t("settings.savedAiToast", "AI 模型与提示词已保存，现在打开「连续沟通」将默认使用大模型生成回复。"), { type: "success", duration: 4200 });
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btn-fetch-models")?.addEventListener("click", async () => {
  const form = els.settingsForm;
  const btn = document.getElementById("btn-fetch-models");
  const list = document.getElementById("llm-models-datalist");
  const hint = document.getElementById("llm-models-hint");
  if (!form || !btn || !list) return;
  btn.disabled = true;
  btn.textContent = t("settings.fetchModelsBusy", "拉取中...");
  try {
    const res = await api("/api/settings/fetch-models", {
      method: "POST",
      body: JSON.stringify({
        llm_base_url: String(form.llm_base_url?.value || "").trim(),
        llm_api_key: String(form.llm_api_key?.value || "").trim(),
      }),
    });
    const models = (Array.isArray(res?.models) ? res.models : [])
      .map((m) => String(typeof m === "string" ? m : m?.id || "").trim())
      .filter(Boolean);
    list.innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join("");
    if (hint) hint.textContent = models.length ? t("settings.modelsHintOk", `已拉取 ${models.length} 个模型，可下拉选择或自由手填`, { n: models.length }) : t("settings.modelsHintEmpty", "未拉取到模型，可自由手填");
    els.liveLogLatest.textContent = models.length ? t("settings.fetchedModelsLog", `已拉取 ${models.length} 个模型`, { n: models.length }) : t("settings.fetchedNone", "未拉取到模型");
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    btn.disabled = false;
    btn.textContent = t("settings.fetchModelsBtn", "拉取模型");
  }
});

document.getElementById("btn-reset-prompt")?.addEventListener("click", () => {
  const defPrompt = state.data?.defaultFollowupPrompt || "";
  if (els.settingsForm?.followup_reply_prompt && defPrompt) {
    els.settingsForm.followup_reply_prompt.value = defPrompt;
    els.settingsForm.followup_reply_prompt.dataset.dirty = "1";
  }
});

document.getElementById("btn-test-llm")?.addEventListener("click", async () => {
  const form = els.settingsForm;
  const btn = document.getElementById("btn-test-llm");
  if (!form || !btn) return;
  btn.disabled = true;
  btn.textContent = t("settings.testLlmBusy", "测试中...");
  try {
    const res = await api("/api/settings/test-llm", {
      method: "POST",
      body: JSON.stringify({
        llm_base_url: String(form.llm_base_url?.value || "").trim(),
        llm_model: String(form.llm_model?.value || "").trim(),
        llm_api_key: String(form.llm_api_key?.value || "").trim(),
      }),
    });
    await saveAiConfigOnly();
    showToast(`${res.message || t("settings.testLlmOk", "模型连接成功")} ${t("settings.testLlmSavedSuffix", "已自动保存并设为默认回复引擎。")}`, { type: "success", duration: 4200 });
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    btn.disabled = false;
    btn.textContent = t("settings.testLlmBtn", "测试并保存启用");
  }
});

async function cancelActiveTask() {
  const stopTopBtn = document.getElementById("btn-stop-patrol");
  const stopSideBtn = document.getElementById("btn-cancel-task");
  if (stopTopBtn) stopTopBtn.disabled = true;
  if (stopSideBtn) stopSideBtn.disabled = true;
  try {
    const res = await api("/api/tasks/cancel", { method: "POST", body: "{}" });
    setWorkerBusy(false);
    await refreshState();
    const label = res.aborted?.abortedLabel;
    els.liveLogLatest.textContent = label ? t("action.cancelBusy", `已停止「${label}」并释放浏览器，现在可直接打招呼或拉取对话`, { label }) : t("action.cancelDone", "已释放任务锁");
  } catch (err) {
    appAlert(err.message, { type: "error" });
  } finally {
    if (stopTopBtn) stopTopBtn.disabled = false;
    if (stopSideBtn) stopSideBtn.disabled = false;
  }
}

document.getElementById("btn-stop-patrol")?.addEventListener("click", cancelActiveTask);
document.getElementById("btn-cancel-task")?.addEventListener("click", cancelActiveTask);

els.verifyDoneBtn.addEventListener("click", async () => {
  if (state.pendingVerifySpaceId) {
    await api(`/api/ego/spaces/${state.pendingVerifySpaceId}/finish`, { method: "POST" }).catch(() => {});
  }
  state.pendingVerifySpaceId = null;
  els.verifyBanner.hidden = true;
});

els.verifyDismissBtn.addEventListener("click", () => { els.verifyBanner.hidden = true; });

function handleServerEvent(kind, p) {
  if (kind === "log" && p?.message) {
    const rawMsg = String(p.message);
    if (/^\s*RESULT_JSON:/i.test(rawMsg)) return;
    if (/^\[\d+ "[^"]+" closed\]$/.test(rawMsg)) return;
    els.liveLogLatest.textContent = rawMsg.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\s]+/u, "");
  } else if (kind === "patrol-progress" && p) {
    if (p.done) {
      refreshState();
      return;
    }
    setWorkerBusy(true, t("patrol.progressBusy", `巡检 [${p.step}/${p.total}] ${p.profileId} · ${p.keyword}`, { step: p.step, total: p.total, profileId: p.profileId, keyword: p.keyword }));
    els.liveLogLatest.textContent = t("patrol.progressLog", `巡检 [${p.step}/${p.total}] ${p.profileId} · ${p.keyword}（已累计 ${p.savedCount ?? 0} 条）`, { step: p.step, total: p.total, profileId: p.profileId, keyword: p.keyword, n: p.savedCount ?? 0 });
  } else if (kind === "verification" && p) {
    showVerifyBanner(p);
  } else if (kind === "update-progress" && p) {
    els.updateProgress.value = p.percent || 0;
    const dlMb = p.downloaded ? (p.downloaded / 1048576).toFixed(1) : "";
    const totalMb = p.total ? (p.total / 1048576).toFixed(1) : "";
    els.updateProgressLabel.textContent = totalMb
      ? t("update.progressPct", `已下载 ${p.percent || 0}%（${dlMb} / ${totalMb} MB）`, { p: p.percent || 0, dl: dlMb, total: totalMb })
      : t("update.progressPctOnly", `已下载 ${p.percent || 0}%`, { p: p.percent || 0 });
  }
}

if (window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen("offerrouter-event", (event) => {
    const msg = event?.payload;
    if (msg?.kind) handleServerEvent(msg.kind, msg.payload);
  });
} else if (typeof EventSource !== "undefined") {
  const evt = new EventSource("/api/events");
  evt.addEventListener("log", (e) => handleServerEvent("log", JSON.parse(e.data)));
  evt.addEventListener("patrol-progress", (e) => handleServerEvent("patrol-progress", JSON.parse(e.data)));
  evt.addEventListener("verification", (e) => handleServerEvent("verification", JSON.parse(e.data)));
  evt.addEventListener("update-progress", (e) => handleServerEvent("update-progress", JSON.parse(e.data)));
}

document.addEventListener("click", async (e) => {
  const exportBtn = e.target.closest("[data-export-json]");
  if (!exportBtn) return;
  e.preventDefault();
  try {
    const data = await api("/api/export");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `offerrouter-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    els.liveLogLatest.textContent = t("action.exportDone", "已导出本地备份 JSON");
  } catch (err) {
    appAlert(t("action.exportFail", `导出失败：${err.message}`, { msg: err.message }), { title: t("action.exportFailTitle", "导出失败"), type: "error" });
  }
});

// Preflight Environment Check & 3-Step Onboarding Wizard
function detectNormalizedOs(platform) {
  const p = String(platform || "").toLowerCase();
  if (p === "darwin" || p === "macos") return "macos";
  if (p === "linux") return "linux";
  return "windows";
}

async function openExternalHttpsUrl(url) {
  const safe = String(url || "").trim();
  if (!safe.startsWith("https://")) return;
  try {
    await api("/api/system/open-url", {
      method: "POST",
      body: JSON.stringify({ url: safe }),
    });
    return;
  } catch {
    window.open(safe, "_blank", "noopener,noreferrer");
  }
}

function buildEgoSetupGuideHtml(info, uid, activeOs) {
  const guide = info.ego?.setup_guide || {};
  const officialUrl = guide.official_url || "https://lite.ego.app/";
  const upgradeCmd = guide.upgrade_cmd || "ego-browser upgrade";
  const currentPath = state.data?.settings?.ego_browser_path || (info.ego?.installed ? info.ego.bin : "");
  const pathPlaceholder = activeOs === "windows"
    ? t("ego.guide.pathPlaceholder.win", "如：C:\\Users\\你\\.local\\share\\ego\\active_version_dir\\ego-browser.exe")
    : activeOs === "macos"
      ? t("ego.guide.pathPlaceholder.mac", "如：~/.local/bin/ego-browser 或 /Applications/ego lite.app/Contents/MacOS/ego-browser")
      : t("ego.guide.pathPlaceholder.linux", "如：~/.local/bin/ego-browser 或 /usr/local/bin/ego-browser");
  const shouldOpenDetails = Boolean(info.ego?.installed || state.data?.settings?.ego_browser_path);
  const installedTip = info.ego?.installed
    ? `<div class="ego-warn-banner">${t("ego.guide.installedTip", `已检测到二进制 <code>${esc(info.ego.bin || "")}</code>，但暂未连上服务：请先打开 <strong>Ego Lite</strong> 客户端完成首次引导再点「重新检测」（旧版本可运行 <code>${esc(upgradeCmd)}</code>）。`, { bin: esc(info.ego.bin || ""), cmd: esc(upgradeCmd) })}</div>`
    : "";

  const tabs = [
    { key: "windows", label: "Windows" },
    { key: "macos", label: "macOS" },
    { key: "linux", label: t("ego.guide.tab.linux", "Linux / 其他环境") },
  ];

  const tabButtons = tabs.map((t) => {
    const sel = t.key === activeOs;
    return `<button type="button" role="tab" class="ego-os-tab" id="${uid}-tab-${t.key}" data-os-tab="${t.key}" aria-selected="${sel ? "true" : "false"}" tabindex="${sel ? "0" : "-1"}">${t.label}</button>`;
  }).join("");

  const winPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="windows" aria-labelledby="${uid}-tab-windows" ${activeOs === "windows" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ol class="ego-steps-list">
          <li>${t("ego.guide.win.step1", "点击上方按钮打开 <strong>lite.ego.app</strong>，下载并运行 Windows 安装程序（若触发 Defender 提示，点「更多信息 → 仍要运行」）。")}</li>
          <li>${t("ego.guide.win.step2", "打开 <strong>Ego Lite</strong> 并完成首次引导（会自动注册 <code>ego-browser</code>），在里面登录 Boss 等招聘平台。")}</li>
          <li>${t("ego.guide.win.step3", "回到此处点击「<strong>我装好了，重新检测</strong>」即可自动发现账号配置。")}</li>
        </ol>
      </div>
    </div>`;

  const macPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="macos" aria-labelledby="${uid}-tab-macos" ${activeOs === "macos" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ol class="ego-steps-list">
          <li>${t("ego.guide.mac.step1", "前往 <strong>lite.ego.app</strong> 下载对应芯片（Apple Silicon / Intel）的 DMG，将 <code>ego lite.app</code> 拖入「应用程序」。")}</li>
          <li>${t("ego.guide.mac.step2", "打开 <strong>Ego Lite</strong> 完成首次引导（自动注册 <code>~/.local/bin/ego-browser</code>）；若提示未验证开发者，在「系统设置 → 隐私与安全性」点「仍要打开」。")}</li>
          <li>${t("ego.guide.mac.step3", "登录招聘平台后，回到此处点击「<strong>我装好了，重新检测</strong>」。")}</li>
        </ol>
      </div>
    </div>`;

  const linuxPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="linux" aria-labelledby="${uid}-tab-linux" ${activeOs === "linux" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ul class="ego-steps-list ego-steps-bullets">
          <li>${t("ego.guide.linux.step1", "<strong>官方支持说明</strong>：Ego Lite 目前官方安装包主推 Windows / macOS，Linux 暂未提供标准安装器（可前往 <strong>lite.ego.app</strong> 关注后续构建）。")}</li>
          <li>${t("ego.guide.linux.step2", "<strong>无 Ego 也能直接用</strong>：点下方「下一步」即可零门槛使用<strong>离线导入 JD、赛道匹配、企业背调、简历编辑、AI 助聊、本地 Chrome 打开 JD 与 <code>--cli</code> 无头模式</strong>。")}</li>
          <li>${t("ego.guide.linux.step3", "<strong>自定义二进制</strong>：若本机已有自建或容器版 <code>ego-browser</code>，展开下方填入路径或设置环境变量 <code>EGO_BROWSER_BIN</code> 即可接通。")}</li>
        </ul>
      </div>
    </div>`;

  return `
    <div class="ego-setup-box">
      <div class="ego-setup-actions">
        <button type="button" class="btn btn-primary btn-xs" data-open-https="${esc(officialUrl)}">${t("ego.guide.official", "↗ 打开 Ego Lite 官网 (lite.ego.app)")}</button>
        <button type="button" class="btn btn-secondary btn-xs" data-ego-recheck="1">${t("ego.guide.recheck", "我装好了，重新检测")}</button>
        <span class="ego-offline-pill">${t("ego.guide.offlinePill", "不安装也可离线体验筛选与 AI 助聊")}</span>
      </div>
      ${installedTip}
      <div class="ego-os-tablist" role="tablist" aria-label="${esc(t("ego.guide.tablistAria", "按操作系统查看 Ego Lite 配置指引"))}">
        ${tabButtons}
      </div>
      <div class="ego-os-panels">
        ${winPanel}
        ${macPanel}
        ${linuxPanel}
      </div>
      <details class="ego-custom-details" ${shouldOpenDetails ? "open" : ""}>
        <summary>${t("ego.guide.customSummary", "已有 ego-browser 但未自动识别？手动指定路径或环境变量")}</summary>
        <div class="ego-custom-path-row">
          <input type="text" class="input-compact" data-ego-path-input value="${esc(currentPath)}" placeholder="${esc(pathPlaceholder)}" aria-label="${esc(t("ego.guide.pathAria", "自定义 ego-browser 可执行文件路径"))}">
          <button type="button" class="btn btn-secondary btn-xs" data-ego-save-path="1">${t("ego.guide.savePath", "保存并重新检测")}</button>
        </div>
        <div class="muted" style="font-size:11.5px;margin-top:4px;">${t("ego.guide.customNote", "留空保存可恢复自动探测；也支持启动前设置环境变量 <code>EGO_BROWSER_BIN</code>。")}</div>
      </details>
    </div>
  `;
}

function bindPreflightGuideHandlers(targetEl, { isOnboarding = false } = {}) {
  if (!targetEl) return;

  targetEl.querySelectorAll("[data-open-https]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openExternalHttpsUrl(btn.dataset.openHttps);
    });
  });

  targetEl.querySelectorAll("[data-ego-recheck]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await runPreflightCheck({ probeProfiles: true, targetEl });
      if (isOnboarding) populateOnboardingControls();
    });
  });

  const saveBtn = targetEl.querySelector("[data-ego-save-path]");
  const pathInput = targetEl.querySelector("[data-ego-path-input]");
  if (saveBtn && pathInput) {
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        const val = pathInput.value.trim();
        const res = await api("/api/settings", {
          method: "POST",
          body: JSON.stringify({ ego_browser_path: val }),
        });
        if (res?.state) state.data = res.state;
        const settingsInput = els.settingsForm?.ego_browser_path;
        if (settingsInput) settingsInput.value = val;
        await runPreflightCheck({ probeProfiles: true, targetEl });
        if (isOnboarding) populateOnboardingControls();
      } catch (err) {
        appAlert(t("action.pathSaveFail", `保存路径失败：${err.message}`, { msg: err.message }), { title: t("action.pathSaveFailTitle", "保存路径失败"), type: "error" });
        saveBtn.disabled = false;
      }
    });
  }

  const tablist = targetEl.querySelector('[role="tablist"]');
  if (tablist) {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const panels = [...targetEl.querySelectorAll('[role="tabpanel"]')];

    const activateTab = (key, { focus = false } = {}) => {
      tabs.forEach((tab) => {
        const selected = tab.dataset.osTab === key;
        tab.setAttribute("aria-selected", selected ? "true" : "false");
        tab.tabIndex = selected ? 0 : -1;
        if (selected && focus) tab.focus();
        if (selected) {
          tab.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      });
      panels.forEach((panel) => {
        const selected = panel.dataset.osPanel === key;
        if (selected) {
          panel.removeAttribute("hidden");
          panel.tabIndex = 0;
        } else {
          panel.setAttribute("hidden", "until-found");
          panel.removeAttribute("tabindex");
        }
      });
    };

    tabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => activateTab(tab.dataset.osTab));
      tab.addEventListener("keydown", (e) => {
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          activateTab(tabs[nextIdx].dataset.osTab, { focus: true });
        }
      });
    });

    panels.forEach((panel) => {
      panel.addEventListener("beforematch", () => {
        activateTab(panel.dataset.osPanel);
      });
    });
  }
}

// The backends attach a zh `message` to the Ego probe result; EN mode derives
// its own guidance from the structured status (ok/installed/profiles) instead.
function egoStatusMessage(info) {
  const ego = info?.ego || {};
  const zh = String(ego.message || "");
  if (getUiLocale() !== "en") return zh;
  if (ego.ok === false && ego.error) {
    return t("ego.msg.probeError", `Detected ego-browser, but reading account profiles failed: ${ego.error}`, { msg: ego.error });
  }
  const n = Array.isArray(ego.profiles) ? ego.profiles.length : 0;
  if (ego.ok && n > 0) return t("ego.msg.ready", `Ego engine is ready — {n} browser profile(s) detected`, { n });
  if (ego.ok && ego.installed) return t("ego.msg.detected", `Detected ego-browser (${ego.bin || ""})`, { bin: ego.bin || "" });
  if (ego.installed) return t("ego.msg.installedNoService", "Detected the ego-browser binary, but the service is not connected yet — offline filtering and AI chat still work");
  return t("ego.msg.notInstalled", "No ego-browser executable detected on this machine (offline filtering and AI chat still work)");
}

// Backend Ego hints/errors are zh; EN mode maps the known patterns to
// localized guidance while any other error passes through unchanged.
function localizeEgoError(msg) {
  const s = String(msg || "");
  if (getUiLocale() !== "en") return s;
  if (/未检测到 ego-browser.*DMG/.test(s)) return t("ego.hint.mac", s);
  if (/未检测到 ego-browser/.test(s)) return t("ego.hint.win", s);
  if (/Linux 暂无官方/.test(s)) return t("ego.hint.linux", s);
  return s;
}

function renderPreflightCards(info, targetEl) {
  if (!targetEl) return;
  const normOs = detectNormalizedOs(info.os?.platform);
  const osLabel = normOs === "macos" ? "macOS" : normOs === "linux" ? "Linux" : "Windows";
  const engineLabel = info.runtime?.engine === "rust-native"
    ? "Rust Native"
    : (info.node?.version ? `Node.js ${info.node.version}` : "Local Engine");
  const egoOk = Boolean(info.ego?.ok);
  const egoInstalled = Boolean(info.ego?.installed);
  const egoStatusCls = egoOk ? "status-ok" : "status-warn";
  const egoTagCls = egoOk ? "zone-GREEN" : "zone-YELLOW";
  const egoTagLabel = egoOk
    ? t("preflight.egoTag.ready", "已就绪")
    : (egoInstalled ? t("preflight.egoTag.wakeup", "待唤醒") : (normOs === "linux" ? t("preflight.egoTag.linux", "离线可用") : t("preflight.egoTag.missing", "可选 / 未安装")));
  const profileList = (info.ego?.profiles || []).map((p) => `${p.name || p.id} (${p.id})`);
  const listJoiner = getUiLocale() === "en" ? ", " : "、";
  const profilesTxt = profileList.length
    ? t("preflight.ego.profiles", `已识别账号配置：${profileList.join("、")}`, { list: profileList.join(listJoiner) })
    : (egoOk ? t("preflight.ego.readyNote", "Ego 已就绪（首次使用时会在 Ego 内保留登录态）") : "");
  const uid = (targetEl.id || "pf").replace(/[^a-zA-Z0-9_-]/g, "");
  const setupGuideHtml = egoOk ? "" : buildEgoSetupGuideHtml(info, uid, normOs);

  targetEl.innerHTML = `
    <div class="preflight-item status-ok">
      <div class="preflight-main">
        <strong>${t("preflight.card1", "1. 系统与本地服务内核")}</strong>
        <span class="muted">${t("preflight.card1Meta", `当前系统：${esc(osLabel)} (${esc(info.os?.arch || "")}) · 内核：${esc(engineLabel)} · 本机 Chrome ${info.chrome_detected ? "已检测到" : "未检测到（可选）"}`, { os: esc(osLabel), arch: esc(info.os?.arch || ""), engine: esc(engineLabel), chrome: info.chrome_detected ? t("preflight.chrome.found", "已检测到") : t("preflight.chrome.missing", "未检测到（可选）") })}</span>
      </div>
      <span class="zone-tag zone-GREEN">${t("preflight.statusOk", "正常")}</span>
    </div>
    <div class="preflight-item preflight-item-col ${egoStatusCls}">
      <div class="preflight-head-row">
        <div class="preflight-main">
          <strong>${t("preflight.card2", "2. Ego Lite 浏览器引擎（自动抓岗 & 沟通）")}</strong>
          <span class="muted">${esc(egoStatusMessage(info))}</span>
          ${profilesTxt ? `<span class="muted" style="font-size:11.5px;">${esc(profilesTxt)}</span>` : ""}
        </div>
        <span class="zone-tag ${egoTagCls}">${egoTagLabel}</span>
      </div>
      ${setupGuideHtml}
    </div>
    <div class="preflight-item ${info.llm?.configured ? "status-ok" : "status-warn"}">
      <div class="preflight-main">
        <strong>${t("preflight.card3", "3. 大模型 AI 助聊（可选增强）")}</strong>
        <span class="muted">${info.llm?.configured ? t("preflight.llm.configured", `已配置模型：${esc(info.llm.model)}`, { model: esc(info.llm.model) }) : t("preflight.llm.unconfigured", "未配置 Key：可先使用免费本地规则匹配与回复模板，随时在设置中填入")}</span>
      </div>
      <span class="zone-tag ${info.llm?.configured ? "zone-GREEN" : "zone-YELLOW"}">${info.llm?.configured ? t("preflight.llm.tagOn", "已启用") : t("preflight.llm.tagOptional", "可选")}</span>
    </div>
  `;

  const isOnboarding = targetEl.id === "ob-preflight-summary";
  bindPreflightGuideHandlers(targetEl, { isOnboarding });

  if (isOnboarding) {
    obState.egoReady = egoOk;
    const probeRow = document.getElementById("ob-probe-row");
    if (probeRow) probeRow.hidden = !egoOk;
    updateOnboardingNavLabels();
  }
}

async function runPreflightCheck({ probeProfiles = false, targetEl = els.preflightCards } = {}) {
  if (targetEl) targetEl.innerHTML = `<div class="log-item muted">${t("preflight.checkingDetailed", "正在检测本机环境与 Ego 配置...")}</div>`;
  try {
    const info = await api(`/api/preflight${probeProfiles ? "?probeProfiles=1" : ""}`);
    if (info.ego?.profiles?.length) {
      state.egoProfiles = info.ego.profiles;
      renderProfileSelectors();
    }
    renderPreflightCards(info, targetEl);
    return info;
  } catch (err) {
    if (targetEl) targetEl.innerHTML = `<div class="conflict-alert">${t("preflight.error", `环境检测出错：${esc(err.message)}`, { msg: esc(err.message) })}</div>`;
    return null;
  }
}

async function openPreflightModal(probeProfiles = true) {
  if (!els.preflightModal) return;
  if (!els.preflightModal.open) els.preflightModal.showModal();
  await runPreflightCheck({ probeProfiles, targetEl: els.preflightCards });
}

els.workerPill?.addEventListener("click", () => openPreflightModal(true));
els.workerPill?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    openPreflightModal(true);
  }
});
els.btnRerunPreflight?.addEventListener("click", () => runPreflightCheck({ probeProfiles: true, targetEl: els.preflightCards }));
els.btnPreflightToOnboarding?.addEventListener("click", () => {
  els.preflightModal?.close();
  openOnboardingModal(2);
});

const obState = { step: 1, presetKey: "general", egoReady: false };

function updateOnboardingNavLabels() {
  const btnNext = document.getElementById("btn-ob-next");
  if (!btnNext) return;
  if (obState.step === 1) {
    btnNext.textContent = obState.egoReady ? t("onboarding.nextTrack", "下一步：选择职业赛道 →") : t("onboarding.nextOffline", "暂不装 Ego，先用离线模式下一步 →");
  } else if (obState.step === 2) {
    btnNext.textContent = t("onboarding.nextAccount", "下一步：账号与 AI 配置 →");
  }
}

function setOnboardingStep(step) {
  obState.step = Math.max(1, Math.min(3, step));
  [1, 2, 3].forEach((n) => {
    const panel = document.getElementById(`ob-panel-${n}`);
    if (panel) panel.hidden = n !== obState.step;
    const ind = document.querySelector(`[data-ob-step-ind="${n}"]`);
    if (ind) {
      ind.classList.toggle("active", n === obState.step);
      ind.classList.toggle("done", n < obState.step);
    }
  });
  const btnPrev = document.getElementById("btn-ob-prev");
  const btnNext = document.getElementById("btn-ob-next");
  const btnFinish = document.getElementById("btn-ob-finish");
  if (btnPrev) btnPrev.hidden = obState.step === 1;
  if (btnNext) btnNext.hidden = obState.step === 3;
  if (btnFinish) btnFinish.hidden = obState.step !== 3;
  updateOnboardingNavLabels();
}

function selectOnboardingPreset(key) {
  const presets = state.data?.profile_presets || [];
  const p = presets.find((x) => x.key === key) || presets[0];
  if (!p) return;
  obState.presetKey = p.key;
  document.querySelectorAll(".ob-preset-card[data-ob-preset]").forEach((card) => {
    card.classList.toggle("active", card.dataset.obPreset === p.key);
  });
  const wl = document.getElementById("ob-watchlist");
  if (wl) wl.value = (p.defaultWatchlist || []).join("、");
}

function populateOnboardingControls() {
  const settings = state.data?.settings || {};
  const presets = state.data?.profile_presets || [];
  const riskModes = state.data?.risk_modes || [];
  const expModes = state.data?.exp_modes || [];
  const llmPresets = state.data?.llm_presets || [];

  obState.presetKey = settings.job_profile_preset || "general";
  const grid = document.getElementById("ob-preset-grid");
  if (grid && presets.length) {
    grid.innerHTML = presets.map((p) => `
      <button type="button" class="ob-preset-card ${p.key === obState.presetKey ? "active" : ""}" data-ob-preset="${esc(p.key)}">
        <span class="ob-preset-title">${esc(presetLabel(p))}</span>
        <span class="ob-preset-desc">${esc(presetDesc(p))}</span>
      </button>
    `).join("");
    grid.querySelectorAll("[data-ob-preset]").forEach((btn) => {
      btn.addEventListener("click", () => selectOnboardingPreset(btn.dataset.obPreset));
    });
  }

  const wl = document.getElementById("ob-watchlist");
  if (wl) {
    if (state.watchlist.length) wl.value = state.watchlist.join("、");
    else selectOnboardingPreset(obState.presetKey);
  }
  const citiesEl = document.getElementById("ob-cities");
  if (citiesEl) {
    try {
      const arr = JSON.parse(settings.expected_cities || "[]");
      citiesEl.value = Array.isArray(arr) ? arr.join("、") : "";
    } catch { citiesEl.value = ""; }
  }
  const expSel = document.getElementById("ob-exp-mode");
  if (expSel && expModes.length) {
    expSel.innerHTML = expModes.map((m) => `<option value="${esc(m.key)}">${esc(expLabel(m))}</option>`).join("");
    expSel.value = settings.filter_exp_mode || "all";
  }
  const riskSel = document.getElementById("ob-risk-mode");
  if (riskSel && riskModes.length) {
    riskSel.innerHTML = riskModes.map((m) => `<option value="${esc(m.key)}">${esc(riskLabel(m))}${m.desc ? ` — ${esc(riskDesc(m))}` : ""}</option>`).join("");
    const modeKeys = riskModes.map((m) => m.key);
    riskSel.value = modeKeys.includes(settings.company_risk_mode) ? settings.company_risk_mode : modeKeys[0];
  }
  const minSal = document.getElementById("ob-min-salary");
  if (minSal) minSal.value = settings.filter_min_salary_k ?? "0";
  const tMin = document.getElementById("ob-target-min");
  if (tMin) tMin.value = settings.target_salary_min_k ?? "0";
  const tMax = document.getElementById("ob-target-max");
  if (tMax) tMax.value = settings.target_salary_max_k ?? "0";
  document.getElementById("ob-home-city").value = settings.home_city || "";
  document.getElementById("ob-amap-key").value = "";
  const homeAddr = document.getElementById("ob-home-addr");
  if (homeAddr) homeAddr.value = settings.home_address || "";
  const skillsEl = document.getElementById("ob-skills");
  const curResume = (state.data?.resumes || [])[0] || {};
  if (skillsEl) skillsEl.value = (curResume.skills || []).join(", ");
  const sumEl = document.getElementById("ob-resume-summary");
  if (sumEl && curResume.source !== "template") sumEl.value = curResume.summary || "";

  const profSel = document.getElementById("ob-profile-select");
  if (profSel) {
    const tracks = state.data?.tracks || [];
    const pool = state.egoProfiles.length ? state.egoProfiles : tracks.map((t) => ({ id: t.profile_id, name: profileListName(t.profile_name) }));
    const curPid = tracks[0]?.profile_id || "Profile 1";
    profSel.innerHTML = (pool.length ? pool : [{ id: curPid, name: curPid }])
      .map((p) => `<option value="${esc(p.id)}" ${p.id === curPid ? "selected" : ""}>${esc(profileListName(p.name) || p.id)} (${esc(p.id)})</option>`)
      .join("");
  }
  const limitEl = document.getElementById("ob-daily-limit");
  if (limitEl) limitEl.value = String((state.data?.tracks || [])[0]?.daily_limit || 150);

  const llmSel = document.getElementById("ob-llm-preset");
  const llmBase = document.getElementById("ob-llm-base");
  const llmModel = document.getElementById("ob-llm-model");
  if (llmSel && llmPresets.length) {
    llmSel.innerHTML = llmPresets.map((p) => `<option value="${esc(p.key)}">${esc(llmPresetLabel(p))}</option>`).join("");
    const matched = llmPresets.find((p) => p.base_url && p.base_url === settings.llm_base_url) || llmPresets[0];
    llmSel.value = matched.key;
    if (llmBase) llmBase.value = settings.llm_base_url || matched.base_url;
    if (llmModel) llmModel.value = settings.llm_model || matched.model;
    if (llmSel.dataset.bound !== "1") {
      llmSel.dataset.bound = "1";
      llmSel.addEventListener("change", () => {
        const picked = (state.data?.llm_presets || []).find((x) => x.key === llmSel.value);
        if (picked && llmBase) llmBase.value = picked.base_url;
        if (picked && llmModel) llmModel.value = picked.model;
      });
    }
  }
}

async function openOnboardingModal(startStep = 1) {
  if (!els.onboardingModal) return;
  populateOnboardingControls();
  setOnboardingStep(startStep);
  if (!els.onboardingModal.open) {
    els.onboardingModal.showModal();
    // Focus the title, not the header's "跳过引导" button (the dialog's first focusable
    // element): a stray Enter/Space would silently mark onboarding complete for good.
    document.getElementById("onboarding-modal-title")?.focus({ preventScroll: true });
  }
  if (startStep === 1) {
    await runPreflightCheck({ probeProfiles: true, targetEl: document.getElementById("ob-preflight-summary") });
    populateOnboardingControls();
  }
}

els.btnOpenOnboarding?.addEventListener("click", () => openOnboardingModal(1));
document.getElementById("btn-ob-probe-ego")?.addEventListener("click", async () => {
  await runPreflightCheck({ probeProfiles: true, targetEl: document.getElementById("ob-preflight-summary") });
  populateOnboardingControls();
});
document.getElementById("btn-ob-prev")?.addEventListener("click", () => setOnboardingStep(obState.step - 1));
document.getElementById("btn-ob-next")?.addEventListener("click", () => setOnboardingStep(obState.step + 1));
document.getElementById("btn-ob-skip")?.addEventListener("click", async () => {
  await api("/api/settings", { method: "POST", body: JSON.stringify({ onboarding_completed: "true" }) }).catch(() => {});
  els.onboardingModal?.close();
  await refreshState();
});
document.getElementById("btn-ob-finish")?.addEventListener("click", async () => {
  const finishBtn = document.getElementById("btn-ob-finish");
  if (finishBtn) finishBtn.disabled = true;
  try {
    const payload = {
      job_profile_preset: obState.presetKey,
      company_risk_mode: document.getElementById("ob-risk-mode")?.value || "balanced",
      watchlist_keywords: document.getElementById("ob-watchlist")?.value || "",
      expected_cities: document.getElementById("ob-cities")?.value || "",
      filter_exp_mode: document.getElementById("ob-exp-mode")?.value || "all",
      filter_min_salary_k: Number(document.getElementById("ob-min-salary")?.value || 0),
      target_salary_min_k: Number(document.getElementById("ob-target-min")?.value || 0),
      target_salary_max_k: Number(document.getElementById("ob-target-max")?.value || 0),
      home_city: document.getElementById("ob-home-city").value.trim(),
      amap_api_key: document.getElementById("ob-amap-key").value.trim(),
      home_address: document.getElementById("ob-home-addr")?.value || "",
      profile_id: document.getElementById("ob-profile-select")?.value || "Profile 1",
      daily_limit: Number(document.getElementById("ob-daily-limit")?.value || 150),
      resume_skills: document.getElementById("ob-skills")?.value || "",
      resume_summary: document.getElementById("ob-resume-summary")?.value || "",
      llm_base_url: document.getElementById("ob-llm-base")?.value || "",
      llm_model: document.getElementById("ob-llm-model")?.value || "",
      llm_api_key: document.getElementById("ob-llm-key")?.value || "",
      recalculate: true,
    };
    const res = await api("/api/profile/apply-preset", { method: "POST", body: JSON.stringify(payload) });
    document.getElementById("ob-amap-key").value = "";
    if (res.state) state.data = res.state;
    els.onboardingModal?.close();
    await refreshState();
    els.liveLogLatest.textContent = t("onboarding.done", "求职画像已就绪，点击左上角「巡检新岗」即可开始抓取岗位。");
  } catch (err) {
    appAlert(t("onboarding.saveFail", `保存引导配置失败：${err.message}`, { msg: err.message }), { title: t("onboarding.saveFailTitle", "保存引导配置失败"), type: "error" });
  } finally {
    if (finishBtn) finishBtn.disabled = false;
  }
});

await refreshState();
loadEgoProfiles();
if (state.data?.settings?.onboarding_completed === "false") {
  openOnboardingModal(1);
}
if (state.data?.settings?.auto_check_update !== "false") {
  checkUpdates({ silent: true });
}
