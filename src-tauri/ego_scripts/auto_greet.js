// Strict text-only first greeting for one BOSS job. No attachments, no retries.
const mode = String(__ARGS__.mode || "");
const profileId = String(__ARGS__.profileId || "Profile 1");
const space = String(__ARGS__.space || "");
const url = String(__ARGS__.url || "");
const company = String(__ARGS__.company || "");
const title = String(__ARGS__.title || "");
const accountId = String(__ARGS__.accountId || "");
const hrIdArg = String(__ARGS__.hrId || "").trim();
const greetingText = String(__ARGS__.text ?? "");
const stopFile = String(__ARGS__.stopFile || "");
const imageFirstArg = __ARGS__.imageFirst;
const imagePath = String(__ARGS__.imagePath ?? "");
const imageFirst = mode === "send" && imageFirstArg === true;

const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

let parsedUrl = null;
try { parsedUrl = new URL(url); } catch {}
const validUrl = Boolean(parsedUrl && parsedUrl.protocol === "https:"
  && !parsedUrl.username && !parsedUrl.password && !parsedUrl.port
  && (parsedUrl.hostname === "www.zhipin.com" || parsedUrl.hostname === "zhipin.com"
    || parsedUrl.hostname.endsWith(".zhipin.com"))
  && parsedUrl.pathname.startsWith("/job_detail/")
  && parsedUrl.pathname.length > "/job_detail/".length
  && !/\/(?:search|login|security)(?:\/|$)/i.test(parsedUrl.pathname));

async function fileExists(path) {
  if (!path) return true;
  try {
    if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
      return process.getBuiltinModule("node:fs").existsSync(path);
    }
  } catch {}
  try {
    const fs = await import("node:fs");
    return fs.existsSync(path);
  } catch {
    return true;
  }
}

async function existingFile(path) {
  if (!path) return false;
  try {
    if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
      const fs = process.getBuiltinModule("node:fs");
      return fs.existsSync(path) && fs.statSync(path).isFile();
    }
  } catch {}
  try {
    const fs = await import("node:fs");
    return fs.existsSync(path) && fs.statSync(path).isFile();
  } catch {
    return true;
  }
}

function isAbsoluteImagePath(path) {
  return typeof path === "string" && path.length > 0 && !path.includes("\0")
    && (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/"));
}

function isImageFile(path) {
  return /\.(?:png|jpe?g|webp)$/i.test(path);
}

function containsContactExchange(text) {
  return /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)
    || /(?:\+?86[-\s]?)?1[3-9]\d{9}/.test(text)
    || /(?:微信|weixin|wechat|vx|v信|QQ|扣扣|手机号|电话号码|联系电话|电话联系|联系方式|交换.*联系|加我|添加好友)/i.test(text);
}

async function wait(page, ms) {
  if (typeof page?.waitForTimeout === "function") {
    try { await page.waitForTimeout(ms); } catch {}
  }
}

async function idle(page, timeout) {
  if (typeof page?.waitForLoadState === "function") {
    try { await page.waitForLoadState("networkidle", { timeout }); } catch {}
  }
}

