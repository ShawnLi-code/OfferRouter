const strictBatch = __ARGS__.strictBatch === true;
const continuation = __ARGS__.continuation;
let boundUser = continuation?.userHash || "";
async function checkAccount() {
  const guard = __ARGS__.chatGuard;
  if (!guard) return;
  const actual = await page.evaluate(async () => {
    const nav = document.querySelectorAll(".user-nav .nav-figure");
    if (location.origin !== "https://www.zhipin.com" || nav.length !== 1) return null;
    const name = nav[0].querySelector(".label-text")?.innerText.trim();
    const avatar = nav[0].querySelector("img")?.src.match(/\/avatar\/\d+\/([a-f0-9]{32,})/i)?.[1];
    if (!name || !avatar) return null;
    async function hash(value) {
      const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
      return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,"0")).join("");
    }
    const uid = window._PAGE?.userId;
    if (uid != null && !/^[1-9]\d*$/.test(String(uid))) return null;
    return {profile:await hash(name+"|"+avatar), user:uid ? await hash(String(uid)) : "",
      chat:location.pathname.startsWith("/web/geek/chat")};
  });
  if (!actual || actual.profile !== guard.accountId || (actual.chat && !actual.user)
      || (actual.user && boundUser && actual.user !== boundUser)) await stopBatch("CHECK_ACCOUNT");
  if (actual.user) boundUser = actual.user;
  if (!(Date.now() < guard.until * 1000)) await stopBatch("EXPIRED");
}
const scriptStartedAt = Date.now();
const stageTimings = {};
let textSent = false;
let imageSent = false;
let imageDegraded = false;
let imageFailureReason = "";
let uploadAttempted = false;
const quotaState = { remaining: null, handled: false };
const diagnostics = {
  actualUrl: "",
  actualTitle: "",
  actualCompany: "",
  activeChatCount: null,
  dialogText: "",
  toastText: "",
  failureReason: "",
  quotaButtonMatched: false,
  quotaButtonMatchedBy: "",
  quotaButtonClicked: false,
  quotaClickResult: "",
  quotaNavigateDetected: false,
  quotaPopupClosed: false,
  quotaHandledVia: "",
  quotaContextDestroyedTolerated: false,
};
const clipText = (v, n = 160) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const sanitizeUrl = raw => {
  try {
    const u = new URL(String(raw || ""));
    return (u.origin + u.pathname).slice(0, 300);
  } catch (_) {
    return clipText(String(raw || "").split(/[?#]/)[0], 300);
  }
};
function recordDiagnostics(patch) {
  if (!patch) return;
  if (patch.actualUrl) diagnostics.actualUrl = sanitizeUrl(patch.actualUrl);
  if (patch.actualTitle) diagnostics.actualTitle = clipText(patch.actualTitle, 120);
  if (patch.actualCompany) diagnostics.actualCompany = clipText(patch.actualCompany, 120);
  if (typeof patch.activeChatCount === "number") diagnostics.activeChatCount = patch.activeChatCount;
  if (patch.dialogText) diagnostics.dialogText = clipText(patch.dialogText, 160);
  if (patch.toastText) diagnostics.toastText = clipText(patch.toastText, 160);
  if (patch.failureReason) diagnostics.failureReason = clipText(patch.failureReason, 80);
  if (typeof patch.quotaButtonMatched === "boolean") diagnostics.quotaButtonMatched = patch.quotaButtonMatched;
  if (typeof patch.quotaButtonMatchedBy === "string") diagnostics.quotaButtonMatchedBy = clipText(patch.quotaButtonMatchedBy, 80);
  if (typeof patch.quotaButtonClicked === "boolean") diagnostics.quotaButtonClicked = patch.quotaButtonClicked;
  if (typeof patch.quotaClickResult === "string") diagnostics.quotaClickResult = clipText(patch.quotaClickResult, 120);
  if (typeof patch.quotaNavigateDetected === "boolean") diagnostics.quotaNavigateDetected = patch.quotaNavigateDetected;
  if (typeof patch.quotaPopupClosed === "boolean") diagnostics.quotaPopupClosed = patch.quotaPopupClosed;
  if (typeof patch.quotaHandledVia === "string") diagnostics.quotaHandledVia = clipText(patch.quotaHandledVia, 80);
  if (typeof patch.quotaContextDestroyedTolerated === "boolean") diagnostics.quotaContextDestroyedTolerated = patch.quotaContextDestroyedTolerated;
}
function applyOverlayDiagnostics(overlay) {
  if (!overlay) return;
  if (overlay.dialogText) recordDiagnostics({ dialogText: overlay.dialogText });
  if (overlay.toastText) recordDiagnostics({ toastText: overlay.toastText });
  if (overlay.text) recordDiagnostics({ dialogText: overlay.text });
  if (overlay.quotaReminder?.text) recordDiagnostics({ dialogText: overlay.quotaReminder.text });
  if (typeof overlay.quotaRemaining === "number") quotaState.remaining = overlay.quotaRemaining;
}
const withTimings = payload => ({
  ...payload,
  timings: { ...stageTimings, totalMs: Date.now() - scriptStartedAt },
  uploadAttempted,
  quotaRemaining: quotaState.remaining,
  quotaReminderHandled: quotaState.handled,
  failureReason: payload.failureReason || diagnostics.failureReason || "",
  diagnostics: {
    ...diagnostics,
    quotaRemaining: quotaState.remaining,
    quotaReminderHandled: quotaState.handled,
  },
});
async function stopBatch(status) {
  if (!diagnostics.failureReason) diagnostics.failureReason = status;
  await task.handOff();
  __bossDeliverHandedOff = true;
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({ status, imageSent, textSent, imageDegraded, imageFailureReason, taskSpaceId: task.spaceId, message: "投递暂停，未确证完成：" + status })));
  process.exit(0);
}
async function skipBatch(status, detail = "", detailReason = "") {
  if (uploadAttempted || imageSent || textSent) {
    await stopBatch(status);
    return;
  }
  if (detailReason) diagnostics.failureReason = detailReason;
  else if (!diagnostics.failureReason) diagnostics.failureReason = status;
  let closed = false;
  try {
    await task.finish({ keep: [] });
    closed = true;
    __bossDeliverFinished = true;
  } catch (_) {}
  const suffix = detail ? "；" + detail : "";
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({
    status,
    skipped: true,
    applied: false,
    textSent: false,
    imageSent: false,
    imageDegraded: false,
    imageFailureReason: "",
    uploadAttempted: false,
    spaceClosed: closed,
    taskSpaceId: closed ? null : task.spaceId,
    taskSpaceName,
    message: "单家非风控异常，已自动跳过（未发送）：" + status + suffix,
  })));
  process.exit(0);
}
const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const IMAGE_RECEIPT_POLL_MS = 500;
const IMAGE_RECEIPT_MAX_CHECKS = 60;
const TEXT_RECEIPT_POLL_MS = 300;
const TEXT_RECEIPT_MAX_CHECKS = 40;
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = __ARGS__.targetUrl;
const greetingText = String(__ARGS__.greetingText || "");
const onlySendImage = Boolean(__ARGS__.onlySendImage);
const shouldAutoSend = Boolean(__ARGS__.autoSend !== false);
const allowAlreadyContacted = Boolean(__ARGS__.allowAlreadyContacted);
const shouldSendImg = Boolean(__ARGS__.hasImage);
const imgFilePath = String(__ARGS__.normalizedImagePath || "");
const targetChatMeta = __ARGS__.targetChatMeta || { externalId: "", companyName: "", jobTitle: "" };

