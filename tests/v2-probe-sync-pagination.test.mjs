import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const scriptsDir = path.join(root, "src-tauri", "ego_scripts");
const scriptPath = (name) => path.join(scriptsDir, name);
const scriptSource = (name) => readFileSync(scriptPath(name), "utf8");
const emailFile = readdirSync(scriptsDir).find((n) => /^sync_.*163\.js$/.test(n));
assert.ok(emailFile, "163 sync script exists");

for (const file of [
  "probe_platforms.js",
  "boss_thread.js",
  "sync_boss_chats.js",
  "sync_zhaopin.js",
  "sync_job51.js",
  "sync_liepin.js",
  "sync_nowcoder.js",
  emailFile,
]) {
  await import(pathToFileURL(scriptPath(file)).href);
}
const E = globalThis.__OR_EGO_EXPORTS__;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function parseResultFromConsole(logs) {
  const line = logs.find((l) => l.startsWith("RESULT_JSON:"));
  assert.ok(line, "RESULT_JSON emitted");
  return JSON.parse(line.slice("RESULT_JSON:".length));
}

test("探测脚本与六平台同步脚本语法均通过 node --check", () => {
  for (const file of [
    "probe_platforms.js",
    "boss_thread.js",
    "sync_boss_chats.js",
    "sync_zhaopin.js",
    "sync_job51.js",
    "sync_liepin.js",
    "sync_nowcoder.js",
    emailFile,
  ]) {
    const res = spawnSync(process.execPath, ["--check", scriptPath(file)], { encoding: "utf8" });
    assert.equal(res.status, 0, `${file} syntax error: ${res.stderr}`);
  }
});

test("六平台登录探测纯判定覆盖 LOGGED_IN/NOT_LOGGED_IN/VERIFICATION_REQUIRED/UNKNOWN 全部分支", () => {
  const P = E.probePlatforms;
  assert.deepEqual(P.normalizeProbePlatforms(undefined), P.PLATFORM_LIST);
  assert.deepEqual(P.normalizeProbePlatforms("boss,51job,163,liepin"), ["boss", "job51", "email163", "liepin"]);
  assert.deepEqual(P.normalizeProbePlatforms(["zhaopin", "zhaopin", "nowcoder"]), ["zhaopin", "nowcoder"]);

  const workspaceBody = {
    boss: "全部消息 有面试 沟通中",
    zhaopin: "我的沟通 投递记录 沟通中",
    job51: "我的沟通 聊天记录 暂无会话",
    nowcoder: "我的投递 投递记录 简历待处理",
    liepin: "投递记录 应聘记录 沟通中",
    email163: "收件箱 已发送 草稿箱",
  };
  const loginInput = {
    boss: { url: "https://www.zhipin.com/web/user/?ka=header-login", body: "扫码登录" },
    zhaopin: { url: "https://passport.zhaopin.com/login", body: "扫码登录" },
    job51: { url: "https://login.51job.com/login.php", body: "请先登录" },
    nowcoder: { url: "https://www.nowcoder.com/login", body: "登录/注册 手机验证码登录" },
    liepin: { url: "https://passport.liepin.com/login", body: "扫码登录" },
    email163: { url: "https://mail.163.com/", body: "扫码登录 密码登录" },
  };
  for (const platform of P.PLATFORM_LIST) {
    const url = platform === "email163" ? "https://mail.163.com/js6/main.jsp" : P.PLATFORM_URLS[platform];
    const base = { url, body: workspaceBody[platform] };
    assert.equal(P.classifyProbeSignal(platform, { ...base, signals: { workspace: true } }).status, "LOGGED_IN");
    assert.equal(P.classifyProbeSignal(platform, base).status, "UNKNOWN", platform + " text alone");
    assert.equal(P.classifyProbeSignal(platform, loginInput[platform]).status, "NOT_LOGGED_IN", platform + " login");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], body: "请完成安全验证 拖动滑块" }).status, "VERIFICATION_REQUIRED");
    assert.equal(P.classifyProbeSignal(platform, {
      url: P.PLATFORM_URLS[platform], body: "请完成安全验证", signals: { workspace: true },
    }).status, "VERIFICATION_REQUIRED", "verify must win over workspace");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], body: "   " }).status, "UNKNOWN");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], timedOut: true }).status, "UNKNOWN");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], error: "net::ERR_FAILED" }).status, "UNKNOWN");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], body: "", signals: { captcha: true } }).status, "VERIFICATION_REQUIRED");
    assert.equal(P.classifyProbeSignal(platform, { url: P.PLATFORM_URLS[platform], body: "", signals: { loginForm: true } }).status, "NOT_LOGGED_IN");
  }
  assert.equal(P.classifyProbeSignal("unknown-platform", {}).status, "UNKNOWN");
  const built = P.buildProbeResult("boss", {
    url: "https://www.zhipin.com/web/geek/chat",
    body: "全部消息 沟通中",
    signals: { workspace: true },
  }, "2026-12-27T14:20:00Z");
  assert.deepEqual(built, {
    platform: "boss",
    status: "LOGGED_IN",
    reason: "已进入 Boss 沟通列表",
    url: "https://www.zhipin.com/web/geek/chat",
    checkedAt: "2026-12-27T14:20:00Z",
    elapsedMs: 0,
  });
});

test("六平台公开页和工作台占位文案不能证明登录，牛客笔试/校招页必须保持未知", () => {
  const P = E.probePlatforms;
  const publicText = {
    nowcoder: "笔试 校招",
    boss: "职位 全部消息 有面试",
    zhaopin: "职位 消息列表 投递记录",
    job51: "面试 申请记录 HR回复",
    liepin: "职位 面试邀约 已查阅",
    email163: "如何使用收件箱、草稿箱和已发送",
  };
  for (const [platform, body] of Object.entries(publicText)) {
    const url = platform === "email163" ? "https://mail.163.com/main.jsp" : P.PLATFORM_URLS[platform];
    const classify = (patch) => P.classifyProbeSignal(platform, { url, body, ...patch }).status;
    assert.equal(classify({ url: new URL("/public", url).href }), "UNKNOWN", platform);
    assert.equal(classify({}), "UNKNOWN", platform);
    const signals = { workspace: true };
    assert.equal(classify({ url: new URL("/public", url).href, signals }), "UNKNOWN", platform);
    assert.equal(classify({ signals: { apiData: true } }), "UNKNOWN", platform);
    for (const login of ["登录", "登 录", "扫码登录", "登录 / 注册"]) {
      assert.equal(classify({ body: body + "\n" + login, signals }), "NOT_LOGGED_IN", platform + login);
    }
    assert.equal(classify({ signals: { ...signals, loginForm: true } }), "NOT_LOGGED_IN", platform);
    assert.equal(classify({ signals: { ...signals, loginButton: true } }), "NOT_LOGGED_IN", platform);
    assert.equal(classify({ signals: { ...signals, qrLogin: true } }), "NOT_LOGGED_IN", platform);
    assert.equal(classify({ signals: { ...signals, loginButton: true, captcha: true } }), "VERIFICATION_REQUIRED", platform);
    assert.equal(classify({ title: "用户登录 - 示例", signals }), "NOT_LOGGED_IN", platform);
  }
});

// Execute the actual page callback in an isolated DOM, as page.evaluate would.
const gatherProbe = Function("document", "location", "getComputedStyle", "arg",
  "return (" + E.probePlatforms.gatherProbeSnapshot + ")(arg)");
const visibleStyle = () => ({ visibility: "visible", opacity: "1" });
async function probeDom(platform, { url = E.probePlatforms.PLATFORM_URLS[platform], title = "", body = "", selectors = [] }) {
  const document = {
    title, body: { innerText: body },
    querySelectorAll: selector => selector.split(",").filter(s => selectors.includes(s.trim())).map(() => ({
      getClientRects: () => [{}], innerText: "", getAttribute: () => null,
    })),
  };
  const snapshot = await gatherProbe(document, new URL(url), visibleStyle, platform);
  return E.probePlatforms.classifyProbeSignal(platform, snapshot).status;
}

