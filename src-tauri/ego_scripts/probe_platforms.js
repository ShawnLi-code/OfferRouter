// Read-only 6-platform login probe. It never clicks apply/send/login buttons and never bypasses captcha.
// Pure classification helpers are exposed through globalThis.__OR_EGO_EXPORTS__ so Node tests can import
// this file directly (the ego-browser entrypoint only runs when __ARGS__/taskSpace exist).

const PROBE_PLATFORM_LIST = ["boss", "zhaopin", "job51", "nowcoder", "liepin", "email163"];
const PROBE_PLATFORM_LABELS = {
  boss: "Boss直聘",
  zhaopin: "智联招聘",
  job51: "前程无忧",
  nowcoder: "牛客网",
  liepin: "猎聘",
  email163: "163 邮箱",
};
const PROBE_PLATFORM_URLS = {
  boss: "https://www.zhipin.com/web/geek/chat",
  zhaopin: "https://i.zhaopin.com/im?refcode=4019",
  job51: "https://i.51job.com/userset/my_apply.php",
  nowcoder: "https://www.nowcoder.com/jobs/mine/deliver",
  liepin: "https://c.liepin.com/job/record/apply",
  email163: "https://mail.163.com/",
};

const PROBE_VERIFY_TEXT_RE = /请完成安全验证|安全验证|滑动验证|拖动滑块|拖动滑块完成拼图|点击按钮进行验证|点击完成验证|行为验证|人机验证|图形验证码|请输入验证码|访问异常|账号异常|访问过于频繁|操作过于频繁/;
const PROBE_VERIFY_URL_RE = /security|verify|captcha|challenge|validate|safe-check/i;
const PROBE_VERIFY_TITLE_RE = /安全验证|验证码|访问受限|waf/i;

const PROBE_LOGIN_URL_RULES = {
  boss: (host, path) => /login\.zhipin\.com$/i.test(host) || /^\/web\/user(?:\/|$)/i.test(path) || /^\/(?:login|signin)(?:\/|$)/i.test(path),
  zhaopin: (host, path) => /passport\.zhaopin\.com$/i.test(host) || /^\/(?:login|signin)(?:\/|$)/i.test(path),
  job51: (host, path) => /^(?:login|passport)\.51job\.com$/i.test(host) || /^\/(?:login|signin)(?:[/.]|$)/i.test(path),
  nowcoder: (host, path) => /passport\.nowcoder\.com$/i.test(host) || /^\/(?:login|signin)(?:\/|$)/i.test(path),
  liepin: (host, path) => /passport\.liepin\.com$/i.test(host) || /^\/(?:login|signin)(?:\/|$)/i.test(path),
  email163: (host, path) => /passport\.163\.com$/i.test(host) || /^\/(?:login|signin)(?:\/|$)/i.test(path),
};

const PROBE_LOGIN_TEXT_RE = /(?:扫码|扫描二维码|手机(?:号)?|短信|验证码|密码|账号|立即|请先|重新|去)\s*登\s*[录陆]|登\s*[录陆]\s*[/／|]\s*注册|注册新账号|(?:^|\s)登\s*[录陆](?:\s|$)/;

const PROBE_LOGGED_IN_REASONS = {
  boss: "已进入 Boss 沟通列表",
  zhaopin: "已进入智联沟通工作台",
  job51: "已进入前程无忧个人工作台",
  nowcoder: "已进入牛客投递/消息页",
  liepin: "已进入猎聘投递/沟通页",
  email163: "已进入 163 邮箱工作台",
};

function normalizeProbePlatformName(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return "";
  if (value === "51job" || value === "51") return "job51";
  if (value === "163" || value === "email_163" || value === "mail163" || value === "163mail") return "email163";
  if (value === "boss直聘" || value === "zhipin") return "boss";
  if (value === "智联" || value === "智联招聘") return "zhaopin";
  if (value === "前程无忧") return "job51";
  if (value === "牛客" || value === "牛客网") return "nowcoder";
  if (value === "猎聘" || value === "猎聘网") return "liepin";
  return value;
}