function bossVisibleRisk() {
  const visible = el => {
    if (!el) return false;
    if (typeof el.offsetHeight === "number" && el.offsetHeight <= 0) return false;
    if (typeof getComputedStyle === "function") {
      const s = getComputedStyle(el);
      if (s && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r && r.width <= 0 && r.height <= 0) return false;
    }
    return true;
  };
  const path = String(location.pathname || "");
  const title = String(document.title || "").trim();
  const titleRisk = /^(?:BOSS直聘\s*[-|·]?\s*)?(?:安全验证|滑块验证|拖动滑块|请完成验证|验证码|扫码登录|登录失效|访问异常|账号异常)(?:\s*[-|·].*)?$/.test(title)
    || /(?:^|[-|·\s])(?:请完成安全验证|安全验证|访问异常|账号异常|登录失效)(?:\s*[-|·]|$)/.test(title);
  if (/verify-slider|security-check|\/security(?:\/|$)|\/web\/user|\/captcha|\/login/i.test(path)
      || titleRisk) {
    return { risk: true, status: "VERIFICATION_REQUIRED", source: "url_or_title", text: title.slice(0, 120) };
  }
  const verifyRe = /安全验证|拖动滑块|滑块验证|请完成验证|点击按钮进行验证|验证码|人机验证|扫码登录|登录失效|请重新登录|访问异常|账号异常/;
  const hardLimitRe = /今日沟通已达|今日沟通人数已达|沟通次数已达|沟通已达上限|沟通达到上限|达到上限|操作频繁|付费解锁|充值|开通会员|升级会员|购买|支付后|次数不足|今日已达|限额/;
  const quotaRe = /还剩\s*([0-9]+)\s*次/;
  const dialogSel = ".dialog-wrap,.boss-popup__wrapper,.boss-popup__content,[role=dialog],[role=alertdialog],.modal,.ant-modal,.el-dialog,.message-box";
  const verifySel = ".verify-slider,.verify-box,.geetest_panel,.geetest_popup,[class*='captcha'],[class*='slider-verify'],[class*='verify-slider'],[class*='verify-box']";
  const toastSel = ".toast,.boss-toast,[class*='toast']";
  const scanSel = [dialogSel, verifySel, toastSel, "[role=alert],[class*='dialog'],[class*='popup'],[class*='tips'],[class*='notice']"].join(",");
  const narrowOverlay = el => {
    if (!visible(el)) return "";
    const raw = String(el.innerText || el.textContent || "").trim();
    if (!raw || raw.length > 350) return "";
    try {
      if (el.querySelectorAll("a").length > 8) return "";
    } catch (_) {}
    return raw;
  };
  let nodes = [];
  try { nodes = [...document.querySelectorAll(scanSel)]; } catch {}
  let toastText = "";
  const candidates = [];
  for (const el of nodes) {
    const raw = narrowOverlay(el);
    if (!raw) continue;
    let isToast = false;
    try { isToast = Boolean(el.matches && el.matches(toastSel)); } catch (_) {}
    if (isToast && !toastText) toastText = raw.replace(/\s+/g, " ").slice(0, 160);
    candidates.push({ el, raw, isToast });
  }
  let reminder = null;
  let genericDialog = null;
  for (const { el, raw, isToast } of candidates) {
    const text = raw.replace(/\s+/g, " ").slice(0, 160);
    if (verifyRe.test(raw)) {
      return { risk: true, status: "VERIFICATION_REQUIRED", source: "overlay", text, dialogText: isToast ? "" : text, toastText };
    }
    if (hardLimitRe.test(raw)) {
      return { risk: true, status: "LIMIT", source: "overlay", text, dialogText: isToast ? "" : text, toastText };
    }
    const quotaMatch = raw.match(quotaRe);
    if (quotaMatch) {
      const remaining = Number(quotaMatch[1]);
      if (!Number.isFinite(remaining) || remaining <= 0) {
        return { risk: true, status: "LIMIT", source: "overlay", text, dialogText: isToast ? "" : text, toastText, quotaRemaining: 0 };
      }
      if (!reminder) reminder = { remaining, text, dialogText: isToast ? "" : text };
    }
  }
  if (reminder) {
    return { risk: false, quotaReminder: { remaining: reminder.remaining, text: reminder.text }, dialogText: reminder.dialogText, toastText };
  }
  for (const { el, raw, isToast } of candidates) {
    if (isToast) continue;
    let strictDialog = false;
    try { strictDialog = Boolean(el.matches && (el.matches(dialogSel) || el.matches(verifySel))); } catch (_) {}
    if (!strictDialog) continue;
    const text = raw.replace(/\s+/g, " ").slice(0, 160);
    if (!genericDialog) genericDialog = text;
  }
  if (genericDialog) {
    return { risk: true, status: "CHECK_DIALOG", source: "overlay", text: genericDialog, dialogText: genericDialog, toastText };
  }
  return { risk: false, dialogText: "", toastText };
}

function quotaReminderVisible() {
  const visible = el => {
    if (!el) return false;
    if (typeof el.offsetHeight === "number" && el.offsetHeight <= 0) return false;
    if (typeof getComputedStyle === "function") {
      const s = getComputedStyle(el);
      if (s && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) return false;
    }
    return true;
  };
  const containers = [...document.querySelectorAll(".dialog-wrap,.boss-popup__wrapper,.boss-popup__content,[role=dialog],[role=alertdialog],[role=alert],.modal,.ant-modal,.el-dialog,.message-box,[class*='dialog'],[class*='popup'],[class*='tips'],[class*='notice']")];
  for (const el of containers) {
    if (!visible(el)) continue;
    const raw = String(el.innerText || el.textContent || "").trim();
    if (!raw || raw.length > 350) continue;
    if (!/还剩\s*[1-9][0-9]*\s*次/.test(raw)) continue;
    if (/(?:付费解锁|充值|开通会员|升级会员|购买|支付后)/.test(raw)) continue;
    return true;
  }
  return false;
}