async function inspectJob({ owner, city, company, title, targetPath, targetHost }) {
  const visible = e => Boolean(e) && e.offsetHeight > 0
    && (typeof getComputedStyle !== "function" || getComputedStyle(e).visibility !== "hidden");
  const qsa = (root, sel) => typeof root?.querySelectorAll === "function"
    ? [...root.querySelectorAll(sel)].filter(visible) : [];
  const qs = (root, sel) => typeof root?.querySelector === "function" ? root.querySelector(sel) : null;
  const one = (root, sel) => { const xs = qsa(root, sel); return xs.length === 1 ? xs[0] : null; };
  const text = e => String(e?.innerText ?? e?.textContent ?? "").trim();
  const idValue = v => {
    if (typeof v === "string" && !/^(?:null|undefined|0|false|nan)$/i.test(v.trim())) return v.trim();
    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return String(v);
    return "";
  };
  const collectBossIds = obj => {
    if (!obj || typeof obj !== "object") return;
    addId(obj.encryptBossId);
    addId(obj.encryptUid);
  };
  const body = String(document.body?.innerText || "");
  const hostOk = h => h === "www.zhipin.com" || h === "zhipin.com" || h.endsWith(".zhipin.com");
  if (location.protocol !== "https:" || !hostOk(location.host) || !hostOk(targetHost)
      || location.pathname !== targetPath) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  if (/verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /安全验证|验证码|扫码登录|拖动滑块|点击按钮进行验证|访问异常|账号异常|操作频繁|人机验证|请完成安全验证/.test(body)) {
    return { status: "RISK", reason: "VERIFICATION_REQUIRED" };
  }
  if (/今日沟通已达|沟通次数已达|达到上限|今日已达|次数不足|开通会员后|支付后|限额/.test(body)) {
    return { status: "RISK", reason: "LIMIT" };
  }
  if (qsa(document, "[role=dialog],dialog,.el-dialog,.ant-modal,.zp-dialog,.a-modal,.a-dialog,.dialog-wrap,.boss-popup__wrapper,.greet-boss-dialog").length) {
    return { status: "UNKNOWN", reason: "CHECK_DIALOG" };
  }
  const nav = one(document, ".user-nav .nav-figure");
  if (!nav || String(nav.querySelector?.(".label-text")?.innerText || "").trim() !== owner || !owner || location.host !== "www.zhipin.com") {
    return { status: "UNKNOWN", reason: "CHECK_ACCOUNT" };
  }
  if (/职位已关闭|该职位已下线|停止招聘|职位不存在|页面不存在/.test(body)) {
    return { status: "SKIP", reason: "JOB_UNAVAILABLE" };
  }
  const titleEl = qs(document, ".job-banner h1") || qs(document, ".info-primary h1");
  const companyEl = qs(document, ".sider-company .company-info") || qs(document, ".company-info");
  if (!titleEl || text(titleEl) !== title || !companyEl || text(companyEl) !== company) {
    return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  }
  const buttons = qsa(document, ".job-banner .btn-startchat,.info-primary .btn-startchat,.btn-startchat,.op-btn-chat");
  if (buttons.some(b => /已沟通|继续沟通|已聊过|已投递|已申请/.test(text(b)))) {
    return { status: "SKIP", reason: "ALREADY_CONTACTED" };
  }
  const starts = buttons.filter(b => text(b) === "立即沟通");
  if (!starts.length) return { status: "UNKNOWN", reason: "NO_CHAT_BUTTON" };
  if (starts.length !== 1) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  const start = starts[0];
  if (start.disabled || start.getAttribute?.("aria-disabled") === "true") {
    return { status: "UNKNOWN", reason: "CHECK_ACTION" };
  }
  const jobKey = String(targetPath || "").split("/").pop().replace(/\.html$/i, "");
  if (!jobKey) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  const ids = new Set();
  const addId = v => { const s = idValue(v); if (s) ids.add(s); };
  const collectExplicitAttrs = root => {
    if (!root) return;
    const nodes = [root];
    if (typeof root.querySelectorAll === "function") {
      for (const el of root.querySelectorAll("[data-encrypt-boss-id],[data-hr-id]")) nodes.push(el);
    }
    for (const el of nodes) {
      if (el !== root && !visible(el)) continue;
      for (const [attr, key] of [
        ["data-encrypt-boss-id", "encryptBossId"],
        ["data-hr-id", "hrId"],
      ]) {
        addId(typeof el.getAttribute === "function" ? el.getAttribute(attr) : null);
        addId(el.dataset?.[key]);
      }
    }
  };

  const box = one(document, ".job-detail-box");
  const detailVue = box?.__vue__ || null;
  for (const boss of [
    detailVue?.data?.bossInfo,
    detailVue?.$data?.bossInfo,
    detailVue?.bossInfo,
    detailVue?._props?.bossInfo,
    detailVue?.$props?.bossInfo,
  ]) collectBossIds(boss);
  if (box) {
    addId(box.dataset?.hrId);
    addId(box.dataset?.encryptBossId);
  }

  const card = one(document, ".job-detail-box .job-boss-info,.job-detail .job-boss-info,.job-boss-info");
  if (card) collectExplicitAttrs(card);
  collectExplicitAttrs(start);

  for (const ji of [
    detailVue?.data?.jobInfo,
    detailVue?.$data?.jobInfo,
    detailVue?.jobInfo,
    detailVue?._props?.jobInfo,
    detailVue?.$props?.jobInfo,
  ]) {
    if (!ji || typeof ji !== "object") continue;
    const bindings = [idValue(ji.encryptJobId), idValue(ji.encryptId)].filter(Boolean);
    if (!bindings.length || bindings.some(id => id !== jobKey)) continue;
    collectBossIds(ji.bossInfo);
  }
  const info = window._jobInfo;
  if (info?.user_id) {
    let link;
    try { link = new URL(start.dataset.url, location.href); } catch { return {status:"UNKNOWN",reason:"CHECK_TARGET"}; }
    if (link.origin !== location.origin || link.pathname !== "/wapi/zpgeek/friend/add.json"
        || link.searchParams.getAll("jobId").length !== 1 || link.searchParams.get("jobId") !== jobKey
        || info.job_id !== jobKey || info.job_name !== title || info.company !== company
        || typeof info.user_id !== "string" || !/^[a-zA-Z0-9_~-]{8,80}$/.test(info.user_id)
        || info.user_id === jobKey) return {status:"UNKNOWN",reason:"CHECK_TARGET"};
    addId(info.user_id);
  }
  if (ids.size > 1) return { status: "UNKNOWN", reason: "HR_ID_CONFLICT" };
  const hrId = [...ids][0];

  document.querySelectorAll("[data-ego-startchat]").forEach(e => e.removeAttribute?.("data-ego-startchat"));
  start.setAttribute?.("data-ego-startchat", "1");
  const place=qs(document,".job-banner .text-city,.job-banner .location-address");
  if (!place || !text(place).startsWith(city)) return {status:"UNKNOWN",reason:"CHECK_CITY"};
  const uid=String(window._PAGE?.userId ?? window._PAGE?.uid ?? "");
  if (window._PAGE?.uid != null && String(window._PAGE.uid) !== uid) return {status:"UNKNOWN",reason:"CHECK_ACCOUNT"};
  if (!/^[1-9]\d*$/.test(uid)) return {status:"UNKNOWN",reason:"CHECK_ACCOUNT"};
  if (!ids.size) return { status: "UNKNOWN", reason: "MISSING_HR_ID" };
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(uid));
  return { status: "READY", reason: "", hrId, identity:Array.from(new Uint8Array(digest)).join("-") };
}