function normalizeProbePlatforms(raw) {
  if (raw === undefined || raw === null || raw === "") return [...PROBE_PLATFORM_LIST];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,，;；]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const norm = normalizeProbePlatformName(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.length ? out : [...PROBE_PLATFORM_LIST];
}

function classifyProbeSignal(platform, input = {}) {
  const plat = normalizeProbePlatformName(platform);
  const data = input && typeof input === "object" ? input : {};
  if (!PROBE_PLATFORM_LIST.includes(plat)) {
    return { status: "UNKNOWN", reason: `不支持的平台: ${plat || "unknown"}` };
  }
  const urlText = String(data.url || data.href || "");
  let parsed = null;
  try { parsed = urlText ? new URL(urlText) : null; } catch (_) { parsed = null; }
  const host = String(parsed?.hostname || data.hostname || "").toLowerCase();
  const path = String(parsed?.pathname || data.pathname || "").toLowerCase();
  const title = String(data.title || "");
  const body = String(data.body ?? data.bodyText ?? data.text ?? "").slice(0, 6000);
  const signals = data.signals && typeof data.signals === "object" ? data.signals : {};

  const timedOut = Boolean(data.timedOut || data.timeout);
  const error = data.error ? String(data.error) : "";
  if (timedOut) return { status: "UNKNOWN", reason: "探测超时" };
  if (error) return { status: "UNKNOWN", reason: "页面加载异常" };
  const target = new URL(PROBE_PLATFORM_URLS[plat]);
  const domain = target.hostname.split(".").slice(-2).join(".");
  if (urlText && (parsed?.protocol !== "https:" || !(host === domain || host.endsWith("." + domain)))) {
    return { status: "UNKNOWN", reason: "页面域名未匹配平台" };
  }

  const captchaSignal = Boolean(
    signals.captcha || Number(signals.captchaCount || 0) > 0 ||
    data.hasCaptcha || data.captcha || data.captchaDetected
  );
  if (
    captchaSignal ||
    PROBE_VERIFY_URL_RE.test(path) ||
    PROBE_VERIFY_TITLE_RE.test(title) ||
    PROBE_VERIFY_TEXT_RE.test(body)
  ) {
    return { status: "VERIFICATION_REQUIRED", reason: "检测到安全验证/滑块验证，需要人工处理" };
  }

  const loginUrl = Boolean(PROBE_LOGIN_URL_RULES[plat](host, path));
  const loginSignal = Boolean(
    signals.loginForm || signals.loginButton || signals.qrLogin || Number(signals.loginCount || 0) > 0 ||
    data.hasLoginForm || data.loginForm || data.loginButton || data.login
  );
  const loginText = PROBE_LOGIN_TEXT_RE.test(body) || PROBE_LOGIN_TEXT_RE.test(title) ||
    /登\s*[录陆]|\b(?:log|sign)\s*in\b/i.test(title);
  if (loginUrl || loginSignal || loginText) {
    return {
      status: "NOT_LOGGED_IN",
      reason: loginUrl ? "跳转到登录页" : "检测到登录表单、按钮或登录提示",
    };
  }

  // A public redirect can share the platform domain, navigation and job links.
  const atTarget = parsed?.origin === target.origin && parsed.pathname.replace(/\/$/, "") === target.pathname;
  let workspaceUrl = atTarget;
  let workspace = signals.workspace === true || signals.logout === true;
  if (plat === "job51") {
    workspaceUrl = atTarget || (parsed?.origin === "https://we.51job.com" && /^\/pc\/my\/chat\/?$/.test(parsed.pathname));
    const personal = ["我的简历", "谁看过我", "申请记录", "退出"].filter(word => body.includes(word));
    workspace ||= atTarget && (title.includes("我的申请") || personal.length >= 2);
  } else if (plat === "liepin") {
    workspace = signals.workspace === true ||
      (signals.recordPanel === true && /应聘记录|已投递|投递记录/.test(title + "\n" + body));
  } else if (plat === "email163") {
    workspaceUrl = parsed?.origin === target.origin && /^\/(?:js\d+\/)?main\.jsp$/.test(parsed.pathname);
    workspace = signals.workspace === true && /收件箱/.test(body) && /草稿箱|已发送|写信/.test(body);
  }
  if (workspaceUrl && workspace) {
    return { status: "LOGGED_IN", reason: PROBE_LOGGED_IN_REASONS[plat] };
  }

  return { status: "UNKNOWN", reason: "页面结构未识别或空白页" };
}