function confirmQuotaReminder() {
  const visible = el => {
    if (!el) return false;
    if (typeof el.offsetHeight === "number" && el.offsetHeight <= 0) return false;
    if (typeof getComputedStyle === "function") {
      const s = getComputedStyle(el);
      if (s && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) return false;
    }
    return true;
  };
  const labelOf = el => String(el.innerText || el.textContent || el.value || "").replace(/\s+/g, " ").trim();
  const okRe = /^(?:好|好的|我知道了|知道了|确定|确认)$/;
  document.querySelectorAll("[data-ego-quota-ok]").forEach(el => el.removeAttribute("data-ego-quota-ok"));
  const positiveReminder = text => /还剩\s*[1-9][0-9]*\s*次/.test(text) && !/(?:付费解锁|充值|开通会员|升级会员|购买|支付后)/.test(text);
  const exactSelectors = [
    ['.dialog-wrap.greet-pop .dialog-footer .btns span.btn.btn-sure[ka="dialog_confirm"]', "greet_pop_footer_confirm"],
    ['.dialog-wrap.greet-pop span.btn-sure', "greet_pop_btn_sure"],
  ];
  for (const [selector, matchedBy] of exactSelectors) {
    let nodes = [];
    try { nodes = [...document.querySelectorAll(selector)]; } catch (_) {}
    for (const el of nodes) {
      if (!visible(el)) continue;
      if (!okRe.test(labelOf(el))) continue;
      let popupText = "";
      try {
        const popup = el.closest?.(".dialog-wrap.greet-pop");
        popupText = String(popup?.innerText || popup?.textContent || "");
      } catch (_) {}
      if (popupText && !positiveReminder(popupText)) continue;
      el.setAttribute("data-ego-quota-ok", "1");
      return {
        found: true,
        matchedBy,
        buttonTag: String(el.tagName || ""),
        buttonClass: String(el.className || ""),
        label: labelOf(el),
      };
    }
  }
  const base = [...document.querySelectorAll(".dialog-wrap,.boss-popup__wrapper,.boss-popup__content,[role=dialog],[role=alertdialog],[role=alert],.modal,.ant-modal,.el-dialog,.message-box,[class*='dialog'],[class*='popup'],[class*='tips'],[class*='notice']")];
  const containerSet = new Set();
  for (const el of base) {
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++, cur = cur.parentElement) {
      if (!visible(cur)) break;
      const raw = String(cur.innerText || cur.textContent || "").trim();
      if (raw.length > 350) break;
      if (!/还剩\s*[1-9][0-9]*\s*次/.test(raw)) continue;
      if (/(?:付费解锁|充值|开通会员|升级会员|购买|支付后)/.test(raw)) continue;
      containerSet.add(cur);
    }
  }
  const containers = [...containerSet].sort((a, b) => String(a.innerText || a.textContent || "").trim().length - String(b.innerText || b.textContent || "").trim().length);
  const interactiveSel = "button, a, [role='button'], input[type='button'], input[type='submit'], [class*='btn'], [class*='button'], [class*='confirm'], [class*='ok'], [class*='sure']";
  for (const w of containers) {
    let btn = [...w.querySelectorAll(interactiveSel)].find(b => visible(b) && okRe.test(labelOf(b)));
    let matchedBy = "generic_interactive";
    if (!btn) {
      const leaves = [...w.querySelectorAll("span, div, p, em, strong, i, b")];
      btn = leaves.find(b => visible(b) && okRe.test(labelOf(b))
        && ![...b.children].some(ch => visible(ch) && okRe.test(labelOf(ch))));
      matchedBy = "generic_leaf";
    }
    if (btn) {
      btn.setAttribute("data-ego-quota-ok", "1");
      return {
        found: true,
        matchedBy,
        buttonTag: String(btn.tagName || ""),
        buttonClass: String(btn.className || ""),
        label: labelOf(btn),
      };
    }
  }
  return { found: false, matchedBy: "" };
}

function inspectAfterStartChat() {
  const visible = el => {
    if (!el) return false;
    if (typeof el.offsetHeight === "number" && el.offsetHeight <= 0) return false;
    if (typeof getComputedStyle === "function") {
      const s = getComputedStyle(el);
      if (s && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) return false;
    }
    return true;
  };
  const input = document.querySelector("div.chat-input[contenteditable='true'], textarea.input-area, .edit-area [contenteditable='true'], .chat-conversation [contenteditable='true']");
  const titleEl = document.querySelector(".job-banner h1") || document.querySelector(".info-primary h1");
  const companyEl = document.querySelector(".sider-company .company-info") || document.querySelector(".company-info");
  return {
    path: String(location.pathname || ""),
    url: location.origin + location.pathname,
    hasInput: Boolean(input && visible(input)),
    title: String(titleEl?.innerText || "").trim().slice(0, 120),
    company: String(companyEl?.innerText || "").trim().slice(0, 120),
  };
}

function pickBossChatThread(meta) {
  document.querySelectorAll("[data-ego-pickchat]").forEach(el => el.removeAttribute("data-ego-pickchat"));
  const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content, .geek-item, [class*='friend-item']")];
  const info = el => {
    const li = el.closest("li") || el.parentElement;
    const vue = li?.__vue__ || el.__vue__ || {};
    return vue._props?.source || vue.data || vue.source || vue.friend || {};
  };
  const actualUrl = location.origin + location.pathname;
  const firstSrc = nodes.length ? info(nodes[0]) : {};
  const firstCompany = String(firstSrc.brandName || firstSrc.companyName || (nodes[0]?.innerText || "")).trim().slice(0, 120);
  const firstTitle = String(firstSrc.positionName || firstSrc.jobName || "").trim().slice(0, 120);
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const src = info(el);
    if (meta.externalId && src.encryptJobId === meta.externalId) {
      el.setAttribute("data-ego-pickchat", "1");
      return {
        found: true,
        index: i,
        count: nodes.length,
        actualUrl,
        actualCompany: String(src.brandName || src.companyName || el.innerText || "").trim().slice(0, 120),
        actualTitle: String(src.positionName || src.jobName || "").trim().slice(0, 120),
      };
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const src = info(el);
    const brand = String(src.brandName || src.companyName || el.innerText || "");
    const pos = String(src.positionName || src.jobName || "");
    if (meta.companyName && brand.includes(meta.companyName)) {
      if (!meta.jobTitle || !pos || pos.includes(meta.jobTitle) || meta.jobTitle.includes(pos)) {
        el.setAttribute("data-ego-pickchat", "1");
        return {
          found: true,
          index: i,
          count: nodes.length,
          actualUrl,
          actualCompany: String(src.brandName || src.companyName || el.innerText || "").trim().slice(0, 120),
          actualTitle: pos.trim().slice(0, 120),
        };
      }
    }
  }
  return { found: false, index: -1, count: nodes.length, actualUrl, actualCompany: firstCompany, actualTitle: firstTitle };
}

function inspectBossJobPage(meta) {
  const txt = el => String(el?.innerText ?? el?.textContent ?? "").trim();
  const visible = el => {
    if (!el) return false;
    if (typeof el.offsetHeight === "number" && el.offsetHeight <= 0) return false;
    if (typeof getComputedStyle === "function") {
      const s = getComputedStyle(el);
      if (s && (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)) return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r && r.width <= 0 && r.height <= 0) return false;
    }
    return true;
  };
  const titleEl = document.querySelector(".job-banner h1") || document.querySelector(".info-primary h1") || document.querySelector(".job-banner .job-name");
  const companyEl = document.querySelector(".sider-company .company-info") || document.querySelector(".company-info");
  const actualTitle = txt(titleEl);
  const actualCompany = txt(companyEl);
  const titleMatch = actualTitle === String(meta.jobTitle || "");
  const companyMatch = actualCompany === String(meta.companyName || "");
  let dispatchReason = "";
  {
    const tagNodes = [...document.querySelectorAll(".job-banner .tag, .info-primary .tag, .job-banner .job-tags span, .job-tags .tag, .job-tags span, .job-banner [class*='tag']")];
    if (tagNodes.some(el => visible(el) && /派遣/.test(txt(el)))) dispatchReason = "派遣标签";
  }
  if (!dispatchReason) {
    const headerNodes = [...document.querySelectorAll(".job-banner, .info-primary, .job-detail-box, .job-detail, .job-info")];
    if (headerNodes.some(el => visible(el) && /派遣/.test(txt(el)))) dispatchReason = "派遣标签";
  }
  if (!dispatchReason) {
    let nodes = [];
    try { nodes = [...document.querySelectorAll("span,p,div,li,dt,dd,em,strong,label")]; } catch {}
    for (const el of nodes) {
      if (!visible(el)) continue;
      const t = txt(el);
      if (!t || t.length > 180) continue;
      if (/客户公司\s*[:：]/.test(t)) { dispatchReason = "客户公司结构"; break; }
    }
  }
  return { titleMatch, companyMatch, actualTitle, actualCompany, dispatchJob: Boolean(dispatchReason), dispatchReason };
}

