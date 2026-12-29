import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { I18N_ZH, I18N_EN, makeTranslator } from "../public/i18n-core.js";
import { buildPatrolReviewModel, filterBatchJobs, renderPatrolReviewHtml } from "../public/patrol-review.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFileSync(new URL("../public/" + file, import.meta.url), "utf8");
const html = read("index.html");
const app = read("app.js");
const patrolJs = read("patrol-review.js");
const stylesCss = read("styles.css");
const chatCss = read("chat-review.css");
const patrolCss = read("patrol-review.css");
const plain = value => JSON.parse(JSON.stringify(value));
const t = makeTranslator("zh-CN");

// Run production functions without starting the desktop app, storage, timers or a browser.
function section(start, end) {
  const first = app.indexOf(start);
  const last = app.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, start);
  return app.slice(first, last);
}

function ui(extra = {}) {
  const ctx = vm.createContext({
    state: {}, t, esc: value => String(value).replaceAll("<", "&lt;"),
    ...extra,
  });
  vm.runInContext([
    section("const PLATFORM_META =", "function statusLabel("),
    section("const APPLY_PLATFORMS =", "async function syncOnePlatform("),
    section("function crEntryMatches(", "function crScopeBaseEntries("),
    section("const SMTP_PRESETS =", 'for (const prefix of ["settings", "ob"])'),
    section("const MCP_SCOPES =", "function renderMcp("),
    section("async function sendTestEmailFromSettings(", "function renderSettings("),
    section("function selectedPlatforms(", "function platformChecks("),
    section("function renderPlatformResults(", 'byId("auto-platform-results").addEventListener'),
    section("async function openExternalHttpsUrl(", "function buildEgoSetupGuideHtml("),
    section("function setOnboardingStep(", "function selectOnboardingPreset("),
  ].join("\n"), ctx);
  return ctx;
}

test("V2 shell keeps the three themes, onboarding, chat, ledger and mail controls", () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  const required = `app-version-tag sidebar-profile-switch sidebar-profile-select sidebar-profile-current
    sidebar-profile-id sidebar-profile-hint legacy-records-notice nav-jobs-count nav-deliveries-count side-a-label side-a-quota side-quota-fill
    side-scrape-retention side-patrol-status worker-pill worker-status-text btn-cancel-task btn-open-onboarding
    btn-check-update theme-toggle-btn theme-toggle-label patrol-drawer filters-drawer job-list-pane job-inspector-pane
    delivery-kpi-strip patrol-kpi-strip funnel-cards quickstart-rail quickstart-steps jobs-empty-hero btn-first-patrol
    btn-first-guide onboarding-modal ob-preflight-summary ob-platform-grid ob-recheck-btn ob-preset-grid ob-watchlist ob-cities
    btn-env-check preflight-modal env-platform-grid env-probe-btn env-probe-time ob-probe-time
    ob-exp-mode ob-min-salary ob-target-min ob-target-max ob-risk-mode ob-skills ob-home-city ob-home-addr ob-amap-key
    ob-profile-select ob-daily-limit ob-resume-summary ob-llm-preset ob-llm-key ob-llm-base ob-llm-model btn-ob-test-llm
    ob-readiness ob-auto-platforms ob-monitor-enabled btn-ob-finish ob-email-provider ob-email-mode ob-email-secret
    btn-ob-save-email btn-ob-test-email delivery-panel-chat delivery-panel-ledger cr-platform-bar
    cr-native-stage-bar btn-sync-full-history monitor-inactive-reason delivery-stage-segmented auto-greet-panel auto-platform-results monitor-status btn-monitor-toggle
    reply-sync-preset reply-sync-minutes reply-sync-platforms auto-greet-platforms email-notify-card email-notify-badge
    email-notify-last-status settings-email-enabled settings-email-user settings-email-to settings-email-interval
    settings-email-daily-time email-smtp-secret-input btn-save-email-secret btn-test-email email-secret-status
    email-notify-status settings-email-provider settings-email-host settings-email-port settings-email-security
    settings-email-mode settings-email-transport ai-mcp-card mcp-client mcp-scope mcp-config btn-copy-mcp`;
  for (const id of required.split(/\s+/)) assert.equal(ids.filter(v => v === id).length, 1, id);
  for (let step = 1; step <= 4; step++) {
    assert.ok(ids.includes("ob-panel-" + step));
    assert.ok(html.includes(`data-ob-step-ind="${step}"`));
  }
  assert.match(html, /<meta name="color-scheme" content="dark light">\s*<script>/);
  for (const theme of ["black-gold", "light", "dark"]) assert.ok(read("styles.css").includes(`[data-theme="${theme}"]`));
  for (const id of ["ob-amap-key", "ob-llm-key", "ob-email-secret", "email-smtp-secret-input"]) {
    const tag = html.match(new RegExp(`<input[^>]+id="${id}"[^>]*>`))?.[0];
    assert.match(tag, /type="password"/);
    assert.doesNotMatch(tag, /\s(?:value|name)=/);
  }
});

test("跳过引导同步关闭，写入失败只提示，不重开", async () => {
  let skip, rejectSave, sent, warning;
  const obState = {};
  const modal = { open: true, close() { this.open = false; } };
  const ctx = vm.createContext({
    t, obState, els: { onboardingModal: modal },
    document: { getElementById: () => ({ addEventListener: (_, fn) => { skip = fn; } }) },
    api(url, options) {
      assert.equal(modal.open, false);
      sent = [url, options.method, JSON.parse(options.body)];
      return new Promise((_, reject) => { rejectSave = reject; });
    },
    showToast(message) { warning = message; },
  });
  vm.runInContext(section('document.getElementById("btn-ob-skip")?.addEventListener', 'document.getElementById("btn-ob-finish")?.addEventListener'), ctx);
  skip();
  assert.equal(obState.dismissed, true);
  assert.deepEqual(sent, ["/api/settings", "POST", { onboarding_completed: true }]);
  rejectSave(new Error("模拟离线"));
  await Promise.resolve();
  assert.match(warning, /模拟离线/);
  assert.equal(modal.open, false);
});