test("四平台真实工作台结构，包括无投递卡片和未进入收件箱", async () => {
  const samples = {
    job51: { url: "https://i.51job.com/userset/my_apply.php", title: "我的申请丨前程无忧（51Job）", body: "我的简历 谁看过我 沟通 退出" },
    nowcoder: { body: "消息", selectors: ["[class*='avatar']"] },
    liepin: { title: "应聘记录_找职位_猎聘猎头网", body: "已投递", selectors: ["[class*='record']"] },
    email163: { url: "https://mail.163.com/js6/main.jsp", title: "(3封未读) 网易邮箱6.0版", body: "收件箱 已发送 草稿箱", selectors: [".nui-tree"] },
  };
  for (const [platform, sample] of Object.entries(samples)) {
    assert.equal(await probeDom(platform, sample), "LOGGED_IN", platform);
    assert.equal(await probeDom(platform, { ...sample, url: new URL("/jobs", sample.url || E.probePlatforms.PLATFORM_URLS[platform]).href }), "UNKNOWN", platform);
    assert.equal(await probeDom(platform, { ...sample, selectors: [...(sample.selectors || []), "input[type='password']"] }), "NOT_LOGGED_IN", platform);
  }
  assert.equal(E.probePlatforms.PLATFORM_URLS.job51, samples.job51.url);
  assert.equal(await probeDom("job51", { title: samples.job51.title }), "LOGGED_IN");
  assert.equal(await probeDom("job51", { body: samples.job51.body }), "LOGGED_IN");
  assert.equal(await probeDom("job51", { title: "注册新账号", body: samples.job51.body }), "NOT_LOGGED_IN");
  assert.equal(await probeDom("job51", { url: "https://we.51job.com/pc/my/chat", selectors: ["[class*='chat-list'] [class*='chat-item']"] }), "LOGGED_IN");
  for (const path of ["/exam", "/jobs", "/jobs/mine/deliver/public"]) {
    assert.equal(await probeDom("nowcoder", { ...samples.nowcoder, body: "笔试 校招", url: "https://www.nowcoder.com" + path }), "UNKNOWN");
  }
  for (const selector of ["[class*='deliver-item']", "[class*='user-info']"]) {
    assert.equal(await probeDom("nowcoder", { selectors: [selector] }), "LOGGED_IN");
  }
  assert.equal(await probeDom("liepin", { selectors: ["[class*='user']"] }), "UNKNOWN");
  assert.equal(await probeDom("liepin", { body: "投递记录", selectors: ["[class*='apply']"] }), "LOGGED_IN");
  assert.equal(await probeDom("liepin", { selectors: ["[data-apply-id]"] }), "LOGGED_IN");
  const mail = samples.email163;
  assert.equal(await probeDom("email163", { ...mail, url: "https://mail.163.com/" }), "UNKNOWN");
  assert.equal(await probeDom("email163", { ...mail, body: "收件箱" }), "UNKNOWN");
  assert.equal(await probeDom("email163", { ...mail, selectors: [] }), "UNKNOWN");
  assert.equal(await probeDom("email163", { ...mail, url: "https://mail.163.com/main.jsp", selectors: [".js-component-tree"] }), "LOGGED_IN");
});

test("牛客实际采集区分普通职位链接、隐藏记录、可见投递和冲突登录按钮", async () => {
  const node = (innerText, shown = true) => ({ innerText, getClientRects: () => shown ? [{}] : [] });
  const job = node("校招岗位");
  async function probe(rows, buttons) {
    const document = {
      body: { innerText: "笔试 校招" },
      querySelectorAll(selector) {
        const matches = {
          "a": [job],
          "a[href*='/jobs/detail/']": [job],
          "[data-delivery-id]": rows,
          "button": buttons,
        };
        return selector.split(",").flatMap(s => matches[s.trim()] || []);
      },
    };
    const location = new URL(E.probePlatforms.PLATFORM_URLS.nowcoder);
    const snapshot = await gatherProbe(document, location, visibleStyle, "nowcoder");
    return E.probePlatforms.classifyProbeSignal("nowcoder", snapshot);
  }
  const row = node("虚构岗位 简历待处理");
  const publicPage = await probe([], []);
  assert.equal(publicPage.status, "UNKNOWN");
  assert.equal(publicPage.reason, "页面结构未识别或空白页");
  assert.equal((await probe([node("隐藏记录", false)], [])).status, "UNKNOWN");
  assert.equal((await probe([row], [])).status, "LOGGED_IN");
  assert.equal((await probe([], [node("退出登录")])).status, "LOGGED_IN");
  assert.equal((await probe([row], [node("退出登录"), node("登 录")])).status, "NOT_LOGGED_IN");
});

test("六平台复用首标签并发导航，每页拦截资源，明确结果早停且不点击", async () => {
  const P = E.probePlatforms;
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", "__orEnableResourceBlock", scriptSource("probe_platforms.js"));
  const pages = [], blocked = new Set(), reads = {}, closes = [], logs = [];
  let active = 0, peak = 0, clicked = 0, spaces = 0, creating = 0, peakCreating = 0;
  function makePage() {
    let url;
    const page = {
      async goto(target, options) {
        assert.equal(options.waitUntil, "domcontentloaded");
        assert.ok(blocked.has(page));
        url = target;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
      },
      async evaluate(_, platform) {
        assert.equal(url, P.PLATFORM_URLS[platform]);
        reads[platform] = (reads[platform] || 0) + 1;
        if (platform === "job51" && reads[platform] < 3) return { url, body: "" };
        if (platform === "nowcoder") return { url, signals: { loginButton: true } };
        if (platform === "liepin") return { url, signals: { captcha: true } };
        if (platform === "email163") return { url: url + "js6/main.jsp", body: "收件箱 已发送", signals: { workspace: true } };
        return { url, signals: { workspace: true } };
      },
      click: async () => { clicked++; },
    };
    pages.push(page);
    return page;
  }
  const task = {
    pages: async () => [makePage()],
    async newPage() {
      peakCreating = Math.max(peakCreating, ++creating);
      await Promise.resolve();
      creating--;
      return makePage();
    },
    finish: async opts => { closes.push(opts); },
  };
  await run(async () => { spaces++; return task; }, {
    profileId: "Demo", platforms: [...P.PLATFORM_LIST, "51job", "163"],
  }, { log: line => logs.push(line) }, async page => blocked.add(page));
  const result = parseResultFromConsole(logs);
  assert.equal(result.ok, true);
  assert.equal(result.profileId, "Demo");
  assert.equal(result.parallel, true);
  assert.equal(spaces, 1);
  assert.equal(pages.length, 4);
  assert.equal(peakCreating, 3);
  assert.equal(peak, 4);
  assert.equal(blocked.size, 4);
  assert.deepEqual(result.results.map(r => r.platform), P.PLATFORM_LIST);
  assert.deepEqual(result.results.map(r => r.status), [
    "LOGGED_IN", "LOGGED_IN", "LOGGED_IN", "NOT_LOGGED_IN", "VERIFICATION_REQUIRED", "LOGGED_IN",
  ]);
  assert.deepEqual(reads, { boss: 1, zhaopin: 1, job51: 3, nowcoder: 1, liepin: 1, email163: 1 });
  assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 650);
  assert.ok(result.results.every(r => Number.isInteger(r.elapsedMs) && r.elapsedMs >= 0 && r.elapsedMs <= result.elapsedMs));
  assert.deepEqual(closes, [{ keep: [] }]);
  assert.equal(clicked, 0);
});

test("空白页按 350ms 轮询到 5500ms，其他页创建失败不影响清理", async () => {
  let clock = 0;
  const reads = [], logs = [], closes = [];
  const FakeDate = class extends Date { static now() { return clock; } };
  const timer = (fn, ms) => setImmediate(() => { clock += ms; fn(); });
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", "Date", "setTimeout", "clearTimeout", scriptSource("probe_platforms.js"));
  const page = {
    goto: async () => {},
    evaluate: async () => { reads.push(clock); return { url: E.probePlatforms.PLATFORM_URLS.boss }; },
  };
  await run(async () => ({
    pages: async () => [page],
    newPage: async () => { throw Error("fixture failure"); },
    finish: async opts => closes.push(opts),
  }), { platforms: ["boss", "liepin"] }, { log: line => logs.push(line) }, FakeDate, timer, clearImmediate);
  const result = parseResultFromConsole(logs);
  assert.deepEqual(reads.slice(0, 16), Array.from({ length: 16 }, (_, i) => i * 350));
  assert.equal(reads.length, 32);
  assert.equal(result.elapsedMs, 11000);
  assert.equal(result.results[0].elapsedMs, 5500);
  assert.equal(result.results[1].elapsedMs, 5500);
  assert.deepEqual(result.results.map(r => r.status), ["UNKNOWN", "UNKNOWN"]);
  assert.deepEqual(closes, [{ keep: [] }]);
});

test("51job 个人工作台含 login.51job.com/logout.php 退出帐号链接时不误判为未登录", () => {
  const P = E.probePlatforms;
  const src = scriptSource("probe_platforms.js");
  assert.match(src, /logout\|signout/i);
  assert.match(src, /退出\[账帐\]号/);
  const out = P.classifyProbeSignal("job51", {
    url: "https://i.51job.com/userset/my_apply.php",
    title: "我的申请丨前程无忧（51Job）",
    body: "我的简历 谁看过我 沟通 退出帐号",
    signals: { workspace: true, logout: true, loginForm: false, loginButton: false, captcha: false },
  });
  assert.equal(out.status, "LOGGED_IN");
});