const taskSpaceName = continuation ? continuation.space : "boss-deliver-" + Date.now();
const task = continuation ? await useTaskSpace(continuation.space) : await taskSpace(taskSpaceName, { profileId });
let __bossDeliverHandedOff = false;
let __bossDeliverFinished = false;
let page = null;
function isJobDetailPath(rawUrl) {
  try { return /\/job_detail\//i.test(new URL(String(rawUrl || "")).pathname); }
  catch (_) { return /\/job_detail\//i.test(String(rawUrl || "")); }
}
function isChatPath(rawUrl) {
  try { return /\/web\/geek\/chat(?:\/|$)/i.test(new URL(String(rawUrl || "")).pathname); }
  catch (_) { return /\/web\/geek\/chat(?:\/|$)/i.test(String(rawUrl || "")); }
}
async function tagStartChatButton() {
  return page.evaluate(() => {
    document.querySelectorAll("[data-ego-startchat]").forEach((el) => el.removeAttribute("data-ego-startchat"));
    const candidates = [...document.querySelectorAll(".job-banner .btn-startchat, .info-primary .btn-startchat, .btn-startchat, .op-btn-chat")];
    const btn = candidates.find((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== "none" && s.visibility !== "hidden" && r.width > 10 && r.height > 10;
    }) || candidates[0];
    if (!btn) return "";
    btn.scrollIntoView({ block: "center" });
    btn.setAttribute("data-ego-startchat", "1");
    return (btn.innerText || "").trim();
  }).catch(() => "");
}
async function stopBatchWithRisk(status, overlay, message) {
  applyOverlayDiagnostics(overlay);
  if (typeof overlay?.quotaRemaining === "number") quotaState.remaining = overlay.quotaRemaining;
  if (overlay?.text) recordDiagnostics({ dialogText: overlay.text });
  if (!diagnostics.failureReason) diagnostics.failureReason = status;
  const riskUrl = await page.url().catch(() => "");
  await task.handOff();
  __bossDeliverHandedOff = true;
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({
    status,
    imageSent: false,
    textSent: false,
    imageDegraded: false,
    imageFailureReason: "",
    taskSpaceId: task.spaceId,
    url: sanitizeUrl(riskUrl),
    riskSource: overlay?.source || "",
    riskText: overlay?.text || "",
    message,
  })));
  process.exit(0);
}
async function handleQuotaReminder(overlay) {
  const reminder = overlay?.quotaReminder;
  if (!reminder || !(reminder.remaining > 0)) return { handled: false, navigated: false, popupClosed: false };
  quotaState.remaining = reminder.remaining;
  quotaState.handled = false;
  recordDiagnostics({
    dialogText: reminder.text,
    quotaButtonMatched: false,
    quotaButtonMatchedBy: "",
    quotaButtonClicked: false,
    quotaClickResult: "",
    quotaNavigateDetected: false,
    quotaPopupClosed: false,
    quotaHandledVia: "",
    quotaContextDestroyedTolerated: false,
  });
  let match = null;
  try {
    match = await page.evaluate(confirmQuotaReminder);
  } catch (_) {
    match = null;
  }
  const buttonMatch = match && typeof match === "object"
    ? match
    : { found: Boolean(match), matchedBy: match ? "legacy" : "" };
  recordDiagnostics({
    quotaButtonMatched: Boolean(buttonMatch.found),
    quotaButtonMatchedBy: buttonMatch.matchedBy || "",
  });
  if (!buttonMatch.found) {
    recordDiagnostics({ quotaHandledVia: "not_found" });
    return { handled: false, navigated: false, popupClosed: false };
  }
  let clickOk = false;
  let clickResult = "";
  try {
    await page.click("[data-ego-quota-ok='1']", { label: "dismiss start-chat quota reminder" });
    clickOk = true;
    clickResult = "ok";
  } catch (e) {
    const msg = String(e?.message || e || "");
    if (/Execution context was destroyed|most likely because of a navigation|navigat/i.test(msg)) {
      clickOk = true;
      clickResult = "navigation_context_destroyed";
      recordDiagnostics({ quotaContextDestroyedTolerated: true });
    } else {
      clickResult = "error:" + clipText(msg, 80);
    }
  }
  recordDiagnostics({ quotaButtonClicked: clickOk, quotaClickResult: clickResult });
  if (!clickOk) {
    recordDiagnostics({ quotaHandledVia: "click_failed" });
    return { handled: false, navigated: false, popupClosed: false };
  }
  const started = Date.now();
  while (Date.now() - started < 5000) {
    await page.waitForTimeout(150);
    let evalFailed = false;
    let still = null;
    try {
      still = await page.evaluate(quotaReminderVisible);
    } catch (_) {
      evalFailed = true;
      recordDiagnostics({ quotaContextDestroyedTolerated: true });
    }
    let currentUrl = "";
    try { currentUrl = await page.url(); } catch (_) {}
    if (isChatPath(currentUrl)) {
      recordDiagnostics({
        quotaNavigateDetected: true,
        quotaHandledVia: "navigation",
      });
      quotaState.handled = true;
      return { handled: true, navigated: true, popupClosed: false };
    }
    if (still === false) {
      let state = null;
      let riskEvalFailed = false;
      try {
        state = await page.evaluate(bossVisibleRisk);
      } catch (_) {
        riskEvalFailed = true;
        evalFailed = true;
        recordDiagnostics({ quotaContextDestroyedTolerated: true });
      }
      if (!riskEvalFailed) {
        if (state) applyOverlayDiagnostics(state);
        if (state?.risk) {
          recordDiagnostics({ quotaHandledVia: "hard_risk" });
          return { handled: false, navigated: false, popupClosed: false };
        }
        let urlAfter = "";
        try { urlAfter = await page.url(); } catch (_) {}
        if (isChatPath(urlAfter)) {
          recordDiagnostics({
            quotaNavigateDetected: true,
            quotaHandledVia: "navigation",
          });
          quotaState.handled = true;
          return { handled: true, navigated: true, popupClosed: false };
        }
        recordDiagnostics({
          quotaPopupClosed: true,
          quotaHandledVia: "popup_closed",
        });
        quotaState.handled = true;
        return { handled: true, navigated: false, popupClosed: true };
      }
    }
    if (evalFailed) continue;
  }
  recordDiagnostics({ quotaHandledVia: "timeout" });
  return { handled: false, navigated: false, popupClosed: false };
}
try {
const pages = await task.pages();
if (continuation && (!strictBatch || !__ARGS__.chatGuard || !boundUser || pages.length !== 1 || !shouldSendImg || !greetingText || !shouldAutoSend)) await stopBatch("CHECK_TARGET");
page = pages[0] ?? (await task.adopt((await task.tabs())[0].page));
let verifyState = {chatBtnText:""};
if (!continuation) {
await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
await page.waitForTimeout(randDelay(2200, 3600));

const initialRisk = await page.evaluate(bossVisibleRisk).catch(() => null);
applyOverlayDiagnostics(initialRisk);
verifyState = await page.evaluate(() => {
  const title = document.title || "";
  const body = (document.body?.innerText || "").slice(0, 900);
  const chatBtn = document.querySelector(".btn-startchat, .op-btn-chat");
  const unavailable = (
    /页面不存在/.test(title)
    || /您访问的页面不存在|职位已关闭|该职位已下线|停止招聘|职位不存在/.test(body)
    || (!chatBtn && /\/job_detail\//i.test(location.pathname))
  );
  return {
    unavailable,
    url: location.href,
    chatBtnText: (chatBtn?.innerText || "").trim(),
  };
});

if (initialRisk?.risk) {
  const riskStatus = initialRisk.status === "LIMIT" ? "LIMIT" : initialRisk.status === "CHECK_DIALOG" ? "CHECK_TARGET_OR_RISK" : "VERIFICATION_REQUIRED";
  await stopBatchWithRisk(
    riskStatus,
    initialRisk,
    riskStatus === "VERIFICATION_REQUIRED" ? "Boss直聘需要登录或安全验证，请在 Ego 中完成后再继续" : "Boss直聘出现平台拦截或达到沟通上限，已移交给你在 Ego 浏览器处理",
  );
}

if (verifyState.unavailable) {
  await task.finish({ keep: continuation ? "all" : [] });
  __bossDeliverFinished = true;
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({
    status: "JOB_UNAVAILABLE",
    taskSpaceId: null,
    url: verifyState.url,
    message: "Boss 上该职位已下线或停止招聘，无法发起沟通",
  })));
  return;
}

await page.mouse.wheel(0, 220, { label: "review job before chat" }).catch(() => {});
await page.waitForTimeout(randDelay(1000, 1800));

const taggedStartChat = await tagStartChatButton();

let strictUrlMismatch = false;
try {
  strictUrlMismatch = new URL(verifyState.url).origin !== "https://www.zhipin.com"
    || new URL(verifyState.url).pathname !== new URL(targetUrl).pathname;
} catch (_) { strictUrlMismatch = true; }
if (strictBatch && strictUrlMismatch) {
  await skipBatch("SKIP_TARGET_MISMATCH", "岗位页链接与目标不一致");
}
if (strictBatch && (verifyState.chatBtnText !== "立即沟通" || taggedStartChat !== "立即沟通" || !shouldSendImg || !greetingText)) {
  await stopBatch("CHECK_TARGET_OR_HISTORY");
}
if ((taggedStartChat || verifyState.chatBtnText).includes("立即沟通")) {
  await checkAccount();
  if (__ARGS__.chatGuard) {
    const pageRisk = await page.evaluate(bossVisibleRisk).catch(() => null);
    applyOverlayDiagnostics(pageRisk);
    if (pageRisk?.quotaReminder) await stopBatch("CHECK_DIALOG");
    if (pageRisk?.risk) {
      const riskStatus = pageRisk.status === "LIMIT" ? "LIMIT" : (pageRisk.status === "CHECK_DIALOG" || pageRisk.status === "CHECK_TARGET_OR_RISK") ? "CHECK_TARGET_OR_RISK" : "VERIFICATION_REQUIRED";
      await stopBatch(riskStatus);
    }
    if (strictBatch) {
      const pageInfo = await page.evaluate(inspectBossJobPage, targetChatMeta);
      recordDiagnostics({
        actualUrl: verifyState.url,
        actualTitle: pageInfo?.actualTitle,
        actualCompany: pageInfo?.actualCompany,
      });
      if (pageInfo?.dispatchJob) await skipBatch("SKIP_DISPATCH_JOB", pageInfo.dispatchReason || "");
      if (!pageInfo?.titleMatch || !pageInfo?.companyMatch) await skipBatch("SKIP_TARGET_MISMATCH", "岗位页公司或职位与数据库不一致");
    }
  }
  await page.click("[data-ego-startchat='1']", { label: "click start chat" });
  await page.waitForTimeout(randDelay(2200, 3400));
  const clickOverlay = await page.evaluate(bossVisibleRisk).catch(() => null);
  applyOverlayDiagnostics(clickOverlay);
  if (clickOverlay?.risk && clickOverlay.status !== "CHECK_DIALOG") {
    const riskStatus = clickOverlay.status === "LIMIT" ? "LIMIT" : "VERIFICATION_REQUIRED";
    await stopBatchWithRisk(
      riskStatus,
      clickOverlay,
      riskStatus === "LIMIT" ? "点击沟通后出现平台沟通上限/拦截，已移交给你在 Ego 浏览器处理" : "点击沟通后触发安全验证，已移交给你在 Ego 浏览器处理",
    );
  }
  if (clickOverlay?.quotaReminder) {
    const quotaResult = await handleQuotaReminder(clickOverlay);
    if (!quotaResult?.handled) await stopBatch("CHECK_DIALOG");
    recordDiagnostics({ quotaNavigateDetected: quotaResult.navigated === true });
    let landedOnChat = quotaResult.navigated === true;
    let afterDismissUrl = await page.url().catch(() => "");
    if (!landedOnChat && isChatPath(afterDismissUrl)) {
      landedOnChat = true;
      recordDiagnostics({ quotaNavigateDetected: true, quotaHandledVia: "navigation" });
    }
    if (landedOnChat) {
      await page.waitForTimeout(randDelay(400, 800));
    } else if (isJobDetailPath(afterDismissUrl)) {
      const retagged = await tagStartChatButton();
      if (retagged === "立即沟通") {
        await page.click("[data-ego-startchat='1']", { label: "retry start chat after quota reminder" });
        await page.waitForTimeout(randDelay(2200, 3400));
        const retryOverlay = await page.evaluate(bossVisibleRisk).catch(() => null);
        applyOverlayDiagnostics(retryOverlay);
        if (retryOverlay?.risk && retryOverlay.status !== "CHECK_DIALOG") {
          const riskStatus = retryOverlay.status === "LIMIT" ? "LIMIT" : "VERIFICATION_REQUIRED";
          await stopBatchWithRisk(
            riskStatus,
            retryOverlay,
            riskStatus === "LIMIT" ? "补点沟通后出现平台沟通上限/拦截，已移交给你在 Ego 浏览器处理" : "补点沟通后触发安全验证，已移交给你在 Ego 浏览器处理",
          );
        }
        if (retryOverlay?.quotaReminder) {
          quotaState.remaining = retryOverlay.quotaReminder.remaining;
          recordDiagnostics({ dialogText: retryOverlay.quotaReminder.text });
          await stopBatch("CHECK_DIALOG");
        }
      }
    } else {
      await page.waitForTimeout(randDelay(800, 1200));
    }
  }
} else if ((taggedStartChat || verifyState.chatBtnText).includes("继续沟通")) {
  await page.click("[data-ego-startchat='1']", { label: "open existing chat" });
  await page.waitForTimeout(randDelay(2000, 3000));
}

const postClickRisk = await page.evaluate(bossVisibleRisk).catch(() => null);
applyOverlayDiagnostics(postClickRisk);
if (postClickRisk?.risk && postClickRisk.status !== "CHECK_DIALOG") {
  const riskStatus = postClickRisk.status === "LIMIT" ? "LIMIT" : "VERIFICATION_REQUIRED";
  await stopBatchWithRisk(
    riskStatus,
    postClickRisk,
    riskStatus === "LIMIT" ? "点击沟通后出现平台沟通上限/拦截，已移交给你在 Ego 浏览器处理" : "点击沟通后触发安全验证，已移交给你在 Ego 浏览器处理",
  );
}
if (postClickRisk?.quotaReminder) {
  quotaState.remaining = postClickRisk.quotaReminder.remaining;
  recordDiagnostics({ dialogText: postClickRisk.quotaReminder.text });
  await stopBatch("CHECK_DIALOG");
}
if (strictBatch) {
  const afterChat = await page.evaluate(inspectAfterStartChat).catch(() => null);
  if (afterChat) {
    recordDiagnostics({ actualUrl: afterChat.url, actualTitle: afterChat.title, actualCompany: afterChat.company });
    if (/\/job_detail\//.test(afterChat.path || "") && !afterChat.hasInput) {
      diagnostics.failureReason = "CHAT_NOT_OPENED";
    }
  }
}

}
const inputSelector = "div.chat-input[contenteditable='true'], textarea.input-area, .edit-area [contenteditable='true'], .greet-boss-dialog textarea, .chat-conversation [contenteditable='true']";
const hasInput = await page.waitForSelector(inputSelector, { state: "visible", timeout: 8000 }).then(() => true).catch(() => false);