async function inspectGreeting({ identity, owner, jobKey, stage, company, title, hrIdArg, text: expectedText, imageFirst: imgFirst, expectedImageId }) {
  const visible = e => Boolean(e) && e.offsetHeight > 0
    && (typeof getComputedStyle !== "function" || getComputedStyle(e).visibility !== "hidden");
  const qsa = (root, sel) => typeof root?.querySelectorAll === "function"
    ? [...root.querySelectorAll(sel)].filter(visible) : [];
  const qs = (root, sel) => typeof root?.querySelector === "function" ? root.querySelector(sel) : null;
  const one = (root, sel) => { const xs = qsa(root, sel); return xs.length === 1 ? xs[0] : null; };
  const textOf = e => String(e?.innerText ?? e?.textContent ?? "").trim();
  const body = String(document.body?.innerText || "");
  const hostOk = h => h === "www.zhipin.com" || h === "zhipin.com" || h.endsWith(".zhipin.com");
  if (location.protocol !== "https:" || !hostOk(location.host)) {
    return { status: "UNKNOWN", reason: "CHECK_ORIGIN" };
  }
  if (/verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /安全验证|验证码|扫码登录|拖动滑块|点击按钮进行验证|访问异常|账号异常|操作频繁|人机验证|请完成安全验证/.test(body)) {
    return { status: "RISK", reason: "VERIFICATION_REQUIRED" };
  }
  if (/今日沟通已达|沟通次数已达|达到上限|今日已达|次数不足|开通会员后|支付后|限额/.test(body)) {
    return { status: "RISK", reason: "LIMIT" };
  }
  const nav = one(document, ".user-nav .nav-figure");
  if (!nav || String(nav.querySelector?.(".label-text")?.innerText || "").trim() !== owner || !owner || location.host !== "www.zhipin.com") {
    return { status: "UNKNOWN", reason: "CHECK_ACCOUNT" };
  }
  const accountId = String(window._PAGE?.userId ?? window._PAGE?.uid ?? "");
  if (!/^[1-9]\d*$/.test(accountId) || (window._PAGE?.uid != null && String(window._PAGE.uid) !== accountId)) return {status:"UNKNOWN",reason:"CHECK_ACCOUNT"};
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(accountId));
  if (identity !== Array.from(new Uint8Array(digest)).join("-")) return {status:"UNKNOWN",reason:"CHECK_ACCOUNT"};
  const greetDialogs = qsa(document, ".greet-boss-dialog");
  const panels = qsa(document, ".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
  if (greetDialogs.length > 1 || panels.length > 1 || (greetDialogs.length && panels.length)) {
    return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  }
  const scope = greetDialogs[0] || panels[0] || null;
  const context = greetDialogs.length ? "dialog" : panels.length ? "panel" : "";
  if (!scope) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  const allDialogs = qsa(document, "[role=dialog],dialog,.el-dialog,.ant-modal,.zp-dialog,.a-modal,.a-dialog,.dialog-wrap,.boss-popup__wrapper")
    .filter(d => d !== scope && !(typeof d.contains === "function" && d.contains(scope)));
  const dialogs = allDialogs.filter(d => !(typeof scope.contains === "function" && scope.contains(d)));
  if (stage !== "upload_result" && dialogs.length) return { status: "UNKNOWN", reason: "CHECK_DIALOG" };
  if (stage === "upload_result" && allDialogs.length > 1) return { status: "UNKNOWN", reason: "CHECK_DIALOG" };

  const dataset = scope.dataset || {};
  const vue = scope.__vue__ || null;
  const hrKeys = ["encryptBossId", "encryptUid", "uid", "bossId", "hrId", "hr_id"];
  const pickFromObject = (o, keys) => {
    if (!o || typeof o !== "object") return "";
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(v);
    }
    return "";
  };
  const hrFromVue = node => {
    const v = node?.__vue__;
    if (!v) return "";
    const source = v._props?.source || v.source || v.data || v.$data || {};
    return pickFromObject(source, ["encryptUid", "encryptBossId", "uid", "bossId", "hrId"])
      || pickFromObject(source.bossInfo, hrKeys)
      || pickFromObject(v.bossInfo, hrKeys);
  };
  const hrFromAttrs = (...roots) => {
    for (const root of roots) {
      if (!root) continue;
      for (const sel of ["[data-hr-id]", "[data-boss-id]", "[data-encrypt-boss-id]", "[data-uid]", "[data-peer]"]) {
        for (const el of qsa(root, sel)) {
          const d = el.dataset || {};
          const v = d.hrId || d.hr_id || d.bossId || d.boss_id || d.encryptBossId || d.encrypt_boss_id
            || d.uid || d.peer || el.getAttribute?.("data-hr-id") || el.getAttribute?.("data-boss-id")
            || el.getAttribute?.("data-encrypt-boss-id") || el.getAttribute?.("data-uid") || "";
          if (String(v).trim()) return String(v).trim();
        }
      }
    }
    return "";
  };
  let hrId = "";
  if (context === "panel") {
    const active = one(document, ".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
    if (!active) return {status:"UNKNOWN",reason:"CHECK_TARGET"};
    if (active) {
      const nodes = [active, active.parentElement, active.closest?.("li"), active.querySelector?.(".friend-content")].filter(Boolean);
      const sources = [];
      for (const n of nodes) {
        const v = n.__vue__?._props?.source || n.__vue__?.source || n.__vue__?.data?.source;
        if (v && typeof v === "object" && !sources.includes(v)) sources.push(v);
      }
      if (!sources.length || sources.some(s=>s.encryptJobId !== jobKey)) return {status:"UNKNOWN",reason:"CHECK_JOB"};
      if (sources.length) {
        const brands = sources.map(s => s.brandName ?? s.companyName ?? s.company_name).filter(v => typeof v === "string" && v.trim());
        if (brands.length !== sources.length || brands.some(b => b.trim() !== company)) {
          return { status: "UNKNOWN", reason: "CHECK_TARGET" };
        }
        const peers = [...new Set(sources.map(s => String(s.encryptUid || s.encryptBossId || s.uid || "").trim()).filter(Boolean))];
        if (peers.length !== 1) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
        hrId = peers[0];
      }
    }
    const panelTitle = one(scope, ".position-name,.job-title,.im-chat-header__job");
    const titleText = panelTitle ? textOf(panelTitle) : String(dataset.jobTitle || dataset.title || "").trim();
    if (!titleText || titleText !== title) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
    const headerCompany = one(scope, ".company-name,.im-chat-header__company");
    if (headerCompany && textOf(headerCompany) !== company) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
    const dsCompany = String(dataset.companyName || dataset.company || "").trim();
    if (dsCompany && dsCompany !== company) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
    if (!hrId) {
      hrId = hrFromVue(active) || pickFromObject(dataset, ["hrId", "hr_id", "bossId", "boss_id", "encryptBossId", "encrypt_boss_id", "uid", "peer"])
        || hrFromVue(scope) || hrFromAttrs(active, scope);
    }
  } else {
    if (location.pathname !== "/job_detail/"+jobKey+".html") return {status:"UNKNOWN",reason:"CHECK_JOB"};
    const titleEl = qs(document, ".job-banner h1") || qs(document, ".info-primary h1") || qs(scope, ".job-title,.position-name");
    const companyEl = qs(document, ".sider-company .company-info") || qs(document, ".company-info") || qs(scope, ".company-name");
    if (!titleEl || textOf(titleEl) !== title || !companyEl || textOf(companyEl) !== company) {
      const dsTitle = String(dataset.jobTitle || dataset.title || "").trim();
      const dsCompany = String(dataset.companyName || dataset.company || "").trim();
      if (!dsTitle || dsTitle !== title || !dsCompany || dsCompany !== company) {
        return { status: "UNKNOWN", reason: "CHECK_TARGET" };
      }
    }
    const detailBox = one(document, ".job-detail-box");
    hrId = pickFromObject(dataset, ["hrId", "hr_id", "bossId", "boss_id", "encryptBossId", "encrypt_boss_id", "uid", "peer"])
      || hrFromVue(scope) || hrFromAttrs(scope, detailBox)
      || pickFromObject(detailBox?.__vue__?.data?.bossInfo
        || detailBox?.__vue__?.$data?.bossInfo || detailBox?.__vue__?.bossInfo
        || detailBox?.__vue__?._props?.bossInfo || detailBox?.__vue__?.$props?.bossInfo, hrKeys)
      || hrFromVue(detailBox);
  }
  if (!hrId) return { status: "UNKNOWN", reason: "CHECK_TARGET" };
  if (hrIdArg && hrId !== hrIdArg) return { status: "UNKNOWN", reason: "CHECK_TARGET" };

  const list = one(scope, ".chat-message .im-list,.im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]");
  if (!list) return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
  if (list && (list.querySelector?.(".loading,.sending,.failed,.send-fail,[aria-busy=true]") || scope.querySelector?.(".loading,.sending,.failed,.send-fail,[aria-busy=true]"))) {
    return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
  }
  const automatic = e => e.dataset?.autoGreeting === "true" || e.dataset?.messageType === "auto_greeting"
    || Boolean(e.querySelector?.(".auto-greeting,[data-auto-greeting=true]"));
  const mine = e => {
    const msg = e.__vue__?._props?.message || e.__vue__?.message;
    if (msg && typeof msg.isSelf === "boolean") return msg.isSelf;
    if (typeof e.matches === "function") {
      if (e.matches(".item-myself,.message-self,[data-sender=self]")) return true;
      if (e.matches(".item-other,.message-other,[data-sender=other],[data-sender=hr]")) return false;
    }
    if (e.classList?.contains?.("item-myself") || e.classList?.contains?.("message-self")) return true;
    return Boolean(e.querySelector?.(".im-message__bubble--me"));
  };
  const msgOf = e => e.__vue__?._props?.message || e.__vue__?.message || null;
  const itemId = (e, msg) => String(e.dataset?.messageId || e.dataset?.message_id || msg?.mid || msg?.messageId || "").trim();
  const hasSendingClass = e => Boolean((typeof e.matches === "function" && e.matches(".sending,.failed,.send-fail"))
    || e.querySelector?.(".sending,.failed,.send-fail"));
  const receiptOf = e => {
    const node = e.querySelector?.(".read-status,.message-status,.status-read,.message-read");
    const fromNode = String(node?.innerText ?? node?.textContent ?? "").trim();
    const raw = textOf(e);
    const fromText = raw.split(/\r?\n/).map(s => s.trim())
      .find(s => /^(已读|送达|已送达|未读|等待对方确认|发送失败|待确认)$/.test(s)) || "";
    const value = fromNode || fromText;
    return {
      value,
      ok: /^(已读|送达|已送达|未读)$/.test(value),
      bad: /等待对方确认|发送失败|待确认|发送中/.test(value)
        || /发送失败|等待对方确认|发送中/.test(raw),
    };
  };
  const isImageItem = (e, msg) => msg?.messageType === "image"
    || Boolean(e.querySelector?.(".message-image,.message-image-content img,.message-image img,img.message-image,.image-content img,.item-image img,[data-image]"));
  const isFileItem = (e, msg) => Boolean(e.dataset?.fileName || msg?.fileName || msg?.body?.fileName
    || e.querySelector?.(".message-file,.file-item,.resume-attachment")
    || /附件简历/.test(textOf(e)));
  const items = [];
  if (list) {
    for (const e of [...list.children]) {
      const msg = msgOf(e);
      if (msg?.messageType === "articles" && msg?.type === 4 && msg?.bodyType === 16 && msg?.templateId === 1
          && /竞争者PK|PK情况/.test(String(msg?.text || e.innerText || ""))) continue;
      const system = Boolean(typeof e.matches === "function" && e.matches(".item-system")
        && !(typeof e.matches === "function" && e.matches(".item-myself")));
      items.push({
        el: e, msg, system, mine: mine(e), automatic: automatic(e),
        id: itemId(e, msg), image: isImageItem(e, msg), file: isFileItem(e, msg),
        sending: hasSendingClass(e), receipt: receiptOf(e),
      });
    }
  }
  if (items.some(i => i.automatic)) {
    return { status: stage === "probe" ? "SKIP" : "UNKNOWN", reason: "AUTO_GREETING" };
  }
  if (items.some(i => !i.system && !i.mine)) {
    return { status: stage === "probe" ? "SKIP" : "UNKNOWN", reason: "CHECK_INCOMING" };
  }
  if (items.some(i => i.system)) {
    return { status: stage === "probe" ? "SKIP" : "UNKNOWN", reason: "CHECK_INCOMING" };
  }
  const itemIsOwnImage = item => Boolean(item) && item.mine && !item.system && !item.automatic
    && item.image && !item.file && !item.sending && Boolean(item.id) && item.receipt.ok && !item.receipt.bad;
  if (stage === "probe") {
    if (items.length) return { status: "SKIP", reason: "AUTO_GREETING_OR_HISTORY" };
  } else if (stage === "prepare" || stage === "prepare_image") {
    if (items.length) return { status: "UNKNOWN", reason: "AUTO_GREETING_OR_HISTORY" };
  } else if (stage === "upload_result") {
    if (items.length > 1) return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
    if (items.length === 1 && !(items[0].mine && !items[0].system && !items[0].automatic && items[0].image && !items[0].file)) {
      return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
    }
  } else if (stage === "verify_image") {
    if (items.length !== 1) return { status: "UNKNOWN", reason: "UNKNOWN_IMAGE" };
    const item = items[0];
    if (!item.mine || item.automatic || item.system || !item.image || item.file) {
      return { status: "UNKNOWN", reason: "UNKNOWN_IMAGE" };
    }
    if (allDialogs.length) return { status: "UNKNOWN", reason: "CHECK_DIALOG" };
    if (item.sending || item.receipt.bad) return { status: "UNKNOWN", reason: "UNKNOWN_IMAGE" };
    if (!item.receipt.ok) return { status: "UNKNOWN", reason: "NO_RECEIPT" };
    if (!item.id) return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
    return { status: "SENT", reason: "", hrId, imageId: item.id };
  } else if (stage === "prepare_text_after_image") {
    if (!imgFirst || items.length !== 1 || !itemIsOwnImage(items[0]) || items[0].id !== expectedImageId) {
      return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
    }
  } else if (stage === "submit") {
    if (imgFirst) {
      if (items.length !== 1 || !itemIsOwnImage(items[0]) || items[0].id !== expectedImageId) {
        return { status: "UNKNOWN", reason: "CHECK_HISTORY" };
      }
    } else if (items.length) {
      return { status: "UNKNOWN", reason: "AUTO_GREETING_OR_HISTORY" };
    }
  } else if (stage === "verify") {
    if (!imgFirst && items.length !== 1) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
  } else if (stage !== "probe") {
    return { status: "UNKNOWN", reason: "CHECK_STAGE" };
  }

  let editor = null;
  let editorText = () => "";
  if (stage !== "upload_result" && stage !== "verify_image") {
    const editors = qsa(scope, "textarea,[contenteditable=true]");
    if (editors.length !== 1) return { status: "UNKNOWN", reason: "CHECK_EDITOR" };
    editor = editors[0];
    editorText = () => String(editor.value ?? editor.innerText ?? "");
  }
  if (stage === "probe") {
    if (editorText().trim()) return { status: "UNKNOWN", reason: "CHECK_DRAFT" };
    return { status: "READY", reason: "", hrId };
  }
  if (stage === "prepare") {
    if (editorText().trim()) return { status: "UNKNOWN", reason: "CHECK_DRAFT" };
    const buttons = qsa(scope, "button,[role=button],.btn-send").filter(b => textOf(b) === "发送");
    if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute?.("aria-disabled") === "true") {
      return { status: "UNKNOWN", reason: "CHECK_TEXT" };
    }
    editor.setAttribute?.("data-ego-autogreet-editor", "1");
    buttons[0].setAttribute?.("data-ego-sendbtn", "1");
    return { status: "READY", reason: "", hrId };
  }
  if (stage === "prepare_image") {
    if (editorText().trim()) return { status: "UNKNOWN", reason: "CHECK_DRAFT" };
    const inputs = [...(scope.querySelectorAll?.("input[type=file]") || [])];
    const imageInputs = inputs.filter(inp => {
      const accept = String(inp.accept || inp.getAttribute?.("accept") || "")
        .split(",").map(s => s.trim().toLowerCase());
      return accept.some(v => ["image/*", "image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", ".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(v));
    });
    if (imageInputs.length !== 1 || imageInputs[0].disabled
        || imageInputs[0].getAttribute?.("aria-disabled") === "true"
        || (imageInputs[0].files && imageInputs[0].files.length)) {
      return { status: "UNKNOWN", reason: "CHECK_ATTACHMENT" };
    }
    imageInputs[0].setAttribute?.("data-ego-autogreet-image", "1");
    editor.setAttribute?.("data-ego-autogreet-editor", "1");
    return { status: "READY", reason: "", hrId };
  }
  if (stage === "upload_result") {
    const toastTxt = qsa(document, ".toast,[class*='toast'],.boss-popup__content").map(textOf).join(" ");
    if (/回复后.*发送|暂不支持|频繁|发送失败/.test(toastTxt)) {
      return { status: "UNKNOWN", reason: "CHECK_ATTACHMENT" };
    }
    if (allDialogs.length === 1) {
      const dialog = allDialogs[0];
      const preview = dialog.querySelector?.("img[src^='blob:'],img[src^='data:image/']");
      if (!preview) return { status: "UNKNOWN", reason: "CHECK_DIALOG" };
      const buttons = [...(dialog.querySelectorAll?.("button,[role=button],.btn,span.btn,a.btn") || [])]
        .filter(b => visible(b) && /^(?:发送|确认发送)$/.test(textOf(b)));
      if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute?.("aria-disabled") === "true") {
        return { status: "UNKNOWN", reason: "CHECK_DIALOG" };
      }
      buttons[0].setAttribute?.("data-ego-autogreet-confirm", "1");
      return { status: "NEED_CONFIRM", reason: "", hrId, needConfirm: true };
    }
    return { status: "UPLOADED", reason: "", hrId, needConfirm: false };
  }
  if (stage === "prepare_text_after_image") {
    if (editorText().trim()) return { status: "UNKNOWN", reason: "CHECK_DRAFT" };
    const buttons = qsa(scope, "button,[role=button],.btn-send").filter(b => textOf(b) === "发送");
    if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute?.("aria-disabled") === "true") {
      return { status: "UNKNOWN", reason: "CHECK_TEXT" };
    }
    editor.setAttribute?.("data-ego-autogreet-editor", "1");
    buttons[0].setAttribute?.("data-ego-sendbtn", "1");
    return { status: "READY", reason: "", hrId, imageId: expectedImageId };
  }
  if (stage === "submit") {
    if (editorText() !== expectedText) return { status: "UNKNOWN", reason: "CHECK_TEXT" };
    const buttons = qsa(scope, "button,[role=button],.btn-send").filter(b => textOf(b) === "发送");
    if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute?.("aria-disabled") === "true") {
      return { status: "UNKNOWN", reason: "CHECK_TEXT" };
    }
    return { status: "SUBMITTED", reason: "", hrId };
  }
  if (stage === "verify") {
    if (!list) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    if (imgFirst) {
      if (items.length !== 2) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
      if (!itemIsOwnImage(items[0]) || items[0].id !== expectedImageId) {
        return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
      }
    }
    const item = imgFirst ? items[1] : items[0];
    if (!item || !item.mine || item.automatic || item.system) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    if (imgFirst && (!item.id || item.id === items[0].id)) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    const msg = item.msg;
    const raw = textOf(item.el);
    const bubble = item.el.querySelector?.(".im-message__bubble-inner,.message-text");
    const cleaned = raw.split(/\r?\n/).map(s => s.trim())
      .filter(s => s && !/^(已读|送达|已送达|未读|等待对方确认|发送失败|待确认)$/.test(s)).join("\n");
    const candidate = msg && typeof msg.text === "string" && msg.text !== "" ? msg.text
      : bubble ? textOf(bubble) : cleaned;
    if (candidate !== expectedText) return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    if (item.image || item.file || msg?.messageType === "image" || item.el.dataset?.fileName || msg?.fileName
        || item.el.querySelector?.(".message-image,.message-image-content img,.msg-img img,.image-content img,.item-image img")) {
      return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    }
    if (item.sending || item.receipt.bad || /发送失败|等待对方确认/.test(raw)) {
      return { status: "UNKNOWN", reason: "UNKNOWN_TEXT" };
    }
    if (!item.receipt.ok) return { status: "UNKNOWN", reason: "NO_RECEIPT" };
    return { status: "SENT", reason: "", hrId };
  }
  return { status: "UNKNOWN", reason: "CHECK_STAGE" };
}

