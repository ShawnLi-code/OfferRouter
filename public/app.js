const DEFAULT_ROLES = [];

const state = {
  data: null,
  egoProfiles: [],
  activeView: "jobs",
  activeFilter: "ALL",
  cityFilter: "all",
  commuteMaxMin: "all",
  searchText: "",
  sortBy: "match",
  selectedJobId: null,
  inspectorTab: "match",
  pendingVerifySpaceId: null,
  latestUpdate: null,
  watchlist: [...DEFAULT_ROLES],
  selectedWatchlist: new Set(DEFAULT_ROLES),
  editingResumeCtx: null,
  deliveryPlatform: "ALL",
  deliveryFilter: "ALL",
  deliveryMaterial: "ALL",
  deliveryProfile: null,
  deliverySearch: "",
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
  companyTabFilters: { size: "", match: "", strength: "", risk: "" },
  companyFilterJobId: null,
};

const els = {
  versionTag: document.getElementById("app-version-tag"),
  navJobsCount: document.getElementById("nav-jobs-count"),
  navDeliveriesCount: document.getElementById("nav-deliveries-count"),
  sideALabel: document.getElementById("side-a-label"),
  sideAQuota: document.getElementById("side-a-quota"),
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
  btnToggleWatchlist: document.getElementById("btn-toggle-watchlist"),
  watchlistCountLabel: document.getElementById("watchlist-count-label"),
  watchlistDrawer: document.getElementById("watchlist-drawer"),
  watchlistChips: document.getElementById("watchlist-chips"),
  newWatchlistKw: document.getElementById("new-watchlist-kw"),
  btnAddWatchlist: document.getElementById("btn-add-watchlist"),
  btnSaveWatchlist: document.getElementById("btn-save-watchlist"),
  scrapeQuery: document.getElementById("scrape-query"),
  scrapeCity: document.getElementById("scrape-city"),
  scrapeHrActive: document.getElementById("scrape-hr-active"),
  scrapeMax: document.getElementById("scrape-max"),
  scrapeMode: document.getElementById("scrape-mode"),
  btnPatrol: document.getElementById("btn-patrol"),
  btnScrape: document.getElementById("btn-scrape"),
  btnRecalcAll: document.getElementById("btn-recalc-all"),
  btnCalcCommute: document.getElementById("btn-calc-commute"),
  cntAll: document.getElementById("cnt-all"),
  cntFavorites: document.getElementById("cnt-favorites"),
  smartViewTabs: document.getElementById("smart-view-tabs"),
  btnFilterSalaryIdeal: document.getElementById("btn-filter-salary-ideal"),
  lblSalaryIdeal: document.getElementById("lbl-salary-ideal"),
  cntSalaryIdeal: document.getElementById("cnt-salary-ideal"),
  cntContacted: document.getElementById("cnt-contacted"),
  cntFiltered: document.getElementById("cnt-filtered"),
  cntDeliveryLogs: document.getElementById("cnt-delivery-logs"),
  btnOpenPreflight: document.getElementById("btn-open-preflight"),
  btnOpenOnboarding: document.getElementById("btn-open-onboarding"),
  preflightModal: document.getElementById("preflight-modal"),
  preflightCards: document.getElementById("preflight-cards"),
  btnRerunPreflight: document.getElementById("btn-rerun-preflight"),
  btnPreflightToOnboarding: document.getElementById("btn-preflight-to-onboarding"),
  onboardingModal: document.getElementById("onboarding-modal"),
  btnPurgeFiltered: document.getElementById("btn-purge-filtered"),
  jobSearchInput: document.getElementById("job-search-input"),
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
  patrolRunsTableBody: document.querySelector("#patrol-runs-table tbody"),
  dailyBreakdownTableBody: document.querySelector("#daily-breakdown-table tbody"),
  keywordStatsTableBody: document.querySelector("#keyword-stats-table tbody"),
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
  followupStrategyTip: document.getElementById("followup-strategy-tip"),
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
  batchTemplateStyle: document.getElementById("batch-template-style"),
  batchProfileSelect: document.getElementById("batch-profile-select"),
  batchSendImgChk: document.getElementById("batch-send-img-chk"),
  btnBatchDeliver: document.getElementById("btn-batch-deliver"),
  btnBatchStop: document.getElementById("btn-batch-stop"),
  batchProgressText: document.getElementById("batch-progress-text"),
  themeToggleBtn: document.getElementById("theme-toggle-btn"),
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
  email163: { label: "163邮箱 / ATS", short: "163邮箱", cls: "plat-email163" },
};

function platformShortLabel(platform = "boss") {
  return PLATFORM_META[platform || "boss"]?.short || platform || "Boss";
}

function platformFullLabel(platform = "boss") {
  return PLATFORM_META[platform || "boss"]?.label || platform || "Boss直聘";
}

function platformBadgeHtml(platform = "boss") {
  const key = PLATFORM_META[platform] ? platform : "boss";
  const m = PLATFORM_META[key];
  return `<span class="plat-badge ${m.cls}">${esc(m.short)}</span>`;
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
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(iso).slice(0, 19).replace("T", " ");
  }
}

const isTauriRuntime = () => Boolean(window.__TAURI__?.core?.invoke);

async function api(url, options = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    const method = String(options.method || "GET").toUpperCase();
    const body = options.body !== undefined && options.body !== null ? String(options.body) : "";
    const res = await invoke("api_dispatch", { method, path: url, body });
    const data = res?.data ?? {};
    if (!res?.ok) throw new Error(data.error || `请求失败 (${res?.status ?? 500})`);
    return data;
  }
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function setWorkerBusy(busy, label = "") {
  els.workerPill.classList.toggle("status-busy", busy);
  els.workerStatusText.textContent = busy ? (label || "Ego 执行中...") : "Ego 引擎空闲";
  if (els.btnScrape) els.btnScrape.disabled = busy;
  if (els.btnPatrol) els.btnPatrol.disabled = busy;
  const stopTopBtn = document.getElementById("btn-stop-patrol");
  const stopSideBtn = document.getElementById("btn-cancel-task");
  if (stopTopBtn) stopTopBtn.hidden = !busy;
  if (stopSideBtn) stopSideBtn.hidden = !busy;
}

function showVerifyBanner(payload) {
  state.pendingVerifySpaceId = payload.taskSpaceId || null;
  els.verifyTitle.textContent = `需要人工安全验证（TaskSpace #${payload.taskSpaceId ?? "-"} · 已自动暂停保护账号）`;
  els.verifyDesc.textContent = payload.message || "请在 Ego 浏览器完成验证后点击右侧恢复。";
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
    throw new Error("当前还没有生成图片简历，请先在「我的简历」右侧上传 PDF 或生成图片简历");
  }
  const srcUrl = await loadResumeImageSrc(meta);
  if (!srcUrl) throw new Error("读取图片简历失败");
  const blob = srcUrl.startsWith("data:")
    ? dataUrlToBlob(srcUrl)
    : await fetch(srcUrl).then((r) => {
        if (!r.ok) throw new Error("读取图片简历失败");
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

els.themeToggleBtn.addEventListener("click", () => {
  const root = document.documentElement;
  const current = root.getAttribute("data-theme");
  const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
  const next = current ? (current === "dark" ? "light" : "dark") : (prefersDark ? "light" : "dark");
  root.setAttribute("data-theme", next);
});

els.sideScrapeRetention?.addEventListener("click", () => switchView("funnel"));

els.btnToggleWatchlist.addEventListener("click", () => {
  els.watchlistDrawer.hidden = !els.watchlistDrawer.hidden;
});

function bindFilterSegButtons() {
  document.querySelectorAll(".seg-btn[data-filter]").forEach((btn) => {
    if (btn.dataset.boundSeg === "1") return;
    btn.dataset.boundSeg = "1";
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn[data-filter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeFilter = btn.dataset.filter;
      els.btnPurgeFiltered.hidden = state.activeFilter !== "FILTERED" || Number(els.cntFiltered.textContent || 0) === 0;
      const retryBtn = document.getElementById("btn-retry-failed");
      if (retryBtn) retryBtn.hidden = state.activeFilter !== "DELIVERY_LOGS" || getRetryableFailedJobIds().length === 0;
      renderCityFilterOptions();
      renderJobList();
      renderInspector(false);
    });
  });
}
bindFilterSegButtons();

els.jobSearchInput.addEventListener("input", () => {
  state.searchText = els.jobSearchInput.value.trim().toLowerCase();
  renderJobList();
  renderInspector();
});

els.jobCityFilter?.addEventListener("change", () => {
  state.cityFilter = els.jobCityFilter.value;
  renderJobList();
  renderInspector();
});

els.jobCommuteFilter.addEventListener("change", () => {
  state.commuteMaxMin = els.jobCommuteFilter.value;
  renderJobList();
  renderInspector();
});

els.jobSortSelect.addEventListener("change", () => {
  state.sortBy = els.jobSortSelect.value;
  renderJobList();
});

function syncWatchlistFromSettings(settings = {}) {
  try {
    const arr = JSON.parse(settings.watchlist_keywords || "[]");
    if (Array.isArray(arr)) {
      const cleaned = [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
      state.watchlist = cleaned;
      state.selectedWatchlist = new Set(cleaned);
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
  setWorkerBusy(Boolean(data.activeLock || data.patrolRunning), data.activeLock?.label || (data.patrolRunning ? "每日巡检中..." : ""));
  if (!state.selectedJobId && data.jobs?.length > 0) {
    const firstPass = data.jobs.find((j) => (j.filter_status || "PASS") === "PASS") || data.jobs[0];
    state.selectedJobId = firstPass.id;
  }
  renderAll();
}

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
  if (tr?.profile_name) return tr.profile_name;
  const ep = (state.egoProfiles || []).find((p) => p.id === profileId);
  return ep?.name || profileId || "主力账号";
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
  els.btnToggleBatch.textContent = state.batchMode ? "✅ 退出多选" : "☑️ 多选投递";

  const count = state.batchSelectedIds.size;
  if (els.batchSelectedCount) els.batchSelectedCount.textContent = String(count);
  document.querySelectorAll("[data-batch-top]").forEach((btn) => {
    btn.classList.toggle("active", count > 0 && Number(btn.dataset.batchTop) === state.batchQuickLimit);
  });
  if (els.btnBatchDeliver) {
    els.btnBatchDeliver.disabled = state.batchRunning || count === 0;
    els.btnBatchDeliver.textContent = state.batchRunning
      ? "⏳ 批量投递中..."
      : `🚀 批量一键打招呼 (${count})`;
  }
  if (els.btnBatchFavorite) {
    els.btnBatchFavorite.disabled = state.batchRunning || count === 0;
  }
  if (els.btnBatchStop) els.btnBatchStop.hidden = !state.batchRunning;

  if (els.batchProfileSelect && state.data) {
    const tracks = state.data.tracks || [];
    const pool = tracks.length ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name })) : [{ id: getPrimaryProfileId(), name: "主力账号" }];
    const prev = els.batchProfileSelect.value;
    const selectedId = pool.some((p) => p.id === prev) ? prev : pool[0].id;
    els.batchProfileSelect.innerHTML = pool.map((p) => {
      const tr = tracks.find((t) => t.profile_id === p.id);
      const qTxt = tr ? ` (${tr.today_delivered}/${tr.daily_limit || 180}${tr.breaker_active ? " 暂停" : ""})` : "";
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
  renderSidebarSummary();
  renderActiveView();
}

function renderCityFilterOptions() {
  if (!els.jobCityFilter || !state.data) return;
  if (state.activeFilter === "DELIVERY_LOGS") {
    els.jobCityFilter.hidden = true;
    return;
  }
  els.jobCityFilter.hidden = false;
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
  els.jobCityFilter.innerHTML = `<option value="all">全部城市 (${tabJobs.length})</option>`
    + orderedCities.map(([c, cnt]) => `<option value="${esc(c)}" ${prevCity === c ? "selected" : ""}>${esc(c)} (${cnt})</option>`).join("");
}

function renderCitySelectControl() {
  if (!els.scrapeCity || !state.data) return;
  const opts = state.data.city_options || [{ code: "100010000", name: "全国" }];
  const curVal = els.scrapeCity.dataset.initialized === "1"
    ? els.scrapeCity.value
    : (state.data.settings?.search_city || "100010000");
  els.scrapeCity.innerHTML = opts
    .map((c) => `<option value="${esc(c.code)}" ${c.code === curVal ? "selected" : ""}>${esc(c.name)}</option>`)
    .join("");
  els.scrapeCity.dataset.initialized = "1";
}

function renderSmartViewTabs(eligible = []) {
  if (!els.smartViewTabs || !state.data) return;
  const tags = Array.isArray(state.data.smart_tags) ? state.data.smart_tags : [];
  if (state.activeFilter.startsWith("SMART:")) {
    const tid = state.activeFilter.slice("SMART:".length);
    if (!tags.some((t) => t.id === tid)) {
      state.activeFilter = "ALL";
      document.querySelector('.seg-btn[data-filter="ALL"]')?.classList.add("active");
    }
  }
  els.smartViewTabs.innerHTML = tags.map((t) => {
    const filterKey = `SMART:${t.id}`;
    const cnt = eligible.filter((j) => Array.isArray(j.smart_tag_ids) && j.smart_tag_ids.includes(t.id)).length;
    const isAct = state.activeFilter === filterKey;
    return `<button type="button" class="seg-btn ${isAct ? "active" : ""}" data-filter="${esc(filterKey)}">${esc(t.label)} <span>${cnt}</span></button>`;
  }).join("");
  bindFilterSegButtons();
}

function renderSidebarSummary() {
  const { jobs, tracks, settings, logs = [] } = state.data;
  const eligible = jobs.filter((j) => (j.filter_status || "PASS") === "PASS");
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
  renderSmartViewTabs(eligible);
  renderCitySelectControl();

  const salMin = Number(settings?.target_salary_min_k || 0);
  const salMax = Number(settings?.target_salary_max_k || 0);
  if (els.btnFilterSalaryIdeal) {
    const hasIdealBand = salMin > 0 && salMax >= salMin;
    els.btnFilterSalaryIdeal.hidden = !hasIdealBand;
    if (hasIdealBand && els.lblSalaryIdeal) {
      els.lblSalaryIdeal.textContent = `${salMin}-${salMax}K优先`;
    } else if (!hasIdealBand && state.activeFilter === "SALARY_IDEAL") {
      state.activeFilter = "ALL";
      document.querySelector('.seg-btn[data-filter="ALL"]')?.classList.add("active");
    }
  }
  els.cntSalaryIdeal.textContent = eligible.filter((j) => j.match?.salary_fit?.highlighted).length;
  els.cntContacted.textContent = contacted.length;
  els.cntFiltered.textContent = filtered.length;
  if (els.jobCommuteFilter) {
    const hasCommute = Boolean(String(settings?.home_address || "").trim()) || jobs.some((j) => j.commute?.status === "DONE");
    els.jobCommuteFilter.hidden = !hasCommute;
    if (!hasCommute) state.commuteMaxMin = "all";
  }
  if (els.scrapeQuery && !els.scrapeQuery.value.trim() && state.watchlist.length > 0) {
    els.scrapeQuery.placeholder = `输入岗位词快采（默认：${state.watchlist[0]}）`;
  }
  renderCityFilterOptions();
  if (els.cntDeliveryLogs) els.cntDeliveryLogs.textContent = getDeliveryAttemptLogs().length;
  const retryFailedIds = getRetryableFailedJobIds();
  const retryBtn = document.getElementById("btn-retry-failed");
  const retryCnt = document.getElementById("cnt-retry-failed");
  if (retryCnt) retryCnt.textContent = String(retryFailedIds.length);
  if (retryBtn) retryBtn.hidden = state.activeFilter !== "DELIVERY_LOGS" || retryFailedIds.length === 0;
  els.btnPurgeFiltered.hidden = state.activeFilter !== "FILTERED" || filtered.length === 0;

  const t1 = tracks[0];
  if (t1 && els.sideALabel && els.sideAQuota) {
    els.sideALabel.textContent = t1.profile_name || t1.profile_id;
    els.sideAQuota.textContent = `${t1.today_delivered}/${t1.daily_limit || 180}${t1.breaker_active ? " 暂停" : ""}`;
  }

  const st = state.data?.scrape_telemetry;
  const today = new Date().toLocaleDateString("sv-SE");
  if (st && st.today_ran) {
    const quotaText = st.today_quota_filled
      ? `今日已抓满 (${st.today_patrol_scanned}/${st.planned_quota})`
      : `今日已抓 ${st.today_patrol_scanned}/${st.planned_quota}`;
    els.sidePatrolStatus.textContent = `巡检：${quotaText}`;
  } else if (settings?.last_daily_check_date === today) {
    els.sidePatrolStatus.textContent = "今日巡检：已完成";
  } else {
    els.sidePatrolStatus.textContent = settings?.daily_check_enabled === "true"
      ? `自动巡检：${settings.daily_check_time || "09:30"}`
      : "巡检：手动触发";
  }
  if (els.sideScrapeRetention && st) {
    els.sideScrapeRetention.textContent = `今日新 ${st.today_new_count} 留 ${st.today_new_kept} · 累计留 ${st.total_kept} →`;
  }
}

function renderWatchlistChips() {
  els.watchlistCountLabel.textContent = String(state.selectedWatchlist.size);
  els.watchlistChips.innerHTML = state.watchlist
    .map((kw) => {
      const active = state.selectedWatchlist.has(kw);
      return `
        <span class="watch-chip ${active ? "active" : ""}" data-toggle-kw="${esc(kw)}">
          <span>${active ? "✓" : "+"} ${esc(kw)}</span>
          <button type="button" class="chip-del" data-remove-kw="${esc(kw)}" aria-label="移除关键词">×</button>
        </span>
      `;
    })
    .join("");

  els.watchlistChips.querySelectorAll("[data-toggle-kw]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-remove-kw]")) return;
      const kw = el.dataset.toggleKw;
      if (state.selectedWatchlist.has(kw)) {
        if (state.selectedWatchlist.size > 1) state.selectedWatchlist.delete(kw);
      } else {
        state.selectedWatchlist.add(kw);
      }
      renderWatchlistChips();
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
}

function renderProfileSelectors() {
  const tracks = state.data?.tracks || [];
  const list = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }))
    : [{ id: getPrimaryProfileId(), name: "主力账号" }];
  const options = list.map((p, idx) => {
    const v = `single:${p.id}`;
    return `<option value="${esc(v)}" ${idx === 0 ? "selected" : ""}>主力账号 · ${esc(profileDisplayName(p.id))}</option>`;
  });
  els.scrapeMode.innerHTML = options.join("");
}

function adviceTagHtml(advice, score) {
  const key = advice || "REVISE_FIRST";
  const label = ADVICE_LABELS[key] || "可沟通";
  return `<span class="zone-tag advice-${esc(key)}">${esc(score)}分 · ${esc(label)}</span>`;
}

function zoneTagHtml(zone, score) {
  const map = { GREEN: "企业稳健", YELLOW: "常规留意", RED: "风险预警", SKIP: "黑名单拦截" };
  const text = map[zone] || `风控 ${score}`;
  return `<span class="zone-tag zone-${esc(zone)}"><span class="zone-dot" aria-hidden="true"></span>${esc(text)}</span>`;
}

function salaryTagHtml(job) {
  const sf = job.match?.salary_fit;
  if (!sf || !sf.highlighted) return "";
  return `<span class="zone-tag salary-${esc(sf.tier || "TARGET_COVER")}">${esc(sf.label)}</span>`;
}

function commuteTagHtml(job) {
  const c = job.commute;
  if (!c || c.status !== "DONE" || c.effective_min == null) return "";
  if (c.effective_min >= 900 || c.tier_label === "异地/超远") {
    const distTxt = c.distance_km ? `·${c.distance_km}km` : "";
    return `<span class="zone-tag commute-EXTREME">异地${esc(distTxt)}</span>`;
  }
  const modeTxt = c.prefer_direct_bike ? `骑行${c.effective_min}分` : `单车+地铁${c.effective_min}分`;
  const distTxt = c.distance_km ? `·${c.distance_km}km` : "";
  return `<span class="zone-tag commute-${esc(c.tier || "MODERATE")}">${esc(modeTxt + distTxt)}</span>`;
}

function deliveryBadgeHtml(job) {
  const imgDel = job.tailored_resume?.image_delivery;
  if (imgDel === "SENT") {
    return `<span class="zone-tag zone-GREEN">已发送文字+图片</span>`;
  }
  if (CONTACTED_STATUSES.has(job.status)) {
    return `<span class="zone-tag zone-GREEN">${esc(STATUS_LABELS[job.status] || "已发送文字")}</span>`;
  }
  return `<span class="muted" style="margin-left:auto;">${esc(STATUS_LABELS[job.status] || job.status)}</span>`;
}