function buildProbeResult(platform, input = {}, checkedAt, elapsedMs = 0) {
  const plat = normalizeProbePlatformName(platform) || String(platform || "");
  const classified = classifyProbeSignal(plat, input);
  const rawUrl = String(input?.url || "").split(/[?#]/)[0];
  return {
    platform: plat,
    status: classified.status,
    reason: classified.reason,
    url: PROBE_PLATFORM_LIST.includes(plat) ? rawUrl || PROBE_PLATFORM_URLS[plat] : "",
    checkedAt: checkedAt || new Date().toISOString(),
    elapsedMs,
  };
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.probePlatforms = {
    PLATFORM_LIST: PROBE_PLATFORM_LIST,
    PLATFORM_URLS: PROBE_PLATFORM_URLS,
    normalizeProbePlatformName,
    normalizeProbePlatforms,
    classifyProbeSignal,
    gatherProbeSnapshot,
    buildProbeResult,
  };
}

async function gatherProbeSnapshot(platform) {
  const selectors = {
    boss: ".user-list .friend-content,.chat-user .friend-content,li.friend-content",
    zhaopin: ".im-session-item .im-session-item__name,.im-session-item .im-session-item__preview-text",
    job51: ".apox .e,.apply-list .item,[data-apply-id],[class*='chat-list'] [class*='chat-item'],[class*='session-list'] [class*='session-item'],[class*='contact-list'] [class*='contact-item']",
    nowcoder: "[class*='deliver-item'],[data-delivery-id],[class*='avatar'],[class*='user-info']",
    liepin: "[data-apply-id]",
    email163: ".nui-tree,.js-component-tree,[id^='_mail_list_item'],#mailMain .rF0",
  };
  const visible = (el) => {
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility === "visible" && style.opacity !== "0";
  };
  const hasVisible = (selector, matches = () => true) =>
    [...document.querySelectorAll(selector)].some(el => visible(el) && matches(el));
  const body = (document.body?.innerText || "").slice(0, 6000);
  const requireText = platform === "boss" || platform === "zhaopin";
  const workspace = hasVisible(selectors[platform], el => !requireText || !!el.innerText?.trim());
  const recordPanel = platform === "liepin" && hasVisible("[class*='apply'],[class*='record'],[class*='user']");
  const captcha = hasVisible(
    ".geetest_panel,.nc-container,.captcha-dialog,.verify-slider,iframe[src*='captcha'],iframe[src*='verify'],[class*='captcha'],[id*='captcha']"
  );
  const loginForm = hasVisible(
    "form[action*='login' i],input[type='password'],iframe[src*='login' i],[class*='login-form' i],[class*='qrcode-login' i],[class*='login-box' i],[class*='login-btn' i],[class*='login-button' i],a[href*='/login' i]",
    el => {
      const href = String(el.getAttribute?.("href") || "");
      const label = (el.innerText || el.getAttribute?.("aria-label") || el.title || "").replace(/\s+/g, "");
      if (/logout|signout/i.test(href) || /^(退出|注销|Logout|Signout)/i.test(label)) return false;
      return true;
    }
  );
  const controls = [...document.querySelectorAll("a,button,[role='button'],input[type='submit']")]
    .filter(visible)
    .map(el => (el.innerText || el.getAttribute("aria-label") || el.title || el.getAttribute("value") || "").replace(/\s+/g, ""));
  const logout = controls.some(label => /^(退出登录|退出[账帐]号|注销登录|Logout|Signout)$/i.test(label));
  const loginButton = controls.some(label => /^(?!退出|注销).{0,12}(登[录陆]|SignIn|LogIn)/i.test(label));
  const signals = { workspace, recordPanel, logout, captcha, loginForm, loginButton };
  return {
    url: String(location.href || ""),
    title: String(document.title || ""),
    body,
    signals,
  };
}

function withProbeTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function probeOnePlatform(page, platform, deadline) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) return { timedOut: true };
  await withProbeTimeout(
    page.goto(PROBE_PLATFORM_URLS[platform], { waitUntil: "domcontentloaded", timeout }),
    timeout, "探测超时"
  );
  const pollUntil = Math.min(deadline, Date.now() + 5500);
  let snapshot = { timedOut: true };
  while (Date.now() < pollUntil) {
    try {
      snapshot = await withProbeTimeout(
        page.evaluate(gatherProbeSnapshot, platform), pollUntil - Date.now(), "探测超时"
      ) || { error: "页面评估无结果" };
    } catch (e) {
      // A redirect can invalidate the execution context between DOMContentLoaded and evaluate.
      if (!/execution context|context was destroyed|navigation/i.test(String(e))) throw e;
      snapshot = { error: "页面跳转中" };
    }
    if (classifyProbeSignal(platform, snapshot).status !== "UNKNOWN") break;
    const delay = Math.min(350, pollUntil - Date.now());
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  }
  return snapshot;
}