test("保存全部设置防重复提交并区分保存与刷新失败", async () => {
  let resolveSave, calls = 0;
  const messages = [];
  const label = {};
  const btn = { setAttribute() {}, removeAttribute() {}, querySelector: () => label };
  const form = { llm_api_key: { dataset: {} }, amap_api_key: { dataset: {} } };
  const ctx = vm.createContext({
    t, state: {}, document: { querySelector: () => btn },
    els: { settingsForm: form, tracksConfigList: { querySelectorAll: () => [] }, liveLogLatest: {} },
    byId: () => ({ dataset: {}, querySelectorAll: () => [] }),
    collectSettings: () => ({ home_city: "演示市" }),
    renderSidebarProfileSwitch() {},
    api(url, opts) {
      calls++;
      assert.deepEqual([url, opts.method, JSON.parse(opts.body)], ["/api/settings", "POST", { home_city: "演示市" }]);
      return new Promise(resolve => { resolveSave = resolve; });
    },
    refreshState() { throw new Error("模拟刷新失败"); },
    showToast(message) { messages.push(message); },
  });
  vm.runInContext(section("async function saveAllSettings(", 'els.settingsForm.addEventListener("submit"'), ctx);
  const submit = ctx.saveAllSettings;
  const event = { preventDefault() {} };
  const pending = submit(event);
  assert.equal(btn.disabled, true);
  assert.equal(label.textContent, "保存中...");
  await submit(event);
  assert.equal(calls, 1);
  resolveSave({ ok: true });
  await pending;
  assert.equal(btn.disabled, false);
  assert.equal(messages[0], "全部设置已保存");
  assert.match(messages[1], /设置已保存，刷新状态失败/);
  const failed = submit(event);
  resolveSave({ ok: false, error: "模拟写入失败" });
  await failed;
  assert.match(messages[2], /设置保存失败.*模拟写入失败/);
  assert.equal(btn.disabled, false);
});

test("wizard only exposes Finish on step 4 and returns to step 1", () => {
  const nodes = {};
  const get = id => nodes[id] ||= { classList: { toggle() {} } };
  let reviews = 0;
  const ctx = ui({
    obState: {}, document: { getElementById: get, querySelector: get },
    els: { onboardingModal: { querySelector: get } },
    updateOnboardingNavLabels() {}, renderObReview() { reviews++; },
  });
  for (const step of [1, 2, 3, 4, 1]) {
    ctx.setOnboardingStep(step);
    assert.equal(nodes["btn-ob-finish"].hidden, step !== 4);
    assert.equal(nodes["btn-ob-next"].hidden, step === 4);
    for (let n = 1; n <= 4; n++) assert.equal(nodes["ob-panel-" + n].hidden, step !== n);
  }
  assert.equal(reviews, 1);
});

const stages = {
  all: "PENDING_REPLY UNREAD CHATTING INTERVIEW EXCHANGED REJECTED DRAFT",
  boss: "NEW_GREET CHATTING EXCHANGED INTERVIEW NOT_INTERESTED UNREAD",
  zhaopin: "APPLIED VIEWED INTERESTED CHATTING INTERVIEW REJECTED",
  job51: "APPLIED VIEWED INTERESTED CHATTING INTERVIEW REJECTED",
  nowcoder: "APPLIED SCREENING PASSED_SCREEN WRITTEN_TEST INTERVIEW OFFER REJECTED",
  liepin: "APPLIED CHATTING REPLIED INTERVIEW REJECTED",
  email163: "REPLIED WRITTEN_TEST INTERVIEW REJECTED",
  official: "NEW APPLIED INTERVIEW REJECTED",
};