const alreadyContactedOnBoss = Boolean(!onlySendImage && !allowAlreadyContacted && verifyState.chatBtnText.includes("继续沟通"));
const shouldSendText = Boolean(greetingText && !onlySendImage && !alreadyContactedOnBoss);
textSent = alreadyContactedOnBoss;
let imageBlockedReason = "";

function canDegradeImageToText() {
  return strictBatch && shouldSendText && !onlySendImage && !alreadyContactedOnBoss;
}

async function checkBatchChat(stage) {
  if (!strictBatch) return;
  await checkAccount();
  if (__ARGS__.chatGuard && !boundUser) await stopBatch("CHECK_ACCOUNT");
  const initialImageReceipt = stage === 1 && !imageDegraded;
  const maxChecks = initialImageReceipt ? IMAGE_RECEIPT_MAX_CHECKS : TEXT_RECEIPT_MAX_CHECKS;
  const pollMs = initialImageReceipt ? IMAGE_RECEIPT_POLL_MS : TEXT_RECEIPT_POLL_MS;
  const receiptStartedAt = Date.now();
  const recordReceiptTiming = () => {
    if (initialImageReceipt) stageTimings.imageReceiptMs = Date.now() - receiptStartedAt;
    else if (stage === 2) stageTimings.textReceiptMs = Date.now() - receiptStartedAt;
  };
  for (let receiptCheck = 0; ; receiptCheck++) {
    const pageRisk = await page.evaluate(bossVisibleRisk).catch(() => null);
    applyOverlayDiagnostics(pageRisk);
    if (pageRisk?.quotaReminder) {
      recordReceiptTiming();
      quotaState.remaining = pageRisk.quotaReminder.remaining;
      await stopBatch("CHECK_DIALOG");
    }
    if (pageRisk?.risk) {
      recordReceiptTiming();
      if (typeof pageRisk.quotaRemaining === "number") quotaState.remaining = pageRisk.quotaRemaining;
      const riskStatus = pageRisk.status === "LIMIT" ? "LIMIT" : pageRisk.status === "CHECK_DIALOG" ? "CHECK_DIALOG" : "VERIFICATION_REQUIRED";
      await stopBatch(riskStatus);
    }
    const result = await page.evaluate(({id, stage, text, company, title, continuing, allowDegradedImage, zeroSend}) => {
      const targetReason = zeroSend ? "SKIP_TARGET_MISMATCH" : "CHECK_TARGET";
      const actualUrl = location.origin + location.pathname;
      const positionEl = document.querySelector(".chat-conversation .position-name");
      const actualTitle = String(positionEl?.innerText || "").trim().slice(0, 120);
      if (location.origin !== "https://www.zhipin.com" || !id) {
        return {reason:targetReason, detailReason:"CHAT_URL_INVALID", diag:{actualUrl, actualTitle, activeChatCount:null}};
      }
      const active = document.querySelectorAll(".user-list li.active, .chat-user li.active, li.friend-content.active, .friend-content.selected");
      const activeChatCount = active.length;
      if ([...document.querySelectorAll(".dialog-wrap,.boss-popup__wrapper,[role=dialog]")].some(e=>e.offsetHeight>0)) {
        return {reason:"CHECK_DIALOG", detailReason:"CHAT_DIALOG", diag:{actualUrl, actualTitle, activeChatCount}};
      }
      if (active.length === 0) {
        return {reason:targetReason, detailReason:"CHAT_TARGET_NOT_FOUND", diag:{actualUrl, actualTitle, activeChatCount}};
      }
      if (active.length !== 1) {
        return {reason:targetReason, detailReason:"CHAT_ACTIVE_COUNT_INVALID", diag:{actualUrl, actualTitle, activeChatCount}};
      }
      const row = active[0];
      const sources = [row, row.parentElement, row.closest("li"), row.querySelector(".friend-content")]
        .map(el=>el?.__vue__?._props?.source || el?.__vue__?.source).filter(Boolean);
      const actualCompany = [...new Set(sources.map(s=>String(s.brandName || s.companyName || "").trim()).filter(Boolean))].join("/").slice(0, 120);
      const diag = {actualUrl, actualTitle, actualCompany, activeChatCount};
      if (!sources.length) return {reason:targetReason, detailReason:"CHAT_SOURCE_MISSING", diag};
      if (sources.some(s=>s.encryptJobId !== id)) return {reason:targetReason, detailReason:"CHAT_JOB_ID_MISMATCH", diag};
      if (sources.some(s=>s.brandName !== company)) return {reason:targetReason, detailReason:"CHAT_COMPANY_MISMATCH", diag};
      const lists = document.querySelectorAll(".chat-conversation .chat-message .im-list");
      if (lists.length === 0) return {reason:targetReason, detailReason:"CHAT_LIST_MISSING", diag};
      if (lists.length !== 1) return {reason:targetReason, detailReason:"CHAT_LIST_AMBIGUOUS", diag};
      if (actualTitle !== title) return {reason:targetReason, detailReason:"CHAT_TITLE_MISMATCH", diag};
      const allRows = [...lists[0].children];
      // Exclude Boss official .item-system notices (e.g. anti-fraud safety banner); real HR bubbles still block.
      const rows = allRows.filter(e => !e.classList?.contains?.("item-system"));
      if (continuing && !rows.length) return {reason:"CHECK_HISTORY", detailReason:"CHAT_HISTORY_EMPTY", diag};
      if (rows.some(e=>!e.classList.contains("message-item"))) return {reason:"CHECK_HISTORY", detailReason:"CHAT_HISTORY_INVALID", diag};
      const items = rows.filter(e=>{
        const m = e.__vue__?._props?.message;
        const label = "你与该职位竞争者PK情况";
        return !(m?.messageType==="articles" && m.type===4 && m.bodyType===16 && m.templateId===1
          && m.isSelf===false && m.text===label && e.querySelector(".articles-center .message-card-top-title")?.innerText.trim()===label);
      });
      if (items.some(e => !e.classList.contains("item-myself"))) return {reason:"CHECK_INCOMING", detailReason:"CHAT_INCOMING", diag};
      if (items.length !== stage) return {reason:"CHECK_HISTORY", detailReason:"CHAT_HISTORY_COUNT", diag};
      if (stage && items[0].__vue__?._props?.message?.messageType !== "image" && !items[0].querySelector("img.message-image,.message-image-content img,.msg-img img,.image-content img,.item-image img")) return {reason:"CHECK_IMAGE", detailReason:"CHAT_IMAGE_BUBBLE", diag};
      if (stage === 2 && (items[1].__vue__?._props?.message?.text ?? items[1].innerText.trim()) !== text) return {reason:"CHECK_TEXT", detailReason:"CHAT_TEXT_BUBBLE", diag};
      if (stage) {
        const receiptState = e => {
          if (e.querySelector("i.message-status.status-error")
              || e.querySelector(".failed") || e.querySelector(".send-fail")
              || /发送失败/.test(e.innerText || "")) return "error";
          if (e.querySelector("i.message-status.status-loading") || e.querySelector(".sending")) return "loading";
          if (e.querySelector("i.message-status.status-delivery")
              || e.querySelector("i.message-status.status-read")
              || e.querySelector("i.message-status.status-delivered")) return "delivered";
          return "unknown";
        };
        const states = items.map(receiptState);
        if (stage === 1) {
          if (!allowDegradedImage) {
            if (states[0] === "error") return {imageFailure:"IMAGE_SEND_FAILED"};
            if (states[0] !== "delivered") return {pending:true};
          }
        } else if (stage === 2) {
          if (states[1] === "error") return {reason:"TEXT_SEND_FAILED"};
          if (states[1] !== "delivered") return {pending:true};
          if (!allowDegradedImage) {
            if (states[0] === "error") return {imageFailure:"IMAGE_SEND_FAILED"};
            if (states[0] !== "delivered") return {pending:true};
          }
        }
      }
      return {};
    }, {id: targetChatMeta.externalId, stage, text: greetingText, company:targetChatMeta.companyName, title:targetChatMeta.jobTitle, continuing:Boolean(continuation), allowDegradedImage:imageDegraded, zeroSend:stage === 0 && !uploadAttempted && !textSent && !imageSent});
    if (result?.diag) recordDiagnostics(result.diag);
    if (result?.detailReason) {
      recordDiagnostics({ failureReason: result.detailReason });
    }
    if (result?.imageFailure) {
      if (canDegradeImageToText() && !imageDegraded) {
        imageDegraded = true;
        imageFailureReason = result.imageFailure;
        imageSent = false;
        imageBlockedReason = "图片发送失败，已自动降级仅发送文字招呼语";
        recordReceiptTiming();
        return imageFailureReason;
      }
      recordReceiptTiming();
      await stopBatch(result.imageFailure);
    }
    if (result?.pending) {
      await page.waitForTimeout(pollMs);
      if (receiptCheck + 1 >= maxChecks) {
        if (initialImageReceipt && canDegradeImageToText()) {
          imageDegraded = true;
          imageFailureReason = "IMAGE_RECEIPT_TIMEOUT";
          imageSent = false;
          imageBlockedReason = "图片回执30秒超时，已自动降级仅发送文字招呼语";
          recordReceiptTiming();
          return imageFailureReason;
        }
        recordReceiptTiming();
        await stopBatch(stage === 1 ? "IMAGE_RECEIPT_TIMEOUT" : "CHECK_HISTORY");
      }
      continue;
    }
    if (result?.reason) {
      recordReceiptTiming();
      if ((result.reason === "SKIP_DISPATCH_JOB" || result.reason === "SKIP_TARGET_MISMATCH")
          && !uploadAttempted && !textSent && !imageSent) {
        await skipBatch(result.reason, "尚未发送任何内容，聊天页目标与数据库不一致", result.detailReason || "");
      }
      await stopBatch(result.reason);
    }
    recordReceiptTiming();
    return "";
  }
}