test("探测导航超时返回 UNKNOWN 且不点击页面", async () => {
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", scriptSource("probe_platforms.js"));
  let finished = 0, clicked = 0;

  // Timeout / network failure becomes UNKNOWN without clicking anything.
  const timeoutPage = {
    goto: async () => { throw new Error("Timeout 12000ms exceeded"); },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: async () => { throw new Error("should not evaluate after goto failure"); },
    click: async () => { clicked += 1; },
  };
  let timeoutResult;
  const timeoutTask = { pages: async () => [timeoutPage], finish: async () => { finished += 1; } };
  await run(async () => timeoutTask, { profileId: "Profile 1", platforms: ["boss"], timeoutMs: 3000 }, {
    log: (line) => { timeoutResult = parseResultFromConsole([line]); },
  });
  assert.equal(timeoutResult.ok, true);
  assert.equal(timeoutResult.results[0].status, "UNKNOWN");
  assert.match(timeoutResult.results[0].reason, /超时/);
  assert.equal(finished, 1);
  assert.equal(clicked, 0);
});

test("Boss 纯分页/游标/目标匹配/消息合并辅助函数", () => {
  const B = E.bossSync;
  const T = E.bossThread;
  assert.equal(B.normalizeBossSyncMode("full"), "full_history");
  assert.equal(B.normalizeBossSyncMode("full_history"), "full_history");
  assert.equal(B.normalizeBossSyncMode(undefined), "incremental");

  const chats = [
    { external_id: "j1", company_name: "A公司", job_title: "测试", recruiter_name: "HR1", last_msg: "hi", unread_count: 1, hr_replied: false },
    { external_id: "j2", company_name: "B公司", job_title: "开发", recruiter_name: "HR2", last_msg: "hello", unread_count: 0, hr_replied: true },
    { external_id: "j3", company_name: "C公司", job_title: "产品", recruiter_name: "HR3", last_msg: "old", unread_count: 0, hr_replied: false },
  ];
  const cursor = {
    offset: 0,
    seen: [
      { key: "j1", fingerprint: "hi|1|0" },
      { key: "j2", fingerprint: "hello|0|1" },
      { key: "j3", fingerprint: "old|0|0" },
    ],
  };
  const inc = B.applyBossCursorPagination(chats, cursor, { mode: "incremental", limit: 10, staleThreshold: 2 });
  assert.equal(inc.chats.length, 0);
  assert.equal(inc.stoppedByCursor, true);
  assert.equal(inc.hasMore, false);
  assert.equal(inc.cursor.seen.length, 3);

  const changed = chats.map((c) => ({ ...c }));
  changed[0].last_msg = "new reply";
  changed[0].unread_count = 2;
  const inc2 = B.applyBossCursorPagination(changed, cursor, { mode: "incremental", limit: 10, staleThreshold: 3 });
  assert.deepEqual(inc2.chats.map((c) => c.external_id), ["j1"]);
  assert.equal(inc2.cursor.seen.find((s) => s.key === "j1").fingerprint, "new reply|2|0");

  const parsed = B.normalizeBossCursor(JSON.stringify({ offset: 1, seen: ["J1"] }));
  assert.deepEqual(parsed.seen, [{ key: "j1", fingerprint: "" }]);
  assert.equal(parsed.offset, 1);

  const p1 = B.applyBossCursorPagination(chats, { offset: 0, seen: [] }, { mode: "full_history", limit: 2 });
  assert.equal(p1.chats.length, 2);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.cursor.offset, 2);
  const p2 = B.applyBossCursorPagination(chats, p1.cursor, { mode: "full_history", limit: 2 });
  assert.deepEqual(p2.chats.map((c) => c.external_id), ["j3"]);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.cursor.offset, 3);

  assert.deepEqual(B.mergeBossChatSnapshots([chats[0]], [chats[0], chats[1]]).map((c) => c.external_id), ["j1", "j2"]);
  assert.equal(B.matchBossTarget(chats[0], { targetCompany: "a公司" }), true);
  assert.equal(B.matchBossTarget(chats[0], { targetJobUrl: "https://www.zhipin.com/job_detail/j1.html" }), true);
  assert.equal(B.matchBossTarget(chats[0], { targetJobUrl: "https://www.zhipin.com/job_detail/j9.html" }), false);
  assert.deepEqual(B.selectBossChats(chats, { mode: "incremental" }).map((c) => c.external_id), ["j1", "j2"]);

  const older = [{ id: "1", sender: "ME", text: "a", time: "1" }, { id: "2", sender: "HR", text: "b", time: "2" }];
  const newer = [{ id: "0", sender: "ME", text: "old", time: "0" }, { id: "1", sender: "ME", text: "a", time: "1" }];
  assert.deepEqual(T.mergeBossThreadMessages(older, newer).map((m) => m.id), ["0", "1", "2"]);
});

function bossThreadFixture({ budget = false } = {}) {
  const state = { loadMore: true, scrollLoaded: false, olderLoaded: false };
  const scroller = {
    scrollTop: 100, scrollHeight: 1000, clientHeight: 500,
    dispatchEvent() {
      if (!state.olderLoaded) {
        state.olderLoaded = true;
        messages.unshift(
          makeMsg("6", "ME", "更早一"),
          makeMsg("7", "HR", "更早二"),
        );
        list.dataset.historyComplete = "true";
      }
    },
  };
  function makeMsg(id, sender, text) {
    const mine = sender === "ME";
    return {
      dataset: {}, innerText: text, offsetHeight: 1,
      querySelector: () => null,
      matches: (q) => mine && q === ".item-myself",
      __vue__: { _props: { message: { mid: id, text, isSelf: mine } } },
    };
  }
  const messages = [makeMsg("10", "ME", "新一"), makeMsg("11", "HR", "新二")];
  const loadMoreBtn = {
    offsetHeight: 20, disabled: false, innerText: "查看更多历史消息",
    click() {
      if (!state.loadMore) return;
      state.loadMore = false;
      messages.unshift(makeMsg("8", "ME", "中间一"), makeMsg("9", "HR", "中间二"));
    },
  };
  const list = {
    offsetHeight: 1,
    dataset: { historyComplete: "false" },
    get children() { return messages; },
    closest: (sel) => sel === ".chat-message" ? scroller : null,
    parentElement: scroller,
  };
  const panel = {
    offsetHeight: 1,
    querySelector(sel) {
      if (sel === ".position-name") return { innerText: "测试" };
      if (sel.includes(".im-list")) return list;
      if (sel.includes(".loading") || sel.includes(".sending")) return null;
      if (sel.includes(".load-more") || sel.includes("[data-load-more]")) return state.loadMore ? loadMoreBtn : null;
      if (sel.includes(".virtual-list")) return null;
      if (sel.includes("[data-history-start=true]") || sel.includes(".no-more-message")) return null;
      if (sel.includes(".message-card")) return null;
      if (sel.includes("input[type=file]")) return null;
      return null;
    },
    querySelectorAll() { return []; },
  };
  const row = {
    offsetHeight: 1,
    closest: () => row,
    click() {},
    querySelector: () => null,
    __vue__: { _props: { source: { encryptJobId: "job", uid: "peer", brandName: "A公司", positionName: "测试", name: "HR" } } },
  };
  const document = {
    querySelectorAll(sel) {
      if (sel.includes(".im-main-panel__timeline-inner")) return [list];
      if (sel.includes(".im-main-panel") || sel.includes(".chat-panel")) return [panel];
      if (sel.includes(".friend-content") || sel.includes(".geek-item") || sel.includes(".friend-item")) return [row];
      return [];
    },
    querySelector: () => null,
  };
  const page = {
    evaluate: (fn, arg) => fn(arg),
    waitForTimeout: async () => {},
  };
  return { page, document, state, list };
}

test("Boss 会话深度读取点击加载更多并滚动到最早消息，返回 historyComplete 与去重 messages", async () => {
  const source = scriptSource("boss_thread.js");
  const fixture = bossThreadFixture();
  const readBossThread = new Function("document", source + "\nreturn readBossThread;")(fixture.document);
  const result = await readBossThread(fixture.page, {
    external_id: "job", job_title: "测试", peer: "peer",
  }, Date.now() + 5000, { maxRounds: 10, budgetMs: 5000 });
  assert.equal(result.historyComplete, true);
  assert.equal(result.contextComplete, true);
  assert.deepEqual(result.messages.map((m) => m.id), ["6", "7", "8", "9", "10", "11"]);
  assert.equal(new Set(result.messages.map((m) => m.id)).size, 6);

  const limited = bossThreadFixture();
  const readLimited = new Function("document", source + "\nreturn readBossThread;")(limited.document);
  const partial = await readLimited(limited.page, {
    external_id: "job", job_title: "测试", peer: "peer",
  }, Date.now() + 5000, { maxRounds: 2, budgetMs: 5000 });
  assert.equal(partial.historyComplete, false);
  assert.equal(partial.truncated, true);
});