function isVoiceOutboundJob(job = {}) {
  if (typeof job.is_voice_outbound === "boolean") return job.is_voice_outbound;
  const hay = `${job.job_title || ""}\n${job.jd_text || job.jd_snippet || ""}`;
  const query = String(job.matched_query || "");
  const strongVoice = /(?:AI|智能)?外呼|外呼机器人|语音机器人|智能音箱|语音助手|语音交互|智能语音|对话机器人|全双工|barge-in|freeswitch|sip\s*信令|voip|呼叫中心|语音合成|语音识别|语音唤醒|降噪.*语音|语音.*打断|asr.*tts|tts.*asr/i.test(hay);
  const weakVoice = /\b(?:asr|tts|vad|wer|cer|sip|webrtc)\b|语音测试|音频测试|智能客服|声学测试/i.test(hay);
  const fromVoiceSearch = /语音|外呼|音箱|ASR|TTS|呼叫中心|对话机器人|智能客服/.test(query);
  return strongVoice || (weakVoice && (fromVoiceSearch || /ai|大模型|llm|机器人|音箱|智能体|agent|语音|对话/i.test(hay)));
}

function getJobsInActiveTab() {
  const all = state.data?.jobs || [];
  const activeProfileId = getPrimaryProfileId();
  return all.filter((j) => {
    const contacted = CONTACTED_STATUSES.has(j.status) || (Array.isArray(j.chat_messages) && j.chat_messages.length > 0);
    if (contacted && j.assigned_profile_id !== activeProfileId && j.source_profile_id !== activeProfileId) return false;
    const isFiltered = j.filter_status === "FILTERED";
    if (state.activeFilter === "FAVORITES") {
      return Boolean(j.is_favorite) && j.filter_status !== "CHAT_ONLY";
    }
    if (state.activeFilter === "FILTERED") {
      return isFiltered;
    }
    if (state.activeFilter === "CONTACTED") {
      return CONTACTED_STATUSES.has(j.status);
    }
    if ((j.filter_status || "PASS") !== "PASS") return false;
    if (state.activeFilter.startsWith("SMART:")) {
      const tagId = state.activeFilter.slice("SMART:".length);
      return Array.isArray(j.smart_tag_ids) && j.smart_tag_ids.includes(tagId);
    }
    if (state.activeFilter === "SALARY_IDEAL") return Boolean(j.match?.salary_fit?.highlighted);
    return true;
  });
}

function getFilteredSortedJobs() {
  let list = getJobsInActiveTab().filter((j) => {
    if (state.cityFilter && state.cityFilter !== "all") {
      const jc = String(j.city || "").replace(/市$/, "").trim();
      if (jc !== state.cityFilter) return false;
    }
    if (state.commuteMaxMin !== "all") {
      const cap = Number(state.commuteMaxMin);
      const mins = j.commute?.status === "DONE" ? j.commute?.effective_min : null;
      if (mins == null || mins > cap) return false;
    }
    if (state.searchText) {
      const hay = `${j.job_title} ${j.company_name} ${j.city || ""} ${j.matched_query || ""} ${j.jd_text || j.jd_snippet || ""} ${j.industry || ""} ${j.filter_reason || ""}`.toLowerCase();
      if (!hay.includes(state.searchText)) return false;
    }
    return true;
  });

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

function getDeliveryAttemptLogs() {
  return (state.data?.logs || []).filter(
    (l) => l.action !== "BOSS_HISTORY_SYNC" && l.action !== "MANUAL_SYNC"
  );
}

function getRetryableFailedJobIds() {
  const latestByJob = new Map();
  for (const l of getDeliveryAttemptLogs()) {
    if (l.job_id && !latestByJob.has(l.job_id)) latestByJob.set(l.job_id, l);
  }
  const jobMap = new Map((state.data?.jobs || []).map((j) => [j.id, j]));
  const ids = [];
  for (const [jid, l] of latestByJob) {
    if (l.status !== "FAILED") continue;
    const job = jobMap.get(jid);
    if (!job || job.blacklisted || CONTACTED_STATUSES.has(job.status)) continue;
    ids.push(jid);
  }
  return ids;
}

function renderDeliveryAttemptRows() {
  let rows = getDeliveryAttemptLogs();
  if (state.searchText) {
    rows = rows.filter((l) => {
      const hay = `${l.job_title || ""} ${l.company_name || ""} ${profileDisplayName(l.profile_id)} ${l.detail || ""} ${l.greeting_text || ""}`.toLowerCase();
      return hay.includes(state.searchText);
    });
  }
  if (rows.length === 0) {
    els.jobListPane.innerHTML = `<div class="empty-state">暂无投递记录；发起打招呼或批量投递后，成功与失败明细都会记录在这里。</div>`;
    return;
  }

  const jobMap = new Map((state.data?.jobs || []).map((j) => [j.id, j]));
  els.jobListPane.innerHTML = rows
    .map((l) => {
      const selected = l.job_id && Number(l.job_id) === state.selectedJobId;
      const linkedJob = jobMap.get(l.job_id);
      const salary = l.salary_range || linkedJob?.salary_range || "";
      const isFailed = l.status === "FAILED";
      const isVerify = l.status === "VERIFICATION";
      const isPrepared = l.status === "PREPARED";
      let statusBadge = "";
      if (isFailed) {
        statusBadge = `<span class="zone-tag zone-RED">❌ 失败</span>`;
      } else if (isVerify) {
        statusBadge = `<span class="zone-tag zone-YELLOW">⚠️ 待验证</span>`;
      } else if (isPrepared) {
        statusBadge = `<span class="zone-tag zone-YELLOW">📝 已预填待发</span>`;
      } else {
        const txtPart = l.text_sent ? `<span class="meta-pill">📝 已发文字</span>` : "";
        const imgPart = l.image_sent
          ? `<span class="zone-tag zone-GREEN">🖼️ 已发图片</span>`
          : `<span class="meta-pill">🖼️ 未发图片</span>`;
        statusBadge = `${txtPart} ${imgPart}`.trim();
      }
      const noteLine = l.detail ? `<div class="job-row-sub" style="margin-top:4px;color:${isFailed ? "var(--red-fg)" : "var(--text-muted)"};">${esc(l.detail)}</div>` : "";
      return `
        <button type="button" class="job-row" role="option" aria-selected="${selected}" data-select-job="${esc(l.job_id || "")}">
          <div class="job-row-top">
            <span class="job-row-title">${esc(l.job_title || "未知岗位")}</span>
            <span class="job-row-salary">${esc(salary || (isFailed ? "未发出" : ""))}</span>
          </div>
          <div class="job-row-sub">${esc(l.company_name || "未知公司")} · ${esc(profileDisplayName(l.profile_id))} · ${esc(fmtTime(l.created_at))}</div>
          ${noteLine}
          <div class="job-row-meta">
            ${statusBadge}
          </div>
        </button>
      `;
    })
    .join("");

  els.jobListPane.querySelectorAll("[data-select-job]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.selectJob);
      if (!id) return;
      state.selectedJobId = id;
      renderJobList();
      renderInspector(true);
    });
  });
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
      inspBtn.textContent = nextFav ? "★ 已收藏" : "☆ 收藏岗位";
    }
  }
  els.liveLogLatest.textContent = nextFav
    ? `⭐ 已收藏「${job.company_name} · ${job.job_title}」，点击顶部「⭐ 已收藏」可快速查看`
    : `已取消收藏「${job.company_name} · ${job.job_title}」`;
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
    alert(`收藏操作失败：${err.message}`);
  }
}

function renderJobList() {
  if (state.activeFilter === "DELIVERY_LOGS") {
    renderDeliveryAttemptRows();
    return;
  }
  const jobs = getFilteredSortedJobs();
  if (jobs.length === 0) {
    els.jobListPane.innerHTML = `<div class="empty-state">${state.activeFilter === "FAVORITES" ? "暂无收藏岗位，点击任意岗位标题旁的 ☆ 或详情右上角「☆ 收藏岗位」即可加入收藏夹。" : "当前分类下暂无岗位。"}</div>`;
    return;
  }

  els.jobListPane.innerHTML = jobs
    .map((j) => {
      const selected = j.id === state.selectedJobId;
      const checked = state.batchSelectedIds.has(j.id);
      const isFav = Boolean(j.is_favorite);
      const adv = j.apply_advice || j.match?.apply_advice || "REVISE_FIRST";
      const salaryIdeal = j.filter_status !== "FILTERED" && Boolean(j.match?.salary_fit?.highlighted);
      const cityPrefix = String(j.city || "").replace(/市$/, "").trim();
      const areaOnly = j.area_district || (j.work_address ? j.work_address.slice(0, 14) : "");
      const locSub = cityPrefix && areaOnly && !areaOnly.startsWith(cityPrefix) ? `${cityPrefix}·${areaOnly}` : (areaOnly || cityPrefix);
      const smartTagMap = new Map((state.data?.smart_tags || []).map((t) => [t.id, t.label]));
      const smartBadges = (j.smart_tag_ids || [])
        .map((id) => smartTagMap.get(id))
        .filter(Boolean)
        .slice(0, 2)
        .map((lbl) => `<span class="meta-pill" style="background:rgba(15,118,110,0.12);color:var(--accent-teal);">${esc(lbl)}</span>`)
        .join("");
      const platTag = (j.platform && j.platform !== "boss") ? platformBadgeHtml(j.platform) : "";
      const crossHits = (j.company_history || []).filter((h) => h.status !== "DRAFT" && (h.platform || "boss") !== (j.platform || "boss"));
      const crossPill = crossHits.length > 0
        ? `<span class="meta-pill" style="background:var(--yellow-bg);color:var(--yellow-fg);">已投${esc([...new Set(crossHits.map((h) => platformShortLabel(h.platform)))].join("/"))}</span>`
        : "";
      const rowBtn = `
        <div class="job-row ${salaryIdeal ? "job-row-salary-ideal" : ""}" role="option" tabindex="0" aria-selected="${selected}" data-select-job="${j.id}">
          <div class="job-row-top">
            <div class="job-row-title-wrap">
              <button type="button" class="fav-star-btn ${isFav ? "is-fav" : ""}" data-toggle-fav="${j.id}" title="${isFav ? "取消收藏" : "收藏该岗位"}" aria-label="${isFav ? "取消收藏" : "收藏该岗位"}">${isFav ? "★" : "☆"}</button>
              ${platTag}
              <span class="job-row-title">${esc(j.job_title)}</span>
            </div>
            <span class="job-row-salary ${salaryIdeal ? "is-ideal" : ""}">${esc(j.salary_range || "面议")}</span>
          </div>
          <div class="job-row-sub">${esc(j.company_name)}${locSub ? ` · ${esc(locSub)}` : ""} · ${esc(j.experience_req || "经验不限")} · ${esc(j.recruiter_active || j.recruiter_title || "HR")}</div>
          <div class="job-row-meta">
            ${j.filter_status === "FILTERED" ? `<span class="meta-pill">${esc(j.filter_reason || "已过滤")}</span>` : adviceTagHtml(adv, j.match_score || 0)}
            ${smartBadges}
            ${crossPill}
            ${commuteTagHtml(j)}
            ${zoneTagHtml(j.zone, j.risk_score)}
            <span style="margin-left:auto;">${deliveryBadgeHtml(j)}</span>
          </div>
        </div>
      `;
      if (!state.batchMode) return rowBtn;
      return `
        <div class="job-row-wrap">
          <label class="batch-job-chk-wrap" title="勾选加入批量投递">
            <input type="checkbox" class="batch-job-chk" data-batch-chk="${j.id}" ${checked ? "checked" : ""}>
          </label>
          ${rowBtn}
        </div>
      `;
    })
    .join("");

  els.jobListPane.querySelectorAll("[data-toggle-fav]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleJobFavorite(Number(btn.dataset.toggleFav));
    });
  });

  els.jobListPane.querySelectorAll("[data-batch-chk]").forEach((chk) => {
    chk.addEventListener("change", () => {
      const id = Number(chk.dataset.batchChk);
      if (chk.checked) state.batchSelectedIds.add(id);
      else state.batchSelectedIds.delete(id);
      state.batchQuickLimit = null;
      updateBatchBarUi();
    });
  });

  els.jobListPane.querySelectorAll("[data-select-job]").forEach((btn) => {
    const activate = () => {
      const nextId = Number(btn.dataset.selectJob);
      if (state.selectedJobId !== nextId) {
        const prevEl = els.jobListPane.querySelector('[data-select-job][aria-selected="true"]');
        if (prevEl) prevEl.setAttribute("aria-selected", "false");
        btn.setAttribute("aria-selected", "true");
        state.selectedJobId = nextId;
      }
      renderInspector(false);
    };
    btn.addEventListener("click", activate);
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });
}

function pickBestProfileForJob(job, tracks, profilePool) {
  return tracks?.[0]?.profile_id || profilePool?.[0]?.id || getPrimaryProfileId();
}

// ---------- 岗位详情第三栏：公司评价与背景 ----------

const COMPANY_FILTER_GROUPS = [
  { key: "size", short: "规模", label: "人员规模", options: ["小型", "中型", "大型", "未知"] },
  { key: "match", short: "行业", label: "行业匹配", options: ["同行业", "相关行业", "跨行业", "未知"] },
  { key: "strength", short: "实力", label: "综合实力", options: ["强", "中", "弱", "未知"] },
  { key: "risk", short: "口碑", label: "口碑/风险", options: ["良好", "一般", "注意", "未知"] },
];

const COMPANY_ALL_SIZES = ["小型", "中型", "大型", "未知"];
const COMPANY_ALL_MATCHES = ["同行业", "相关行业", "跨行业", "未知"];
const COMPANY_ALL_STRENGTHS = ["强", "中", "弱", "未知"];
const COMPANY_ALL_RISKS = ["良好", "一般", "注意", "未知"];

const COMPANY_STATUS_META = {
  good: { text: "好" },
  fair: { text: "一般" },
  warn: { text: "注意" },
  unknown: { text: "未知" },
};

const COMPANY_INDUSTRY_CORE = [
  "互联网", "计算机", "软件", "信息技术", "it服务", "人工智能", "大数据", "云计算",
  "通信", "电子", "游戏", "企业服务", "saas", "数据服务", "电子商务", "电商", "网络",
];
const COMPANY_INDUSTRY_RELATED = [
  "金融", "银行", "保险", "证券", "教育", "医疗", "医药", "健康", "制造", "汽车",
  "零售", "消费", "物流", "传媒", "娱乐", "咨询", "广告", "文化", "旅游", "餐饮",
  "生活服务", "批发", "贸易", "能源", "地产", "房地产", "建筑",
];

// 6~10 条常用的公司调查/背调提示词；占位符在复制时替换为当前岗位上下文
const COMPANY_PROMPT_LIBRARY = [
  {
    title: "资深猎头顾问 · 综合背调",
    text: "你是一位资深猎头顾问，请从人员规模、融资情况、行业地位、员工口碑、加班与裁员情况调查【{company}】（行业：{industry}；规模：{scale}；城市：{city}），并给出是否值得去【{company}】做【{job}】的结论，按「机会 / 风险 / 建议」三段输出。",
    tags: { size: COMPANY_ALL_SIZES, match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: COMPANY_ALL_RISKS },
  },
  {
    title: "脉脉 / 职Q · 员工真实评价",
    text: "帮我查【{company}】在脉脉、职Q（智联招聘）、知乎上的真实员工评价，重点看管理风格、加班强度、薪资兑现、裁员与离职率；请区分在职员工与离职员工的说法，列出 3 条正面、3 条负面并标注可信度。",
    tags: { size: ["中型", "大型"], match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: ["良好", "一般", "注意"] },
  },
  {
    title: "外包 / 派遣身份识别",
    text: "【{company}】是外包或人力派遣公司吗？岗位【{job}】在 {city} 是甲方编制还是外包驻场？请从招聘 JD 措辞、工商经营范围、员工评价三个方面判断，并说明入职后可能遇到的甲方变更、项目结束、社保缴纳主体风险。",
    tags: { size: COMPANY_ALL_SIZES, match: ["相关行业", "跨行业"], strength: COMPANY_ALL_STRENGTHS, risk: ["一般", "注意"] },
  },
  {
    title: "薪资水平 · 市场对标",
    text: "帮我分析【{company}】在【{city}】给【{job}】开 {salary} 在市场上处于什么水平、是否真实：拆解底薪/绩效/提成/年终奖比例，对比同城同岗位 25/50/75 分位，并指出招聘薪资可能虚高的信号。",
    tags: { size: COMPANY_ALL_SIZES, match: COMPANY_ALL_MATCHES, strength: ["中", "弱"], risk: ["一般", "注意"] },
  },
  {
    title: "加班 / 裁员 / 劳动纠纷",
    text: "调查【{company}】近两年的加班情况、裁员传闻和劳动仲裁记录：查裁判文书网、天眼查司法风险、脉脉爆料，重点看是否有拖欠工资、违法解除、大小周或单休，最后给出「可接受 / 需谨慎 / 高风险」的结论。",
    tags: { size: ["中型", "大型"], match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: ["一般", "注意"] },
  },
  {
    title: "工商与经营风险",
    text: "请查询【{company}】的工商信息：成立时间、注册资本与实缴、参保人数、股东与实控人、对外投资、经营异常与行政处罚；结合规模 {scale}、融资阶段「{financing}」判断这家公司的经营稳定性和持续经营风险。",
    tags: { size: COMPANY_ALL_SIZES, match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: COMPANY_ALL_RISKS },
  },
  {
    title: "行业地位与竞品对比",
    text: "分析【{company}】在「{industry}」行业中的位置：主要产品与客户、营收体量、竞争对手、近一年融资或上市进展；对比 2-3 家同城同业公司，说明去这家做【{job}】对履历的加成。",
    tags: { size: ["小型", "中型", "大型"], match: ["同行业", "相关行业"], strength: ["强", "中"], risk: ["良好", "一般", "注意"] },
  },
  {
    title: "面试反问 · 团队实况",
    text: "我准备面试【{company}】的【{job}】，请基于公开信息帮我拟 6 个面试反问，覆盖团队规模与汇报线、岗位 KPI、加班与出差频率、试用期与转正标准、薪资结构、最近离职原因，并提示哪些回答是危险信号。",
    tags: { size: COMPANY_ALL_SIZES, match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: ["良好", "一般"] },
  },
  {
    title: "社保 / 劳动合同合规",
    text: "帮我核实【{company}】的用工合规：是否按实际工资缴纳五险一金、公积金比例、劳动合同签约主体（总公司/子公司/第三方）、试用期时长与工资折扣；如果工商参保人数偏少（当前记录：{insured}），请说明可能存在的风险。",
    tags: { size: ["小型", "中型"], match: COMPANY_ALL_MATCHES, strength: ["中", "弱"], risk: ["良好", "一般", "注意"] },
  },
  {
    title: "去 or 不去 · 综合决策",
    text: "综合【{company}】的规模（{scale}）、行业（{industry}）、融资（{financing}）、员工口碑与风险分，以及【{job}】的薪资 {salary}，帮我做一张决策表：列出 5 个去的理由、5 个不去的理由，最后给一句明确建议（去 / 谨慎 / 不去）。",
    tags: { size: COMPANY_ALL_SIZES, match: COMPANY_ALL_MATCHES, strength: COMPANY_ALL_STRENGTHS, risk: COMPANY_ALL_RISKS },
  },
];

function parseCompanyScale(scaleText) {
  const raw = String(scaleText || "").trim();
  if (!raw) {
    return { bucket: "未知", label: "未知", detail: "岗位记录未提供人员规模，建议到工商或招聘页核实" };
  }
  const nums = (raw.match(/\d+/g) || []).map(Number).filter((n) => Number.isFinite(n));
  const upper = nums.length ? Math.max(...nums) : 0;
  let bucket = "未知";
  if (nums.length) {
    if (/少于|小于|不到|以下/.test(raw) || upper < 100) bucket = "小型";
    else if (upper < 1000) bucket = "中型";
    else bucket = "大型";
  }
  const detailMap = {
    小型: "小团队决策快，但抗风险能力偏弱，重点看现金流与社保",
    中型: "中型团队，制度相对成型，兼顾稳定与成长空间",
    大型: "大型企业，流程完善，但岗位边界可能更细",
    未知: "规模未知，建议先查工商参保人数",
  };
  return { bucket, label: bucket === "未知" ? raw : `${raw} · ${bucket}`, detail: detailMap[bucket] };
}

function classifyCompanyIndustry(industryText) {
  const raw = String(industryText || "").trim();
  if (!raw) return { bucket: "未知", label: "未知", detail: "岗位记录未提供行业，建议查工商经营范围" };
  const low = raw.toLowerCase();
  if (COMPANY_INDUSTRY_CORE.some((k) => low.includes(k))) {
    return { bucket: "同行业", label: `${raw} · 同行业`, detail: "与你的目标方向同赛道，行业经验可复用" };
  }
  if (COMPANY_INDUSTRY_RELATED.some((k) => low.includes(k))) {
    return { bucket: "相关行业", label: `${raw} · 相关行业`, detail: "相邻行业，业务逻辑可迁移，需确认岗位实际内容" };
  }
  return { bucket: "跨行业", label: `${raw} · 跨行业`, detail: "与目标方向跨度较大，重点确认岗位是否偏业务或销售" };
}