async function __orRunProbePlatforms() {
  const profileId = __ARGS__.profileId || "Profile 1";
  const platforms = normalizeProbePlatforms(__ARGS__.platforms);
  const timeoutMs = Math.min(15000, Math.max(3000, Number(__ARGS__.timeoutMs) || 10000));
  const overallBudgetMs = Math.min(70000, Math.max(10000, Number(__ARGS__.overallBudgetMs) || 60000));
  const startedAt = Date.now();
  const task = await taskSpace("probe-platforms-" + startedAt, { profileId });
  const result = { ok: true, profileId, parallel: true, results: [] };
  try {
    const p1 = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    const validCount = platforms.filter(p => PROBE_PLATFORM_LIST.includes(p)).length;
    const maxTabs = Math.max(1, Math.min(4, validCount));
    const extraPages = maxTabs > 1
      ? await Promise.all(Array.from({ length: maxTabs - 1 }, () => task.newPage().catch(() => null)))
      : [];
    const pool = [p1, ...extraPages.filter(Boolean)];
    await Promise.all(pool.map(page =>
      typeof __orEnableResourceBlock === "function" ? __orEnableResourceBlock(page).catch(() => {}) : Promise.resolve()
    ));
    const out = new Array(platforms.length);
    let nextIdx = 0;
    const worker = async (page) => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= platforms.length) return;
        const platform = platforms[idx];
        const start = Date.now();
        if (!PROBE_PLATFORM_LIST.includes(platform)) {
          out[idx] = buildProbeResult(platform);
          continue;
        }
        const deadline = Math.min(start + timeoutMs, startedAt + overallBudgetMs);
        let snapshot;
        try {
          snapshot = await probeOnePlatform(page, platform, deadline);
        } catch (e) {
          const error = String(e?.message || e || "页面加载异常");
          snapshot = { error, timedOut: /timeout|超时/i.test(error) };
        }
        out[idx] = buildProbeResult(platform, snapshot, new Date().toISOString(), Date.now() - start);
      }
    };
    await Promise.all(pool.map(page => worker(page)));
    result.results = out;
  } catch {
    result.ok = false;
    result.error = "探测异常中止";
  } finally {
    await task.finish({ keep: [] });
  }
  result.elapsedMs = Date.now() - startedAt;
  console.log("RESULT_JSON:" + JSON.stringify(result).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunProbePlatforms();
}