async function trySendTextGreeting() {
  const activeInput = await page.waitForSelector(inputSelector, { state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
  if (!activeInput) return false;
  await page.click(inputSelector, { label: "focus chat input" });
  await page.waitForTimeout(450);
  await page.fill(inputSelector, greetingText).catch(async () => {
    if (strictBatch) await stopBatch("CHECK_TEXT");
    await page.keyboard.paste(greetingText);
  });
  await page.waitForTimeout(randDelay(700, 1200));
  if (shouldAutoSend) {
    await checkBatchChat(1);
    const hasUniqueSendBtn = await page.evaluate(() => {
      document.querySelectorAll("[data-ego-sendbtn]").forEach((el) => el.removeAttribute("data-ego-sendbtn"));
      const btn = document.querySelector(".greet-boss-dialog .btn-send, .chat-conversation button.btn-send, button.btn-send, .btn-send");
      if (!btn) return false;
      btn.setAttribute("data-ego-sendbtn", "1");
      return true;
    }).catch(() => false);
    if (hasUniqueSendBtn) {
      if (strictBatch && !await page.evaluate(({selector, text}) => {
        const inputs = document.querySelectorAll(selector);
        return inputs.length === 1 && (inputs[0].value ?? inputs[0].innerText) === text
          && document.querySelectorAll(".btn-send").length === 1;
      }, {selector:inputSelector, text:greetingText})) await stopBatch("CHECK_TEXT");
      await checkBatchChat(1);
      await page.click("[data-ego-sendbtn='1']", { label: "send greeting message" }).catch(async () => {
        if (strictBatch) await stopBatch("CHECK_TEXT");
        await page.press(inputSelector, "Enter");
      });
    } else {
      if (strictBatch) await stopBatch("CHECK_TEXT");
      await page.press(inputSelector, "Enter");
    }
    textSent = true;
    await page.waitForTimeout(randDelay(1400, 2200));
  }
  return true;
}

async function inspectChatImgBtn() {
  return page.evaluate(() => {
    const wrap = document.querySelector(".btn-sendimg, [aria-label='发送图片']");
    const inp = wrap?.querySelector("input[type='file']")
      || [...document.querySelectorAll(".chat-conversation input[type='file'], .chat-im input[type='file']")].find((i) => /image\/gif|image\/png/i.test(i.accept || ""));
    if (!inp) return { found: false, reason: "当前页面未展开完整聊天工具栏" };
    const cls = [wrap?.className || "", wrap?.parentElement?.className || ""].join(" ");
    const tip = (wrap?.innerText || wrap?.getAttribute("title") || wrap?.parentElement?.innerText || "").trim();
    const disabled = Boolean(inp.disabled || /unable|disable/i.test(cls) || /回复后/.test(tip));
    if (disabled) return { found: true, enabled: false, reason: tip || "Boss 限制需对方回复后才可发送图片" };
    inp.setAttribute("data-ego-chat-img", "1");
    return { found: true, enabled: true };
  });
}

async function trySendResumeImage(allowNavigateChat) {
  const imageFlowStarted = Date.now();
  if (continuation) { await checkBatchChat(0); allowNavigateChat = false; }
  if (allowNavigateChat) {
    const canOpenChat = await page.evaluate(() => {
      if (!location.pathname.includes("/job_detail/")) return false;
      document.querySelectorAll("[data-ego-continuechat]").forEach((el) => el.removeAttribute("data-ego-continuechat"));
      const candidates = [...document.querySelectorAll(".job-banner .btn-startchat, .info-primary .btn-startchat, .btn-startchat, .op-btn-chat")];
      const btn = candidates.find((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 10 && r.height > 10;
      }) || candidates[0];
      if (!btn || !(btn.innerText || "").includes("继续沟通")) return false;
      btn.scrollIntoView({ block: "center" });
      btn.setAttribute("data-ego-continuechat", "1");
      return true;
    }).catch(() => false);
    if (canOpenChat) {
      await page.click("[data-ego-continuechat='1']", { label: "enter full chat for image" }).catch(() => {});
      await page.waitForTimeout(randDelay(1800, 2500));
    }
  }

  let imgBtnState = await inspectChatImgBtn();

  if (!imgBtnState.found && allowNavigateChat) {
    await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
    await page.waitForSelector(".user-list .friend-content, .chat-user .friend-content, li.friend-content", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1000, 1600));

    const pick = await page.evaluate(pickBossChatThread, targetChatMeta).catch(() => ({ found:false, index:-1, count:null, actualUrl:"", actualCompany:"", actualTitle:"" }));
    recordDiagnostics({
      actualUrl: pick?.actualUrl,
      actualTitle: pick?.actualTitle,
      actualCompany: pick?.actualCompany,
      activeChatCount: typeof pick?.count === "number" ? pick.count : null,
    });

    if (pick?.found) {
      await page.click("[data-ego-pickchat='1']", { label: "select chat thread for resume image" }).catch(() => {});
      await page.waitForTimeout(randDelay(1400, 2000));
      imgBtnState = await inspectChatImgBtn();
    } else {
      const failure = diagnostics.failureReason || "CHAT_TARGET_NOT_FOUND";
      diagnostics.failureReason = failure;
      imgBtnState = { found: false, reason: "聊天列表暂未找到该岗位会话，可在沟通记录点「补发图片简历」" };
      if (strictBatch && !uploadAttempted && !textSent && !imageSent) {
        await skipBatch("SKIP_TARGET_MISMATCH", "聊天列表未找到目标岗位会话", failure);
      }
    }
  }

  if (imgBtnState.found && imgBtnState.enabled) {
    await checkBatchChat(0);
    const imageSelectStarted = Date.now();
    uploadAttempted = true;
    await page.setInputFiles("input[data-ego-chat-img='1']", [imgFilePath]);
    await page.waitForTimeout(1600);
    stageTimings.imageSelectMs = Date.now() - imageSelectStarted;

    const afterSet = await page.evaluate((doConfirm) => {
      const toastTxt = [...document.querySelectorAll(".toast, [class*='toast'], .boss-popup__content, .dialog-wrap")]
        .filter((el) => getComputedStyle(el).display !== "none" && el.offsetHeight > 5)
        .map((el) => (el.innerText || "").trim())
        .join(" ");
      if (/回复后.*发送|暂不支持|频繁/.test(toastTxt)) {
        return { blocked: true, reason: toastTxt.slice(0, 80) };
      }
      const wraps = [...document.querySelectorAll(".dialog-wrap, .boss-popup__wrapper")].filter((el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.offsetHeight > 40;
      });
      for (const w of wraps) {
        const btn = [...w.querySelectorAll("button, .btn, span.btn, a.btn")].find((b) =>
          /^(?:发送|确定|确认发送|确认)$/.test((b.innerText || "").trim())
        );
        if (btn && doConfirm) {
          if (wraps.length !== 1 || !w.querySelector("img[src^='blob:'],img[src^='data:image']") || !/^(发送|确认发送)$/.test(btn.innerText.trim())) return {blocked:true,reason:"CHECK_DIALOG"};
          btn.setAttribute("data-ego-confirm-img", "1");
          return { blocked: false, needClickConfirm: true };
        }
      }
      return { blocked: false, needClickConfirm: false };
    }, shouldAutoSend);

    if (afterSet.blocked) {
      imageBlockedReason = afterSet.reason;
    } else {
      const imageSubmitStarted = Date.now();
      if (afterSet.needClickConfirm && shouldAutoSend) {
        await checkBatchChat(0);
        await page.click("[data-ego-confirm-img='1'] >> nth=0", { label: "confirm send resume image" }).catch(() => {});
      }
      await page.waitForTimeout(1800);
      stageTimings.imageSubmitMs = Date.now() - imageSubmitStarted;
      if (shouldAutoSend) imageSent = true;
    }
  } else if (imgBtnState.found && !imgBtnState.enabled) {
    imageBlockedReason = imgBtnState.reason || "需对方回复后才可发图";
  } else if (allowNavigateChat) {
    imageBlockedReason = imgBtnState.reason || "需对方回复后才可发图";
  }
  stageTimings.imageFlowMs = Date.now() - imageFlowStarted;
  return imgBtnState;
}

if (shouldSendImg) {
  await trySendResumeImage(Boolean(strictBatch || onlySendImage || alreadyContactedOnBoss || !shouldSendText));
}
if (strictBatch) {
  if (!imageSent) { await checkBatchChat(0); await stopBatch("IMAGE_BLOCKED"); }
  imageSent = false;
  await checkBatchChat(1);
  imageSent = !imageDegraded;
}
if (shouldSendText) {
  const textFlowStarted = Date.now();
  await trySendTextGreeting();
  stageTimings.textSendMs = Date.now() - textFlowStarted;
}
if (strictBatch) {
  textSent = false;
  await checkBatchChat(2);
  textSent = true;
}
if (shouldSendImg && !imageSent && textSent && !imageBlockedReason && !strictBatch) {
  await trySendResumeImage(true);
}

if (alreadyContactedOnBoss) {
  const finalUrl = await page.url().catch(() => "");
  await task.finish({ keep: continuation ? "all" : [] });
  __bossDeliverFinished = true;
  const message = imageSent
    ? "🛡️ 检测到 Boss 之前已与该岗位沟通过（「继续沟通」），已跳过重复发文字并直接补发图片简历！"
    : "🛡️ 检测到 Boss 上此前已和该岗位沟通过（「继续沟通」），已拦截重复发招呼语并自动同步记录";
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({
    status: "ALREADY_CONTACTED_ON_BOSS",
    alreadyContactedOnBoss: true,
    textSent: true,
    imageSent,
    imageDegraded,
    imageFailureReason,
    imageBlockedReason,
    taskSpaceId: task.spaceId,
    url: finalUrl,
    message,
  })));
  return;
}