function classifyCompanyStrength(job, intel) {
  const scale = parseCompanyScale(job.scale);
  const fin = String(job.financing || "").trim();
  const upperFin = fin.toUpperCase();
  const insured = Number(intel?.credit?.insured_count || 0);
  if (/上市|IPO|新三板|北交所/.test(upperFin) || /国企|央企|事业单位|国有/.test(fin)) {
    return { bucket: "强", label: `${fin || "上市 / 国资"} · 强`, detail: "资本与经营背书较强，抗风险能力高" };
  }
  if (/B轮|C轮|D轮|E轮|战略融资|已融资/.test(fin)) {
    const bucket = scale.bucket === "小型" ? "中" : "强";
    return {
      bucket,
      label: `${fin} · ${bucket}`,
      detail: bucket === "强" ? "已跑出早期阶段，业务与团队相对稳定" : "处于扩张期，增长快但组织仍在磨合",
    };
  }
  if (/A轮|天使|种子/.test(fin)) {
    const bucket = scale.bucket === "大型" ? "中" : "弱";
    return { bucket, label: `${fin} · ${bucket}`, detail: "早期融资阶段，现金流与业务模式需重点核实" };
  }
  if (/不需要融资/.test(fin)) {
    const bucket = scale.bucket === "大型" || scale.bucket === "中型" ? "中" : "弱";
    return { bucket, label: `${fin} · ${bucket}`, detail: "不依赖外部融资，经营稳定性看自身现金流" };
  }
  if (scale.bucket === "大型" || insured >= 500) {
    return { bucket: "中", label: `${fin || "规模较大"} · 中`, detail: "体量不小，但缺少融资 / 上市信息，实力需进一步核实" };
  }
  if (scale.bucket === "中型" || insured >= 100) {
    return { bucket: "中", label: `${fin || "中型规模"} · 中`, detail: "中等体量，建议结合参保人数与注册资本判断" };
  }
  if (scale.bucket === "小型") {
    return { bucket: "弱", label: `${fin || "小型规模"} · 弱`, detail: "体量偏小，重点关注现金流、社保与裁员风险" };
  }
  return { bucket: "未知", label: "未知", detail: "缺少规模与融资信息，建议先做工商背调" };
}

function classifyCompanyReputation(job, intel) {
  const riskScore = Number(job.risk_score || 0);
  const rep = intel?.reputation || {};
  const negatives = Array.isArray(rep.negative_tags) ? rep.negative_tags.filter(Boolean) : [];
  const hasIntel = Boolean(intel && Object.keys(intel).length);
  // Thresholds mirror the app's own risk zones (RED >= 60, YELLOW >= 30) so this tab never
  // contradicts the risk badge on the job. hit_background_check is informational only
  // ("仅提示不扣分" in scoring) and must not count as a risk signal here.
  if (negatives.length || riskScore >= 60) {
    return {
      bucket: "注意",
      label: `风险分 ${riskScore} · 注意`,
      detail: negatives.length ? `舆情预警：${negatives.join("、")}` : "风险分已进入红区，入职前需重点核实",
    };
  }
  if (riskScore >= 30) {
    return { bucket: "一般", label: `风险分 ${riskScore} · 一般`, detail: "存在少量风险信号，建议面试时确认加班与社保" };
  }
  // risk_score is NOT NULL with a baseline of 10, so a bare 10 with no intel means "not looked
  // at yet"; a real 0 is an evaluated low-risk company and must not read as unknown.
  if (riskScore > 0 && riskScore <= 10 && !hasIntel && !negatives.length) {
    return { bucket: "未知", label: "未知", detail: "尚无风险数据，建议点「联网深查」或下方入口核实" };
  }
  return { bucket: "良好", label: `风险分 ${riskScore} · 良好`, detail: "暂未发现明显负面信号，仍建议查员工口碑" };
}

function describeCompanyNature(job) {
  const fin = String(job.financing || "").trim();
  if (/国企|央企|事业单位|国有/.test(fin)) return { value: fin || "国有", note: "国资 / 体制内背景，稳定性较强" };
  if (/外资|外商|合资/.test(fin)) return { value: fin, note: "外资 / 合资背景，流程规范但决策链较长" };
  if (/上市|IPO/.test(fin)) return { value: `${fin}（上市）`, note: "上市公司，信息披露相对透明" };
  if (fin) return { value: fin, note: "民营 / 市场化主体，需结合融资阶段判断稳定性" };
  return { value: "未知", note: "岗位记录未提供公司性质或融资信息，建议查工商信息" };
}

function buildCompanyEvaluationPoints(job, intel, settings, scale, industry, strength, reputation) {
  const jdText = `${job.job_title || ""}\n${job.jd_text || ""}\n${job.company_intro || ""}`;
  const hit = (re) => re.test(jdText);
  const credit = intel?.credit || {};
  const insuredText = credit.insured_count != null ? `${credit.insured_count} 人` : "未知";
  const salaryText = String(job.salary_range || "").trim();
  const salaryNums = (salaryText.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  const salaryLow = salaryNums.length ? Math.min(...salaryNums.slice(0, 2)) : 0;
  const salaryHigh = salaryNums.length >= 2 ? Math.max(...salaryNums.slice(0, 2)) : salaryLow;
  const targetMin = Number(settings?.target_salary_min_k || 0);

  const scaleStatus = scale.bucket === "大型" ? "good" : scale.bucket === "中型" ? "fair" : scale.bucket === "小型" ? "warn" : "unknown";
  const matchStatus = industry.bucket === "同行业" ? "good" : industry.bucket === "相关行业" ? "fair" : industry.bucket === "跨行业" ? "warn" : "unknown";
  const strengthStatus = strength.bucket === "强" ? "good" : strength.bucket === "中" ? "fair" : strength.bucket === "弱" ? "warn" : "unknown";
  const reputationStatus = reputation.bucket === "良好" ? "good" : reputation.bucket === "一般" ? "fair" : reputation.bucket === "注意" ? "warn" : "unknown";

  let overtimeStatus = "unknown";
  let overtimeText = "岗位记录未提及作息，面试时确认是否双休、是否有大小周。";
  // Check the positive branch first: negated phrases like "不加班 / 禁止加班" contain "加班" and
  // would otherwise always fall into the warn branch below.
  if (hit(/双休|弹性工作|不加班|无需加班|禁止加班|杜绝加班|严禁加班|不提倡加班|拒绝加班|965|work.?life/i)) {
    overtimeStatus = "good";
    overtimeText = "JD 提及双休 / 弹性作息，但仍建议向在职员工核实真实下班时间。";
  } else if (hit(/大小周|单休|996|995|007|加班|轮班|排班|值班|倒班/)) {
    overtimeStatus = "warn";
    overtimeText = "JD / 公司简介出现「加班、大小周、单休、轮班」等字样，面试务必确认实际作息与调休。";
  }

  let salaryStatus = "unknown";
  let salaryNote = "薪资结构未知，建议用下方「薪资水平」提示词做市场对标。";
  if (salaryText) {
    if (targetMin && salaryHigh && salaryHigh < targetMin) {
      salaryStatus = "warn";
      salaryNote = `${salaryText} 上限低于你的期望 ${targetMin}K，谈薪空间可能有限。`;
    } else if (/提成|绩效|佣金|奖金包/.test(salaryText) && !/无责底薪/.test(salaryText)) {
      salaryStatus = "fair";
      salaryNote = `${salaryText} 含绩效 / 提成成分，需确认底薪占比与兑现条件。`;
    } else if (/K/i.test(salaryText) && salaryLow >= targetMin) {
      salaryStatus = "good";
      salaryNote = `${salaryText} 达到你的期望区间，仍需确认是全额底薪还是含绩效。`;
    } else {
      salaryStatus = "fair";
      salaryNote = `${salaryText}，建议对比同城同岗位分位并问清薪资构成。`;
    }
  }

  let outsourceStatus = "good";
  let outsourceText = "JD、公司名称与行业均未出现外包 / 派遣 / 驻场字样。";
  if (/外包|派遣|驻场|劳务|BPO|人力服务|人力资源服务/i.test(`${job.company_name || ""}\n${job.industry || ""}\n${jdText}`)) {
    outsourceStatus = "warn";
    outsourceText = "岗位或公司信息出现外包 / 派遣 / 驻场 / 人力资源服务字样，入职前确认劳动合同主体与甲方。";
  } else if (!job.industry && !job.jd_text) {
    outsourceStatus = "unknown";
    outsourceText = "缺少行业与 JD 信息，无法判断是否外包 / 派遣。";
  }

  let prospectStatus = "unknown";
  let prospectText = "缺少规模 / 融资 / 行业信息，难以判断发展前景。";
  if (strength.bucket === "强" && industry.bucket === "同行业") {
    prospectStatus = "good";
    prospectText = "资本与行业赛道都不错，这段岗位经历对下一份工作有加成。";
  } else if (strength.bucket === "弱" || industry.bucket === "跨行业") {
    prospectStatus = "warn";
    prospectText = "公司体量或行业匹配偏弱，建议把它当作保底选项，先确认业务能否持续。";
  } else if (strength.bucket === "中" || industry.bucket === "相关行业") {
    prospectStatus = "fair";
    prospectText = "公司与行业处于中等水平，发展空间取决于团队与直属领导。";
  }

  const st = (status) => COMPANY_STATUS_META[status]?.text || "未知";
  const summaryText = intel?.summary ? ` 背调摘要：${intel.summary}` : "";

  return [
    {
      title: "规模与稳定性",
      status: scaleStatus,
      statusText: st(scaleStatus),
      text: `规模「${job.scale || "未知"}」判定为${scale.bucket}：${scale.detail}。${credit.insured_count != null ? `工商参保人数约 ${insuredText}。` : ""}`,
      tags: { size: [scale.bucket], strength: [strength.bucket] },
    },
    {
      title: "行业匹配度",
      status: matchStatus,
      statusText: st(matchStatus),
      text: `行业「${job.industry || "未知"}」判定为${industry.bucket}：${industry.detail}。目标岗位方向为「${job.job_title || "未知"}」。`,
      tags: { match: [industry.bucket], strength: [strength.bucket] },
    },
    {
      title: "综合实力",
      status: strengthStatus,
      statusText: st(strengthStatus),
      text: `融资 / 性质「${job.financing || "未知"}」判定为${strength.bucket}：${strength.detail}。${credit.registered_capital ? `注册资本 ${credit.registered_capital}。` : ""}`,
      tags: { strength: [strength.bucket], size: [scale.bucket] },
    },
    {
      title: "口碑与劳动纠纷",
      status: reputationStatus,
      statusText: st(reputationStatus),
      text: `${reputation.detail}${summaryText}`,
      tags: { risk: [reputation.bucket], strength: [strength.bucket] },
    },
    {
      title: "加班文化",
      status: overtimeStatus,
      statusText: st(overtimeStatus),
      text: overtimeText,
      tags: { risk: [reputation.bucket], size: [scale.bucket] },
    },
    {
      title: "薪资构成真实性",
      status: salaryStatus,
      statusText: st(salaryStatus),
      text: salaryNote,
      tags: { strength: [strength.bucket], risk: [reputation.bucket] },
    },
    {
      title: "外包 / 派遣风险",
      status: outsourceStatus,
      statusText: st(outsourceStatus),
      text: outsourceText,
      tags: { match: [industry.bucket], risk: [reputation.bucket] },
    },
    {
      title: "发展前景",
      status: prospectStatus,
      statusText: st(prospectStatus),
      text: prospectText,
      tags: { strength: [strength.bucket], size: [scale.bucket], match: [industry.bucket] },
    },
  ];
}

function buildCompanyPromptContext(job, settings, intel, companyName) {
  return {
    company: companyName || "该公司",
    registered: String(intel?.registered_name || "").trim() || companyName || "未知",
    job: String(job.job_title || "").trim() || "该岗位",
    industry: String(job.industry || "").trim() || "未知行业",
    city: String(job.city || settings?.search_city_name || "").trim() || "所在城市",
    salary: String(job.salary_range || "").trim() || "薪资面议",
    scale: String(job.scale || "").trim() || "规模未知",
    financing: String(job.financing || "").trim() || "融资未知",
    insured: intel?.credit?.insured_count != null ? String(intel.credit.insured_count) : "未知",
  };
}

function fillCompanyPrompt(template, ctx) {
  return String(template).replace(/\{(\w+)\}/g, (m, key) => (ctx[key] != null && ctx[key] !== "" ? String(ctx[key]) : "未知"));
}

function parseExpectedCities(settings) {
  try {
    const list = JSON.parse(settings?.expected_cities || "[]");
    return Array.isArray(list) ? list.filter(Boolean).map(String) : [];
  } catch {
    return [];
  }
}

function buildCompanyTabPayload(job, settings, intel, allJobs) {
  const scale = parseCompanyScale(job.scale);
  const industry = classifyCompanyIndustry(job.industry);
  const strength = classifyCompanyStrength(job, intel);
  const reputation = classifyCompanyReputation(job, intel);
  const nature = describeCompanyNature(job);
  const companyName = String(job.company_name || "").trim() || "未知公司";
  const registeredName = String(intel?.registered_name || "").trim();
  const currentValues = {
    size: scale.bucket,
    match: industry.bucket,
    strength: strength.bucket,
    risk: reputation.bucket,
  };

  const ctx = buildCompanyPromptContext(job, settings, intel, companyName);
  const prompts = COMPANY_PROMPT_LIBRARY.map((tpl, idx) => ({
    idx,
    title: tpl.title,
    tags: tpl.tags,
    text: fillCompanyPrompt(tpl.text, ctx),
  }));
  const points = buildCompanyEvaluationPoints(job, intel, settings, scale, industry, strength, reputation);

  const expectedCities = parseExpectedCities(settings);
  const cityName = String(job.city || settings?.search_city_name || "").trim();
  const isTargetCity = Boolean(
    cityName && (expectedCities.some((c) => cityName.includes(c)) || cityName === String(settings?.search_city_name || ""))
  );
  const targetMin = Number(settings?.target_salary_min_k || 0);
  const targetMax = Number(settings?.target_salary_max_k || 0);
  const salaryText = String(job.salary_range || "").trim();

  const profileItems = [
    {
      label: "公司名称",
      value: companyName,
      note: registeredName && registeredName !== companyName
        ? `工商全称：${registeredName}`
        : registeredName
          ? "招聘名与工商全称一致"
          : "未深查工商全称，可在下方「背景调查入口」核实",
    },
    { label: "人员规模", value: String(job.scale || "").trim() ? `${job.scale} · ${scale.bucket}` : "未知", note: scale.detail },
    { label: "所属行业", value: String(job.industry || "").trim() ? `${job.industry} · ${industry.bucket}` : "未知", note: industry.detail },
    { label: "公司性质 / 融资", value: nature.value, note: nature.note },
    {
      label: "所在城市",
      value: cityName || "未知",
      note: cityName
        ? (isTargetCity ? "目标城市 · 通勤可接受" : "非目标城市 · 需评估通勤或搬迁")
        : "城市未知，建议面试时确认办公地点",
    },
    {
      label: "招聘人",
      value: `${job.recruiter_title || "HR"}${job.recruiter_name ? ` · ${job.recruiter_name}` : ""}`,
      note: `${job.recruiter_active || "活跃度未知"} · 可直接在${platformShortLabel(job.platform)}上沟通，留意是否为猎头或外包`,
    },
    {
      label: "经营口碑",
      value: `风险分 ${Number(job.risk_score || 0)}`,
      note: reputation.detail,
    },
    {
      label: "岗位薪资",
      value: salaryText || "未知",
      note: targetMin ? `你的期望 ${targetMin}-${targetMax || "?"}K，可用下方薪资提示词做市场对标` : "未设置期望薪资，可在设置中补充",
    },
  ];

  const pool = Array.isArray(allJobs) ? allJobs : [];
  const companyKey = job.normalized_company || companyName;
  const sameSize = scale.bucket !== "未知" ? pool.filter((j) => parseCompanyScale(j.scale).bucket === scale.bucket).length : 0;
  const sameIndustry = job.industry ? pool.filter((j) => String(j.industry || "") === String(job.industry)).length : 0;
  const sameCompany = companyKey ? pool.filter((j) => String(j.normalized_company || j.company_name || "") === String(companyKey)).length : 0;
  const historyCount = Array.isArray(job.company_history) ? job.company_history.length : 0;
  const summary = [
    scale.bucket !== "未知" ? `同规模（${scale.bucket}）岗位 ${sameSize} 个` : "同规模岗位：规模未知",
    job.industry ? `同行业（${job.industry}）岗位 ${sameIndustry} 个` : "同行业岗位：行业未知",
    `同公司岗位 ${sameCompany} 个`,
    `本公司沟通记录 ${historyCount} 次`,
    `本岗位风险分 ${Number(job.risk_score || 0)}`,
  ];

  const searchBiz = registeredName || companyName;
  const links = [
    { name: "天眼查", desc: "工商 / 股权 / 司法风险", url: `https://www.tianyancha.com/search?key=${encodeURIComponent(searchBiz)}` },
    { name: "爱企查", desc: "工商 / 参保人数 / 经营异常", url: `https://aiqicha.baidu.com/s?q=${encodeURIComponent(searchBiz)}` },
    { name: "企查查", desc: "行政处罚 / 案件 / 股权穿透", url: `https://www.qcc.com/web/search?key=${encodeURIComponent(searchBiz)}` },
    { name: "职Q 公司点评", desc: "员工点评 / 面试经验 / 公司评分", url: `https://zhiq.zhaopin.com/gongsidianping?keyword=${encodeURIComponent(companyName)}` },
    { name: "脉脉", desc: "在职爆料 / 团队氛围 / 裁员", url: `https://maimai.cn/web/search_center?type=company&query=${encodeURIComponent(companyName)}` },
    { name: "知乎", desc: "真实评价 / 避雷帖 / 行业讨论", url: `https://www.zhihu.com/search?q=${encodeURIComponent(companyName + " 公司 怎么样")}` },
  ];

  const introFull = String(job.company_intro || "").trim();
  return {
    job,
    companyName,
    registeredName,
    scale,
    industry,
    strength,
    reputation,
    nature,
    companyIntro: introFull.length > 160 ? `${introFull.slice(0, 160)}…` : introFull,
    profileItems,
    points,
    prompts,
    links,
    summary,
    currentValues,
  };
}

function companyTagsMatch(tags, filters) {
  return COMPANY_FILTER_GROUPS.every((group) => {
    const selected = filters?.[group.key];
    if (!selected) return true;
    const values = tags?.[group.key];
    return Array.isArray(values) && values.includes(selected);
  });
}

function companyTagBadgesHtml(tags, currentValues) {
  const shortMap = Object.fromEntries(COMPANY_FILTER_GROUPS.map((g) => [g.key, g.short]));
  return Object.entries(tags || {})
    .flatMap(([key, values]) =>
      (Array.isArray(values) ? values : [])
        .filter((v) => v && (!currentValues || currentValues[key] === v))
        .map((v) => `<span class="company-tag">${esc(shortMap[key] || key)} · ${esc(v)}</span>`)
    )
    .join("");
}

function companyPointsHtml(points, currentValues) {
  if (!points.length) {
    return `<div class="company-empty">当前筛选组合下暂无评价要点，点「全部」或「重置筛选」查看全部。</div>`;
  }
  return points
    .map((p) => `
      <div class="company-point">
        <div class="company-point-head">
          <span class="company-point-title">${esc(p.title)}</span>
          <span class="company-status company-status-${esc(p.status)}">${esc(p.statusText)}</span>
        </div>
        <p class="company-point-text">${esc(p.text)}</p>
        <div class="company-point-tags">${companyTagBadgesHtml(p.tags, currentValues)}</div>
      </div>`)
    .join("");
}

function companyPromptsHtml(prompts, currentValues) {
  if (!prompts.length) {
    return `<div class="company-empty">当前筛选组合下暂无提示词，点「全部」或「重置筛选」查看全部。</div>`;
  }
  return prompts
    .map((p) => `
      <div class="company-prompt">
        <div class="company-prompt-head">
          <span class="company-prompt-title">${esc(p.title)}</span>
          <button type="button" class="btn btn-secondary btn-xs company-prompt-copy" data-prompt-idx="${p.idx}">一键复制</button>
        </div>
        <div class="company-prompt-tags">${companyTagBadgesHtml(p.tags, currentValues)}</div>
        <p class="company-prompt-preview">${esc(p.text)}</p>
      </div>`)
    .join("");
}

function companyFilterChipsHtml(filters, currentValues) {
  return COMPANY_FILTER_GROUPS.map((group) => {
    const options = ["", ...group.options];
    return `
      <div class="company-filter-row">
        <span class="company-filter-label">${esc(group.label)}</span>
        <div class="company-filter-chips" data-group="${esc(group.key)}">
          ${options
            .map((value) => {
              const active = (filters?.[group.key] || "") === value;
              const isCurrent = Boolean(value) && currentValues?.[group.key] === value;
              const label = value || "全部";
              return `<button type="button" class="company-chip${active ? " active" : ""}" data-group="${esc(group.key)}" data-value="${esc(value)}" aria-pressed="${active}">${esc(label)}${isCurrent ? '<span class="company-chip-now">当前</span>' : ""}</button>`;
            })
            .join("")}
        </div>
      </div>`;
  }).join("");
}

function renderCompanyTabHtml(payload) {
  const filters = state.companyTabFilters || {};
  const visiblePoints = payload.points.filter((p) => companyTagsMatch(p.tags, filters));
  const visiblePrompts = payload.prompts.filter((p) => companyTagsMatch(p.tags, filters));

  return `
    <div class="company-summary-strip">
      <span class="summary-title">按公司维度</span>
      ${payload.summary.map((s) => `<span class="meta-pill">${esc(s)}</span>`).join("")}
    </div>

    <div class="surface-box">
      <div class="company-section-head">
        <h3>公司画像</h3>
        <span class="muted">来自岗位记录与工商背调，缺失项显示「未知」</span>
      </div>
      <div class="company-profile-grid">
        ${payload.profileItems
          .map(
            (it) => `
          <div class="company-profile-item">
            <span class="company-profile-label">${esc(it.label)}</span>
            <strong class="company-profile-value">${esc(it.value)}</strong>
            <span class="company-profile-note">${esc(it.note)}</span>
          </div>`
          )
          .join("")}
      </div>
      ${payload.companyIntro ? `<p class="company-intro">公司简介：${esc(payload.companyIntro)}</p>` : ""}
    </div>

    <div class="surface-box company-filter-box">
      <div class="company-filter-head">
        <strong>分类筛选</strong>
        <span class="muted">点选分类会同时过滤「评价要点」与「提示词库」；标注「当前」的是该岗位实际分类</span>
        <button type="button" class="btn btn-ghost btn-xs" id="company-filter-reset">重置筛选</button>
      </div>
      ${companyFilterChipsHtml(filters, payload.currentValues)}
    </div>

    <div class="surface-box">
      <div class="company-section-head">
        <h3>评价要点</h3>
        <span class="muted"><strong id="company-points-count">${visiblePoints.length}</strong> 条</span>
      </div>
      <div class="company-points" id="company-points-list">${companyPointsHtml(visiblePoints, payload.currentValues)}</div>
    </div>

    <div class="surface-box">
      <div class="company-section-head">
        <h3>背调提示词库</h3>
        <span class="muted"><strong id="company-prompts-count">${visiblePrompts.length}</strong> 条 · 复制内容会自动带上当前公司 / 岗位上下文</span>
      </div>
      <div class="company-prompts" id="company-prompts-list">${companyPromptsHtml(visiblePrompts, payload.currentValues)}</div>
    </div>

    <div class="surface-box">
      <div class="company-section-head">
        <h3>背景调查入口</h3>
        <span class="muted">新窗口打开 · 搜索词：${esc(payload.registeredName || payload.companyName)}</span>
      </div>
      <div class="company-links">
        ${payload.links
          .map(
            (l) => `<a class="company-link-tile" href="${esc(l.url)}" data-open-https="${esc(l.url)}" rel="noopener noreferrer">
              <span class="company-link-name">${esc(l.name)}<span class="company-link-arrow">↗</span></span>
              <span class="company-link-desc">${esc(l.desc)}</span>
            </a>`
          )
          .join("")}
      </div>
    </div>
  `;
}

function wireCompanyTab(payload) {
  const pane = els.jobInspectorPane;
  if (!pane) return;
  const filters = state.companyTabFilters;
  const pointsBox = pane.querySelector("#company-points-list");
  const promptsBox = pane.querySelector("#company-prompts-list");
  const pointsCount = pane.querySelector("#company-points-count");
  const promptsCount = pane.querySelector("#company-prompts-count");
  if (!pointsBox || !promptsBox) return;

  const bindCopyButtons = () => {
    pane.querySelectorAll("[data-prompt-idx]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = payload.prompts[Number(btn.dataset.promptIdx)];
        if (!item) return;
        try {
          await navigator.clipboard.writeText(item.text);
          const original = btn.textContent;
          btn.textContent = "已复制 ✓";
          setTimeout(() => { btn.textContent = original || "一键复制"; }, 1600);
          els.liveLogLatest.textContent = `已复制「${item.title}」提示词（已带上 ${payload.companyName} 与岗位上下文）`;
        } catch {
          alert("复制失败，请手动选中提示词文本复制");
        }
      });
    });
  };

  const applyFilters = () => {
    const points = payload.points.filter((p) => companyTagsMatch(p.tags, filters));
    const prompts = payload.prompts.filter((p) => companyTagsMatch(p.tags, filters));
    pointsBox.innerHTML = companyPointsHtml(points, payload.currentValues);
    promptsBox.innerHTML = companyPromptsHtml(prompts, payload.currentValues);
    if (pointsCount) pointsCount.textContent = String(points.length);
    if (promptsCount) promptsCount.textContent = String(prompts.length);
    bindCopyButtons();
  };

  // Tauri WebView does not open `target="_blank"` itself, so route these through the backend.
  pane.querySelectorAll(".company-link-tile[data-open-https]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openExternalHttpsUrl(link.dataset.openHttps);
    });
  });

  pane.querySelectorAll(".company-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const group = chip.dataset.group;
      const value = chip.dataset.value || "";
      if (!group) return;
      filters[group] = (filters[group] || "") === value ? "" : value;
      pane.querySelectorAll(`.company-chip[data-group="${group}"]`).forEach((x) => {
        const on = (filters[group] || "") === (x.dataset.value || "");
        x.classList.toggle("active", on);
        x.setAttribute("aria-pressed", String(on));
      });
      applyFilters();
    });
  });

  pane.querySelector("#company-filter-reset")?.addEventListener("click", () => {
    COMPANY_FILTER_GROUPS.forEach((g) => { filters[g.key] = ""; });
    pane.querySelectorAll(".company-chip").forEach((x) => {
      const on = (x.dataset.value || "") === "";
      x.classList.toggle("active", on);
      x.setAttribute("aria-pressed", String(on));
    });
    applyFilters();
  });

  bindCopyButtons();
}