test("Boss full_history 模式不跳过会话内消息读取，并输出 cursor/hasMore", async () => {
  const fixture = bossThreadFixture();
  // Reuse the same DOM as list row + active thread.
  const { document, page: basePage, list } = fixture;
  const row = document.querySelectorAll(".user-list .friend-content")[0];
  row.querySelector = (sel) => {
    if (sel === ".last-msg-text") return { innerText: "最新消息" };
    return null;
  };
  row.querySelectorAll = () => [];
  row.innerText = "A公司 测试 最新消息";
  row.__vue__ = {
    _props: {
      source: {
        encryptJobId: "job1", encryptUid: "peer1", brandName: "A公司", positionName: "测试",
        name: "HR1", lastText: "最新消息", unreadCount: 0, relationType: 0, lastIsSelf: true,
      },
    },
  };
  // Make the thread active and complete immediately.
  fixture.state.loadMore = false;
  fixture.state.olderLoaded = true;
  list.dataset.historyComplete = "true";
  const page = {
    ...basePage,
    goto: async () => {},
    waitForLoadState: async () => {},
    click: async () => {},
    evaluate: (fn, arg) => Function(
      "document", "location", "getComputedStyle", "arg", "Date", "setTimeout",
      "return (" + fn + ")(arg)"
    )(document, new URL("https://www.zhipin.com/web/geek/chat"), () => ({}), arg, Date, (f) => f()),
  };
  const source = scriptSource("boss_thread.js") + "\n" + scriptSource("sync_boss_chats.js");
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [page],
    handOff: async () => {},
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  await run(async () => task, {
    profileId: "Demo", mode: "full_history", handOffOnVerify: false,
    maxItems: 20, listScrollRounds: 2, listBudgetMs: 3000, threadBudgetMs: 5000,
  }, { log: (line) => { result = parseResultFromConsole([line]); } });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  assert.equal(result.mode, "full_history");
  assert.equal(result.chats.length, 1);
  assert.ok(Array.isArray(result.chats[0].thread.messages));
  assert.equal(result.chats[0].thread.messages.length, 2);
  assert.equal(result.chats[0].thread.historyComplete, true);
  assert.ok(Array.isArray(result.cursor.seen));
  assert.equal(result.cursor.seen[0].key, "job1");
  assert.equal(typeof result.hasMore, "boolean");
});

test("智联纯合并/消息去重/分页辅助函数", () => {
  const Z = E.zhaopinSync;
  assert.equal(Z.normalizeZhaopinMode("full"), "full_history");
  assert.equal(Z.normalizeZhaopinMode("incremental"), "incremental");
  const a = { company_name: "A", job_title: "测试", recruiter_name: "HR" };
  assert.equal(Z.mergeZhaopinItems([a], [a, { ...a, company_name: "B" }]).length, 2);
  const older = [{ id: "1", sender: "ME", text: "a", time: "1" }, { id: "2", sender: "HR", text: "b", time: "2" }];
  const newer = [{ id: "0", sender: "ME", text: "old", time: "0" }, { id: "1", sender: "ME", text: "a", time: "1" }];
  assert.deepEqual(Z.mergeZhaopinMessages(older, newer).map((m) => m.id), ["0", "1", "2"]);
  const p1 = Z.paginateZhaopinItems([a, { ...a, company_name: "B" }, { ...a, company_name: "C" }], { offset: 0 }, 2);
  assert.equal(p1.items.length, 2);
  assert.equal(p1.hasMore, true);
  const p2 = Z.paginateZhaopinItems([a, { ...a, company_name: "B" }, { ...a, company_name: "C" }], p1.cursor, 2);
  assert.equal(p2.items.length, 1);
  assert.equal(p2.hasMore, false);
});

function zhaopinFullHistoryPage() {
  const state = { opened: "", olderLoaded: false };
  const scroller = {
    scrollTop: 100, scrollHeight: 1000, clientHeight: 500,
    dispatchEvent() {
      if (!state.olderLoaded && state.opened) {
        state.olderLoaded = true;
        state.messages.unshift(
          { id: "1", text: "最早一", mine: false, time: "09:00" },
          { id: "2", text: "最早二", mine: true, time: "09:01" },
        );
      }
    },
  };
  state.messages = [
    { id: "3", text: "最新三", mine: true, time: "09:02" },
    { id: "4", text: "最新四", mine: false, time: "09:03" },
  ];
  function makeMessageNode(m) {
    const bubble = {
      classList: { contains: (cls) => cls === "im-message__bubble--me" && m.mine },
      innerText: m.text,
    };
    return {
      dataset: { messageId: m.id },
      getAttribute: () => null,
      querySelector(sel) {
        if (sel === ".im-message__bubble") return bubble;
        if (sel === ".im-message__bubble-inner") return { innerText: m.text };
        if (sel === ".im-message__time") return { innerText: m.time };
        return null;
      },
    };
  }
  const timeline = {
    dataset: {},
    get querySelectorAll() { return () => state.messages.map(makeMessageNode); },
    querySelector: () => null,
    closest: (sel) => sel.includes("timeline") || sel.includes("chat-list") ? scroller : null,
    parentElement: scroller,
  };
  function makeRow(company, job, hr, preview, badge) {
    return {
      offsetHeight: 20,
      querySelector(sel) {
        if (sel === ".im-session-item__name") return { innerText: hr };
        if (sel === ".im-session-item__company-name") return { innerText: company };
        if (sel === ".im-session-item__job") return { innerText: job };
        if (sel === ".im-session-item__preview-text") return { innerText: preview };
        if (sel === ".im-session-item__time") return { innerText: "10:00" };
        if (sel === ".im-session-item__badge") return { innerText: badge };
        return null;
      },
      click() {
        state.opened = hr;
        scroller.scrollTop = 100;
        state.olderLoaded = false;
        state.messages = [
          { id: "3", text: "最新三", mine: true, time: "09:02" },
          { id: "4", text: "最新四", mine: false, time: "09:03" },
        ];
      },
    };
  }
  const rows = [
    makeRow("目标公司", "测试工程师", "张HR", "最新预览", ""),
    makeRow("其他公司", "开发工程师", "李HR", "其他预览", "1"),
  ];
  const document = {
    body: { innerText: "我的沟通 投递记录 沟通中" },
    querySelectorAll(sel) {
      if (sel === ".im-session-item") return rows;
      if (sel.includes(".im-main-panel__timeline-inner")) return [timeline];
      return [];
    },
    querySelector(sel) {
      if (sel === ".im-main-panel__timeline-inner") return timeline;
      if (sel === ".im-chat-header__name") return state.opened ? { innerText: state.opened } : null;
      return null;
    },
  };
  const page = {
    goto: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => Function(
      "document", "location", "getComputedStyle", "arg", "Date", "setTimeout",
      "return (" + fn + ")(arg)"
    )(document, new URL("https://i.zhaopin.com/im?refcode=4019"), () => ({}), arg, Date, (f) => f()),
  };
  return { page, state, rows, timeline };
}

test("智联 full_history/targetCompany 展开会话抓取全部可见历史气泡并保留 lastMessage", async () => {
  const fixture = zhaopinFullHistoryPage();
  const source = scriptSource("sync_zhaopin.js");
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [fixture.page],
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  await run(async () => task, {
    profileId: "Demo", mode: "full_history", targetCompany: "目标公司",
    historyScrollRounds: 8, threadBudgetMs: 8000, handOffOnVerify: false,
  }, { log: (line) => { result = parseResultFromConsole([line]); } });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.company_name, "目标公司");
  assert.deepEqual(item.messages.map((m) => m.text), ["最早一", "最早二", "最新三", "最新四"]);
  assert.deepEqual(item.messages.map((m) => m.sender), ["HR", "ME", "ME", "HR"]);
  assert.equal(item.lastMessage, "最新四");
  assert.equal(item.last_msg, "最新四");
  assert.equal(item.last_sender, "HR");
  assert.equal(item.hr_replied, true);
  assert.equal(item.historyComplete, true);
});

test("51job 纯合并/分页/消息提取辅助函数", () => {
  const J = E.job51Sync;
  assert.equal(J.normalizeJob51Mode("full"), "full_history");
  const r1 = { source: "chat", company_name: "A", job_title: "测试", recruiter_name: "HR", last_msg: "a" };
  const r2 = { source: "chat", company_name: "B", job_title: "开发", recruiter_name: "HR2", last_msg: "b" };
  assert.equal(J.mergeJob51Rows([r1], [r1, r2]).length, 2);
  const p1 = J.paginateJob51Rows([r1, r2], { offset: 0 }, 1);
  assert.equal(p1.items.length, 1);
  assert.equal(p1.hasMore, true);
  const p2 = J.paginateJob51Rows([r1, r2], p1.cursor, 1);
  assert.equal(p2.items.length, 1);
  assert.equal(p2.hasMore, false);
  const msgs = J.extractJob51Messages([
    { id: "1", text: "你好", sender: "HR", time: "10:00" },
    { id: "1", text: "重复", sender: "HR", time: "10:00" },
    { id: "2", text: "回复", mine: true, time: "10:01" },
    { id: "3", text: "   ", sender: "HR" },
  ]);
  assert.deepEqual(msgs.map((m) => [m.id, m.sender, m.text]), [["1", "HR", "你好"], ["2", "ME", "回复"]]);
  const merged = J.mergeJob51Messages([{ id: "2", sender: "ME", text: "回复" }], [{ id: "1", sender: "HR", text: "你好" }, { id: "2", sender: "ME", text: "回复" }]);
  assert.deepEqual(merged.map((m) => m.id), ["1", "2"]);
});