async function firstPage(task) {
  const pages = await task.pages();
  if (pages.length >= 1) return { page: pages[0], count: pages.length };
  if (typeof task.adopt === "function" && typeof task.tabs === "function") {
    const tabs = await task.tabs();
    if (tabs && tabs[0]?.page) return { page: await task.adopt(tabs[0].page), count: 1 };
  }
  return { page: null, count: pages.length };
}

let activeTask = null;
async function run() {
  const wantsImage = mode === "send" && imageFirstArg === true;
  const base = {
    mode,
    jobId: String(__ARGS__.jobId || ""),
    company,
    title,
    textSent: false,
    imageSent: false,
    imageStatus: wantsImage ? "UNKNOWN" : "NONE",
  };
  const state = { textSent: false, imageSent: false, imageStatus: wantsImage ? "UNKNOWN" : "NONE", hrId: "", imageId: "" };
  const fail = (status, reason, cleanup) => ({
    result: {
      ...base,
      ...(state.hrId ? { hrId: state.hrId } : {}),
      ...(state.imageId ? { imageId: state.imageId } : {}),
      status,
      reason,
      textSent: state.textSent,
      imageSent: state.imageSent,
      imageStatus: state.imageStatus,
    },
    cleanup,
  });
  if (mode !== "probe" && mode !== "send") return fail("UNKNOWN", "CHECK_MODE", "none");
  if (__ARGS__.attachments || !__ARGS__.owner || !stopFile || !profileId.trim() || /[\x00-\x1f]/.test(profileId) || !space || !url || !validUrl || !company || !title || !accountId || accountId !== profileId) {
    return fail("UNKNOWN", "CHECK_ARGS", "none");
  }
  if (mode === "probe") {
    if ((imageFirstArg !== undefined && imageFirstArg !== false) || imagePath) return fail("UNKNOWN", "CHECK_ARGS", "none");
  } else {
    if (imageFirstArg !== undefined && typeof imageFirstArg !== "boolean") return fail("UNKNOWN", "CHECK_ARGS", "none");
    if (imagePath && imageFirstArg !== true) return fail("UNKNOWN", "CHECK_ARGS", "none");
    if (!hrIdArg || !greetingText.trim()) return fail("UNKNOWN", "CHECK_TEXT", "none");
    if (containsContactExchange(greetingText)) return fail("UNKNOWN", "CHECK_TEXT", "none");
    if (imageFirstArg === true) {
      if (!isAbsoluteImagePath(imagePath) || !isImageFile(imagePath) || !(await existingFile(imagePath))) {
        return fail("UNKNOWN", "CHECK_ARGS", "none");
      }
    }
  }
  if (await fileExists(stopFile)) {
    return mode === "probe" ? fail("SKIP", "STOPPED", "finish") : fail("UNKNOWN", "STOPPED", "handoff");
  }

  let task = null;
  try {
    if (mode === "probe" || mode === "send") {
      if (typeof taskSpace !== "function") return fail("UNKNOWN", "NO_TASK_SPACE", "none");
      task = await taskSpace(space, { profileId }); activeTask = task;
    } else {
      if (typeof useTaskSpace !== "function") return fail("UNKNOWN", "NO_TASK_SPACE", "none");
      task = await useTaskSpace(space); activeTask = task;
    }
  } catch {
    return fail("UNKNOWN", "NO_TASK_SPACE", "none");
  }

  try {
    const { page, count } = await firstPage(task);
    if (!page || count !== 1) return fail("UNKNOWN", "CHECK_SPACE", mode === "probe" ? "finish" : "handoff");
    base.taskSpaceId = task.spaceId ?? null;

    if (mode === "probe" || mode === "send") {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      } catch {
        return fail("UNKNOWN", "CHECK_TARGET", "finish");
      }
      await idle(page, 12000);
      await wait(page, randDelay(1400, 2200));
      if (await fileExists(stopFile)) return fail("SKIP", "STOPPED", "finish");
    }
    const job = await page.evaluate(inspectJob, {
        owner:__ARGS__.owner, city:__ARGS__.city,
        company, title, targetPath: parsedUrl.pathname, targetHost: parsedUrl.hostname
      });
      if (job.status === "RISK") return fail("RISK", job.reason || "VERIFICATION_REQUIRED", "handoff");
      if (job.status === "SKIP") return fail("SKIP", job.reason || "SKIP", "finish");
      if (job.status !== "READY") return fail("UNKNOWN", job.reason || "CHECK_TARGET", "finish");

    if(mode==="probe") return {result:{...base,status:"READY",hrId:job.hrId,identity:job.identity},cleanup:"finish"};
    if(!__ARGS__.identity || __ARGS__.identity!==job.identity) return fail("UNKNOWN","CHECK_ACCOUNT","finish");
    if(!job.hrId || job.hrId!==hrIdArg || await fileExists(stopFile)) return fail("UNKNOWN","CHECK_TARGET","finish");
    state.hrId = job.hrId;
    await page.click("[data-ego-startchat='1']", {label:"open first greeting chat"});
    await wait(page,randDelay(2200,3400));
    const jobKey=parsedUrl.pathname.split("/").pop().replace(/\.html$/,"");
    const params = extra => ({
      identity: job.identity, owner: __ARGS__.owner, jobKey,
      company, title, hrIdArg, text: greetingText, ...extra,
    });

    if (wantsImage) {
      const imagePrepare = await page.evaluate(inspectGreeting, params({ stage: "prepare_image", imageFirst: true }));
      if (imagePrepare.status === "RISK") return fail("RISK", imagePrepare.reason || "VERIFICATION_REQUIRED", "handoff");
      if (imagePrepare.status !== "READY") return fail("UNKNOWN", imagePrepare.reason || "CHECK_TARGET", "handoff");
      if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
      try {
        await page.setInputFiles("[data-ego-autogreet-image='1']", [imagePath]);
      } catch {
        return fail("UNKNOWN", "UNKNOWN_IMAGE", "handoff");
      }
      await wait(page, 1600);
      const upload = await page.evaluate(inspectGreeting, params({ stage: "upload_result", imageFirst: true }));
      if (upload.status === "RISK") return fail("RISK", upload.reason || "VERIFICATION_REQUIRED", "handoff");
      if (upload.status === "NEED_CONFIRM") {
        if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
        const confirmCheck = await page.evaluate(inspectGreeting, params({ stage: "upload_result", imageFirst: true }));
        if (confirmCheck.status === "RISK") return fail("RISK", confirmCheck.reason || "VERIFICATION_REQUIRED", "handoff");
        if (confirmCheck.status !== "NEED_CONFIRM") return fail("UNKNOWN", confirmCheck.reason || "UNKNOWN_IMAGE", "handoff");
        if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
        try {
          await page.click("[data-ego-autogreet-confirm='1']", { label: "confirm send resume image" });
        } catch {
          return fail("UNKNOWN", "UNKNOWN_IMAGE", "handoff");
        }
      } else if (upload.status !== "UPLOADED") {
        return fail("UNKNOWN", upload.reason || "UNKNOWN_IMAGE", "handoff");
      }
      await wait(page, randDelay(1700, 2400));
      const verifiedImage = await page.evaluate(inspectGreeting, params({ stage: "verify_image", imageFirst: true }));
      if (verifiedImage.status === "RISK") return fail("RISK", verifiedImage.reason || "VERIFICATION_REQUIRED", "handoff");
      if (verifiedImage.status !== "SENT") return fail("UNKNOWN", verifiedImage.reason || "UNKNOWN_IMAGE", "handoff");
      state.imageSent = true;
      state.imageStatus = "SENT";
      state.hrId = verifiedImage.hrId || hrIdArg;
      state.imageId = verifiedImage.imageId || "";
    }

    if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
    const textParams = wantsImage ? { imageFirst: true, expectedImageId: state.imageId } : {};
    const prepare = await page.evaluate(inspectGreeting, params({ stage: wantsImage ? "prepare_text_after_image" : "prepare", ...textParams }));
    if (prepare.status === "RISK") return fail("RISK", prepare.reason || "VERIFICATION_REQUIRED", "handoff");
    if (prepare.status !== "READY") return fail("UNKNOWN", prepare.reason || "CHECK_TARGET", wantsImage ? "handoff" : "finish");
    if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
    try {
      await page.fill("[data-ego-autogreet-editor='1']", greetingText);
    } catch {
      return fail("UNKNOWN", "CHECK_TEXT", "handoff");
    }
    await wait(page, 350);
    const submit = await page.evaluate(inspectGreeting, params({ stage: "submit", ...textParams }));
    if (submit.status === "RISK") return fail("RISK", submit.reason || "VERIFICATION_REQUIRED", "handoff");
    if (submit.status !== "SUBMITTED") return fail("UNKNOWN", submit.reason || "CHECK_TEXT", "handoff");
    if (await fileExists(stopFile)) return fail("UNKNOWN", "STOPPED", "handoff");
    try {
      await page.click("[data-ego-sendbtn='1']", { label: "send first greeting" });
    } catch {
      return fail("UNKNOWN", "UNKNOWN_TEXT", "handoff");
    }
    await wait(page, randDelay(1700, 2400));
    const verified = await page.evaluate(inspectGreeting, params({ stage: "verify", ...textParams }));
    if (verified.status === "RISK") return fail("RISK", verified.reason || "VERIFICATION_REQUIRED", "handoff");
    if (verified.status !== "SENT") return fail("UNKNOWN", verified.reason || "UNKNOWN_TEXT", "handoff");
    state.textSent = true;
    if (wantsImage) {
      state.imageSent = true;
      state.imageStatus = "SENT";
    }
    return {
      result: {
        ...base,
        status: "SENT",
        hrId: verified.hrId || hrIdArg,
        ...(state.imageId ? { imageId: state.imageId } : {}),
        textSent: true,
        imageSent: state.imageSent,
        imageStatus: state.imageStatus,
      },
      cleanup: "finish"
    };
  } catch {
    return fail("UNKNOWN", mode === "probe" ? "PROBE_ERROR" : "UNKNOWN", mode === "probe" ? "finish" : "handoff");
  } finally {
    // The caller below owns finish/handOff so the result line is emitted exactly once.
    void task;
  }
}

const outcome = await run();
// Both phases own a fresh isolated task space.
if (outcome.cleanup === "handoff" && activeTask) {
  try { await activeTask.handOff(); } catch {}
} else if (outcome.cleanup === "finish" && activeTask) {
  try { await activeTask.finish({ keep: [] }); } catch {}
}
console.log("RESULT_JSON:" + JSON.stringify(outcome.result));
process.exit(0);