async function renderInspector(fetchFresh = false) {
  if (!state.selectedJobId) {
    els.jobInspectorPane.innerHTML = `<div class="empty-state">在左侧选择一个岗位，即可一键发送打招呼语和图片简历。</div>`;
    return;
  }

  const visibleJobs = getFilteredSortedJobs();
  let job = visibleJobs.find((j) => j.id === state.selectedJobId);
  if (!job) {
    if (visibleJobs.length > 0) {
      state.selectedJobId = visibleJobs[0].id;
      job = visibleJobs[0];
    } else {
      els.jobInspectorPane.innerHTML = `<div class="empty-state">当前分类下暂无岗位。</div>`;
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
  const profilePool = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }))
    : [{ id: getPrimaryProfileId(), name: "主力账号" }];
  const preferredProfile = pickBestProfileForJob(job, tracks, profilePool);

  const matchObj = job.match || {};
  const dims = matchObj.dimensions || {};
  const dimList = [
    dims.work_content || { score: Math.round((job.match_score || 0) * 0.35), max: 35, label: "工作内容重合" },
    dims.tech_stack || { score: Math.round((job.match_score || 0) * 0.25), max: 25, label: "技能栈命中" },
    dims.role_alignment || { score: Math.round((job.match_score || 0) * 0.15), max: 15, label: "方向契合" },
    dims.hard_gate || { score: Math.round((job.match_score || 0) * 0.15), max: 15, label: "资历门槛" },
    dims.project_context || { score: Math.round((job.match_score || 0) * 0.1), max: 10, label: "项目场景" },
  ];

  const applyAdvice = job.apply_advice || matchObj.apply_advice || "REVISE_FIRST";
  const adviceLabel = matchObj.advice_label || ADVICE_LABELS[applyAdvice] || "匹配良好";
  const adviceSummary = matchObj.advice_summary || "";
  const templates = Array.isArray(matchObj.greeting_templates) ? matchObj.greeting_templates : [];
  const intel = job.intel || {};
  const snippets = intel.snippets || [];
  const regName = intel.registered_name || "";
  const credit = intel.credit || {};
  const rep = intel.reputation || {};
  const commute = job.commute || {};
  const lookupEntity = regName || job.company_name;
  const currentPlat = job.platform || "boss";
  const allHist = job.company_history || [];
  const activeHist = allHist.filter((h) => h.status !== "DRAFT");
  const draftHist = allHist.filter((h) => h.status === "DRAFT");
  const sameAccountHistory = activeHist.find((h) => (h.platform || "boss") === currentPlat && (!h.profile_id || h.profile_id === preferredProfile));
  const crossPlatformHistory = activeHist.filter((h) => (h.platform || "boss") !== currentPlat);

  const defaultAutoSend = settings.deliver_auto_send !== "false";
  const defaultSendImg = settings.deliver_send_image !== "false" && resumeImg.exists;
  const imgDeliveryState = job.tailored_resume?.image_delivery || "NONE";
  const alreadyContacted = CONTACTED_STATUSES.has(job.status) || Boolean(sameAccountHistory);
  const crossPlatNames = [...new Set(crossPlatformHistory.map((h) => platformFullLabel(h.platform || "boss")))];

  if (state.companyFilterJobId !== job.id) {
    state.companyFilterJobId = job.id;
    state.companyTabFilters = { size: "", match: "", strength: "", risk: "" };
  }
  const companyPayload = buildCompanyTabPayload(job, settings, intel, state.data?.jobs || []);

  els.jobInspectorPane.innerHTML = `
    <div class="inspector-head">
      <div>
        <h2 class="inspector-title">${esc(job.job_title)} · ${esc(job.company_name)}${regName && regName !== job.company_name ? ` <span class="muted" style="font-size:12px;font-weight:500;">(${esc(regName)})</span>` : ""}</h2>
        <p class="inspector-sub">
          <strong style="color:var(--accent-teal);">${esc(job.salary_range || "薪资面议")}</strong> · ${esc(job.experience_req || "经验不限")} · ${esc(job.education_req || "学历不限")} · ${esc(job.scale || "规模未知")} · ${esc(job.recruiter_title || "HR")} (${esc(job.recruiter_active || "近期活跃")})
        </p>
      </div>
      <div class="inspector-controls">
        ${adviceTagHtml(applyAdvice, job.match_score || 0)}
        ${commuteTagHtml(job)}
        ${zoneTagHtml(job.zone, job.risk_score)}
        <button type="button" class="btn ${job.is_favorite ? "btn-fav-active" : "btn-secondary"} btn-xs" id="insp-fav-btn">${job.is_favorite ? "★ 已收藏" : "☆ 收藏岗位"}</button>
        ${alreadyContacted ? `<button type="button" class="btn btn-primary btn-xs" id="insp-open-followup">💬 连续沟通/回复模板</button>` : ""}
        <button type="button" class="btn btn-secondary btn-xs" id="insp-open-chrome" title="直接用本地 Google Chrome 打开查看 JD，不启动 Ego 引擎">🌐 谷歌看 JD</button>
        <button type="button" class="btn btn-ghost btn-xs" id="insp-open-page" title="使用已登录的 Ego 浏览器打开岗位页">在 Ego 打开</button>
        ${job.filter_status === "FILTERED" ? `<button type="button" class="btn btn-secondary btn-xs" id="insp-restore-btn">放回精选</button>` : `<button type="button" class="btn btn-ghost btn-xs" id="insp-filter-out-btn">移入杂岗</button>`}
        <button type="button" class="btn btn-ghost btn-xs" id="insp-ban-btn">拉黑公司</button>
      </div>
    </div>

    ${job.filter_status === "FILTERED" ? `<div class="alert-strip alert-warn" style="border-radius:8px;"><span><strong>已过滤原因：</strong>${esc(job.filter_reason || "非目标岗位")}</span></div>` : ""}
    ${job.blacklisted ? `<div class="conflict-alert">黑名单公司拦截：${esc(job.blacklisted.company_name)}（${esc(job.blacklisted.reason)}）</div>` : ""}
    ${alreadyContacted ? `<div class="alert-strip alert-info" style="border-radius:8px;"><span><strong>🛡️ 防重复提示：</strong>${CONTACTED_STATUSES.has(job.status) ? "该岗位已处于「" + esc(STATUS_LABELS[job.status] || job.status) + "」" : "该公司此前已用 " + esc(profileDisplayName(sameAccountHistory?.profile_id || preferredProfile)) + " 沟通过（" + esc((sameAccountHistory?.created_at || "").slice(0, 10)) + "）"}；再次点击会先拦截确认，若仅需发送图片简历请点「🖼️ 补发图片简历」。</span></div>` : ""}
    ${crossPlatformHistory.length > 0 ? `<div class="alert-strip alert-warn" style="border-radius:8px;"><span><strong>🌐 跨平台防重复提示：</strong>该公司此前已在 <strong>${esc(crossPlatNames.join("、"))}</strong> 投递过（最近：${esc((crossPlatformHistory[0]?.created_at || "").slice(0, 10))}）；点击打招呼将先弹窗拦截确认，确认后方可跨平台强投。</span></div>` : ""}
    ${draftHist.length > 0 && !alreadyContacted && crossPlatformHistory.length === 0 ? `<div class="alert-strip alert-info" style="border-radius:8px;"><span><strong>✉️ 邮件草稿提示：</strong>163 邮箱中存有该公司的冷邮件草稿（尚未发送，不拦截 Boss 投递）。</span></div>` : ""}

    <div class="inspector-tabs" role="tablist" aria-label="岗位详情切换">
      <button type="button" role="tab" id="itab-match" aria-selected="${state.inspectorTab === "match"}">一键打招呼与岗位详情</button>
      <button type="button" role="tab" id="itab-risk" aria-selected="${state.inspectorTab === "risk"}">公司排雷与回复后追问</button>
      <button type="button" role="tab" id="itab-company" aria-selected="${state.inspectorTab === "company"}">公司评价与背景</button>
    </div>

    <div role="tabpanel" aria-labelledby="itab-match" ${state.inspectorTab === "match" ? "" : "hidden"}>
      <div class="panel-inner">
        <!-- 核心一键打招呼卡片（置顶最顺手） -->
        <section class="greet-action-card">
          <div class="greet-card-head">
            <span class="greet-card-title">
              <span>专属打招呼话术</span>
              <span class="muted" style="font-weight:500;">(<strong id="insp-greeting-len">${(job.custom_greeting || "").length}</strong>/120 字)</span>
            </span>
            <div class="template-chips">
              ${templates
                .map(
                  (t, idx) =>
                    `<button type="button" class="tpl-btn ${t.text === job.custom_greeting ? "active" : ""}" data-tpl-idx="${idx}">${esc(t.label)}</button>`
                )
                .join("")}
              <button type="button" class="btn btn-ghost btn-xs" id="insp-regen-greeting" title="重新生成或切换话术">🔄 换一版</button>
              <button type="button" class="btn btn-ghost btn-xs" id="insp-copy-greeting">复制文字</button>
            </div>
          </div>

          <textarea id="insp-greeting" class="greet-textarea" rows="3" maxlength="120" placeholder="输入或选择打招呼话术...">${esc(job.custom_greeting || "")}</textarea>

          <div class="greet-footer">
            <div class="greet-options">
              <label class="inline-ctrl">
                <span>账号</span>
                <select id="insp-profile-select" class="input-compact">
                  ${profilePool.map((p) => {
                    const tr = tracks.find((t) => t.profile_id === p.id);
                    const qTxt = tr ? ` ${tr.today_delivered}/${tr.daily_limit || 180}` : "";
                    return `<option value="${esc(p.id)}" ${p.id === preferredProfile ? "selected" : ""}>${esc(profileDisplayName(p.id))}${esc(qTxt)}</option>`;
                  }).join("")}
                </select>
              </label>

              <label class="check-label" for="insp-send-img-chk">
                <input type="checkbox" id="insp-send-img-chk" ${defaultSendImg ? "checked" : ""} ${resumeImg.exists ? "" : "disabled"}>
                <span>顺带发图片简历</span>
              </label>
              ${resumeImg.exists
                ? `<button type="button" class="btn-text" id="insp-preview-img-btn" style="color:var(--accent-teal);">预览图片简历</button>`
                : `<button type="button" class="btn-text" id="insp-goto-resume-upload" style="color:var(--yellow-fg);">去上传图片简历 →</button>`}

              <label class="check-label" for="insp-auto-send-chk" title="取消勾选则只填好话术停在聊天页，由你亲自按回车">
                <input type="checkbox" id="insp-auto-send-chk" ${defaultAutoSend ? "checked" : ""}>
                <span>自动发出</span>
              </label>
            </div>

            <div class="greet-cta-group">
              ${resumeImg.exists ? `<button type="button" class="btn btn-secondary btn-sm" id="insp-copy-img-btn" title="复制高清图片简历到剪贴板，在任意聊天框可直接 Ctrl+V 粘贴">📋 复制图片简历</button>` : ""}
              ${(alreadyContacted && imgDeliveryState !== "SENT" && resumeImg.exists)
                ? `<button type="button" class="btn btn-secondary btn-sm" id="insp-send-img-only" ${job.blacklisted ? "disabled" : ""}>🖼️ 补发图片简历</button>`
                : ""}
              <button type="button" class="btn btn-boss btn-lg" id="insp-deliver-main" ${job.blacklisted ? "disabled" : ""}>
                ${alreadyContacted ? "🔁 再次打招呼（已沟通过）" : `💬 一键打招呼${defaultSendImg ? "（附图片简历）" : ""}`}
              </button>
            </div>
          </div>

          ${imgDeliveryState === "PENDING_REPLY" ? `<div class="muted" style="font-size:12px;color:var(--yellow-fg);">💡 上次已成功发出招呼语；因对方回复前 Boss 暂锁首图，待 HR 回复后点击右侧「🖼️ 补发图片简历」或直接 Ctrl+V 即可发出。</div>` : ""}
        </section>

        <!-- 匹配亮点与通勤精简卡 -->
        <div class="verdict-box">
          <div class="verdict-head">
            <strong>匹配度 ${esc(job.match_score || 0)}/100 · ${esc(adviceLabel)}</strong>
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="muted">状态：</span>
              <select id="insp-status-select" class="input-compact" style="padding:3px 8px;font-size:12px;">
                ${Object.entries(STATUS_LABELS).map(([k, v]) => `<option value="${esc(k)}" ${job.status === k ? "selected" : ""}>${esc(v)}</option>`).join("")}
              </select>
            </div>
          </div>
          ${adviceSummary ? `<div class="muted">${esc(adviceSummary)}</div>` : ""}
          <div class="dim-grid">
            ${dimList
              .map((d) => {
                const pct = d.max > 0 ? Math.min(100, Math.round((d.score / d.max) * 100)) : 0;
                return `
                  <div class="dim-card" title="${esc(d.note || "")}">
                    <div class="dim-top">
                      <span class="dim-label">${esc(d.label)}</span>
                      <span class="dim-score">${esc(d.score)}/${esc(d.max)}</span>
                    </div>
                    <div class="dim-bar"><div class="dim-bar-fill" style="width:${pct}%"></div></div>
                  </div>
                `;
              })
              .join("")}
          </div>
          <div style="font-size:12.5px;">
            <strong>命中亮点：</strong>${esc((matchObj.matched_keywords || []).join("、") || "基础软件测试")}
            ${matchObj.missing_must_haves?.length ? `<span style="margin-left:12px;color:var(--yellow-fg);"><strong>JD 额外提及：</strong>${esc(matchObj.missing_must_haves.join("、"))}</span>` : ""}
          </div>
        </div>

        <div class="commute-strip">
          <div>
            <strong>📍 办公地点与通勤：</strong>
            <span>${esc(job.work_address || job.area_district || "暂未获取详细街道")}</span>
            <span class="muted" style="margin-left:8px;">${esc(commute.status === "DONE" ? commute.summary : "点击右侧测算单车+地铁耗时")}</span>
          </div>
          <button type="button" class="btn btn-secondary btn-xs" id="insp-calc-commute" style="flex:none;">测算通勤</button>
        </div>

        <!-- 同屏直接看完整 JD（免切标签页） -->
        <div class="surface-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <h3>岗位职责与要求 (JD)</h3>
            <span class="muted">来源词：${esc(job.matched_query || "-")} · ${esc(fmtTime(job.updated_at || job.created_at))}</span>
          </div>
          <div class="code-box" style="max-height:320px;background:var(--bg-canvas);">${esc(job.jd_text || "暂无详细 JD 文本")}</div>
          <div style="display:flex;gap:8px;align-items:center;">
            <input type="text" id="insp-notes" placeholder="随手记一句跟进备注（如：HR已回、周四下午面试）..." value="${esc(job.notes || "")}">
            <button type="button" class="btn btn-secondary btn-sm" id="insp-save-notes" style="flex:none;">保存备注</button>
          </div>
        </div>
      </div>
    </div>

    <div role="tabpanel" aria-labelledby="itab-risk" ${state.inspectorTab === "risk" ? "" : "hidden"}>
      <div class="panel-inner">
        <div class="surface-box">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
            <strong>企业工商排雷与口碑（风险分 ${esc(job.risk_score)}）</strong>
            <div class="intel-links">
              <a class="btn btn-ghost btn-xs" href="https://aiqicha.baidu.com/s?q=${encodeURIComponent(lookupEntity)}" target="_blank" rel="noreferrer">爱企查</a>
              <a class="btn btn-ghost btn-xs" href="https://www.tianyancha.com/search?key=${encodeURIComponent(lookupEntity)}" target="_blank" rel="noreferrer">天眼查</a>
              <a class="btn btn-ghost btn-xs" href="https://www.zhihu.com/search?q=${encodeURIComponent(lookupEntity + " 怎么样")}" target="_blank" rel="noreferrer">知乎评价</a>
              <button type="button" class="btn btn-secondary btn-xs" id="insp-refresh-intel">联网深查</button>
            </div>
          </div>
          <div style="font-size:12.5px;display:flex;flex-wrap:wrap;gap:8px;">
            <span class="meta-pill">工商全称：${esc(regName || "点击「联网深查」获取")}</span>
            ${credit.established_year ? `<span class="meta-pill">成立：${esc(credit.established_year)}年</span>` : ""}
            ${credit.registered_capital ? `<span class="meta-pill">注册资本：${esc(credit.registered_capital)}</span>` : ""}
            ${credit.paid_capital ? `<span class="meta-pill">实缴：${esc(credit.paid_capital)}</span>` : ""}
            ${credit.insured_count != null ? `<span class="meta-pill">参保：${esc(credit.insured_count)}人</span>` : ""}
            ${rep.negative_tags?.length ? `<span class="zone-tag zone-RED">舆情预警：${esc(rep.negative_tags.join("、"))}</span>` : ""}
          </div>
          <ul class="evidence-list">
            ${(job.evidence || []).map((ev) => `<li>${esc(ev)}</li>`).join("")}
          </ul>
          <p class="muted">结论：${esc(intel.summary || job.intel_summary || "常规企业")}</p>
          ${snippets.length ? `<ul class="evidence-list">${snippets.map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noreferrer">${esc(s.title)}</a><br><span class="muted">${esc(s.snippet)}</span></li>`).join("")}</ul>` : ""}
        </div>

        <div class="surface-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>HR 回复后探底 4 连问（防单休 / 压薪 / 杂活）</strong>
            <button type="button" class="btn btn-secondary btn-xs" id="insp-copy-probe">一键复制 4 问</button>
          </div>
          <div class="code-box" id="insp-probe-text" style="max-height:none;background:var(--bg-canvas);">您好，进一步沟通前想确认几个基础问题方便双向评估：
1. 该岗位日常核心工作主要是软件/AI测试本身，还是会涉及跨岗杂活？
2. 团队目前作息是标准双休吗？
3. 五险一金是入职即按实际薪资还是最低基数缴纳？
4. 薪资 ${esc(job.salary_range || "9-12K")} 是全额固定底薪，还是含绩效浮动？谢谢！</div>
        </div>
      </div>
    </div>

    <div role="tabpanel" aria-labelledby="itab-company" ${state.inspectorTab === "company" ? "" : "hidden"}>
      <div class="panel-inner company-tab">
        ${renderCompanyTabHtml(companyPayload)}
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

  wireCompanyTab(companyPayload);

  const greetingEl = document.getElementById("insp-greeting");
  const lenEl = document.getElementById("insp-greeting-len");
  const sendImgChk = document.getElementById("insp-send-img-chk");
  const autoSendChk = document.getElementById("insp-auto-send-chk");
  const mainDeliverBtn = document.getElementById("insp-deliver-main");

  const updateDeliverBtnText = () => {
    const auto = autoSendChk.checked;
    const withImg = sendImgChk.checked && resumeImg.exists;
    if (alreadyContacted) {
      mainDeliverBtn.textContent = "🔁 再次打招呼（已沟通过）";
      return;
    }
    if (!auto) {
      mainDeliverBtn.textContent = "↗ 跳转聊天页（预填话术）";
    } else if (withImg) {
      mainDeliverBtn.textContent = "💬 一键打招呼（附图片简历）";
    } else {
      mainDeliverBtn.textContent = "💬 一键打招呼";
    }
  };
  sendImgChk.addEventListener("change", updateDeliverBtnText);
  autoSendChk.addEventListener("change", updateDeliverBtnText);
  updateDeliverBtnText();

  greetingEl.addEventListener("input", () => { lenEl.textContent = greetingEl.value.length; });

  els.jobInspectorPane.querySelectorAll("[data-tpl-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.tplIdx);
      const tpl = templates[idx];
      if (!tpl) return;
      greetingEl.value = tpl.text;
      lenEl.textContent = tpl.text.length;
      els.jobInspectorPane.querySelectorAll("[data-tpl-idx]").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  document.getElementById("insp-regen-greeting").addEventListener("click", async () => {
    const curIdx = templates.findIndex((t) => t.text === greetingEl.value.trim());
    const profileId = document.getElementById("insp-profile-select").value;
    if (state.data?.llmConfigured) {
      setWorkerBusy(true, "正在结合 JD 重新生成招呼语...");
      try {
        const res = await api(`/api/jobs/${job.id}/evaluate`, { method: "POST", body: JSON.stringify({ profileId, useLlm: true }) });
        greetingEl.value = res.job?.custom_greeting || greetingEl.value;
        lenEl.textContent = greetingEl.value.length;
        els.liveLogLatest.textContent = "已重新生成专属打招呼话术";
      } finally {
        setWorkerBusy(false);
      }
    } else if (templates.length > 0) {
      const nextTpl = templates[(curIdx + 1) % templates.length];
      greetingEl.value = nextTpl.text;
      lenEl.textContent = nextTpl.text.length;
      els.jobInspectorPane.querySelectorAll("[data-tpl-idx]").forEach((x, i) => x.classList.toggle("active", i === (curIdx + 1) % templates.length));
      els.liveLogLatest.textContent = `已切换至「${nextTpl.label}」话术`;
    }
  });

  document.getElementById("insp-copy-greeting").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(greetingEl.value);
      els.liveLogLatest.textContent = "已复制打招呼话术到剪贴板";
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

  document.getElementById("insp-copy-img-btn")?.addEventListener("click", async () => {
    try {
      await copyResumeImageToClipboard();
      const pasteShortcut = /mac/i.test(navigator.platform) ? "Cmd+V" : "Ctrl+V";
      els.liveLogLatest.textContent = `✅ 已将高清图片简历复制进剪贴板，在聊天框按 ${pasteShortcut} 即可直接粘贴发送！`;
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("insp-copy-probe")?.addEventListener("click", async () => {
    const txt = document.getElementById("insp-probe-text")?.textContent || "";
    try {
      await navigator.clipboard.writeText(txt);
      els.liveLogLatest.textContent = "已复制 HR 探底 4 连问到剪贴板";
    } catch {}
  });

  document.getElementById("insp-status-select").addEventListener("change", async (e) => {
    await api(`/api/jobs/${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: e.target.value, custom_greeting: greetingEl.value.trim() }),
    });
    await refreshState();
  });

  document.getElementById("insp-save-notes").addEventListener("click", async () => {
    const notes = document.getElementById("insp-notes").value;
    await api(`/api/jobs/${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ notes, custom_greeting: greetingEl.value.trim() }),
    });
    await refreshState();
    els.liveLogLatest.textContent = "已保存岗位备注";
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
      els.liveLogLatest.textContent = `🌐 已用 ${res.browser || "Google Chrome"} 打开「${job.company_name} · ${job.job_title}」`;
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("insp-open-page").addEventListener("click", async () => {
    const profileId = document.getElementById("insp-profile-select").value;
    setWorkerBusy(true, `正在用 ${profileId} 打开岗位原网页...`);
    try {
      await api(`/api/jobs/${job.id}/open`, { method: "POST", body: JSON.stringify({ profileId }) });
      els.liveLogLatest.textContent = `已在 Ego (${profileId}) 打开岗位详情页`;
    } catch (err) {
      alert(err.message);
    } finally {
      setWorkerBusy(false);
    }
  });

  document.getElementById("insp-ban-btn").addEventListener("click", async () => {
    if (!confirm(`确定将「${job.company_name}」加入黑名单屏蔽吗？`)) return;
    await api("/api/blacklist", { method: "POST", body: JSON.stringify({ company_name: job.company_name, reason: "工作台拉黑" }) });
    await refreshState();
  });

  document.getElementById("insp-restore-btn")?.addEventListener("click", async () => {
    await api(`/api/jobs/${job.id}/override-filter`, { method: "POST", body: JSON.stringify({ filter_status: "PASS" }) });
    await refreshState();
  });

  document.getElementById("insp-filter-out-btn")?.addEventListener("click", async () => {
    await api(`/api/jobs/${job.id}/override-filter`, { method: "POST", body: JSON.stringify({ filter_status: "FILTERED" }) });
    await refreshState();
  });

  document.getElementById("insp-refresh-intel")?.addEventListener("click", async () => {
    setWorkerBusy(true, "正在联网核查工商、参保与口碑...");
    try {
      await api(`/api/jobs/${job.id}/intel`, { method: "POST" });
      await refreshState();
      await renderInspector(true);
    } finally {
      setWorkerBusy(false);
    }
  });

  document.getElementById("insp-calc-commute")?.addEventListener("click", async () => {
    setWorkerBusy(true, "正在测算单车+地铁通勤耗时...");
    try {
      await api(`/api/jobs/${job.id}/commute`, { method: "POST" });
      await refreshState();
      await renderInspector(true);
    } catch (err) {
      alert(err.message);
    } finally {
      setWorkerBusy(false);
    }
  });

  const executeDelivery = async ({ onlySendImage = false } = {}) => {
    const profileId = document.getElementById("insp-profile-select").value;
    const sameRepeat = !onlySendImage && (CONTACTED_STATUSES.has(job.status) || Boolean(sameAccountHistory));
    const crossRepeat = !onlySendImage && !sameRepeat && crossPlatformHistory.length > 0;
    if (sameRepeat && !confirm(`防重复提醒：当前账号（${profileDisplayName(profileId)}）此前已对「${job.company_name}」沟通过，确认还要再次发送打招呼语吗？\n\n（如果只是补发简历图片，请点取消并直接点击左侧「🖼️ 补发图片简历」）`)) {
      return;
    }
    if (crossRepeat && !confirm(`跨平台防重复提醒：该公司「${job.company_name}」此前已在【${crossPlatNames.join("、")}】投递过，确认还要在 Boss 跨平台补投吗？`)) {
      return;
    }
    const autoSend = onlySendImage ? true : autoSendChk.checked;
    const sendImageResume = onlySendImage ? true : (sendImgChk.checked && resumeImg.exists);

    mainDeliverBtn.disabled = true;
    setWorkerBusy(true, onlySendImage ? `正在用 ${profileId} 补发高清图片简历...` : `正在用 ${profileId} 自动打招呼...`);
    try {
      const res = await api(`/api/jobs/${job.id}/deliver`, {
        method: "POST",
        body: JSON.stringify({
          profileId,
          greetingText: greetingEl.value.trim(),
          autoSend,
          sendImageResume,
          onlySendImage,
          forceRepeat: Boolean(sameRepeat || crossRepeat),
        }),
      });
      if (res.status === "VERIFICATION_REQUIRED") {
        showVerifyBanner(res);
      } else {
        const msg = res.delivery?.message || "已完成打招呼操作";
        els.liveLogLatest.textContent = msg;
        if (res.delivery?.status === "SENT_TEXT_PENDING_IMAGE" && resumeImg.exists) {
          await copyResumeImageToClipboard().catch(() => {});
        }
      }
      await refreshState();
      await renderInspector(true);
    } catch (err) {
      alert(err.message);
    } finally {
      setWorkerBusy(false);
      mainDeliverBtn.disabled = false;
    }
  };

  mainDeliverBtn.addEventListener("click", () => executeDelivery({ onlySendImage: false }));
  document.getElementById("insp-send-img-only")?.addEventListener("click", () => executeDelivery({ onlySendImage: true }));
}

// ============================================================================
// VIEW 2: Boss-Style Online Resume + Modal Editor + Image Resume Sidebar
// ============================================================================
function renderResumes() {
  const { resumes, tracks, settings, resume_image: resumeImg = { exists: false } } = state.data;
  const primaryKey = settings?.primary_resume_track || "A";
  const r = resumes.find((x) => x.track_key === primaryKey) || resumes[0] || {
    track_key: "A",
    candidate_name: "候选人",
    years_label: "1年经验",
    summary: "",
    skills: [],
    experiences: [],
    projects: [],
    education: [],
  };
  const profilesList = tracks.length
    ? tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }))
    : (state.egoProfiles.length ? state.egoProfiles : [{ id: getPrimaryProfileId(), name: "主力账号" }]);

  const avatarChar = (r.candidate_name || "简").trim().slice(0, 1);
  const degreeTxt = r.education?.[0]?.degree || "本科";
  const kbTxt = resumeImg.exists ? `${Math.max(1, Math.round((resumeImg.bytes || 0) / 1024))} KB` : "";

  els.resumesContainer.innerHTML = `
    <!-- Left: Boss-style Online Resume Sheet -->
    <div class="boss-resume-sheet">
      <div class="boss-sheet-topbar">
        <span class="boss-sheet-topbar-title">我的在线简历 · 最近同步 ${esc(r.synced_at ? fmtTime(r.synced_at) : "本地保存")}</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <select id="boss-sync-profile-sel" class="input-compact" aria-label="选择Boss账号读取">
            ${profilesList.map((p) => `<option value="${esc(p.id)}">从 ${esc(p.name)} (${esc(p.id)}) 拉取</option>`).join("")}
          </select>
          <button type="button" class="btn btn-secondary btn-xs" id="btn-boss-sync-now">从 Boss 同步最新</button>
          <button type="button" class="btn btn-ghost btn-xs" id="btn-rescore-from-resume">重算全部岗位匹配分</button>
        </div>
      </div>

      <div class="boss-sheet-body">
        <!-- 1. Base Info Hero -->
        <section class="boss-hero">
          <div class="boss-hero-main">
            <div class="boss-hero-name-row">
              <h2 class="boss-hero-name">${esc(r.candidate_name || "未填写姓名")}</h2>
              <button type="button" class="boss-link-btn" data-edit-sec="base">编辑</button>
            </div>
            <div class="boss-hero-meta">
              <span>💼 ${esc(r.years_label || "1年经验")}</span>
              <span>·</span>
              <span>🎓 ${esc(degreeTxt)}</span>
              <span>·</span>
              <span>🟢 在职-考虑机会 / 最快一周到岗</span>
            </div>
          </div>
          <div class="boss-avatar" aria-hidden="true">${esc(avatarChar)}</div>
        </section>

        <!-- 2. Summary / Advantage -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">个人优势</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="summary">编辑</button>
          </div>
          <div class="boss-summary-text">${esc(r.summary || "点击右上角「编辑」补充个人核心优势，或直接从 Boss 同步。")}</div>
        </section>

        <!-- 3. Skills -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">核心技能标签</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="skills">编辑</button>
          </div>
          <div class="boss-skill-pills">
            ${(r.skills || []).length
              ? r.skills.map((s) => `<span class="boss-skill-pill">${esc(s)}</span>`).join("")
              : `<span class="muted">暂无技能标签</span>`}
          </div>
        </section>

        <!-- 4. Work Experience -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">工作经历</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="work-add">+ 添加工作经历</button>
          </div>
          <div class="boss-entry-list">
            ${(r.experiences || []).length
              ? r.experiences.map((e, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(e.company || "未命名公司")}</span>
                      <span class="boss-entry-role">${esc(e.role || "")}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(e.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="work" data-idx="${idx}">编辑</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="work" data-idx="${idx}">删除</button>
                    </div>
                  </div>
                  <div class="boss-entry-desc">${esc(e.content || "")}</div>
                </div>
              `).join("")
              : `<div class="muted">暂无工作经历</div>`}
          </div>
        </section>

        <!-- 5. Project Experience -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">项目经历</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="proj-add">+ 添加项目经历</button>
          </div>
          <div class="boss-entry-list">
            ${(r.projects || []).length
              ? r.projects.map((p, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(p.name || "未命名项目")}</span>
                      <span class="boss-entry-role">${esc(p.role || "")}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(p.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="proj" data-idx="${idx}">编辑</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="proj" data-idx="${idx}">删除</button>
                    </div>
                  </div>
                  <div class="boss-entry-desc">${esc(p.content || "")}</div>
                </div>
              `).join("")
              : `<div class="muted">暂无项目经历</div>`}
          </div>
        </section>

        <!-- 6. Education -->
        <section class="boss-sec">
          <div class="boss-sec-head">
            <h3 class="boss-sec-title">教育经历</h3>
            <button type="button" class="boss-link-btn" data-edit-sec="edu-add">+ 添加教育经历</button>
          </div>
          <div class="boss-entry-list">
            ${(r.education || []).length
              ? r.education.map((ed, idx) => `
                <div class="boss-entry">
                  <div class="boss-entry-top">
                    <div>
                      <span class="boss-entry-title">${esc(ed.school || "学校名称")}</span>
                      <span class="boss-entry-role">${esc([ed.major, ed.degree].filter(Boolean).join(" · "))}</span>
                    </div>
                    <div class="boss-entry-right">
                      <span>${esc(ed.period || "")}</span>
                      <button type="button" class="boss-link-btn" data-edit-sec="edu" data-idx="${idx}">编辑</button>
                      <button type="button" class="boss-link-btn danger" data-del-sec="edu" data-idx="${idx}">删除</button>
                    </div>
                  </div>
                  ${ed.content ? `<div class="boss-entry-desc">${esc(ed.content)}</div>` : ""}
                </div>
              `).join("")
              : `<div class="muted">暂无教育经历</div>`}
          </div>
        </section>
      </div>
    </div>

    <!-- Right: Attachment & Image Resume Sidebar -->
    <aside class="boss-resume-sider">
      <div class="boss-sider-card">
        <h3>
          <span>🖼️ 图片简历（打招呼专用）</span>
          ${resumeImg.exists ? `<span class="zone-tag zone-GREEN">已就绪</span>` : `<span class="zone-tag zone-YELLOW">待上传</span>`}
        </h3>
        <p class="muted">上传 PDF 简历或图片后，系统自动生成高清长图简历；点击打招呼时可一键发给 HR。</p>

        ${resumeImg.exists
          ? `
            <div class="boss-img-preview-box" id="sider-img-zoom" title="点击放大查看高清图片简历">
              <img id="sider-img-thumb" src="" alt="当前图片简历预览">
              <span class="boss-img-preview-hint">点击放大 (${esc(kbTxt)})</span>
            </div>
          `
          : `<div class="empty-state" style="padding:24px 12px;border:1px dashed var(--border-line);border-radius:8px;">尚未配置图片简历</div>`}

        <input type="file" id="resume-asset-file-input" accept=".pdf,.png,.jpg,.jpeg,.webp" hidden>
        <div class="stack-sm">
          <button type="button" class="btn btn-boss btn-sm" id="btn-upload-resume-asset">📄 上传 PDF / 图片简历</button>
          ${resumeImg.exists ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-copy-resume-img">📋 复制图片到剪贴板</button>` : ""}
          <button type="button" class="btn btn-ghost btn-xs" id="btn-render-from-online">由左侧在线简历生成长图</button>
        </div>
      </div>

      <div class="boss-sider-card">
        <h3>💡 为什么用图片简历？</h3>
        <p class="muted" style="line-height:1.65;">
          Boss 直聘默认需对方点同意才能发 PDF 附件；而聊天窗口的「发送图片」在对方主动打招呼或回复后可直接发出高清大图，HR 手机端点开即看、无需下载，回复率更高。
        </p>
      </div>
    </aside>
  `;

  // Sync from Boss
  document.getElementById("btn-boss-sync-now").addEventListener("click", async () => {
    const profileId = document.getElementById("boss-sync-profile-sel").value;
    setWorkerBusy(true, `正在从 ${profileId} 同步线上简历...`);
    try {
      const res = await api(`/api/resumes/${r.track_key}/sync`, {
        method: "POST",
        body: JSON.stringify({ profileId }),
      });
      if (res.status === "VERIFICATION_REQUIRED") {
        showVerifyBanner(res);
      } else if (res.resume) {
        els.liveLogLatest.textContent = `已从 ${profileId} 同步最新在线简历`;
      }
      await refreshState();
    } catch (err) {
      alert(err.message);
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
    setWorkerBusy(true, `正在处理「${file.name}」并生成高清图片简历...`);
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取本地文件失败"));
        reader.readAsDataURL(file);
      });
      await api("/api/resume-assets/upload", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, dataBase64 }),
      });
      await refreshState();
      els.liveLogLatest.textContent = `✅ 已更新高清图片简历（${file.name}）`;
    } catch (err) {
      alert(`上传生成失败：${err.message}`);
    } finally {
      fileInp.value = "";
      setWorkerBusy(false);
    }
  });

  document.getElementById("btn-copy-resume-img")?.addEventListener("click", async () => {
    try {
      await copyResumeImageToClipboard();
      els.liveLogLatest.textContent = "✅ 已复制高清图片简历到剪贴板";
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btn-render-from-online").addEventListener("click", async () => {
    setWorkerBusy(true, "正在渲染高清长图简历...");
    try {
      await api("/api/resume-assets/generate-from-online", { method: "POST", body: JSON.stringify({}) });
      await refreshState();
      els.liveLogLatest.textContent = "✅ 已生成高清图片简历";
    } catch (err) {
      alert(err.message);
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
      if (!confirm("确定删除这一条记录吗？")) return;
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
    years_label: r.years_label || "1年经验",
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
  els.liveLogLatest.textContent = "已保存简历更新";
}

function openResumeSectionModal(r, type, idx = null) {
  state.editingResumeCtx = { r: structuredCloneResume(r), type, idx };
  let title = "编辑简历";
  let fieldsHtml = "";

  if (type === "base") {
    title = "编辑基本信息";
    fieldsHtml = `
      <label class="field"><span>姓名</span><input type="text" name="candidate_name" value="${esc(r.candidate_name || "")}" required autofocus></label>
      <label class="field"><span>工作经验标签（如：1年经验 / 25届应届生）</span><input type="text" name="years_label" value="${esc(r.years_label || "")}" required></label>
    `;
  } else if (type === "summary") {
    title = "编辑个人优势";
    fieldsHtml = `
      <label class="field"><span>个人优势（建议分点换行填写）</span><textarea name="summary" rows="7" required autofocus>${esc(r.summary || "")}</textarea></label>
    `;
  } else if (type === "skills") {
    title = "编辑核心技能标签";
    fieldsHtml = `
      <label class="field"><span>技能标签（用逗号或顿号分隔）</span><input type="text" name="skills" value="${esc((r.skills || []).join("、"))}" placeholder="Python、Pytest、HTTPX、RAG、Docker" autofocus></label>
    `;
  } else if (type === "work" || type === "work-add") {
    const item = idx != null ? (r.experiences?.[idx] || {}) : { company: "", role: "", period: "2025.06-至今", content: "" };
    title = type === "work-add" ? "添加工作经历" : "编辑工作经历";
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>公司名称</span><input type="text" name="company" value="${esc(item.company || "")}" placeholder="示例科技有限公司" required autofocus></label>
        <label class="field"><span>职位名称</span><input type="text" name="role" value="${esc(item.role || "")}" placeholder="AI应用测试工程师" required></label>
      </div>
      <label class="field"><span>在职时间</span><input type="text" name="period" value="${esc(item.period || "")}" placeholder="2025.06-至今" required></label>
      <label class="field"><span>工作内容与成果</span><textarea name="content" rows="6" required>${esc(item.content || "")}</textarea></label>
    `;
  } else if (type === "proj" || type === "proj-add") {
    const item = idx != null ? (r.projects?.[idx] || {}) : { name: "", role: "", period: "2025.06-至今", content: "" };
    title = type === "proj-add" ? "添加项目经历" : "编辑项目经历";
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>项目名称</span><input type="text" name="name" value="${esc(item.name || "")}" required autofocus></label>
        <label class="field"><span>担任角色</span><input type="text" name="role" value="${esc(item.role || "")}" placeholder="核心QA负责人" required></label>
      </div>
      <label class="field"><span>项目时间</span><input type="text" name="period" value="${esc(item.period || "")}" placeholder="2025.06-至今" required></label>
      <label class="field"><span>项目描述与职责成果</span><textarea name="content" rows="7" required>${esc(item.content || "")}</textarea></label>
    `;
  } else if (type === "edu" || type === "edu-add") {
    const item = idx != null ? (r.education?.[idx] || {}) : { school: "", major: "", degree: "本科", period: "2021-2025", content: "" };
    title = type === "edu-add" ? "添加教育经历" : "编辑教育经历";
    fieldsHtml = `
      <div class="form-grid">
        <label class="field"><span>学校名称</span><input type="text" name="school" value="${esc(item.school || "")}" required autofocus></label>
        <label class="field"><span>专业</span><input type="text" name="major" value="${esc(item.major || "")}" required></label>
        <label class="field"><span>学历</span><input type="text" name="degree" value="${esc(item.degree || "本科")}" required></label>
        <label class="field"><span>时间段</span><input type="text" name="period" value="${esc(item.period || "2021-2025")}" required></label>
      </div>
      <label class="field"><span>在校经历 / 主修课程与荣誉（选填）</span><textarea name="content" rows="4">${esc(item.content || "")}</textarea></label>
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
function renderFunnel() {
  const f = state.data?.funnel;
  if (!f) return;
  const replyRate = f.delivered > 0 ? Math.round((f.replied / f.delivered) * 100) : 0;
  const ivRate = f.delivered > 0 ? Math.round((f.interviews / f.delivered) * 100) : 0;
  els.funnelCards.innerHTML = `
    <div class="funnel-card">
      <strong>精选岗位池</strong>
      <div class="muted">精选保留 ${esc(f.eligible_jobs ?? f.total_jobs)} 条（累计抓 ${esc(f.total_jobs)}）</div>
      <div class="muted">自动过滤杂岗 ${esc(f.filtered_out ?? 0)} 条</div>
    </div>
    <div class="funnel-card">
      <strong>匹配分布</strong>
      <div class="muted">高匹配推荐：${esc(f.direct_apply ?? 0)} 条</div>
      <div class="muted">良好可聊：${esc(f.revise_first ?? 0)} 条</div>
    </div>
    <div class="funnel-card">
      <strong>全平台投递转化</strong>
      <div class="muted">已投 ${esc(f.delivered ?? 0)} · 回复 ${esc(f.replied ?? 0)} (${replyRate}%)${f.drafts ? ` · 草稿 ${esc(f.drafts)}` : ""}</div>
      <div class="muted">约面/笔试 ${esc(f.interviews ?? 0)} (${ivRate}%)</div>
    </div>
  `;

  if (els.platformFunnelStrip) {
    const byPlat = Array.isArray(f.by_platform) ? f.by_platform : [];
    if (byPlat.length === 0) {
      els.platformFunnelStrip.innerHTML = "";
    } else {
      els.platformFunnelStrip.innerHTML = byPlat
        .map((p) => `
          <div class="funnel-card plat-funnel-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              ${platformBadgeHtml(p.platform)}
              <span class="muted" style="font-size:11.5px;">回复率 ${esc(p.reply_rate ?? 0)}%</span>
            </div>
            <div style="font-size:13px;font-weight:600;margin-top:4px;">已投 ${esc(p.delivered ?? 0)}${p.drafts ? ` · 草稿 ${esc(p.drafts)}` : ""}</div>
            <div class="muted" style="font-size:11.5px;">回复 ${esc(p.replied ?? 0)} · 面试 ${esc(p.interviews ?? 0)}${p.unread ? ` · 未读 ${esc(p.unread)}` : ""}</div>
          </div>
        `)
        .join("");
    }
  }

  renderScrapeTelemetry();
}

function renderScrapeTelemetry() {
  const st = state.data?.scrape_telemetry;
  const runs = state.data?.patrol_runs || [];
  if (!st || !els.patrolKpiStrip) return;

  const quotaBadge = st.today_quota_filled
    ? `<span class="zone-tag zone-GREEN" style="margin-left:4px;">今日已满</span>`
    : st.today_ran
      ? `<span class="zone-tag zone-YELLOW" style="margin-left:4px;">进行中/未满</span>`
      : `<span class="meta-pill" style="margin-left:4px;">今日待巡检</span>`;

  els.patrolKpiStrip.innerHTML = `
    <div class="funnel-card">
      <strong>今日巡检进度 ${quotaBadge}</strong>
      <div style="font-size:15px;font-weight:700;">${esc(st.today_patrol_scanned)} / ${esc(st.planned_quota)} 条次</div>
      <div class="muted">${esc(st.keyword_count)} 词 × ${esc(st.profiles_count)} 账号 × ${esc(st.max_per_keyword)} 条/词</div>
    </div>
    <div class="funnel-card">
      <strong>今日新发现岗位</strong>
      <div style="font-size:15px;font-weight:700;">新抓 ${esc(st.today_new_count)} → 留下 ${esc(st.today_new_kept)} 条</div>
      <div class="muted">过滤不符 ${esc(st.today_new_filtered)} 条</div>
    </div>
    <div class="funnel-card">
      <strong>历史累计去重池</strong>
      <div style="font-size:15px;font-weight:700;">累计 ${esc(st.total_jobs)} → 精选 ${esc(st.total_kept)} 条</div>
      <div class="muted">留存率 ${st.total_jobs > 0 ? Math.round((st.total_kept / st.total_jobs) * 100) : 0}%</div>
    </div>
    <div class="funnel-card">
      <strong>9-12K 黄金薪资岗</strong>
      <div style="font-size:15px;font-weight:700;">${esc(st.salary_ideal_count)} 条</div>
      <div class="muted">在岗位页点「9-12K优先」直达</div>
    </div>
  `;

  if (els.patrolRunsTableBody) {
    els.patrolRunsTableBody.innerHTML = runs.length
      ? runs
          .map((r) => {
            const quotaTxt = r.planned_quota ? `${r.scanned_count}/${r.planned_quota}` : `${r.scanned_count}`;
            const statusText = r.status === "OK" ? "完成" : "待验证";
            const modeText = r.mode === "SINGLE" ? "单词快采" : "每日巡检";
            const timeShort = r.finished_at ? fmtTime(r.finished_at).slice(5, 16) : r.run_date;
            return `
              <tr>
                <td><strong>${esc(timeShort)}</strong> <span class="muted">${esc(modeText)}</span></td>
                <td>${esc(quotaTxt)}</td>
                <td>${esc(r.new_count)}</td>
                <td class="num-kept">${esc(r.kept_count)} <span class="num-filt">(/ 滤${esc(r.filtered_count)})</span></td>
                <td><span class="meta-pill">${esc(statusText)}</span></td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="5" class="muted">暂无记录。</td></tr>`;
  }

  if (els.dailyBreakdownTableBody) {
    const days = st.by_day || [];
    els.dailyBreakdownTableBody.innerHTML = days.length
      ? days
          .map((d) => `
            <tr>
              <td><strong>${esc(d.run_date)}</strong></td>
              <td>${esc(d.new_count)} 条</td>
              <td class="num-kept">${esc(d.kept_count)} 条</td>
              <td class="num-filt">${esc(d.filtered_count)} 条</td>
            </tr>
          `)
          .join("")
      : `<tr><td colspan="4" class="muted">暂无记录。</td></tr>`;
  }

  if (els.keywordStatsTableBody) {
    const kws = st.by_keyword || [];
    els.keywordStatsTableBody.innerHTML = kws.length
      ? kws
          .map((k) => {
            const pct = k.total > 0 ? Math.round((k.kept / k.total) * 100) : 0;
            return `
              <tr>
                <td><strong>${esc(k.keyword)}</strong></td>
                <td>${esc(k.total)} 条</td>
                <td class="num-kept">${esc(k.kept)} 条</td>
                <td class="num-filt">${esc(k.filtered)} 条</td>
                <td>${pct}%</td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="5" class="muted">暂无记录。</td></tr>`;
  }
}

function renderBlacklist() {
  const items = state.data?.blacklist || [];
  if (items.length === 0) {
    els.blacklistItems.innerHTML = `<span class="muted">暂无黑名单公司。</span>`;
    return;
  }
  els.blacklistItems.innerHTML = items
    .map((b) => `<span class="blacklist-pill"><span>${esc(b.company_name)}</span><button type="button" data-del-blacklist="${b.id}" aria-label="移除">×</button></span>`)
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
    : tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }));

  els.tracksConfigList.innerHTML = tracks
    .map(
      (t) => `
      <div class="log-item">
        <div class="form-grid">
          <div class="field">
            <span>Boss 主力账号备注名 ${t.breaker_active ? '<strong style="color:var(--red-fg)">(今日防封暂停)</strong>' : ""}</span>
            <input type="text" value="${esc(t.profile_name)}" data-track-name="${esc(t.track_key)}">
          </div>
          <label class="field">
            <span>绑定 Ego 浏览器配置</span>
            <select data-track-profile="${esc(t.track_key)}">
              ${profilesList.map((p) => `<option value="${esc(p.id)}" data-name="${esc(p.name)}" ${p.id === t.profile_id ? "selected" : ""}>${esc(p.name)} (${esc(p.id)})</option>`).join("")}
            </select>
          </label>
          <label class="field">
            <span>每日打招呼安全上限（最高 180）</span>
            <input type="number" min="1" max="180" value="${esc(t.daily_limit || 180)}" data-track-limit="${esc(t.track_key)}">
          </label>
          <div class="right-row">
            <button type="button" class="btn btn-secondary btn-xs" data-save-track="${esc(t.track_key)}">保存账号配置</button>
            ${t.breaker_active ? `<button type="button" class="btn btn-ghost btn-xs" data-clear-breaker="${esc(t.track_key)}">恢复使用</button>` : ""}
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
      const limit = Math.max(1, Math.min(180, Number(els.tracksConfigList.querySelector(`[data-track-limit="${k}"]`).value) || 180));
      await api(`/api/tracks/${k}`, {
        method: "POST",
        body: JSON.stringify({
          profile_id: sel.value,
          profile_name: nameInput.value.trim() || opt?.dataset?.name || sel.value,
          daily_limit: limit,
        }),
      });
      await refreshState();
      els.liveLogLatest.textContent = "已更新 Boss 账号绑定";
    });
  });

  els.tracksConfigList.querySelectorAll("[data-clear-breaker]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/tracks/${btn.dataset.clearBreaker}/clear-breaker`, { method: "POST" });
      await refreshState();
    });
  });

  const form = els.settingsForm;
  const presets = state.data?.profile_presets || [];
  const riskModes = state.data?.risk_modes || [];
  const expModes = state.data?.exp_modes || [];
  const llmPresets = state.data?.llm_presets || [];

  if (form.job_profile_preset && presets.length) {
    form.job_profile_preset.innerHTML = presets
      .map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`)
      .join("");
  }
  if (form.company_risk_mode && riskModes.length) {
    form.company_risk_mode.innerHTML = riskModes
      .map((m) => `<option value="${esc(m.key)}">${esc(m.label)}</option>`)
      .join("");
  }
  if (form.filter_exp_mode && expModes.length) {
    form.filter_exp_mode.innerHTML = expModes
      .map((m) => `<option value="${esc(m.key)}">${esc(m.label)}</option>`)
      .join("");
  }
  const llmPresetSel = document.getElementById("llm-provider-preset");
  if (llmPresetSel && llmPresets.length) {
    llmPresetSel.innerHTML = `<option value="">快速切换模型预设...</option>`
      + llmPresets.map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join("");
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
  if (form.company_risk_mode) form.company_risk_mode.value = settings.company_risk_mode || "balanced";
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
  if (form.custom_include_keywords) form.custom_include_keywords.value = settings.custom_include_keywords || "";
  if (form.custom_exclude_keywords) form.custom_exclude_keywords.value = settings.custom_exclude_keywords || "";
  if (form.custom_smart_tags_text) {
    const tags = Array.isArray(state.data?.smart_tags) ? state.data.smart_tags : [];
    form.custom_smart_tags_text.value = tags.map((t) => `${t.label}: ${(t.keywords || []).join(", ")}`).join("\n");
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
  setFieldIfClean(form.followup_reply_prompt, settings.followup_reply_prompt || state.data?.defaultFollowupPrompt || "");
  const badge = document.getElementById("llm-config-badge");
  if (badge) {
    const ready = Boolean(state.data?.llmConfigured);
    badge.className = `zone-tag ${ready ? "zone-GREEN" : "zone-RED"}`;
    badge.textContent = ready ? "✅ 已保存 Key · 默认 AI 生成回复" : "⚠️ 未保存 Key · 填入后点「测试并保存启用」";
  }
  if (settings.min_hr_active && els.scrapeHrActive) els.scrapeHrActive.value = settings.min_hr_active;
}

const BOSS_STAGE_LABELS = {
  NEW_GREET: "新招呼",
  CHATTING: "仅沟通",
  EXCHANGED: "有交换",
  INTERVIEW: "面试/通知",
  DRAFT: "草稿待发",
  NOT_INTERESTED: "不合适",
};

function buildConversationLedger() {
  const logs = (state.data?.logs || []).filter((l) => l.status === "DELIVERED" || l.status === "DRAFT");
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
    });
  }
  return items;
}

function deliveryConvBadgesHtml(c) {
  const platBadge = platformBadgeHtml(c.platform || "boss");
  const unreadHtml = c.unreadCount > 0 ? `<span class="zone-tag zone-RED">未读 ${esc(c.unreadCount)}</span>` : "";
  const stageColor = c.bossStage === "INTERVIEW" || c.bossStage === "EXCHANGED"
    ? "zone-GREEN"
    : c.bossStage === "NEW_GREET" || c.bossStage === "DRAFT"
      ? "zone-YELLOW"
      : c.bossStage === "NOT_INTERESTED"
        ? "zone-RED"
        : "zone-GREEN";
  const stageText = c.platform !== "boss" && c.platform_stage
    ? c.platform_stage
    : (BOSS_STAGE_LABELS[c.bossStage] || "跟进中");
  const stageBadge = `<span class="zone-tag ${stageColor}">${esc(stageText)}</span>`;
  let materialBadge = "";
  if (c.isDraft) {
    materialBadge = `<span class="meta-pill">✉️ 草稿待发</span>`;
  } else if ((c.platform || "boss") === "boss") {
    materialBadge = c.hasImg
      ? `<span class="zone-tag zone-GREEN">🖼️ 已发送文字+图片</span>`
      : c.hasText
        ? `<span class="meta-pill">📝 已发送文字</span>`
        : `<span class="meta-pill">HR主动发来</span>`;
  }

  return `${platBadge} ${unreadHtml} ${stageBadge} ${materialBadge}`.trim();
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
        ? `熔断：${(ps.breaker_reason || ps.status).slice(0, 18)}`
        : ps.status === "OK"
          ? `正常 ${ps.last_ok_at ? fmtTime(ps.last_ok_at).slice(5) : ""}`
          : ps.status === "ERROR"
            ? "上次异常"
            : "待同步";
      return `
        <div class="plat-health-pill ${broken ? "is-broken" : ""}" title="${esc(ps.breaker_reason || ps.label)}">
          <span class="plat-dot ${dotCls}" aria-hidden="true"></span>
          <strong>${esc(platformShortLabel(ps.platform))}</strong>
          <span class="muted">${esc(statusText)}</span>
          ${broken ? `<button type="button" class="btn btn-ghost btn-xs" style="padding:1px 6px;font-size:11px;" data-clear-plat-breaker="${esc(ps.platform)}">解熔断</button>` : ""}
        </div>
      `;
    })
    .join("")
    + (unnotified.length > 0 ? `<span class="zone-tag zone-YELLOW" style="margin-left:auto;">🔔 ${esc(unnotified.length)} 条未确认新动态</span>` : "");

  els.platformHealthStrip.querySelectorAll("[data-clear-plat-breaker]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/platforms/${encodeURIComponent(btn.dataset.clearPlatBreaker)}/clear-breaker`, { method: "POST", body: "{}" });
        await refreshState();
      } catch (err) {
        alert(err.message);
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
    <div class="funnel-card">
      <strong>全平台会话与投递</strong>
      <div style="font-size:16px;font-weight:700;">${esc(profConvs.length)} 条 <span class="muted" style="font-size:12px;">(${esc(uniqueCompanies)} 家去重企业)</span></div>
      <div class="muted">非Boss已投 ${esc(nonBossCount)} · 邮件草稿 ${esc(draftCount)}</div>
    </div>
    <div class="funnel-card">
      <strong>未读 / 新招呼</strong>
      <div style="font-size:16px;font-weight:700;color:var(--yellow-fg);">未读 ${esc(unreadTotal)} · 新招呼 ${esc(newGreetCount)}</div>
      <div class="muted">支持一键只读同步 5 平台</div>
    </div>
    <div class="funnel-card">
      <strong>Boss 文字 / 图片</strong>
      <div style="font-size:16px;font-weight:700;color:var(--accent-teal);">仅文字 ${esc(textOnlyCount)} · 文字+图片 ${esc(textAndImgCount)}</div>
      <div class="muted">跨平台企业自动标黄去重</div>
    </div>
    <div class="funnel-card">
      <strong>进展节点</strong>
      <div style="font-size:16px;font-weight:700;color:var(--green-fg);">有交换 ${esc(exchangedCount)} · 面试/通知 ${esc(interviewCount)}</div>
      <div class="muted">不合适 ${esc(notIntCount)} 个</div>
    </div>
  `;

  if (els.deliveryProfileFilter) {
    const profiles = [...new Set(convs.map((c) => c.profile_id).filter(Boolean))];
    const prev = state.deliveryProfile || getPrimaryProfileId();
    els.deliveryProfileFilter.innerHTML = `<option value="ALL">全部账号</option>`
      + profiles.map((pid) => `<option value="${esc(pid)}" ${prev === pid ? "selected" : ""}>${esc(profileDisplayName(pid))}</option>`).join("");
  }

  const setCount = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = String(n); };
  setCount("pcnt-all", profConvs.length);
  setCount("pcnt-boss", profConvs.filter((c) => (c.platform || "boss") === "boss").length);
  setCount("pcnt-zhaopin", profConvs.filter((c) => c.platform === "zhaopin").length);
  setCount("pcnt-job51", profConvs.filter((c) => c.platform === "job51").length);
  setCount("pcnt-nowcoder", profConvs.filter((c) => c.platform === "nowcoder").length);
  setCount("pcnt-email163", profConvs.filter((c) => c.platform === "email163").length);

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
    els.deliveriesList.innerHTML = `<p class="muted">当前平台/标签下暂无记录。</p>`;
    return;
  }

  const hasResumeImg = Boolean(state.data?.resume_image?.exists);
  els.deliveriesList.innerHTML = filtered
    .map((c) => {
      const isBoss = (c.platform || "boss") === "boss";
      const canSendImg = Boolean(isBoss && c.job_id && hasResumeImg && !c.hasImg);
      const quoteLabel = c.isDraft
        ? "✉️ 邮件草稿主题："
        : c.lastSender === "ME"
          ? "📤 我方最近发出："
          : c.hrInitiated
            ? "📩 HR主动发来："
            : "📩 对方最新动态：";
      return `
        <article class="delivery-card">
          <div class="delivery-card-head">
            <div>
              <strong>${esc(c.company_name)}</strong>${c.job_title ? ` · <span>${esc(c.job_title)}</span>` : ""}
              ${c.salary_range ? ` <span class="meta-pill">${esc(c.salary_range)}</span>` : ""}
              <span class="muted" style="margin-left:6px;">${esc(profileDisplayName(c.profile_id))} · ${esc(fmtTime(c.created_at))}${c.msgCount > 1 ? ` · 共${esc(c.msgCount)}条动态` : ""}</span>
            </div>
            <div class="delivery-card-badges">
              ${deliveryConvBadgesHtml(c)}
              ${c.job_id ? `
                <select class="input-compact" style="padding:2px 6px;font-size:11.5px;" data-conv-stage="${c.job_id}" aria-label="切换对话阶段">
                  ${Object.entries(BOSS_STAGE_LABELS).map(([k, v]) => `<option value="${k}" ${c.bossStage === k ? "selected" : ""}>${v}</option>`).join("")}
                </select>
              ` : ""}
            </div>
          </div>
          ${c.lastText ? `<div class="delivery-quote"><strong style="color:${c.lastSender === "HR" ? "var(--green-fg)" : "var(--accent-teal)"};">${quoteLabel}</strong>${esc(c.lastText)}</div>` : ""}
          <div class="delivery-card-actions">
            <span class="muted" style="font-size:12px;">${esc(c.detail || "")}</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${c.job_id ? `<button type="button" class="btn btn-primary btn-xs" data-deliv-followup="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">${isBoss ? "💬 连续沟通/回复模板" : "📖 查看动态/生成回复"}</button>` : ""}
              ${isBoss && c.job_id ? `<button type="button" class="btn btn-secondary btn-xs" data-deliv-jump="${c.job_id}">查看岗位详情</button>` : ""}
              ${canSendImg ? `<button type="button" class="btn btn-secondary btn-xs" data-deliv-send-img="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">🖼️ 发送图片简历</button>` : ""}
              ${isBoss && c.job_id ? `<button type="button" class="btn btn-ghost btn-xs" data-deliv-open="${c.job_id}" data-deliv-profile="${esc(c.profile_id)}">在 Ego 打开</button>` : ""}
              ${!isBoss && c.job_url ? `<a class="btn btn-ghost btn-xs" href="${esc(c.job_url)}" target="_blank" rel="noopener noreferrer">↗ 原平台打开</a>` : ""}
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  els.deliveriesList.querySelectorAll("[data-conv-stage]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      await api(`/api/jobs/${sel.dataset.convStage}`, {
        method: "PATCH",
        body: JSON.stringify({ boss_stage: sel.value }),
      });
      await refreshState();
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
      }).catch((err) => alert(err.message));
    });
  });

  els.deliveriesList.querySelectorAll("[data-deliv-send-img]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const jobId = btn.dataset.delivSendImg;
      const pid = btn.dataset.delivProfile;
      setWorkerBusy(true, `正在用 ${pid} 补发高清图片简历...`);
      try {
        const res = await api(`/api/jobs/${jobId}/deliver`, {
          method: "POST",
          body: JSON.stringify({ profileId: pid, onlySendImage: true, autoSend: true, sendImageResume: true }),
        });
        if (res.status === "VERIFICATION_REQUIRED") showVerifyBanner(res);
        else els.liveLogLatest.textContent = res.delivery?.message || "已完成补发图片尝试";
        await refreshState();
      } catch (err) {
        alert(err.message);
      } finally {
        setWorkerBusy(false);
      }
    });
  });
}