function job51FullHistoryPage() {
  const state = { opened: null, olderLoaded: false };
  const scroller = {
    scrollTop: 100, scrollHeight: 1000, clientHeight: 500,
    dispatchEvent() {
      if (state.opened && !state.olderLoaded) {
        state.olderLoaded = true;
        state.messages.unshift(
          { id: "1", text: "最早一", sender: "HR", time: "09:00" },
          { id: "2", text: "最早二", sender: "ME", time: "09:01" },
        );
      }
    },
  };
  state.messages = [
    { id: "3", text: "最新三", sender: "ME", time: "09:02" },
    { id: "4", text: "最新四", sender: "HR", time: "09:03" },
  ];
  function makeMessageNode(m) {
    return {
      offsetHeight: 20, className: m.sender === "ME" ? "message-item mine" : "message-item other",
      dataset: { messageId: m.id, sender: m.sender }, id: "", innerText: m.text,
      getAttribute: () => null,
      querySelector(sel) {
        if (sel.includes("content") || sel.includes("text")) return { innerText: m.text };
        if (sel.includes("time") || sel.includes("date")) return { innerText: m.time };
        return null;
      },
    };
  }
  const container = {
    dataset: {},
    get querySelectorAll() { return () => state.messages.map(makeMessageNode); },
    querySelector: () => null,
    closest: (sel) => sel.includes("chat-content") || sel.includes("message-panel") ? scroller : null,
    parentElement: scroller,
  };
  function makeRow(company, title, name, msg, jobId) {
    return {
      offsetHeight: 20, dataset: { jobId },
      querySelector(sel) {
        if (sel.includes("company")) return { innerText: company };
        if (sel.includes("job") || sel.includes("position")) return { innerText: title };
        if (sel.includes("msg") || sel.includes("last-message")) return { innerText: msg };
        if (sel.includes("unread") || sel.includes("badge")) return { innerText: "" };
        if (sel.includes("name")) return { innerText: name };
        return null;
      },
      click() {
        state.opened = { company, title, name };
        scroller.scrollTop = 100;
        state.olderLoaded = false;
        state.messages = [
          { id: "3", text: "最新三", sender: "ME", time: "09:02" },
          { id: "4", text: "最新四", sender: "HR", time: "09:03" },
        ];
      },
    };
  }
  const rows = [
    makeRow("目标公司", "测试工程师", "王HR", "最新消息", "12345678"),
    makeRow("其他公司", "开发工程师", "赵HR", "其他消息", "87654321"),
  ];
  const chatList = { scrollTop: 0, scrollHeight: 500, clientHeight: 500, dispatchEvent() {} };
  const document = {
    body: { get innerText() { return locationState.chat ? "我的沟通 聊天记录 沟通中" : "暂无投递记录"; } },
    querySelectorAll(sel) {
      if (sel.includes("chat-item") || sel.includes("session-item") || sel.includes("contact-item")) return rows;
      if (sel.includes("apply-id") || sel.startsWith(".apox") || sel.startsWith("li[")) return [];
      return [];
    },
    querySelector(sel) {
      if (sel.includes("chat-list") || sel.includes("session-list") || sel.includes("contact-list")) return chatList;
      if (sel.includes("chat-header") || sel.includes("chat-title") || sel.includes("session-title") || sel.includes("conversation-title")) {
        return state.opened ? { innerText: state.opened.company + " " + state.opened.title } : null;
      }
      if (sel.includes("message-list") || sel.includes("chat-record") || sel.includes("chat-msg-list")) {
        return state.opened ? container : null;
      }
      return null;
    },
  };
  const locationState = { chat: false };
  const location = {
    get href() { return locationState.chat ? "https://we.51job.com/pc/my/chat" : "https://i.51job.com/userset/my_apply.php"; },
    get hostname() { return locationState.chat ? "we.51job.com" : "i.51job.com"; },
    get origin() { return locationState.chat ? "https://we.51job.com" : "https://i.51job.com"; },
    get pathname() { return locationState.chat ? "/pc/my/chat" : "/userset/my_apply.php"; },
  };
  class Clock extends Date { static now() { clock += 1000; return clock; } }
  let clock = 0;
  const page = {
    goto: async (url) => { locationState.chat = String(url).includes("we.51job.com"); clock = 0; },
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => {
      clock = 0;
      return Function(
        "document", "location", "getComputedStyle", "arg", "Date", "setTimeout",
        "return (" + fn + ")(arg)"
      )(document, location, () => ({}), arg, Clock, (f) => f());
    },
  };
  return { page, state, rows, timeline: container };
}

test("51job full_history/targetCompany 展开对应会话抓取历史 messages[] 并保留状态", async () => {
  const fixture = job51FullHistoryPage();
  const source = scriptSource("sync_job51.js");
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [fixture.page],
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  await run(async () => task, {
    profileId: "Demo", mode: "full_history", targetCompany: "目标公司",
    handOffOnVerify: false, threadBudgetMs: 8000,
  }, { log: (line) => { result = parseResultFromConsole([line]); } });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  assert.equal(result.chatCount, 1);
  const chatItem = result.items.find((it) => it.source === "chat");
  assert.ok(chatItem);
  assert.equal(chatItem.company_name, "目标公司");
  assert.deepEqual(chatItem.messages.map((m) => m.text), ["最早一", "最早二", "最新三", "最新四"]);
  assert.deepEqual(chatItem.messages.map((m) => m.sender), ["HR", "ME", "ME", "HR"]);
  assert.equal(chatItem.historyComplete, true);
  assert.equal(chatItem.lastMessage, "最新四");
});

test("猎聘纯合并/消息去重/分页辅助函数", () => {
  const L = E.liepinSync;
  assert.equal(L.normalizeLiepinMode("full"), "full_history");
  const c1 = { source: "chat", conversation_id: "c1", company_name: "A", recruiter_name: "HR" };
  assert.equal(L.mergeLiepinItems([c1], [c1, { ...c1, conversation_id: "c2" }]).length, 2);
  const merged = L.mergeLiepinMessages(
    [{ id: "2", sender: "HR", text: "b" }],
    [{ id: "1", sender: "ME", text: "a" }, { id: "2", sender: "HR", text: "b" }],
  );
  assert.deepEqual(merged.map((m) => m.id), ["1", "2"]);
  const paged = L.paginateLiepinItems([c1, { ...c1, conversation_id: "c2" }], { offset: 0 }, 1);
  assert.equal(paged.items.length, 1);
  assert.equal(paged.hasMore, true);
  const extracted = L.extractLiepinMessages([{ id: "1", text: "hi", sender: "HR" }, { id: "2", text: "  " }]);
  assert.deepEqual(extracted, [{ id: "1", sender: "HR", text: "hi", time: "" }]);
});

function liepinFullHistoryPage() {
  const state = { entryOpened: false, openedContact: null, olderLoaded: false };
  const scroller = {
    scrollTop: 100, scrollHeight: 1000, clientHeight: 500,
    dispatchEvent() {
      if (state.openedContact && !state.olderLoaded) {
        state.olderLoaded = true;
        state.messages.unshift(
          { id: "1", text: "最早一", sender: "HR", time: "09:00" },
          { id: "2", text: "最早二", sender: "ME", time: "09:01" },
        );
      }
    },
  };
  state.messages = [
    { id: "3", text: "最新三", sender: "ME", time: "09:02" },
    { id: "4", text: "最新四", sender: "HR", time: "09:03" },
  ];
  const contactData = {
    oppositeImId: "other1", imId: "self", latestMsgSendImId: "other1",
    company: "目标公司", name: "李HR", unReadCnt: 0, jobId: "19999999",
    jobTitle: "产品经理", latestMsgTime: Date.now(),
  };
  function makeMessageNode(m) {
    return {
      offsetHeight: 20, className: m.sender === "ME" ? "im-ui-message mine" : "im-ui-message other",
      dataset: { messageId: m.id, sender: m.sender }, id: "", innerText: m.text,
      getAttribute: () => null,
      querySelector(sel) {
        if (sel.includes("content") || sel.includes("text")) return { innerText: m.text };
        if (sel.includes("time") || sel.includes("date")) return { innerText: m.time };
        return null;
      },
    };
  }
  const container = {
    dataset: {},
    get querySelectorAll() { return () => state.messages.map(makeMessageNode); },
    querySelector: () => null,
    closest: (sel) => sel.includes("chat-content") || sel.includes("message-panel") || sel.includes("chat-panel") ? scroller : null,
    parentElement: scroller,
  };
  const contactRow = {
    offsetHeight: 40,
    __reactInternalInstance$demo: { return: { memoizedProps: { contact: contactData } } },
    querySelector(sel) {
      if (sel.includes("last-message")) return { innerText: "最新消息" };
      if (sel.includes("company")) return { innerText: "目标公司" };
      if (sel.includes("name")) return { innerText: "李HR" };
      return null;
    },
    click() {
      state.openedContact = contactData;
      scroller.scrollTop = 100;
      state.olderLoaded = false;
      state.messages = [
        { id: "3", text: "最新三", sender: "ME", time: "09:02" },
        { id: "4", text: "最新四", sender: "HR", time: "09:03" },
      ];
    },
  };
  const entry = {
    classList: { contains: () => false },
    click() { state.entryOpened = true; },
  };
  const location = {
    href: "https://c.liepin.com/job/record/apply",
    hostname: "c.liepin.com", origin: "https://c.liepin.com", pathname: "/job/record/apply",
  };
  const document = {
    body: { innerText: "暂无投递记录" },
    querySelectorAll(sel) {
      if (sel.includes("contact-list-item")) return state.entryOpened ? [contactRow] : [];
      if (sel.includes("message-item") || sel.includes("msg-item") || sel.includes("im-message") || sel.includes("im-ui-message")) {
        return state.openedContact ? state.messages.map(makeMessageNode) : [];
      }
      return [];
    },
    querySelector(sel) {
      if (sel.includes("basic-entry")) return entry;
      if (sel.includes("contact-list-wrapper")) return null;
      if (sel.includes("chat-header") || sel.includes("chat-title") || sel.includes("conversation-header")) {
        return state.openedContact ? { innerText: state.openedContact.company + " " + state.openedContact.name } : null;
      }
      if (sel.includes("message-list") || sel.includes("chat-record") || sel.includes("im-ui-chat-message-list")) {
        return state.openedContact ? container : null;
      }
      return null;
    },
  };
  class Clock extends Date { static now() { clock += 1000; return clock; } }
  let clock = 0;
  const page = {
    goto: async () => {},
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => {
      clock = 0;
      return Function(
        "document", "location", "getComputedStyle", "arg", "Date", "setTimeout",
        "return (" + fn + ")(arg)"
      )(document, location, () => ({}), arg, Clock, (f) => f());
    },
  };
  return { page, state, contactRow, timeline: container };
}