test("native stages preserve server order, tone and local fallback for missing platforms", () => {
  const ctx = ui();
  const labels = new Set();
  for (const [platform, keys] of Object.entries(stages)) {
    const list = ctx.nativeMeta(platform).stages;
    assert.equal(list.map(s => s.key).join(" "), "ALL " + keys);
    labels.add(list.map(s => s.label).join());
  }
  assert.equal(labels.size, 8);
  ctx.state.platformMeta = ctx.buildPlatformMeta({ platforms: [{ platform: "job51", stages: [
    { key: "VIEWED", label: "读取", tone: "success" }, { key: "APPLIED", label: "提交", tone: "neutral" },
  ] }] });
  const bar = ctx.stageBarHtml("job51", "ALL", [{ platform: "job51", platform_stage_key: "VIEWED" }], "cr-native-stage");
  assert.ok(bar.indexOf("VIEWED") < bar.indexOf("APPLIED"));
  assert.match(bar, /VIEWED" data-tone="success".*读取 <span>1/);
  assert.equal(ctx.nativeMeta("boss").stages[1].key, "NEW_GREET");
});

test("switching either tab clears the previous stage and sticky thread, even on overlapping keys", () => {
  const ctx = ui({ crTimeMatch: () => true });
  const rows = Object.keys(stages).slice(1).map(platform => ({
    platform, idKey: platform, jobId: platform, platform_stage_key: "INTERVIEW", boss_stage: "NEW_GREET",
  }));
  const chat = { scope: "all", time: "all" };
  const ledger = {};
  for (const row of rows) {
    Object.assign(chat, { selectedJobId: "old", stickyJobId: "old", nativeStage: "VIEWED" });
    ledger.deliveryFilter = "WRITTEN_TEST";
    ctx.changeNativePlatform(chat, row.platform);
    ctx.changeNativePlatform(ledger, row.platform, true);
    assert.equal(chat.nativeStage, "ALL");
    assert.equal(ledger.deliveryFilter, "ALL");
    assert.equal(chat.selectedJobId, null);
    assert.equal(chat.stickyJobId, null);
    chat.nativeStage = "INTERVIEW";
    chat.stickyJobId = chat.selectedJobId = row.platform === "boss" ? "liepin" : "boss";
    assert.deepEqual(plain(ctx.crVisibleEntries(rows, chat)).map(x => x.platform), [row.platform]);
    assert.deepEqual(rows.filter(r => ctx.matchesNativeStage(r, ledger.deliveryPlatform, "INTERVIEW")), [row]);
    const options = ctx.nativeOptions(row);
    assert.equal(options.includes("NEW_GREET"), row.platform === "boss");
    const patch = plain(ctx.stagePatch(row.platform, "INTERVIEW"));
    assert.equal("boss_stage" in patch, row.platform === "boss");
    assert.equal(patch.platform_stage, ctx.nativeMeta(row.platform).stages.find(s => s.key === "INTERVIEW").label);
  }
  assert.equal(ctx.nativeKey({ boss_stage: "NEW_GREET" }, "liepin"), "");
  assert.throws(() => ctx.stagePatch("email163", "NEW_GREET"));
  const written = { platform: "nowcoder", platform_stage_key: "WRITTEN_TEST", lastSender: "HR" };
  assert.equal(ctx.matchesNativeStage(written, "all", "INTERVIEW"), true);
  assert.equal(ctx.matchesNativeStage(written, "nowcoder", "INTERVIEW"), false);
  assert.equal(ctx.matchesNativeStage(written, "all", "PENDING_REPLY"), true);
  assert.equal(ctx.matchesNativeStage({ ...written, status: "REJECTED" }, "all", "PENDING_REPLY"), false);
  assert.equal(ctx.matchesNativeStage({ platform: "boss", unread: 1 }, "boss", "UNREAD"), true);
});

test("会话列表按真实消息日期/精度排序，sticky 不匹配筛选时不再强插首位", () => {
  const ctx = ui({ crTimeMatch: () => true });
  const mk = (jobId, company, extra) => ({
    jobId, idKey: String(jobId), platform: "boss", company, title: "", platform_stage_key: "",
    messages: [], lastTs: 0, lastDateKey: null, lastTimePrecision: "unknown", ...extra,
  });
  const rows = [
    mk(1, "法本", { lastDateKey: "2026-12-29", lastTimePrecision: "exact", lastTs: 300 }),
    mk(2, "泰科", { lastDateKey: "2026-12-28", lastTimePrecision: "exact", lastTs: 200, listOrder: 2 }),
    mk(3, "经纬", { lastDateKey: "2026-12-28", lastTimePrecision: "date_only", lastTs: 0 }),
    mk(4, "未知", { lastTimePrecision: "unknown", lastTs: 0 }),
    mk(5, "同秒B", { lastDateKey: "2026-12-28", lastTimePrecision: "exact", lastTs: 200, listOrder: 1 }),
    mk(6, "同秒A", { lastDateKey: "2026-12-28", lastTimePrecision: "exact", lastTs: 200, listOrder: 0 }),
  ];
  const st = { scope: "all", platform: "all", nativeStage: "ALL", coreStage: "ALL", time: "all", needsReply: false, aiPending: false, search: "", selectedJobId: 1, stickyJobId: 1, readJobIds: new Set() };
  const sorted = plain(ctx.crVisibleEntries(rows, st));
  assert.deepEqual(sorted.map((e) => e.company), ["法本", "同秒A", "同秒B", "泰科", "经纬", "未知"]);
  // 搜索筛选只匹配泰科时，已选中的法本不应被 sticky 逻辑插到首位。
  const filtered = plain(ctx.crVisibleEntries(rows, { ...st, search: "泰科" }));
  assert.deepEqual(filtered.map((e) => e.company), ["泰科"]);
});

test("SMTP presets, custom public domains and both notification modes serialize independently of secrets", () => {
  const ctx = ui();
  const fields = Object.fromEntries(["provider", "host", "port", "security", "mode", "transport", "secret"].map(k => [k, {}]));
  fields.secret.value = "fictional-only";
  for (const [provider, host] of Object.entries({ 163: "smtp.163.com", qq: "smtp.qq.com", gmail: "smtp.gmail.com", outlook: "smtp.office365.com" })) {
    fields.provider.value = provider;
    ctx.syncSmtpFields(fields, "provider");
    assert.equal(fields.host.value, host);
    assert.equal(fields.port.value, provider === "outlook" ? "587" : "465");
    assert.equal(fields.security.value, provider === "outlook" ? "starttls" : "ssl");
    assert.equal(fields.host.disabled, true);
    for (const mode of ["tiered", "realtime"]) {
      fields.mode.value = mode;
      assert.deepEqual(plain(ctx.serializeSmtp(fields)), { email_smtp_provider: provider, email_notify_mode: mode });
    }
  }
  fields.provider.value = "custom";
  ctx.syncSmtpFields(fields, "provider");
  assert.equal(fields.host.disabled, false);
  for (const domain of ["", "127.0.0.1", "localhost", "mail.internal", "smtp://bad.example.org"]) {
    fields.host.value = domain;
    assert.throws(() => ctx.serializeSmtp(fields));
  }
  fields.host.value = "smtp.example.org";
  fields.security.value = "ssl";
  ctx.syncSmtpFields(fields, "security");
  assert.equal(fields.port.value, "465");
  fields.port.value = "587";
  ctx.syncSmtpFields(fields, "port");
  assert.deepEqual(plain(ctx.serializeSmtp(fields)), {
    email_smtp_provider: "custom", email_notify_mode: "realtime", email_smtp_host: "smtp.example.org",
    email_smtp_port: "587", email_smtp_security: "starttls",
  });
});

test("test email needs confirmation, refreshes mail only, and never retries ambiguous failures", async () => {
  const btn = { dataset: { testRoute: "/api/email-notify/test" } };
  const calls = [];
  let confirm = false, failure = 0, renders = 0;
  const ctx = ui({
    document: { getElementById: () => btn },
    appConfirm: async () => confirm, appAlert() {}, showToast() {},
    state: { data: { settings: {} } },
    renderEmailNotifySettings() { renders++; }, renderQuickstart() {},
    async api(url, opts) {
      if (url === "/api/email-notify/status") return { config: { active: true } };
      calls.push([url, opts.method, JSON.parse(opts.body)]);
      if (failure && url === "/api/email-notify/test") throw Object.assign(new Error("mock"), { status: failure });
    },
  });
  vm.runInContext(section("async function refreshState(", "let jobsRefreshInFlight"), ctx);
  assert.equal(await ctx.sendTestEmailFromSettings(), false);
  assert.equal(calls.length, 0);
  confirm = true;
  assert.equal(await ctx.sendTestEmailFromSettings(), true);
  assert.equal(renders, 1);
  assert.deepEqual(calls, [["/api/email-notify/test", "POST", { confirm: true }]]);
  failure = 502;
  assert.equal(await ctx.sendTestEmailFromSettings(), false);
  assert.equal(calls.length, 2);
  failure = 404;
  assert.equal(await ctx.sendTestEmailFromSettings(), true);
  assert.deepEqual(calls.at(-1), ["/api/settings/email/test", "POST", { confirm: true }]);
});

test("login and recovery links respect desktop URL validation and only fall back on legacy Web", async () => {
  const calls = [], opened = [];
  let status = 400, desktop = true;
  const ctx = ui({
    URL, isTauriRuntime: () => desktop, showToast() {},
    window: { open(url) { opened.push(url); } },
    async api(route, options) {
      calls.push([route, options.method, JSON.parse(options.body)]);
      if (status) throw Object.assign(new Error(), { status });
    },
  });
  const url = "https://example.org/login";
  await ctx.openExternalHttpsUrl("http://example.org");
  await ctx.openExternalHttpsUrl("https://mock@example.org");
  assert.equal(calls.length, 0);
  await ctx.openExternalHttpsUrl(url);
  assert.deepEqual(calls, [["/api/system/open-url", "POST", { url }]]);
  status = 404;
  await ctx.openExternalHttpsUrl(url);
  assert.deepEqual(opened, []);
  desktop = false;
  await ctx.openExternalHttpsUrl(url);
  assert.deepEqual(opened, [url]);
});

test("per-platform handoff, breaker and uncertain receipts expose only appropriate actions", () => {
  const host = {};
  const ctx = ui({ byId: () => host, platformShortLabel: p => p });
  ctx.renderPlatformResults({
    job51: { counts: { PREPARED_HANDOFF: 1 }, receipts: [{ jobId: 9, status: "PREPARED_HANDOFF", taskSpaceId: "<mock>" }] },
    liepin: { status: "AUTH_EXPIRED", counts: { SKIPPED_BREAKER: 3 } },
    boss: { receipts: [{ jobId: 10, status: "UNKNOWN" }] },
  }, false);
  assert.match(host.innerHTML, /data-recovery-mark="9"/);
  assert.match(host.innerHTML, /&lt;mock/);
  assert.match(host.innerHTML, /data-recovery-clear="liepin"/);
  assert.match(host.innerHTML, /熔断跳过 3/);
  assert.doesNotMatch(host.innerHTML, /data-recovery-mark="10"|<mock>/);
});

test("platform lists honor an explicit empty selection and MCP templates enforce the chosen scope", () => {
  const ctx = ui();
  const supported = ["boss", "job51"];
  assert.deepEqual(plain(ctx.selectedPlatforms({}, "auto_greet_platforms", supported)), supported);
  assert.deepEqual(plain(ctx.selectedPlatforms({ auto_greet_platforms: "[]" }, "auto_greet_platforms", supported)), []);
  assert.deepEqual(plain(ctx.selectedPlatforms({ auto_greet_platforms: ["email163", "job51"] }, "auto_greet_platforms", supported)), ["job51"]);
  for (const scope of ["all", "read", "health"]) {
    const json = ctx.mcpConfig("json", scope, "C:\\mock data");
    const toml = ctx.mcpConfig("toml", scope, "C:\\mock data");
    const server = JSON.parse(json).mcpServers.offerrouter;
    assert.deepEqual(server.args, ["mcp"]);
    assert.deepEqual(Object.keys(server.env).sort(), ["OFFERROUTER_DATA_DIR", "OFFERROUTER_TOOLS"]);
    const tools = server.env.OFFERROUTER_TOOLS;
    assert.ok(toml.includes("OFFERROUTER_TOOLS = " + JSON.stringify(tools)));
    assert.doesNotMatch(json + toml, /secret|api_key|password|smtp|token/i);
    if (scope === "all") assert.equal(tools, "*");
    else assert.doesNotMatch(tools, /\*|deliver|send|search|evaluate|email_test|monitor_toggle/);
  }
});

test("单岗智联区分仅投递、首招呼和手动核对，其他外渠只打开原页", () => {
  const ctx = vm.createContext({
    currentPlat: "zhaopin", t, isAutoFirstGreetRunning: () => false,
    mainDeliverBtn: {}, autoSendChk: { checked: true }, greetingEl: { value: "  " },
  });
  vm.runInContext(section("const updateDeliverBtnText =", 'sendImgChk.addEventListener("change"') + "this.update = updateDeliverBtnText", ctx);
  ctx.update();
  assert.equal(ctx.mainDeliverBtn.textContent, "智联仅投简历");
  ctx.greetingEl.value = "您好";
  ctx.update();
  assert.equal(ctx.mainDeliverBtn.textContent, "智联投递并打招呼");
  ctx.autoSendChk.checked = false;
  ctx.update();
  assert.equal(ctx.mainDeliverBtn.textContent, "打开智联核对后投递");
  for (ctx.currentPlat of ["liepin", "job51", "nowcoder"]) {
    ctx.update();
    assert.equal(ctx.mainDeliverBtn.textContent, "打开原页去投递");
  }
});

test("桌面批量按配置发送模板或手写文案，未确认的首招呼不计成功", async () => {
  for (const llmConfigured of [true, false]) {
    let click, body, summary;
    const job = { id: 1, platform: "zhaopin", company_name: "虚构公司", job_title: "测试岗" };
    const ctx = vm.createContext({
      t, state: { batchSelectedIds: new Set([1]), data: { jobs: [job], llmConfigured } },
      els: { btnBatchDeliver: { addEventListener: (_, fn) => { click = fn; } }, liveLogLatest: {},
        batchGreetingInput: { value: " 手写 " } },
      CONTACTED_STATUSES: new Set(), getFilteredSortedJobs: () => [job],
      getActiveProfileId: () => "Demo", confirmBatchDeliverDialog: async () => true,
      setWorkerBusy() {}, updateBatchBarUi() {}, refreshState() {}, appAlert: msg => { summary = msg; },
      api: async (_, opts) => {
        body = JSON.parse(opts.body);
        return { delivery: llmConfigured ? { status: "UNKNOWN", textSent: false } : { status: "SENT", textSent: true } };
      },
    });
    vm.runInContext(section('els.btnBatchDeliver?.addEventListener("click"', "// Watchlist drawer handlers"), ctx);
    await click();
    assert.equal(body.templateStyle, llmConfigured ? "auto" : undefined);
    assert.equal(body.greetingText, llmConfigured ? undefined : "手写");
    assert.match(summary, llmConfigured ? /成功 0 条.*待人工核实.*UNKNOWN/s : /成功 1 条/);
  }
});

test("V2 messages render in both zh-CN and en-US", () => {
  const en = makeTranslator("en-US");
  assert.ok(Object.keys(I18N_ZH).length > 100);
  for (const [key, zh] of Object.entries(I18N_ZH)) {
    assert.equal(t(key), zh);
    assert.notEqual(en(key), key);
    assert.doesNotMatch(en(key), /[\u4e00-\u9fff]/);
    assert.deepEqual((en(key).match(/\{\w+\}/g) || []).sort(), (zh.match(/\{\w+\}/g) || []).sort(), key);
  }
});

test("侧栏账号切换器常驻在品牌区下方、导航上方，并完成切换/缓存清理/回退", async () => {
  assert.ok(html.includes('class="sidebar-profile-switch"'));
  const brandAt = html.indexOf('class="sidebar-brand"');
  const switchAt = html.indexOf('class="sidebar-profile-switch"');
  const navAt = html.indexOf('class="sidebar-nav"');
  assert.ok(brandAt > 0 && switchAt > brandAt && navAt > switchAt, "switcher must sit between brand and nav");
  assert.match(app, /api\("\/api\/profile\/switch",\s*\{\s*method:\s*"POST",\s*body:\s*JSON\.stringify\(\{\s*profileId:/);
  assert.match(app, /active_profile_id:\s*targetId/);

  const calls = [];
  const toasts = [];
  let refreshed = 0;
  let onboarding = 0;
  const ctx = vm.createContext({
    t: (k, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, x) => String(vars?.[x] ?? "")),
    esc: v => String(v),
    profileDisplayName: id => id === "Profile 2" ? "k" : "Profile 1",
    profileListName: v => v,
    state: { data: { active_profile_id: "Profile 1", settings: { active_profile_id: "Profile 1" }, tracks: [] }, jobDetailCache: new Map([["1", {}]]), chatReview: { selectedJobId: 1 }, selectedJobId: 1 },
    els: {},
    document: { getElementById: () => null },
    platformProbeState: { busy: false },
    async api(url, opts) {
      calls.push([url, opts.method, JSON.parse(opts.body)]);
      if (ctx.failSwitch && url === "/api/profile/switch") throw Object.assign(new Error("not found"), { status: 404 });
      return {};
    },
    async refreshState() {
      refreshed++;
      ctx.state.data.active_profile_id = "Profile 2";
      await ctx.loadOnboardingStatus();
    },
    async loadOnboardingStatus() { onboarding++; return {}; },
    showToast(msg, opts) { toasts.push({ msg, opts }); },
    appAlert() {},
  });
  vm.runInContext(section("function getActiveProfileId(", "els.sidebarProfileSelect?.addEventListener"), ctx);
  assert.equal(await ctx.switchActiveProfile("Profile 2"), true);
  assert.deepEqual(calls[0], ["/api/profile/switch", "POST", { profileId: "Profile 2" }]);
  assert.equal(refreshed, 1);
  assert.equal(onboarding, 1);
  assert.equal(ctx.state.selectedJobId, null);
  assert.equal(ctx.state.jobDetailCache.size, 0);
  assert.equal(ctx.state.chatReview, undefined);
  assert.match(toasts.at(-1).msg, /已切换至 k 账号.*独立隔离/);

  calls.length = 0;
  ctx.state.data.active_profile_id = "Profile 1";
  ctx.failSwitch = true;
  assert.equal(await ctx.switchActiveProfile("Profile 2"), true);
  assert.deepEqual(calls[0], ["/api/profile/switch", "POST", { profileId: "Profile 2" }]);
  assert.deepEqual(calls[1], ["/api/settings", "POST", { active_profile_id: "Profile 2" }]);

  calls.length = 0;
  ctx.state.data.active_profile_id = "Profile 1";
  ctx.state.data.activeLock = { label: "running" };
  assert.equal(await ctx.switchActiveProfile("Profile 2"), false);
  assert.equal(calls.length, 0);
  assert.match(toasts.at(-1).msg, /任务运行中不可切号/);

  assert.match(app, /legacy_unknown_count/);
  const notice = ctx.els.legacyRecordsNotice = {};
  ctx.state.data.legacy_unknown_count = 7;
  ctx.renderLegacyRecordsNotice();
  assert.equal(notice.textContent, "已隔离 7 条归属不明的历史记录");
  ctx.state.data.legacy_unknown_count = 0;
  ctx.renderLegacyRecordsNotice();
  assert.equal(notice.hidden, true);
  ctx.state.data.activeLock = null;
  for (const key of ["workerBusy", "batchRunning", "switchingProfile", "syncingPlatform"]) {
    ctx.state[key] = true;
    assert.equal(await ctx.switchActiveProfile("Profile 2"), false);
    ctx.state[key] = false;
  }
  ctx.platformProbeState.busy = true;
  assert.equal(await ctx.switchActiveProfile("Profile 2"), false);
  assert.equal(calls.length, 0);
  ctx.platformProbeState.busy = false;
  ctx.api = async url => {
    calls.push(url);
    throw Object.assign(new Error("未找到可用账号"), { status: 409 });
  };
  assert.equal(await ctx.switchActiveProfile("Profile 2"), false);
  assert.deepEqual(calls, ["/api/profile/switch"]);
});

test("平台探活区分 5 状态、冷却倒计时与 breakerCleared 刷新", async () => {
  const states = {};
  const buttons = [];
  const makeBtn = (id) => {
    const b = { id, dataset: { platformProbe: id === "ob-recheck-btn" ? "onboarding" : "health" }, disabled: false, textContent: "", setAttribute() {}, removeAttribute() {} };
    buttons.push(b);
    return b;
  };
  const obBtn = makeBtn("ob-recheck-btn");
  const healthBtn = makeBtn("health-probe");
  const envBtn = makeBtn("env-probe-btn");
  envBtn.dataset.platformProbe = "environment";
  const elapsed = {};
  let now = 1000;
  let probeResponse = {
    cooldownRemainingSec: 72,
    breakerCleared: true,
    platforms: [
      { platform: "boss", status: "OK", logged_in: true },
      { platform: "zhaopin", status: "AUTH_EXPIRED" },
      { platform: "job51", status: "VERIFICATION_REQUIRED" },
      { platform: "nowcoder", status: "OK", breaker_active: true, breaker_reason: "风控熔断" },
      { platform: "liepin", status: "UNKNOWN" },
    ],
  };
  let refreshed = 0;
  let probeCalls = [];
  const ctx = vm.createContext({
    t: (k, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, x) => String(vars?.[x] ?? "")),
    esc: v => String(v),
    state: { data: { platforms_status: [] }, onboarding: { platforms: [], readiness: { platform: false } } },
    platformProbeState: { busy: false, cooldownRemainingSec: 0, cooldownTimerId: null, platforms: null, lastResult: null },
    document: {
      getElementById: id => id === "ob-recheck-btn" ? obBtn : id === "env-probe-time" ? elapsed : null,
      querySelectorAll: () => [healthBtn, envBtn],
    },
    Date: { now: () => now },
    setInterval: () => 777,
    clearInterval: () => {},
    showToast() {},
    appAlert() {},
    renderObPlatforms() {},
    renderPlatformHealthStrip() {},
    renderObReview() {},
    async refreshState() { refreshed++; },
    async api(url, opts) {
      probeCalls.push([url, opts.method]);
      return probeResponse;
    },
  });
  vm.runInContext(section("const PLATFORM_STATE_DEFS =", "function renderObPlatforms("), ctx);
  for (const [row, label] of [
    [{ status: "OK" }, "已登录"],
    [{ status: "AUTH_EXPIRED" }, "未登录"],
    [{ status: "VERIFICATION_REQUIRED" }, "需安全验证"],
    [{ status: "OK", breaker_active: true }, "熔断"],
    [{ status: "UNKNOWN" }, "状态未知"],
    [{ status: "OK", login_status: "NOT_LOGGED_IN" }, "未登录"],
    [{ status: "IDLE", login_status: "VERIFICATION_REQUIRED" }, "需安全验证"],
    [{ status: "IDLE", login_status: "LOGGED_IN" }, "已登录"],
  ]) assert.equal(ctx.classifyPlatformHealth(row).label, label);

  const running = ctx.probePlatforms();
  assert.equal(envBtn.disabled, true);
  now += 2400;
  ctx.updateProbeButtons();
  assert.match(envBtn.textContent, /检测中 .*2\.4s/);
  assert.equal(obBtn.textContent, envBtn.textContent);
  await running;
  assert.match(elapsed.textContent, /耗时 2\.4s/);
  assert.equal(obBtn.textContent, envBtn.textContent);
  assert.deepEqual(probeCalls[0], ["/api/platforms/probe", "POST"]);
  assert.equal(refreshed, 1);
  assert.match(obBtn.textContent, /已检测 · 72s 后可重试/);
  assert.equal(ctx.platformProbeState.cooldownRemainingSec, 72);
  assert.equal(obBtn.disabled, true);
  assert.equal(healthBtn.disabled, true);
  await ctx.probePlatforms();
  assert.equal(probeCalls.length, 1);
  ctx.platformProbeState.cooldownRemainingSec = 0;
  ctx.updateProbeButtons();
  assert.equal(obBtn.disabled, false);
  assert.match(obBtn.textContent, /一键重新检测/);
  assert.equal(envBtn.textContent, "重新检测");
  probeResponse = { results: [{ platform: "boss", status: "LOGGED_IN" }] };
  await ctx.probePlatforms();
  assert.equal(ctx.platformProbeState.cooldownRemainingSec, 90);
});

test("环境与平台检测弹窗仅保留一个核心重新检测按钮，合并 Ego 配置与六平台检测并防重复", async () => {
  assert.doesNotMatch(html, /id="btn-rerun-preflight"/);
  assert.doesNotMatch(html, /深度检测 Ego/);
  assert.match(html, /id="env-probe-btn"[^>]*data-platform-probe="environment"[^>]*>重新检测</);
  const envBtn = { id: "env-probe-btn", dataset: { platformProbe: "environment" }, disabled: false, textContent: "重新检测", setAttribute() {}, removeAttribute() {} };
  const calls = [];
  let releaseEnv;
  const ctx = vm.createContext({
    t: (k, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, x) => String(vars?.[x] ?? "")),
    esc: v => String(v),
    state: { data: { platforms_status: [] }, onboarding: { platforms: [] }, egoProfiles: [] },
    els: { preflightCards: {}, preflightModal: { open: true }, onboardingModal: { open: false } },
    platformProbeState: { busy: false, cooldownRemainingSec: 0, cooldownTimerId: null, platforms: null, lastResult: null },
    document: { getElementById: () => null, querySelectorAll: () => [envBtn] },
    Date: { now: () => 1000 },
    setInterval: () => 1, clearInterval() {},
    showToast() {},
    renderObPlatforms() {},
    renderPlatformHealthStrip() {},
    renderProfileSelectors() { calls.push("renderProfileSelectors"); },
    renderSidebarProfileSwitch() { calls.push("renderSidebarProfileSwitch"); },
    renderPreflightCards() { calls.push("renderPreflightCards"); },
    async loadOnboardingStatus(probeProfiles) {
      calls.push(["env", probeProfiles]);
      await new Promise(r => { releaseEnv = r; });
      return { ego: { profiles: [{ id: "Profile 1", name: "k" }, { id: "Profile 2", name: "Lorian" }] }, platforms: [] };
    },
    async api(url, opts) {
      calls.push([url, opts.method]);
      return { cooldownRemainingSec: 90, results: [{ platform: "boss", status: "LOGGED_IN" }] };
    },
  });
  vm.runInContext(section("const PLATFORM_STATE_DEFS =", "function renderObPlatforms("), ctx);
  const p1 = ctx.probePlatforms({ includeEnv: true });
  const p2 = ctx.probePlatforms({ includeEnv: true }); // duplicate while busy must be ignored
  assert.equal(await p2, null);
  releaseEnv();
  await p1;
  assert.deepEqual(calls.filter(Array.isArray), [["env", true], ["/api/platforms/probe", "POST"]]);
  assert.equal(ctx.state.egoProfiles.length, 2);
  assert.ok(calls.includes("renderPreflightCards"));
  assert.equal(ctx.platformProbeState.cooldownRemainingSec, 90);
  assert.equal(await ctx.probePlatforms({ includeEnv: true }), null); // blocked by cooldown
});

test("探活后按平台解除熔断并从引导状态恢复冷却", async () => {
  const ctx = vm.createContext({
    state: { data: {}, onboarding: null }, t, platformProbeState: { cooldownRemainingSec: 0 },
    document: { getElementById: () => null, querySelectorAll: () => [] },
    setInterval: () => 1, clearInterval() {},
    api: async () => ({ platforms: [{ platform: "boss", login_status: "LOGGED_IN", probe_cooldown_remaining_sec: 47 }] }),
  });
  vm.runInContext(section("const PLATFORM_STATE_DEFS =", "function renderObPlatforms(")
    + section("async function loadOnboardingStatus(", "async function refreshPlatformMeta("), ctx);
  await ctx.loadOnboardingStatus();
  assert.equal(ctx.platformProbeState.cooldownRemainingSec, 47);
  const rows = ctx.normalizeProbePlatforms({ breakerCleared: true, results: [
    { platform: "boss", status: "LOGGED_IN", breakerCleared: true },
    { platform: "job51", status: "LOGGED_IN", breaker_active: true, breakerCleared: false },
  ] });
  ctx.mergeProbePlatforms(rows);
  assert.deepEqual(Array.from(ctx.state.onboarding.platforms, row => ctx.classifyPlatformHealth(row).key), ["logged_in", "breaker"]);
  assert.equal(ctx.state.onboarding.readiness.platform, true);
});

test("沟通跟进已移除重复平台下拉与多层筛选，空态直出拉取完整聊天记录", () => {
  assert.doesNotMatch(html, /id="cr-platform-filter"/);
  assert.doesNotMatch(html, /cr-scope-batch|cr-scope-all|cr-needs-toggle|cr-ai-toggle/);
  assert.doesNotMatch(html, /delivery-todo-strip/);
  assert.doesNotMatch(app, /cr-platform-filter/);
  assert.doesNotMatch(html, /deliv\.headerDesc"[^>]*>[^<]{10,}</);
  assert.match(html, /id="btn-sync-all-platforms"[^>]*>同步全部</);
  assert.match(html, /id="btn-sync-full-history"[^>]*>补齐历史</);
  assert.match(app, /JSON\.stringify\(\{\s*mode:\s*"full_history"\s*\}\)/);
  assert.match(html, /id="cr-search"[\s\S]*id="cr-time-filter"[\s\S]*id="cr-platform-bar"[\s\S]*id="cr-native-stage-bar"/);
  for (const label of ["全部", "待回复", "沟通中", "面试笔试", "已结束"]) {
    assert.ok(app.includes(`"${label}"`), `missing core stage ${label}`);
  }
  assert.match(app, /data-cr-sync-chat=/);
  assert.match(app, /拉取完整聊天记录/);
  assert.match(app, /\/api\/jobs\/\$\{entry\.jobId\}\/sync-chat/);
  assert.match(app, /data-cr-open-ego=/);
  assert.match(html, /id="monitor-inactive-reason"/);
  assert.match(app, /m\?\.inactive_reason/);
});

function buildPatrolFixture() {
  const jobs = [];
  const logs = [];
  const outcomes = [];
  const run = {
    id: 9, run_date: "2026-12-26", mode: "PATROL", keywords: ["测试开发"], planned_quota: 45,
    scanned_count: 45, new_count: 45, kept_count: 42, filtered_count: 3, status: "OK",
    summary: "上限 45 · 实际招呼 7 · 零发送原因：本轮自动打招呼已达发送上限",
    started_at: "2026-12-26T08:00:00.000Z", finished_at: "2026-12-26T08:10:00.000Z",
  };
  for (let i = 1; i <= 45; i++) {
    const id = 500 + i;
    const filtered = i <= 3;
    jobs.push({
      id, company_name: `虚构公司${i}`, job_title: "测试开发工程师", platform: "boss",
      matched_query: "测试开发", filter_status: filtered ? "FILTERED" : "PASS",
      filter_reason: filtered ? "薪资低于期望" : "", status: filtered ? "SKIP" : "NEW",
      created_at: "2026-12-26T08:01:00.000Z",
    });
    if (i > 3 && i <= 10) {
      logs.push({ id: i, job_id: id, action: "AUTO_SEND", greeting_text: `真实首招呼${i}`, status: "DELIVERED", text_sent: true, created_at: "2026-12-26T08:02:00.000Z" });
    } else if (i > 10 && i <= 15) {
      outcomes.push({ run_id: 9, job_id: id, outcome_code: "RECEIPT_UNKNOWN", reason_text: "已尝试发送但未收到平台回执，为防重复未自动补发，请打开原页核实" });
    } else if (i > 15) {
      outcomes.push({ run_id: 9, job_id: id, outcome_code: i <= 25 ? "DAILY_LIMIT_REACHED" : "COMPANY_DEDUP", reason_text: i <= 25 ? "本轮自动打招呼已达发送上限，该岗位保留在岗位池未发送" : "该公司近期已沟通，防重未发" });
    }
  }
  return { patrol_runs: [run], jobs, logs, patrol_outcomes: outcomes };
}

test("巡检批次严格拆分已发送/未发送/回执待核实/已跳过，展示人话原因且无内部术语", () => {
  const model = buildPatrolReviewModel(buildPatrolFixture());
  const batch = model.batches.find(b => b.id === "run-9");
  assert.ok(batch);
  assert.equal(batch.total, 45);
  assert.equal(batch.sentCount, 7);
  assert.equal(batch.notSentCount, 30);
  assert.equal(batch.receiptPendingCount, 5);
  assert.equal(batch.skippedCount, 3);
  assert.equal(batch.sentCount + batch.notSentCount + batch.receiptPendingCount + batch.skippedCount, batch.total);
  assert.equal(filterBatchJobs(batch, { status: "sent" }).length, 7);
  assert.equal(filterBatchJobs(batch, { status: "not_sent" }).length, 30);
  assert.equal(filterBatchJobs(batch, { status: "receipt_pending" }).length, 5);
  assert.equal(filterBatchJobs(batch, { status: "skipped" }).length, 3);

  const base = renderPatrolReviewHtml({ batches: model.batches }, { activeBatch: batch, status: "all" }, { t: (_k, zh) => zh });
  for (const text of ["已发送", "未发送", "回执待核实", "已跳过", "45"]) assert.ok(base.includes(text), text);
  assert.doesNotMatch(base, /delivery_logs|不伪造内容|不展示未经核实|OK \(\+0\)/);
  const notSentHtml = renderPatrolReviewHtml({ batches: model.batches }, { activeBatch: batch, status: "not_sent", expandedJobId: 520 }, { t: (_k, zh) => zh });
  assert.match(notSentHtml, /本轮自动打招呼已达发送上限，该岗位保留在岗位池未发送/);
  const dupHtml = renderPatrolReviewHtml({ batches: model.batches }, { activeBatch: batch, status: "not_sent", expandedJobId: 530 }, { t: (_k, zh) => zh });
  assert.match(dupHtml, /该公司近期已沟通，防重未发/);
  const receiptHtml = renderPatrolReviewHtml({ batches: model.batches }, { activeBatch: batch, status: "receipt_pending", expandedJobId: 512 }, { t: (_k, zh) => zh });
  assert.match(receiptHtml, /已打开沟通页但未收到平台发送回执，为防重复未自动补发，请打开原页核实/);
  assert.doesNotMatch(receiptHtml, /<button[^>]*>[^<]*(?:补发|重试|重新发送)/);
  const skipHtml = renderPatrolReviewHtml({ batches: model.batches }, { activeBatch: batch, status: "skipped", expandedJobId: 501 }, { t: (_k, zh) => zh });
  assert.match(skipHtml, /薪资低于期望/);
});

test("本批回执优先于其他批次和停止摘要，旧开发提示不进入界面", () => {
  const fixture = buildPatrolFixture();
  fixture.patrol_runs[0].summary = "实际招呼 0 · 零发送原因：脚本末行不是有效 JSON";
  fixture.patrol_outcomes.push(
    { run_id: 99, job_id: 512, outcome_code: "SENT" },
    { run_id: 9, job_id: 520, outcome_code: "DAILY_LIMIT_REACHED", reason_text: "待同步，等待后端写入真实发送记录 delivery_logs" },
  );
  const model = buildPatrolReviewModel(fixture);
  const batch = model.batches[0];
  const buckets = ["sent", "not_sent", "receipt_pending", "skipped"].map(status => filterBatchJobs(batch, { status }));
  assert.deepEqual(buckets.map(rows => rows.length), [7, 30, 5, 3]);
  assert.equal(new Set(buckets.flat().map(row => row.id)).size, batch.total);
  assert.ok(buckets[2].some(row => row.id === 512));
  const result = renderPatrolReviewHtml(model, { activeBatch: batch, expandedJobId: 520, showLog: true }, { t });
  assert.match(result, /发送上限/);
  assert.doesNotMatch(result, /待同步|等待后端|delivery_logs|不伪造内容|末行不是有效/);
});

test("去 AI 味规范：清理装饰符号、飞鸟水印、霓虹渐变与胶囊圆角", () => {
  for (const src of [html, app, patrolJs, read("i18n-core.js")]) {
    assert.doesNotMatch(src, /[✦⚡✨◎]/);
  }
  assert.doesNotMatch(html, /sidebar-swift-watermark|sidebar-swift-svg/);
  for (const css of [stylesCss, chatCss, patrolCss]) {
    assert.doesNotMatch(css, /border-radius:\s*999px/);
    assert.doesNotMatch(css, /linear-gradient\(|radial-gradient\(/);
    assert.doesNotMatch(css, /box-shadow:\s*0\s+0\s+8px/);
  }
  assert.ok(html.includes('class="info-hint"'));
  assert.ok(!html.includes('data-i18n="deliv.headerDesc">'));
});

test("新增词条中英文齐全，占位符一致", () => {
  const en = makeTranslator("en-US");
  const keys = [
    "profile.switchLabel", "profile.runningHint", "profile.switched", "profile.legacyNotice",
    "platform.state.loggedIn", "platform.state.loggedOut", "platform.state.verification",
    "platform.state.breaker", "platform.state.unknown",
    "ob.probing", "ob.cooldownBtn", "ob.probeCooldownHint", "ob.breakerCleared",
    "env.open", "env.probing", "env.duration", "env.cached",
    "qs.closeHint", "qs.hiddenToast", "qs.shownToast",
    "settings.quickstartLabel", "settings.quickstart.show", "settings.quickstart.hide",
    "settings.savingAll", "settings.savedAll", "settings.refreshFailed", "settings.trackFailed", "onboarding.skipFailed",
    "deliv.fullHistory", "deliv.health.login", "monitor.inactiveReason",
    "chatV2.fetchFull", "chatV2.corePending", "chatV2.coreInterview",
    "chatV2.unknownTime", "chatV2.syncedAt",
    "patrolReview.bucket.sent", "patrolReview.bucket.notSent",
    "patrolReview.bucket.receiptPending", "patrolReview.bucket.skipped",
    "patrolReview.reason.limit", "patrolReview.reason.duplicate",
    "patrolReview.receiptPendingNote",
  ];
  for (const key of keys) {
    assert.ok(key in I18N_ZH, `zh missing ${key}`);
    assert.ok(key in I18N_EN, `en missing ${key}`);
    assert.doesNotMatch(en(key), /[\u4e00-\u9fff]/, key);
    assert.deepEqual((en(key).match(/\{\w+\}/g) || []).sort(), (I18N_ZH[key].match(/\{\w+\}/g) || []).sort(), key);
  }
});

test("首页快速上手支持关闭并在偏好设置按当前账号持久化与恢复", async () => {
  assert.match(html, /id="btn-quickstart-close"[^>]*>关闭</);
  assert.match(html, /id="show-quickstart-select"/);
  const rail = { hidden: false };
  const qsSelect = { value: "true" };
  const elsMap = {
    "quickstart-rail": rail,
    "show-quickstart-select": qsSelect,
    "quickstart-title": { hidden: false },
    "quickstart-steps": { hidden: false, innerHTML: "" },
    "btn-quickstart-toggle": { setAttribute() {}, textContent: "" },
  };
  const saved = [];
  const toasts = [];
  const ctx = vm.createContext({
    byId: id => elsMap[id] || null,
    t: (k, zh, vars) => String(zh).replace(/\{(\w+)\}/g, (_m, x) => String(vars?.[x] ?? "")),
    esc: v => String(v),
    state: { data: { jobs: [], settings: { show_quickstart_rail: "true" } }, onboarding: { readiness: {} }, monitor: {} },
    localStorage: { getItem: () => null, setItem() {} },
    showToast(msg, opts) { toasts.push({ msg, opts }); },
    async api(url, opts) {
      const body = JSON.parse(opts.body);
      saved.push({ url, body });
      return { ok: true, state: { settings: { show_quickstart_rail: body.show_quickstart_rail } } };
    },
  });
  vm.runInContext(
    section("const QUICKSTART_PREF =", "function openFirstPatrol(")
      + section("async function setQuickstartVisible(", "byId(\"btn-quickstart-toggle\")"),
    ctx
  );
  ctx.renderQuickstart();
  assert.equal(rail.hidden, false);
  await ctx.setQuickstartVisible(false, { fromHome: true });
  assert.equal(rail.hidden, true);
  assert.equal(qsSelect.value, "false");
  assert.deepEqual(saved[0], { url: "/api/settings", body: { show_quickstart_rail: "false" } });
  assert.match(toasts[0].msg, /已隐藏首页「快速上手」/);
  // Simulate reload with saved setting
  ctx.renderQuickstart();
  assert.equal(rail.hidden, true);
  // Restore from Preferences
  await ctx.setQuickstartVisible(true);
  assert.equal(rail.hidden, false);
  assert.equal(qsSelect.value, "true");
  assert.deepEqual(saved[1], { url: "/api/settings", body: { show_quickstart_rail: "true" } });
});

test("发现岗位页方案 A 精简落地：每页10/20/50/100、本页全选、重置右批量、筛选收进岗位区与杂岗/拉黑按钮样式", () => {
  const toolbarEnd = html.indexOf("</header>", html.indexOf('class="toolbar"'));
  const toolbarHtml = html.slice(html.indexOf('class="toolbar"'), toolbarEnd);
  assert.doesNotMatch(toolbarHtml, /id="btn-toggle-filters"/);
  const subbarIdx = html.indexOf('class="subbar"');
  const filterIdx = html.indexOf('id="filters-drawer"');
  const batchBtnIdx = html.indexOf('id="btn-batch-deliver"');
  const resetBtnIdx = html.indexOf('id="btn-reset-list-filters"');
  assert.ok(subbarIdx > 0 && filterIdx > subbarIdx, "filters-drawer must sit right below subbar");
  assert.ok(resetBtnIdx > subbarIdx && batchBtnIdx > resetBtnIdx && batchBtnIdx < filterIdx, "batch deliver button must sit right after reset in subbar");
  assert.doesNotMatch(html, /id="batch-deliver-bar"|id="job-platform-filter"|id="btn-calc-commute"|id="btn-recalc-all"|id="btn-toggle-batch"|id="batch-template-style"|id="batch-profile-select"/);
  assert.match(html, /id="job-page-select-all"/);
  assert.match(html, /id="batch-confirm-modal"/);
  assert.match(app, /JOB_PAGE_SIZE_OPTIONS = \[10, 20, 50, 100\]/);
  assert.match(app, /id="job-page-size-select"/);
  assert.doesNotMatch(app, /id="insp-profile-select"/);
  assert.match(app, /btn btn-secondary btn-xs" id="insp-filter-out-btn"/);
  assert.match(app, /btn btn-danger-outline btn-xs" id="insp-ban-btn"/);
  assert.ok(stylesCss.includes(".btn-danger-outline"));
});

test("production JS passes node --check", () => {
  for (const file of ["public/app.js", "public/i18n-core.js"]) {
    const result = spawnSync(process.execPath, ["--check", file], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});