function renderDeliveryLogs() {
  const convs = buildConversationLedger();
  if (convs.length === 0) {
    els.deliveryLogsList.innerHTML = `<p class="muted">暂无沟通记录。</p>`;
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
  setWorkerBusy(true, "正在只读同步 5 平台（Boss/智联/51job/牛客/163邮箱）...");
  try {
    const res = await api("/api/deliveries/sync-platforms", {
      method: "POST",
      body: JSON.stringify({ mode: "interactive" }),
    });
    const newCnt = (res.new_events || []).length;
    const brokenList = Object.entries(res.platform_results || {})
      .filter(([, r]) => r.status === "VERIFICATION_REQUIRED" || r.status === "AUTH_EXPIRED")
      .map(([p, r]) => `${platformShortLabel(p)}(${r.status === "AUTH_EXPIRED" ? "需重登" : "需验证"})`);
    const summaryParts = [];
    if (newCnt > 0) summaryParts.push(`发现 ${newCnt} 条新动态/回复`);
    else summaryParts.push("各平台均已是最新状态");
    if (brokenList.length > 0) summaryParts.push(`单平台熔断：${brokenList.join("、")}`);
    const msg = `🌐 全平台只读同步完成：${summaryParts.join("；")}`;
    els.liveLogLatest.textContent = msg;
    alert(msg);
    await refreshState();
  } catch (err) {
    alert(err.message.includes("Not found") ? "当前运行中的旧版服务尚未切服重启，待重启后即可启用全平台同步。" : err.message);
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
  setWorkerBusy(true, "正在从 Boss 聊天列表同步最新对话与 HR 回复...");
  try {
    const res = await api("/api/deliveries/sync-boss", { method: "POST", body: JSON.stringify({}) });
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
    } else {
      const nNew = res.syncedCount || 0;
      const nUpd = res.updatedCount || 0;
      const msg = (nNew > 0 || nUpd > 0)
        ? `🔄 同步完成：新增 ${nNew} 条、更新 ${nUpd} 条最新回复/状态（${(res.matchedCompanies || []).slice(0, 4).join("、")}）`
        : "🔄 同步完成，已是最新状态；如需看完整多轮聊天记录，点卡片上的「💬 连续沟通/回复模板」即可自动拉取。";
      els.liveLogLatest.textContent = msg;
      alert(msg);
    }
    await refreshState();
  } catch (err) {
    alert(err.message);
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

  els.followupModalSub.textContent = `[${platformFullLabel(job.platform)}] ${job.company_name} · ${job.job_title} · 当前状态：${job.platform_stage || STATUS_LABELS[job.status] || job.status}`;
  if (els.followupSyncBtn) els.followupSyncBtn.hidden = !isBoss;
  if (els.followupSendBtn) els.followupSendBtn.hidden = !isBoss;
  if (els.followupSendImgWrap) els.followupSendImgWrap.hidden = !isBoss;
  if (els.followupOpenExtLink) {
    const hasUrl = !isBoss && Boolean(job.job_url && /^https?:\/\//i.test(job.job_url));
    els.followupOpenExtLink.hidden = !hasUrl;
    if (hasUrl) els.followupOpenExtLink.href = job.job_url;
  }
  els.followupImgUnlockPill.textContent = !isBoss
    ? `🔒 ${platformShortLabel(job.platform)} 只读监控模式（复制后去原平台回复）`
    : !hasImgAsset
      ? "未配置图片简历"
      : state.followupCanSendImg
        ? "🖼️ Boss已解锁发图"
        : msgs.some((m) => m.sender === "HR")
          ? "🖼️ HR已回，可尝试发图"
          : "⏳ 对方回复前 Boss 暂锁首图";

  if (msgs.length === 0) {
    els.followupChatThread.innerHTML = isBoss
      ? `<div class="muted" style="text-align:center;margin:auto;">暂无本地缓存对话，点击右上角「🔄 拉取最新 Boss 对话」或在下方手动贴入 HR 回复。</div>`
      : `<div class="muted" style="text-align:center;margin:auto;">当前为 ${esc(platformFullLabel(job.platform))} 只读记录（状态：${esc(job.platform_stage || STATUS_LABELS[job.status] || job.status)}）。${job.custom_greeting ? `<div style="margin-top:8px;text-align:left;"><strong>投递/邮件主题：</strong>${esc(job.custom_greeting)}</div>` : ""}可在下方粘贴 HR 回复生成 3 套参考话术。</div>`;
  } else {
    els.followupChatThread.innerHTML = msgs
      .map((m) => {
        const cleanBody = String(m.text || "").trim();
        const isImgPlaceholder = /^\[图片(?:消息|简历)?\]$/.test(cleanBody);
        const isImg = Boolean(m.imageUrl || m.kind === "image" || isImgPlaceholder);
        // ME = 我, HR = 对方, anything else (SYSTEM / UNKNOWN) is shown as 系统/待确认, never as HR.
        const senderLabel = m.sender === "ME" ? "我" : (m.sender === "HR" ? "HR" : "系统");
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
            ? `<div class="muted" style="font-size:12px;">🖼️ [聊天图片未加载，点击右上角「🔄 拉取最新 Boss 对话」查看原图]</div>`
            : "";
        const showText = cleanBody && !(isImg && isImgPlaceholder);
        return `
          <div class="chat-bubble ${bubbleCls}">
            <div class="chat-bubble-meta">${senderLabel}${m.time ? ` · ${esc(m.time)}` : ""}</div>
            ${showText ? `<div>${esc(cleanBody)}</div>` : ""}${imgHtml}
          </div>
        `;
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
    const modelTag = adv.used_llm
      ? `（${adv.llm_model || "DeepSeek AI"} 实时定制）`
      : "（未启用 AI，暂展示兜底参考）";
    els.followupIntentTitle.textContent = `🎯 识别对方意图：${adv.intent_label || "待分析"}${modelTag}`;
    const noticeHtml = !adv.used_llm && adv.llm_notice
      ? `<div style="margin-top:4px;color:var(--yellow-fg);">${esc(adv.llm_notice)} <button type="button" id="followup-goto-settings-btn" class="btn btn-ghost btn-xs" style="padding:1px 6px;">去填 API Key</button></div>`
      : "";
    els.followupStrategyTip.innerHTML = `${esc(adv.strategy_tip || "")}${noticeHtml}`;
    document.getElementById("followup-goto-settings-btn")?.addEventListener("click", () => {
      els.followupModal?.close();
      switchView("settings");
    });
    const curText = els.followupReplyTextarea.value.trim();
    els.followupTemplatesList.innerHTML = (adv.templates || [])
      .map((t, idx) => `
        <button type="button" class="reply-tpl-card ${curText === t.text ? "active" : ""}" data-followup-tpl="${idx}">
          <div class="reply-tpl-head">
            <span>${esc(t.label)}</span>
            <span class="meta-pill">${esc(t.tag || "参考")}</span>
          </div>
          <div class="muted" style="font-size:12px;line-height:1.45;">${esc(t.text)}</div>
        </button>
      `)
      .join("");
    els.followupTemplatesList.querySelectorAll("[data-followup-tpl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tpl = adv.templates[Number(btn.dataset.followupTpl)];
        if (!tpl) return;
        els.followupReplyTextarea.value = tpl.text;
        els.followupReplyLen.textContent = String(tpl.text.length);
        els.followupTemplatesList.querySelectorAll("[data-followup-tpl]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });
  }

  els.followupSendImgChk.disabled = !hasImgAsset;
  if (els.followupPreviewImgBtn) els.followupPreviewImgBtn.hidden = !hasImgAsset;
  if (!hasImgAsset) els.followupSendImgChk.checked = false;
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

  renderFollowupModalBody();
  if (!els.followupModal.open) els.followupModal.showModal();

  // 若为 Boss 且本地只有 0~1 条记录，自动同步一次真实 Boss 对话记录；非 Boss 保持纯只读
  if ((job.platform || "boss") === "boss" && state.followupMessages.length < 2) {
    await syncFollowupFromBoss({ silentNotFound: true });
    return;
  }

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
  } catch (err) {
    els.followupStrategyTip.textContent = `生成模板失败：${err.message}`;
  }
}

async function syncFollowupFromBoss({ silentNotFound = false } = {}) {
  if (!state.followupJobId) return;
  els.followupSyncBtn.disabled = true;
  els.followupStrategyTip.textContent = "正在自动拉取 Boss 实时完整对话并匹配回复模板...";
  setWorkerBusy(true, "正在从 Boss 拉取真实对话记录并对齐回复模板...");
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
      alert(res.message);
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
  } catch (err) {
    if (!silentNotFound) alert(err.message);
    else els.followupStrategyTip.textContent = `拉取实时对话失败：${err.message}`;
  } finally {
    els.followupSyncBtn.disabled = false;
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
    ? [...(state.followupMessages || []), { sender: "HR", time: "刚才", text: manualLine }]
    : (state.followupMessages || []);
  state.followupMessages = nextMsgs;
  els.followupManualHrInput.value = "";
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
  } catch (err) {
    alert(err.message);
  }
});

els.followupCopyBtn?.addEventListener("click", async () => {
  const txt = els.followupReplyTextarea.value.trim();
  if (!txt) return;
  await navigator.clipboard.writeText(txt);
  els.followupCopyBtn.textContent = "✅ 已复制";
  setTimeout(() => { els.followupCopyBtn.textContent = "📋 复制回复"; }, 1400);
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
  if (!replyText && !sendImageResume) return alert("请先选择或输入回复内容，或勾选图片简历");
  els.followupSendBtn.disabled = true;
  setWorkerBusy(true, "正在通过 Ego 发送跟进回复...");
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
    els.liveLogLatest.textContent = res.delivery?.message || "已发送回复";
    await refreshState();
    renderFollowupModalBody();
    alert(res.delivery?.message || "已发送回复");
  } catch (err) {
    alert(err.message);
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
      ? `☑️ 已按当前排序选中前 ${picked.length} 个待沟通岗位`
      : "当前筛选条件下暂无可批量打招呼的待沟通岗位";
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
    els.liveLogLatest.textContent = `⭐ 已批量收藏 ${res.updated ?? ids.length} 个岗位，点击顶部「⭐ 已收藏」即可集中查看`;
  } catch (err) {
    alert(`批量收藏失败：${err.message}`);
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
    els.batchProgressText.textContent = "⏹️ 正在停止批量投递，当前条完成后将中止队列...";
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

  const templateStyle = els.batchTemplateStyle?.value || "auto";
  const styleLabel = els.batchTemplateStyle?.selectedOptions?.[0]?.textContent || templateStyle;
  const profileId = els.batchProfileSelect?.value || getPrimaryProfileId();
  const sendImageResume = Boolean(els.batchSendImgChk?.checked && state.data?.resume_image?.exists);

  if (!confirm(`确认按「${styleLabel}」批量打招呼这 ${targets.length} 个岗位吗？\n\n系统会自动低速间隔 4.5~7.5 秒发送，遇到已沟通过或黑名单公司将自动跳过，遇到验证立即暂停。`)) {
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
        if (els.batchProgressText) els.batchProgressText.textContent = `⏭️ ${stepLabel}：黑名单或此前已沟通，已自动防重跳过`;
        continue;
      }

      setWorkerBusy(true, `批量打招呼 ${stepLabel} (${profileId})`);
      if (els.batchProgressText) els.batchProgressText.textContent = `🚀 正在投递 ${stepLabel}（话术：${styleLabel}，账号：${profileDisplayName(profileId)}）...`;

      try {
        const res = await api(`/api/jobs/${latestJob.id}/deliver`, {
          method: "POST",
          body: JSON.stringify({
            profileId,
            templateStyle,
            autoSend: true,
            sendImageResume,
          }),
        });
        if (res.status === "VERIFICATION_REQUIRED") {
          verifyHalted = true;
          showVerifyBanner(res);
          if (els.batchProgressText) els.batchProgressText.textContent = `⚠️ ${stepLabel} 触发验证，已停止队列保护账号`;
          break;
        }
        okCount++;
        state.batchSelectedIds.delete(latestJob.id);
        els.liveLogLatest.textContent = `${stepLabel}：${res.delivery?.message || "已发出"}`;
        await refreshState();
      } catch (err) {
        if (/防重复|黑名单/.test(err.message)) {
          skippedCount++;
          state.batchSelectedIds.delete(latestJob.id);
        } else {
          failedCount++;
          if (els.batchProgressText) els.batchProgressText.textContent = `❌ ${stepLabel} 失败：${err.message}`;
          if (/防封熔断|安全上限/.test(err.message)) break;
        }
      }

      if (i < targets.length - 1 && !state.batchAbortRequested && !verifyHalted) {
        const waitMs = 4500 + Math.floor(Math.random() * 3000);
        if (els.batchProgressText) els.batchProgressText.textContent = `⏳ 已完成 ${okCount} 条，防风控冷却 ${(waitMs / 1000).toFixed(1)}s 后继续下一条...`;
        await sleep(waitMs);
      }
    }
  } finally {
    state.batchRunning = false;
    state.batchQuickLimit = null;
    setWorkerBusy(false);
    await refreshState();
    const summary = verifyHalted
      ? `⚠️ 批量队列因安全验证已暂停：成功 ${okCount} 条、防重跳过 ${skippedCount} 条`
      : state.batchAbortRequested
        ? `⏹️ 已手动停止批量投递：成功 ${okCount} 条、跳过 ${skippedCount} 条、失败 ${failedCount} 条`
        : `✅ 批量投递完成：成功 ${okCount} 条、防重/黑名单跳过 ${skippedCount} 条、失败 ${failedCount} 条${failedCount > 0 ? "\n\n可切到「投递记录」Tab 查看每条原因，并点「🔄 重选失败岗」一键重投。" : ""}`;
    if (els.batchProgressText) els.batchProgressText.textContent = summary;
    els.liveLogLatest.textContent = summary;
    alert(summary);
  }
});

document.getElementById("btn-retry-failed")?.addEventListener("click", () => {
  const ids = getRetryableFailedJobIds();
  if (ids.length === 0) {
    alert("当前没有可重试的失败岗位。");
    return;
  }
  state.batchMode = true;
  state.batchSelectedIds = new Set(ids);
  document.querySelectorAll(".seg-btn[data-filter]").forEach((b) => {
    b.classList.toggle("active", b.dataset.filter === "ALL");
  });
  state.activeFilter = "ALL";
  const retryBtn = document.getElementById("btn-retry-failed");
  if (retryBtn) retryBtn.hidden = true;
  updateBatchBarUi();
  renderJobList();
  renderInspector(true);
  els.liveLogLatest.textContent = `🔄 已选中 ${ids.length} 个此前失败岗位，确认话术与账号后点右侧「批量一键打招呼」即可重试`;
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

els.btnSaveWatchlist.addEventListener("click", async () => {
  await api("/api/settings", {
    method: "POST",
    body: JSON.stringify({ watchlist_keywords: JSON.stringify(state.watchlist) }),
  });
  await refreshState();
  els.liveLogLatest.textContent = `已保存 ${state.watchlist.length} 个默认巡检词`;
});

// GitHub Update Flow
async function checkUpdates({ openModal = false, silent = false } = {}) {
  if (openModal) {
    els.updateStatusText.textContent = "正在连接 GitHub Releases 检查更新...";
    els.updateNotesBox.hidden = true;
    els.updateProgressWrap.hidden = true;
    els.btnApplyUpdate.hidden = true;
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
    if (info.has_update) {
      els.updateBannerTitle.textContent = `发现新版本 v${info.latest_version}（当前 v${info.current_version}）`;
      els.updateBannerDesc.textContent = info.asset ? `可一键下载安装 (${info.asset.name})` : "点击查看更新说明";
      els.updateBanner.hidden = false;
    }
    if (openModal || !silent) {
      els.updateStatusText.textContent = info.message;
      if (info.release_notes) {
        els.updateNotesBox.textContent = info.release_notes;
        els.updateNotesBox.hidden = false;
      }
      const canApply = Boolean(info.has_update && info.asset?.download_url);
      els.btnApplyUpdate.hidden = !canApply;
      if (canApply) {
        const mode = info.install_mode || "";
        els.btnApplyUpdate.textContent =
          mode === "portable"
            ? "立即下载并原地替换重启"
            : mode === "installer"
              ? "立即下载并启动安装升级"
              : mode === "dmg"
                ? "下载并打开新版 DMG"
                : "下载新版更新包";
      }
      if (!els.updateModal.open && !silent) els.updateModal.showModal();
    }
  } catch (err) {
    if (openModal) els.updateStatusText.textContent = `检查更新出错：${err.message}`;
  }
}

els.btnCheckUpdate.addEventListener("click", () => checkUpdates({ openModal: true }));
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
  if (!info?.asset?.download_url) return;
  els.btnApplyUpdate.disabled = true;
  els.updateProgressWrap.hidden = false;
  els.updateProgress.value = 0;
  els.updateProgressLabel.textContent = `正在下载 ${info.asset.name}...`;
  els.updateStatusText.textContent =
    info.install_mode === "portable"
      ? "正在下载新版便携程序，完成后自动退出、原地替换并重启（数据目录不受影响）..."
      : "正在下载更新包，完成后将自动启动安装...";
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
    els.updateProgressLabel.textContent = "下载完成 100%";
    els.updateStatusText.textContent =
      res.message || (res.should_exit ? "更新包已就绪，正在退出并启动新版..." : "更新包已下载并打开。");
    if (!res.should_exit) {
      els.btnApplyUpdate.disabled = false;
    }
  } catch (err) {
    els.updateStatusText.textContent = `更新失败：${err.message}`;
    els.btnApplyUpdate.disabled = false;
  }
});

// Patrol & Quick Scrape & Re-score
els.btnPatrol.addEventListener("click", async () => {
  const keywords = [...state.selectedWatchlist];
  if (keywords.length === 0) return alert("请至少勾选 1 个巡检岗位词");
  const modeVal = els.scrapeMode.value || "";
  const scanMode = "single";
  const profileId = modeVal.startsWith("single:") ? modeVal.slice("single:".length) : getPrimaryProfileId();

  setWorkerBusy(true, `正在低速巡检 ${keywords.length} 类岗位...`);
  try {
    const res = await api("/api/jobs/patrol", {
      method: "POST",
      body: JSON.stringify({
        keywords,
        city: els.scrapeCity.value,
        minHrActive: els.scrapeHrActive.value,
        maxPerKeyword: Number(els.scrapeMax.value) || 10,
        scanMode,
        profileId,
      }),
    });
    if (res.status === "VERIFICATION_REQUIRED") {
      showVerifyBanner(res);
    } else {
      els.liveLogLatest.textContent = res.summary || `巡检完成，新增/更新 ${res.savedCount} 条岗位`;
    }
    await refreshState();
  } catch (err) {
    alert(err.message);
  } finally {
    setWorkerBusy(false);
  }
});

els.btnScrape.addEventListener("click", async () => {
  const query = els.scrapeQuery.value.trim() || state.watchlist[0] || "";
  if (!query) {
    alert("请先输入想搜索的岗位关键词（或在巡检词里添加岗位词）");
    els.scrapeQuery.focus();
    return;
  }
  const modeVal = els.scrapeMode.value || "";
  const profileId = modeVal.startsWith("single:")
    ? modeVal.slice("single:".length)
    : getPrimaryProfileId();
  setWorkerBusy(true, `正在采集「${query}」...`);
  try {
    const res = await api("/api/jobs/scrape", {
      method: "POST",
      body: JSON.stringify({
        query,
        city: els.scrapeCity.value,
        minHrActive: els.scrapeHrActive.value,
        maxJobs: Number(els.scrapeMax.value) || 10,
        profileId,
      }),
    });
    if (res.status === "VERIFICATION_REQUIRED") showVerifyBanner(res);
    await refreshState();
  } catch (err) {
    alert(err.message);
  } finally {
    setWorkerBusy(false);
  }
});

els.scrapeQuery.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.btnScrape.click();
  }
});