test("猎聘 full_history/targetCompany 只读展开联系人抽屉读取历史并返回 historyComplete/warnings", async () => {
  const fixture = liepinFullHistoryPage();
  const source = scriptSource("sync_liepin.js");
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [fixture.page],
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  await run(async () => task, {
    profileId: "Demo", mode: "full_history", targetCompany: "目标公司",
    handOffOnVerify: false, threadBudgetMs: 8000,
  }, { log: (line) => { result = parseResultFromConsole([line]); } });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  const item = result.items.find((it) => it.conversation_id === "other1");
  assert.ok(item);
  assert.deepEqual(item.messages.map((m) => m.text), ["最早一", "最早二", "最新三", "最新四"]);
  assert.equal(item.historyComplete, true);
  assert.equal(result.historyComplete, true);
  assert.ok(Array.isArray(result.warnings));
  assert.deepEqual(result.warnings, []);
});

test("牛客纯合并/分页/消息中心判定辅助函数不伪造消息", () => {
  const N = E.nowcoderSync;
  assert.equal(N.normalizeNowcoderMode("full"), "full_history");
  const d1 = { job_id: "1", company_name: "A", job_title: "测试" };
  const d2 = { job_id: "2", company_name: "B", job_title: "开发" };
  assert.equal(N.mergeNowcoderDeliverItems([d1], [d1, d2]).length, 2);
  const p1 = N.paginateNowcoderItems([d1, d2], { offset: 0 }, 1);
  assert.equal(p1.items.length, 1);
  assert.equal(p1.hasMore, true);
  assert.deepEqual(N.extractNowcoderMessages([{ id: "1", text: "你好", sender: "HR" }, { id: "2", text: "" }]), [
    { id: "1", sender: "HR", text: "你好", time: "" },
  ]);
  const unavailable = N.classifyNowcoderMessageCenter({ hasMessageList: false, rows: [] });
  assert.equal(unavailable.available, false);
  assert.deepEqual(unavailable.messages, []);
  assert.deepEqual(unavailable.warnings, ["牛客网当前仅支持投递进度同步，站内私信受平台结构限制"]);
  const fake = N.classifyNowcoderMessageCenter({ rows: [{ text: "   " }] });
  assert.equal(fake.available, false);
  assert.deepEqual(fake.messages, []);
  const available = N.classifyNowcoderMessageCenter({ rows: [{ id: "m1", text: "面试通知", sender: "HR", time: "10:00" }] });
  assert.equal(available.available, true);
  assert.equal(available.messages.length, 1);
  assert.deepEqual(available.warnings, []);
});