if (shouldAutoSend && (textSent || imageSent)) {
  const finalUrl = await page.url().catch(() => "");
  await task.finish({ keep: continuation ? "all" : [] });
  __bossDeliverFinished = true;
  const status = imageSent
    ? "SENT_WITH_IMAGE"
    : (strictBatch && imageDegraded && textSent ? "SENT_TEXT_IMAGE_FAILED" : (shouldSendImg ? "SENT_TEXT_PENDING_IMAGE" : "SENT"));
  const failureLabel = imageFailureReason === "IMAGE_SEND_FAILED" ? "发送失败（黄叹号）" : "30秒回执超时（蓝圈）";
  const message = imageSent && textSent
    ? "✅ 已自动发出专属招呼语 + 高清图片简历！"
    : imageSent
      ? "✅ 已自动发出高清图片简历！"
      : strictBatch && imageDegraded && textSent
        ? `⚠️ 图片${failureLabel}，已自动降级仅发送文字招呼语并核验送达；未重发图片`
        : shouldSendImg
          ? `✅ 已发出专属招呼语（${imageBlockedReason || "对方回复前暂不可发图"}，HR 回复后点「补发图片简历」秒发）`
          : "✅ 已自动发出专属打招呼话术";
  console.log("RESULT_JSON:" + JSON.stringify(withTimings({
    status,
    textSent,
    imageSent,
    imageDegraded,
    imageFailureReason,
    imageBlockedReason,
    taskSpaceId: task.spaceId,
    url: finalUrl,
    message,
  })));
  return;
}

const handoffUrl = await page.url().catch(() => "");
await task.handOff();
__bossDeliverHandedOff = true;
console.log("RESULT_JSON:" + JSON.stringify(withTimings({
  status: "PREPARED_HANDOFF",
  textSent,
  imageSent,
  imageDegraded,
  imageFailureReason,
  imageBlockedReason,
  taskSpaceId: task.spaceId,
  url: handoffUrl,
  hasInput,
  chatBtnText: verifyState.chatBtnText,
  message: onlySendImage && imageBlockedReason
    ? `⚠️ 当前会话暂不可直接发图（${imageBlockedReason}），已为你打开聊天窗口`
    : hasInput
      ? "已在对应账号窗口预填好招呼语，请确认后发送"
      : "已打开岗位沟通页，请在 Ego 页面中确认后发送",
})));
} finally {
  if (!__bossDeliverHandedOff && !__bossDeliverFinished) {
    await task.finish({ keep: continuation ? "all" : [] }).catch(() => {});
  }
}