async function reEvaluateAll() {
  setWorkerBusy(true, "正在按最新简历重算全部岗位匹配分...");
  try {
    const res = await api("/api/jobs/re-evaluate-all", { method: "POST" });
    await refreshState();
    els.liveLogLatest.textContent = `已按最新简历重算全部 ${res.count} 条岗位（精选保留 ${res.passCount} 条）`;
  } catch (err) {
    alert(err.message);
  } finally {
    setWorkerBusy(false);
  }
}

els.btnRecalcAll.addEventListener("click", reEvaluateAll);

els.btnPurgeFiltered.addEventListener("click", async () => {
  const cnt = Number(els.cntFiltered.textContent || 0);
  if (!confirm(`确定清空这 ${cnt} 条已过滤的杂岗吗？`)) return;
  await api("/api/jobs/purge-filtered", { method: "POST" });
  await refreshState();
});

els.btnCalcCommute.addEventListener("click", async () => {
  setWorkerBusy(true, "正在补全办公地址并测算单车+地铁通勤...");
  try {
    const res = await api("/api/jobs/enrich-commute", { method: "POST", body: JSON.stringify({}) });
    await refreshState();
    els.liveLogLatest.textContent = `已完成 ${res.updated} 个精选岗位的通勤测算`;
  } catch (err) {
    alert(err.message);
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

  rawObj.filter_exclude_non_qa = rawObj.job_profile_preset === "qa_ai" && rawObj.filter_exclude_off_domain !== "false" ? "true" : "false";
  if (Number(rawObj.delay_min_ms) < 3000) rawObj.delay_min_ms = "3000";
  await api("/api/settings", { method: "POST", body: JSON.stringify(rawObj) });
  ["llm_base_url", "llm_model", "llm_api_key", "followup_reply_prompt"].forEach((name) => {
    if (els.settingsForm?.[name]) els.settingsForm[name].dataset.dirty = "0";
  });
  await refreshState();
  els.liveLogLatest.textContent = "✅ 设置已保存生效";
});

["llm_base_url", "llm_model", "llm_api_key", "followup_reply_prompt"].forEach((name) => {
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
  els.liveLogLatest.textContent = "✅ AI 模型配置与提示词已保存启用";
}

document.getElementById("btn-save-ai")?.addEventListener("click", async () => {
  const btn = document.getElementById("btn-save-ai");
  if (!btn) return;
  btn.disabled = true;
  try {
    await saveAiConfigOnly();
    alert("✅ AI 模型与提示词已保存！现在打开「连续沟通/回复模板」将默认使用大模型生成回复。");
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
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
  btn.textContent = "测试中...";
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
    alert(`✅ ${res.message || "模型连接成功！"} 已自动保存并设为默认回复引擎。`);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "🔌 测试并保存启用";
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
    els.liveLogLatest.textContent = label ? `⏹️ 已停止「${label}」并释放浏览器，现在可直接打招呼或拉取对话` : "⏹️ 已释放任务锁";
  } catch (err) {
    alert(err.message);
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
    els.liveLogLatest.textContent = p.message;
  } else if (kind === "patrol-progress" && p) {
    if (p.done) {
      refreshState();
      return;
    }
    setWorkerBusy(true, `巡检 [${p.step}/${p.total}] ${p.profileId} · ${p.keyword}`);
    els.liveLogLatest.textContent = `巡检 [${p.step}/${p.total}] ${p.profileId} · ${p.keyword}（已累计 ${p.savedCount ?? 0} 条）`;
  } else if (kind === "verification" && p) {
    showVerifyBanner(p);
  } else if (kind === "update-progress" && p) {
    els.updateProgress.value = p.percent || 0;
    const dlMb = p.downloaded ? (p.downloaded / 1048576).toFixed(1) : "";
    const totalMb = p.total ? (p.total / 1048576).toFixed(1) : "";
    els.updateProgressLabel.textContent = totalMb
      ? `已下载 ${p.percent || 0}%（${dlMb} / ${totalMb} MB）`
      : `已下载 ${p.percent || 0}%`;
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
    els.liveLogLatest.textContent = "✅ 已导出本地备份 JSON";
  } catch (err) {
    alert(`导出失败：${err.message}`);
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
    ? "如：C:\\Users\\你\\.local\\share\\ego\\active_version_dir\\ego-browser.exe"
    : activeOs === "macos"
      ? "如：~/.local/bin/ego-browser 或 /Applications/ego lite.app/Contents/MacOS/ego-browser"
      : "如：~/.local/bin/ego-browser 或 /usr/local/bin/ego-browser";
  const shouldOpenDetails = Boolean(info.ego?.installed || state.data?.settings?.ego_browser_path);
  const installedTip = info.ego?.installed
    ? `<div class="ego-warn-banner">已检测到二进制 <code>${esc(info.ego.bin || "")}</code>，但暂未连上服务：请先打开 <strong>Ego Lite</strong> 客户端完成首次引导再点「重新检测」（旧版本可运行 <code>${esc(upgradeCmd)}</code>）。</div>`
    : "";

  const tabs = [
    { key: "windows", label: "Windows" },
    { key: "macos", label: "macOS" },
    { key: "linux", label: "Linux / 其他环境" },
  ];

  const tabButtons = tabs.map((t) => {
    const sel = t.key === activeOs;
    return `<button type="button" role="tab" class="ego-os-tab" id="${uid}-tab-${t.key}" data-os-tab="${t.key}" aria-selected="${sel ? "true" : "false"}" tabindex="${sel ? "0" : "-1"}">${t.label}</button>`;
  }).join("");

  const winPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="windows" aria-labelledby="${uid}-tab-windows" ${activeOs === "windows" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ol class="ego-steps-list">
          <li>点击上方按钮打开 <strong>lite.ego.app</strong>，下载并运行 Windows 安装程序（若触发 Defender 提示，点「更多信息 → 仍要运行」）。</li>
          <li>打开 <strong>Ego Lite</strong> 并完成首次引导（会自动注册 <code>ego-browser</code>），在里面登录 Boss 等招聘平台。</li>
          <li>回到此处点击「<strong>我装好了，重新检测</strong>」即可自动发现账号配置。</li>
        </ol>
      </div>
    </div>`;

  const macPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="macos" aria-labelledby="${uid}-tab-macos" ${activeOs === "macos" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ol class="ego-steps-list">
          <li>前往 <strong>lite.ego.app</strong> 下载对应芯片（Apple Silicon / Intel）的 DMG，将 <code>ego lite.app</code> 拖入「应用程序」。</li>
          <li>打开 <strong>Ego Lite</strong> 完成首次引导（自动注册 <code>~/.local/bin/ego-browser</code>）；若提示未验证开发者，在「系统设置 → 隐私与安全性」点「仍要打开」。</li>
          <li>登录招聘平台后，回到此处点击「<strong>我装好了，重新检测</strong>」。</li>
        </ol>
      </div>
    </div>`;

  const linuxPanel = `
    <div role="tabpanel" class="ego-os-panel" data-os-panel="linux" aria-labelledby="${uid}-tab-linux" ${activeOs === "linux" ? 'tabindex="0"' : 'hidden="until-found"'}>
      <div class="ego-os-panel-body">
        <ul class="ego-steps-list ego-steps-bullets">
          <li><strong>官方支持说明</strong>：Ego Lite 目前官方安装包主推 Windows / macOS，Linux 暂未提供标准安装器（可前往 <strong>lite.ego.app</strong> 关注后续构建）。</li>
          <li><strong>无 Ego 也能直接用</strong>：点下方「下一步」即可零门槛使用<strong>离线导入 JD、9 赛道 5 维匹配、3 档企业风控、简历编辑、AI 助聊、本地 Chrome 打开 JD 与 <code>--cli</code> 无头模式</strong>。</li>
          <li><strong>自定义二进制</strong>：若本机已有自建或容器版 <code>ego-browser</code>，展开下方填入路径或设置环境变量 <code>EGO_BROWSER_BIN</code> 即可接通。</li>
        </ul>
      </div>
    </div>`;

  return `
    <div class="ego-setup-box">
      <div class="ego-setup-actions">
        <button type="button" class="btn btn-primary btn-xs" data-open-https="${esc(officialUrl)}">↗ 打开 Ego Lite 官网 (lite.ego.app)</button>
        <button type="button" class="btn btn-secondary btn-xs" data-ego-recheck="1">🔄 我装好了，重新检测</button>
        <span class="ego-offline-pill">✓ 不安装也可离线体验筛选与 AI 助聊</span>
      </div>
      ${installedTip}
      <div class="ego-os-tablist" role="tablist" aria-label="按操作系统查看 Ego Lite 配置指引">
        ${tabButtons}
      </div>
      <div class="ego-os-panels">
        ${winPanel}
        ${macPanel}
        ${linuxPanel}
      </div>
      <details class="ego-custom-details" ${shouldOpenDetails ? "open" : ""}>
        <summary>已有 ego-browser 但未自动识别？手动指定路径或环境变量</summary>
        <div class="ego-custom-path-row">
          <input type="text" class="input-compact" data-ego-path-input value="${esc(currentPath)}" placeholder="${esc(pathPlaceholder)}" aria-label="自定义 ego-browser 可执行文件路径">
          <button type="button" class="btn btn-secondary btn-xs" data-ego-save-path="1">保存并重新检测</button>
        </div>
        <div class="muted" style="font-size:11.5px;margin-top:4px;">留空保存可恢复自动探测；也支持启动前设置环境变量 <code>EGO_BROWSER_BIN</code>。</div>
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
        alert(`保存路径失败：${err.message}`);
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
    ? "已就绪"
    : (egoInstalled ? "待唤醒" : (normOs === "linux" ? "离线可用" : "可选 / 未安装"));
  const profilesTxt = info.ego?.profiles?.length
    ? `已识别账号配置：${info.ego.profiles.map((p) => `${p.name || p.id} (${p.id})`).join("、")}`
    : (egoOk ? "Ego 已就绪（首次使用时会在 Ego 内保留登录态）" : "");
  const uid = (targetEl.id || "pf").replace(/[^a-zA-Z0-9_-]/g, "");
  const setupGuideHtml = egoOk ? "" : buildEgoSetupGuideHtml(info, uid, normOs);

  targetEl.innerHTML = `
    <div class="preflight-item status-ok">
      <div class="preflight-main">
        <strong>1. 系统与本地服务内核</strong>
        <span class="muted">当前系统：${esc(osLabel)} (${esc(info.os?.arch || "")}) · 内核：${esc(engineLabel)} · 本机 Chrome ${info.chrome_detected ? "已检测到" : "未检测到（可选）"}</span>
      </div>
      <span class="zone-tag zone-GREEN">正常</span>
    </div>
    <div class="preflight-item preflight-item-col ${egoStatusCls}">
      <div class="preflight-head-row">
        <div class="preflight-main">
          <strong>2. Ego Lite 浏览器引擎（自动抓岗 & 沟通）</strong>
          <span class="muted">${esc(info.ego?.message || "")}</span>
          ${profilesTxt ? `<span class="muted" style="font-size:11.5px;">${esc(profilesTxt)}</span>` : ""}
        </div>
        <span class="zone-tag ${egoTagCls}">${egoTagLabel}</span>
      </div>
      ${setupGuideHtml}
    </div>
    <div class="preflight-item ${info.llm?.configured ? "status-ok" : "status-warn"}">
      <div class="preflight-main">
        <strong>3. 大模型 AI 助聊（可选增强）</strong>
        <span class="muted">${info.llm?.configured ? `已配置模型：${esc(info.llm.model)}` : "未配置 Key：可先使用免费本地规则匹配与回复模板，随时在设置中填入"}</span>
      </div>
      <span class="zone-tag ${info.llm?.configured ? "zone-GREEN" : "zone-YELLOW"}">${info.llm?.configured ? "已启用" : "可选"}</span>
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
  if (targetEl) targetEl.innerHTML = `<div class="log-item muted">正在检测本机环境与 Ego 配置...</div>`;
  try {
    const info = await api(`/api/preflight${probeProfiles ? "?probeProfiles=1" : ""}`);
    if (info.ego?.profiles?.length) {
      state.egoProfiles = info.ego.profiles;
      renderProfileSelectors();
    }
    renderPreflightCards(info, targetEl);
    return info;
  } catch (err) {
    if (targetEl) targetEl.innerHTML = `<div class="conflict-alert">环境检测出错：${esc(err.message)}</div>`;
    return null;
  }
}

async function openPreflightModal(probeProfiles = true) {
  if (!els.preflightModal) return;
  if (!els.preflightModal.open) els.preflightModal.showModal();
  await runPreflightCheck({ probeProfiles, targetEl: els.preflightCards });
}

els.btnOpenPreflight?.addEventListener("click", () => openPreflightModal(true));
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
    btnNext.textContent = obState.egoReady ? "下一步：选择职业赛道 →" : "暂不装 Ego，先用离线模式下一步 →";
  } else if (obState.step === 2) {
    btnNext.textContent = "下一步：账号与 AI 配置 →";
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
        <span class="ob-preset-title">${esc(p.label)}</span>
        <span class="ob-preset-desc">${esc(p.desc)}</span>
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
    expSel.innerHTML = expModes.map((m) => `<option value="${esc(m.key)}">${esc(m.label)}</option>`).join("");
    expSel.value = settings.filter_exp_mode || "all";
  }
  const riskSel = document.getElementById("ob-risk-mode");
  if (riskSel && riskModes.length) {
    riskSel.innerHTML = riskModes.map((m) => `<option value="${esc(m.key)}">${esc(m.label)} — ${esc(m.desc)}</option>`).join("");
    riskSel.value = settings.company_risk_mode || "balanced";
  }
  const minSal = document.getElementById("ob-min-salary");
  if (minSal) minSal.value = settings.filter_min_salary_k ?? "0";
  const tMin = document.getElementById("ob-target-min");
  if (tMin) tMin.value = settings.target_salary_min_k ?? "0";
  const tMax = document.getElementById("ob-target-max");
  if (tMax) tMax.value = settings.target_salary_max_k ?? "0";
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
    const pool = state.egoProfiles.length ? state.egoProfiles : tracks.map((t) => ({ id: t.profile_id, name: t.profile_name }));
    const curPid = tracks[0]?.profile_id || "Profile 1";
    profSel.innerHTML = (pool.length ? pool : [{ id: curPid, name: curPid }])
      .map((p) => `<option value="${esc(p.id)}" ${p.id === curPid ? "selected" : ""}>${esc(p.name || p.id)} (${esc(p.id)})</option>`)
      .join("");
  }
  const limitEl = document.getElementById("ob-daily-limit");
  if (limitEl) limitEl.value = String((state.data?.tracks || [])[0]?.daily_limit || 180);

  const llmSel = document.getElementById("ob-llm-preset");
  const llmBase = document.getElementById("ob-llm-base");
  const llmModel = document.getElementById("ob-llm-model");
  if (llmSel && llmPresets.length) {
    llmSel.innerHTML = llmPresets.map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join("");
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
      home_address: document.getElementById("ob-home-addr")?.value || "",
      profile_id: document.getElementById("ob-profile-select")?.value || "Profile 1",
      daily_limit: Number(document.getElementById("ob-daily-limit")?.value || 180),
      resume_skills: document.getElementById("ob-skills")?.value || "",
      resume_summary: document.getElementById("ob-resume-summary")?.value || "",
      llm_base_url: document.getElementById("ob-llm-base")?.value || "",
      llm_model: document.getElementById("ob-llm-model")?.value || "",
      llm_api_key: document.getElementById("ob-llm-key")?.value || "",
      recalculate: true,
    };
    const res = await api("/api/profile/apply-preset", { method: "POST", body: JSON.stringify(payload) });
    if (res.state) state.data = res.state;
    els.onboardingModal?.close();
    await refreshState();
    els.liveLogLatest.textContent = "✅ 个性化求职画像已就绪！点击左上角「一键每日巡检」即可开始抓取岗位。";
  } catch (err) {
    alert(`保存引导配置失败：${err.message}`);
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