test("牛客同步检查消息中心，无入口时明确 warning 且仍返回投递记录", async () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} 10:00`;
  const card = {
    innerText: `${today} 简历待处理 测试工程师 目标公司 20K-30K`,
    parentElement: null,
    getBoundingClientRect: () => ({ height: 80, width: 500 }),
    querySelector(sel) {
      if (sel.includes("nowpick") || sel.includes("/jobs/detail/")) return { innerText: "测试工程师" };
      if (sel.includes("company") || sel.includes("school/schedule")) return { innerText: "目标公司" };
      return null;
    },
  };
  const anchor = {
    href: "https://www.nowcoder.com/jobs/detail/123456",
    innerText: "测试工程师",
    parentElement: card,
  };
  const document = {
    body: { innerText: "我的投递 投递记录 简历待处理" },
    querySelectorAll(sel) {
      if (sel.includes("nowpick") || sel.includes("/jobs/detail/")) return [anchor];
      if (sel.includes("button") || sel.includes("href")) return [];
      if (sel.includes("message-session") || sel.includes("conversation-item") || sel.includes("msg-item")) return [];
      return [];
    },
    querySelector: () => null,
  };
  const location = { href: "https://www.nowcoder.com/jobs/mine/deliver", hostname: "www.nowcoder.com" };
  const page = {
    goto: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => Function(
      "document", "location", "getComputedStyle", "arg", "Date",
      "return (" + fn + ")(arg)"
    )(document, location, () => ({}), arg, Date),
  };
  const source = scriptSource("sync_nowcoder.js");
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [page],
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  await run(async () => task, { profileId: "Demo", handOffOnVerify: false }, {
    log: (line) => { result = parseResultFromConsole([line]); },
  });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].job_id, "123456");
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.warnings, ["牛客网当前仅支持投递进度同步，站内私信受平台结构限制"]);
  assert.equal(result.messageCenter.available, false);
});

test("163 纯合并/游标/分页截断/邮件行提取辅助函数", () => {
  const M = E.email163Sync;
  assert.equal(M.normalizeEmailMode("full"), "full_history");
  assert.equal(M.normalizeEmailMode(undefined), "incremental");
  const cursor = M.normalizeEmailCursor({ page: 2, seen: ["a|b|c"] });
  assert.equal(cursor.page, 2);
  assert.deepEqual(cursor.seen, ["a|b|c"]);
  assert.deepEqual(M.normalizeEmailCursor('["x"]').seen, ["x"]);
  assert.deepEqual(M.normalizeEmailCursor(["A|B|C"]).seen, ["a|b|c"]);

  const rowA = { sender: "hr@example.com", subject: "面试邀请", date: "2026-12-27", snippet: "请参加面试", unread: true };
  const rowB = { sender: "old@example.com", subject: "旧邮件", date: "2026-12-26", snippet: "旧", unread: false };
  const rowC = { sender: "old2@example.com", subject: "旧邮件2", date: "2026-12-25", snippet: "旧2", unread: false };
  const seen = [M.mailRowKey(rowB), M.mailRowKey(rowC)];
  const inc = M.mergeMailRows([], [rowA, rowB, rowC], { mode: "incremental", seen, staleThreshold: 2 });
  assert.deepEqual(inc.rows.map((r) => r.subject), ["面试邀请"]);
  assert.equal(inc.stoppedBySeen, true);
  const full = M.mergeMailRows([rowA], [rowA, rowB, rowB, rowC], { mode: "full_history", seen });
  assert.deepEqual(full.rows.map((r) => r.subject), ["面试邀请", "旧邮件", "旧邮件2"]);
  const built = M.buildMailCursor({ page: 1, seen: [] }, [rowA, rowB], 1, { mode: "full_history", exhausted: false });
  assert.equal(built.page, 2);
  assert.equal(built.seen.length, 2);
  assert.equal(built.exhausted, false);
  const extracted = M.extractMailRowsFromPlain([
    { sender: "a", subject: "s", date: "d", snippet: "x", unread: true },
    { sender: "a", subject: "s", date: "d", snippet: "dup" },
    { sender: "b", subject: "s2", date: "d2" },
  ]);
  assert.deepEqual(extracted.map((r) => [r.sender, r.subject, r.unread]), [["a", "s", true], ["b", "s2", false]]);
});

function email163Page() {
  const state = { folder: "", page: 1, rowClicks: 0 };
  const inboxPages = {
    1: [
      { sender: "new@example.com", subject: "新邮件A", date: "2026-12-27", snippet: "新摘要", unread: true },
      { sender: "old@example.com", subject: "旧邮件B", date: "2026-12-26", snippet: "旧摘要", unread: false },
      { sender: "old2@example.com", subject: "旧邮件C", date: "2026-12-25", snippet: "旧摘要2", unread: false },
    ],
    2: [
      { sender: "old3@example.com", subject: "旧邮件D", date: "2026-12-24", snippet: "旧摘要3", unread: false },
      { sender: "old4@example.com", subject: "旧邮件E", date: "2026-12-23", snippet: "旧摘要4", unread: false },
    ],
  };
  function makeRow(r) {
    return {
      className: r.unread ? "unread" : "",
      innerText: `${r.sender}\n${r.subject}\n${r.snippet}`,
      getBoundingClientRect: () => ({ height: 30, width: 400 }),
      querySelector(sel) {
        if (sel.includes("nui-user") || sel.includes("gI0") || sel.includes("@") || sel.includes("from") || sel.includes("sender")) return { innerText: r.sender };
        if (sel.includes("da0") || sel.includes("cG0") || sel.includes("subject") || sel.includes("title")) return { innerText: r.subject };
        if (sel.includes("gJ0") || sel.includes("date") || sel.includes("time")) return { innerText: r.date };
        return null;
      },
      click() { state.rowClicks += 1; },
    };
  }
  function makeFolder(label) {
    return {
      innerText: label, children: [],
      getBoundingClientRect: () => ({ x: 10, height: 20, width: 80 }),
      click() { state.folder = label; state.page = 1; },
    };
  }
  const folders = [makeFolder("收件箱"), makeFolder("已发送"), makeFolder("草稿箱")];
  const trap = { offsetHeight: 20, innerText: "下一页", closest: () => ({}), click() { state.rowClicks++; } };
  const folderTrap = { ...makeFolder("收件箱"), ...trap, innerText: "收件箱" };
  const nextButton = {
    innerText: "下一页", className: "", offsetHeight: 20, disabled: false,
    getAttribute: () => null,
    click() { if (state.folder === "收件箱" && state.page < 2) state.page += 1; },
  };
  const document = {
    body: { innerText: "收件箱 已发送 草稿箱" },
    querySelectorAll(sel) {
      if (sel.includes("treeitem")) return [folderTrap, ...folders];
      if (sel.includes("button") || sel.includes("next-page") || sel.includes("pagination-next")) {
        return state.folder === "收件箱" && state.page < 2 ? [trap, nextButton] : [trap];
      }
      if (sel.includes("role='row'") || sel.includes(".rF0") || sel.includes("mail_list_item") || sel.includes("nui-table-row") || sel.includes("mail-item")) {
        if (state.folder === "收件箱") return (inboxPages[state.page] || []).map(makeRow);
        if (state.folder === "已发送") return [makeRow({ sender: "hr@example.com", subject: "面试邀请", date: "2026-12-27", snippet: "已发送", unread: false })];
        return [];
      }
      return [];
    },
    querySelector: () => null,
  };
  const location = { href: "https://mail.163.com/", hostname: "mail.163.com" };
  const page = {
    goto: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => Function(
      "document", "location", "getComputedStyle", "arg", "Date",
      "return (" + fn + ")(arg)"
    )(document, location, () => ({}), arg, Date),
  };
  return { page, state, inboxPages };
}

test("163 同步支持 cursor 增量跳过已同步邮件并保持未读状态不变", async () => {
  const fixture = email163Page();
  const source = scriptSource(emailFile);
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  let result;
  let finished = 0;
  const task = {
    spaceId: "demo", pages: async () => [fixture.page],
    finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
  };
  const seen = [
    "old@example.com|旧邮件B|2026-12-26",
    "old2@example.com|旧邮件C|2026-12-25",
  ];
  await run(async () => task, {
    profileId: "Demo", mode: "incremental", cursor: { page: 1, seen }, staleThreshold: 2,
    handOffOnVerify: false,
  }, { log: (line) => { result = parseResultFromConsole([line]); } });
  assert.equal(finished, 1);
  assert.equal(result.status, "OK");
  assert.deepEqual(result.inbox.map((r) => r.subject), ["新邮件A"]);
  assert.equal(result.inbox[0].unread, true);
  assert.equal(result.hasMore, false);
  assert.equal(result.paginationComplete, true);
  assert.ok(result.cursor.seen.includes("new@example.com|新邮件a|2026-12-27"));
  assert.ok(result.cursor.seen.includes("old@example.com|旧邮件b|2026-12-26"));
  assert.equal(result.scannedPages, 1);
  assert.equal(fixture.state.rowClicks, 0);
});

test("163 full_history 多页扫描受上限保护，去重并返回 hasMore/paginationComplete", async () => {
  const source = scriptSource(emailFile);
  const run = new AsyncFunction("taskSpace", "__ARGS__", "console", source);
  async function simulate(maxPages) {
    const fixture = email163Page();
    let result;
    let finished = 0;
    const task = {
      spaceId: "demo", pages: async () => [fixture.page],
      finish: async ({ keep }) => { assert.deepEqual(keep, []); finished += 1; },
    };
    await run(async () => task, {
      profileId: "Demo", mode: "full_history", maxPages, handOffOnVerify: false,
    }, { log: (line) => { result = parseResultFromConsole([line]); } });
    assert.equal(finished, 1);
    assert.equal(fixture.state.rowClicks, 0);
    return { result, state: fixture.state };
  }
  const capped = await simulate(2);
  assert.equal(capped.result.status, "OK");
  assert.deepEqual(capped.result.inbox.map((r) => r.subject), ["新邮件A", "旧邮件B", "旧邮件C", "旧邮件D", "旧邮件E"]);
  assert.equal(capped.result.inbox[0].unread, true);
  assert.equal(capped.result.hasMore, true);
  assert.equal(capped.result.paginationComplete, false);
  assert.equal(capped.result.scannedPages, 2);
  assert.equal(capped.result.cursor.exhausted, false);
  assert.equal(capped.result.cursor.page, 3);
  assert.deepEqual(capped.result.sentSubjects, [{ to: "hr@example.com", subject: "面试邀请", date: "2026-12-27" }]);

  const complete = await simulate(5);
  assert.equal(complete.result.inbox.length, 5);
  assert.equal(complete.result.hasMore, false);
  assert.equal(complete.result.paginationComplete, true);
  assert.equal(complete.result.scannedPages, 2);
  assert.equal(complete.result.cursor.exhausted, true);
});

const syncFiles = ["sync_boss_chats.js", "sync_zhaopin.js", "sync_job51.js", "sync_liepin.js", "sync_nowcoder.js", emailFile];

// Mirror ego.rs injection, Boss concatenation and parse_marked_json's last-marker rule.
async function runWrapped(file, page, options = {}, newPage) {
  const logs = [];
  const args = { profileId: "Demo 8", mode: "full_history", cursor: {}, maxItems: 300, handOffOnVerify: true, ...options };
  const source = (file === syncFiles[0] ? scriptSource("boss_thread.js") + "\n" : "") + scriptSource(file);
  const run = new AsyncFunction("taskSpace", "console", "const __ARGS__ = " + JSON.stringify(args) +
    ";\nasync function main() {\n" + source + "\n}\nawait main();");
  const closes = [];
  let handoffs = 0;
  await run(async (_, config) => {
    assert.equal(config.profileId, args.profileId);
    return { pages: async () => [page], newPage, handOff: async () => { handoffs++; }, finish: async opts => { closes.push(opts); } };
  }, { log: line => logs.push(line) });
  assert.deepEqual(closes, [{ keep: [] }], file);
  assert.equal(handoffs, 0);
  assert.equal(logs.length, 1);
  const marker = "RESULT_JSON:";
  assert.equal(logs[0].lastIndexOf(marker), 0);
  return JSON.parse(logs[0].slice(marker.length).split("\n")[0]);
}

for (const file of syncFiles) {
  test(file + " 人工验证仍回收任务，不移交页面", async () => {
    const page = {
      goto: async () => {}, waitForTimeout: async () => {}, waitForLoadState: async () => {},
      evaluate: (fn, arg) => Function("document", "location", "arg", "return (" + fn + ")(arg)")(
        { body: { innerText: "请完成安全验证 拖动滑块" } }, new URL("https://example.invalid/verify"), arg),
    };
    const result = await runWrapped(file, page);
    assert.equal(result.status, "VERIFICATION_REQUIRED");
    assert.equal(result.taskSpaceId, null);
  });
}

test("智联真正按 Rust 游标和 maxItems 分页，增量扫描不会永久跳过列表头", async () => {
  const run = opts => runWrapped(syncFiles[1], zhaopinFullHistoryPage().page, { maxItems: 1, ...opts });
  const first = await run({});
  assert.deepEqual(first.items.map(i => i.company_name), ["目标公司"]);
  assert.equal(first.hasMore, true);
  assert.equal(first.historyComplete, false);
  const second = await run({ cursor: first.cursor, lastCursor: { cursor: first.cursor, sync_mode: "full_history" } });
  assert.deepEqual(second.items.map(i => i.company_name), ["其他公司"]);
  assert.equal(second.hasMore, false);
  assert.equal(second.historyComplete, true);
  const incremental = await run({ mode: "incremental", cursor: second.cursor, lastCursor: { sync_mode: "full_history" } });
  assert.equal(incremental.items[0].company_name, "目标公司");
});

for (const [file, fixture, targetJobUrl] of [
  [syncFiles[1], zhaopinFullHistoryPage, "https://jobs.zhaopin.com/CC123456.htm"],
  [syncFiles[2], job51FullHistoryPage, "https://jobs.51job.com/demo/12345678.html"],
  [syncFiles[3], liepinFullHistoryPage, "https://www.liepin.com/job/19999999.shtml"],
]) {
  test(file + " 目标岗位独立于全局偏移，拒绝不匹配的链接", async () => {
    const { page, rows } = fixture();
    if (file === syncFiles[1]) rows[0].dataset = { jobNumber: "CC123456" };
    const result = await runWrapped(file, page, { targetJobUrl, cursor: { offset: 9 } });
    assert.deepEqual(result.items.map(it => it.company_name), ["目标公司"]);
    assert.equal(result.items[0].messages.length, 4);
    assert.equal(result.historyComplete, true);
    assert.equal(result.hasMore, false);
    assert.deepEqual(result.warnings, []);
    const missing = await runWrapped(file, fixture().page, { targetJobUrl: targetJobUrl.replace(/\d+/, "99999999") });
    assert.deepEqual(missing.items, []);
    assert.ok(missing.warnings.length);
  });
}

test("163 全量断点实际定位到下一页，页中截断保留余下邮件", async () => {
  const run = cursor => runWrapped(emailFile, email163Page().page, { cursor, maxItems: 2 });
  const a = await run({});
  const b = await run(a.cursor);
  const c = await run(b.cursor);
  assert.deepEqual([a, b, c].map(r => r.inbox.map(m => m.subject)), [
    ["新邮件A", "旧邮件B"], ["旧邮件C", "旧邮件D"], ["旧邮件E"],
  ]);
  assert.equal(a.hasMore, true);
  assert.equal(c.historyComplete, true);
});

test("探测拒绝跨站工作台信号、优先识别登录表单，回执不带查询和片段", async () => {
  const page = {
    goto: async () => {},
    evaluate: async () => ({ url: "https://example.invalid/web/geek/chat", body: "全部消息 沟通中", signals: { workspace: true } }),
  };
  const result = await runWrapped("probe_platforms.js", page, { platforms: ["boss", "email163"] }, async () => ({
    goto: async () => {},
    evaluate: async () => ({
      url: "https://mail.163.com/js6/main.jsp?demo=example#inbox", body: "收件箱 草稿箱",
      signals: { loginForm: true, workspace: true },
    }),
  }));
  assert.deepEqual(result.results.map(r => r.status), ["UNKNOWN", "NOT_LOGGED_IN"]);
  assert.equal(result.results[1].url, "https://mail.163.com/js6/main.jsp");
});

test("页面初始化异常仍逐一回收探测及同步空间", async () => {
  for (const file of ["probe_platforms.js", ...syncFiles]) {
    let closes = 0;
    const task = {
      pages: async () => { throw new Error("fixture failure"); },
      finish: async opts => { assert.deepEqual(opts, { keep: [] }); closes++; },
    };
    const run = new AsyncFunction("taskSpace", "__ARGS__", "console", scriptSource(file));
    const attempt = run(async () => task, {}, { log() {} });
    if (file === "probe_platforms.js") await attempt;
    else await assert.rejects(attempt, /fixture failure/);
    assert.equal(closes, 1, file);
  }
});

test("牛客只访问投递记录，不接受任意地址或把其他私信放进目标岗位", async () => {
  const visits = [];
  const page = {
    goto: async url => { visits.push(url); },
    waitForTimeout: async () => {}, waitForLoadState: async () => {},
    evaluate: (fn, arg) => {
      const document = {
        body: { innerText: "投递记录" },
        querySelectorAll: sel => sel.includes("nowpick") ? [{
          href: "https://www.nowcoder.com/jobs/detail/789123",
          innerText: "2020/01/01 09:00 面试中",
          querySelector: s => ({ innerText: s.includes("company") ? "虚构公司" : "测试" }),
        }] : [],
      };
      return Function("document", "location", "arg", "return (" + fn + ")(arg)")(
        document, new URL("https://www.nowcoder.com/jobs/mine/deliver"), arg);
    },
  };
  for (const deliverUrl of ["https://example.invalid/jobs/mine/deliver", "https://www.nowcoder.com/message/send"]) {
    assert.equal((await runWrapped(syncFiles[4], page, { deliverUrl })).status, "NOT_READY");
  }
  assert.equal(visits.length, 0);
  const result = await runWrapped(syncFiles[4], page, {
    targetCompany: "虚构公司", targetJobUrl: "https://www.nowcoder.com/jobs/detail/789123", cursor: { offset: 8 },
  });
  assert.deepEqual(result.items.map(i => i.job_id), ["789123"]);
  assert.deepEqual(result.messages, []);
  assert.equal(result.historyComplete, false);
  assert.deepEqual(visits, ["https://www.nowcoder.com/jobs/mine/deliver"]);
});

test("163 邮件内容含回执标记时仍能按 Rust 最后标记解析", async () => {
  const fixture = email163Page();
  fixture.inboxPages[1][0].subject = "RESULT_JSON:示例";
  const result = await runWrapped(emailFile, fixture.page);
  assert.equal(result.inbox[0].subject, "RESULT_JSON:示例");
  assert.equal(fixture.state.rowClicks, 0);
});

test("Boss 历史控件文字变成发送按钮时不点击，重复内容有界退出", async () => {
  const { page, document } = bossThreadFixture();
  const panel = document.querySelectorAll(".im-main-panel")[0];
  const more = panel.querySelector(".load-more");
  let clicks = 0, waits = 0;
  more.innerText = "加载更多并发送";
  more.click = () => { clicks++; };
  page.waitForTimeout = async () => { waits++; };
  const read = Function("document", scriptSource("boss_thread.js") + ";return readBossThread")(document);
  const result = await read(page, { external_id: "job", peer: "peer" }, Date.now() + 60000, { maxRounds: 100000 });
  assert.equal(clicks, 0);
  assert.ok(waits > 0 && waits <= 5);
  assert.equal(result.historyComplete, false);
});

for (const [file, fixture] of [
  [syncFiles[1], zhaopinFullHistoryPage],
  [syncFiles[2], job51FullHistoryPage],
  [syncFiles[3], liepinFullHistoryPage],
]) {
  test(file + " 匹配到操作按钮时拒绝展开且不标为完整历史", async () => {
    const { page, rows, contactRow } = fixture();
    const row = contactRow || rows[0];
    let clicks = 0;
    row.closest = () => ({ tagName: "BUTTON" });
    row.innerText = "立即投递";
    row.click = () => { clicks++; };
    const result = await runWrapped(file, page, { targetCompany: "目标公司" });
    assert.equal(clicks, 0);
    assert.equal(result.historyComplete, false);
    assert.deepEqual(result.items[0].messages, []);
    assert.ok(result.warnings.length);
  });
}

for (const [file, fixture] of [
  [syncFiles[1], zhaopinFullHistoryPage],
  [syncFiles[2], job51FullHistoryPage],
  [syncFiles[3], liepinFullHistoryPage],
]) {
  test(file + " 加载控件仍在时，重复快照早停并保留未完成标记", async () => {
    const { page, timeline } = fixture();
    let reads = 0;
    timeline.querySelector = sel => {
      if (sel.includes("load-more")) { reads++; return {}; }
      return null;
    };
    const result = await runWrapped(file, page, { targetCompany: "目标公司", historyScrollRounds: 9999, threadBudgetMs: 999999 });
    assert.ok(reads >= 2 && reads <= 4);
    assert.equal(result.historyComplete, false);
    assert.equal(result.items[0].historyComplete, false);
    assert.ok(result.warnings.length);
  });
}

test("51job 与猎聘的申请记录也遵守 maxItems，末页游标复位", async () => {
  for (const file of [syncFiles[2], syncFiles[3]]) {
    const records = ["A", "B"].map((job_title, i) => ({
      source: file === syncFiles[2] ? "my_apply" : "apply", company_name: "虚构公司", job_title, job_id: String(i + 1),
    }));
    const page = {
      goto: async () => {},
      evaluate: async (_, arg) => !arg ? false : { items: arg.chat ? [] : records, atBottom: true },
    };
    const first = await runWrapped(file, page, { maxItems: 1 });
    assert.deepEqual(first.items.map(i => i.job_title), ["A"]);
    assert.equal(first.hasMore, true);
    const second = await runWrapped(file, page, { cursor: first.cursor, maxItems: 1 });
    assert.deepEqual(second.items.map(i => i.job_title), ["B"]);
    assert.equal(second.hasMore, false);
    assert.equal(second.cursor.offset, 0);
  }
});
