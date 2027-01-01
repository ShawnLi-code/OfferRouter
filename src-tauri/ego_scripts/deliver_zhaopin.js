// Run the checks and each irreversible click in the same browser evaluation.
// Re-read account and target from the current page after every navigation.
function zhaopinInspect({step, targetUrl, job, guard, bound, greeting, started, sessionId, receipt, closingModal}) {
  const target = new URL(targetUrl);
  const jobNo = target.pathname.match(/^\/jobdetail\/([a-z0-9_-]+)\.html?$/i)?.[1];
  const visible = e => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
  const all = (s, root = document) => [...root.querySelectorAll(s)].filter(visible);
  const text = e => e?.innerText?.trim() || "";
  const compact = s => typeof s === "string" ? s.replace(/\s+/g,"") : "";
  const enabled = e => !e.disabled && e.getAttribute("aria-disabled") !== "true";
  const one = (s, root) => { const a = all(s, root); return a.length === 1 ? a[0] : null; };
  const eq = (a,b) => !!a && !!b && String(a) === String(b);
  const body = document.body?.innerText || "";
  const title = String(document.title || "");
  const securityText = title + "\n" + body.slice(0, 2000);
  const dialogs = all(".a-dialog,.a-modal,.zp-dialog,[role=dialog],.deliver-greeting-modal,.zppp-submit");
  if (/\/security(?:\/|$)/i.test(location.pathname) ||
      /检测到账号异常访问|请完成微信验证|微信验证|验证通过后即可继续使用|账号异常|安全认证|安全验证|滑块验证|滑动验证|拖动滑块|安全校验|人机验证|请输入验证码/.test(securityText) ||
      all(".geetest_panel,.nc-container,.captcha-dialog").length) return "VERIFICATION_REQUIRED";
  if (location.hostname === "passport.zhaopin.com" || /^\/login\b/.test(location.pathname) ||
      dialogs.some(e => /登录|扫码|获取验证码/.test(text(e)))) return "AUTH_EXPIRED";
  if (/今日投递已达|投递次数不足|操作频繁|访问过于频繁|投递已达上限/.test(body)) return "LIMIT";
  if (guard && !(Date.now() < guard.until * 1000)) return "EXPIRED";
  const onIM = location.origin === "https://i.zhaopin.com" && location.pathname === "/im";
  if (!jobNo || (!onIM && (location.origin !== target.origin || location.pathname !== target.pathname))) return "CHECK_TARGET";
  const account = u => u?.Id && eq(u.Id,u.userId) && text(one(".c-login__top__name")) === u.Name &&
    (!guard || eq(u.Id,guard.accountId)) && (!bound || eq(u.Id,bound.accountId));

  if (!onIM) {
    const summary = one(".summary-planes");
    if (/职位已下线|职位已关闭|停止招聘/.test(body.slice(0,900)) && !summary) return "OFFLINE";
    if (!summary) return "LOADING";
    const vm = summary.__vue__;
    const state = vm?.$store?.state;
    const position = vm?.positionDetail;
    const company = vm?.companyDetail;
    if (!state?.user?.Id || !one(".c-login__top__name")) return "CHECK_ACCOUNT";
    if (!account(state.user)) return "CHECK_ACCOUNT";
    const title = text(one(".summary-planes__title",summary));
    const name = text(one(".company-info__name"));
    if (!title || !name || !position || !company) return "LOADING";
    if (!eq(jobNo,position.positionNumber) || !eq(position.positionName,title) ||
        !eq(company?.companyName,name) || !company.companyId || (bound && !eq(bound.companyId,company.companyId)) ||
        !eq(job?.job_title,title) || !eq(job?.company_name,name)) return "CHECK_TARGET";
    const buttons = all(".summary-planes__action button");
    const priorButtons = all(".summary-planes__action button, .summary-planes__prechat");
    const prior = priorButtons.filter(b => /^(继续沟通|已投递|已申请|已沟通)$/.test(text(b)));
    const modals = all(".deliver-greeting-modal");
    const modal = modals.length === 1 && modals[0];
    const header = modal && compact(text(one(".deliver-greeting-modal__title",modal)) ||
      text(one(".deliver-greeting-modal__header",modal)) || text(modal));
    const delivered = header && !/未投递成功|投递失败|发送失败/.test(header) &&
      /已向对方发送了?简历|投递成功|已发送简历|简历已发送/.test(header);
    const checking = step === "after" || step === "receipt";
    if (modals.length && (checking || step === "open" || step === "dismiss")) {
      if (closingModal) return "LOADING";
      if (!delivered) return "CHECK_DIALOG";
      const autoGreetingText = text(one(".deliver-greeting-modal__content-text",modal)) ||
        text(one(".deliver-greeting-modal__content",modal));
      const info = {autoGreetingText,defaultSent:!!autoGreetingText || /已.*发送.*招呼语|招呼语已发送/.test(header)};
      // Record the receipt before attempting to dismiss it. A missing close button
      // must never turn a successful application into an invitation to retry.
      if (checking) return {status:"APPLIED",receipt:info};
      if (receipt?.autoGreetingText && autoGreetingText &&
          compact(receipt.autoGreetingText) !== compact(autoGreetingText)) return "CHECK_DIALOG";
      const stay = all("button",modal).filter(b => text(b) === "留在此页");
      if (stay.length !== 1 || !enabled(stay[0])) return "CHECK_DIALOG";
      stay[0].click();
      return {status:"CLOSING",receipt:info};
    }
    if (step === "dismiss") return "CLOSED";
    const success = delivered || prior.length > 0 || /投递成功|简历已发送/.test(body.slice(0,900));
    if (checking && success) return "APPLIED";
    if (step === "open") {
      if (dialogs.length) return "CHECK_DIALOG";
      const go = prior.filter(b => text(b) === "继续沟通");
      if (go.length > 1) return "CHECK_ACTION";
      if (!go.length) return "LIST";
      if (!enabled(go[0])) return "LOADING";
      go[0].click();
      return "OPENING";
    }
    if (step === "im" || step === "receipt") return "LOADING";
    if (step === "bind" && (prior.length || delivered) && !guard?.greetingOnly) return "ALREADY_CONTACTED";
    if (step === "bind" && /职位已下线|职位已关闭|停止招聘/.test(body.slice(0,900))) return "OFFLINE";
    if (step === "bind") return {accountId:state.user.Id,companyId:company.companyId,jobNo,title};
    if (step === "apply" && success) return "ALREADY_CONTACTED";
    if (step === "after" && !dialogs.length) return "LOADING";
    if (step !== "apply" && step !== "after") return "CHECK_TARGET";
    if (guard) {
      // The selected numeric resume ID lives in Vuex. resumeSelectedId is opaque.
      if (!eq(state.user.Resume?.Id,guard.resumeId) ||
          state.resumes?.filter(r => eq(r.id,guard.resumeId)).length !== 1) return "CHECK_RESUME";
    }
    if (step === "after") {
      const confirm = dialogs.flatMap(d => /简历|投递/.test(text(d)) ?
        all("button",d).filter(b => /^(确认投递|确定投递|立即投递|确定|确认)$/.test(text(b)) && enabled(b)) : []);
      if (new Set(confirm).size !== 1) return "CHECK_DIALOG";
      const selected = all("[data-resume-id].selected,[data-resume-id][aria-checked=true],input[type=radio]:checked",dialogs[0]);
      if (selected.length && (selected.length !== 1 ||
          !eq(selected[0].dataset.resumeId || selected[0].value,state.user.Resume?.Id))) return "CHECK_RESUME";
      if (guard && !selected.length && /选择简历|切换简历/.test(text(dialogs[0]))) return "CHECK_RESUME";
      confirm[0].click();
      return "CONFIRMED";
    }
    if (dialogs.length) return "CHECK_DIALOG";
    const apply = buttons.filter(b => text(b) === "立即投递" && enabled(b));
    if (apply.length !== 1) return "CHECK_ACTION";
    apply[0].click();
    return "SUBMITTED";
  }

  if (!bound || !eq(bound.jobNo,jobNo)) return "CHECK_TARGET";
  if (step === "dismiss") return "CLOSED";
  const panel = one(".im-main-panel");
  if (!panel) return all(".im-main-panel").length ? "CHECK_TARGET" : "LOADING";
  const im = panel.__vue__?.$store?.state?.im;
  if (!im?.user?.Id || !im.selfUserId) return "LOADING";
  if (!account(im.user) || !eq(im.selfUserId,bound.accountId)) return "CHECK_ACCOUNT";
  const matches = s => eq(s?.jobNumber,jobNo) && eq(s?.companyId,bound.companyId) && eq(s?.jobTitle,bound.title);
  if (step === "list") {
    if (im.listLoading || !im.sessions?.length) return "LOADING";
    const found = im.sessions.filter(matches);
    if (found.length !== 1 || !/^[a-f0-9]{32}$/i.test(found[0].sessionId)) return "CHECK_TARGET";
    return {session:found[0].sessionId};
  }
  const sid = new URL(location.href).searchParams.get("sessionId");
  if (!sid && (step === "open" || step === "im")) return "LOADING";
  if (!/^[a-f0-9]{32}$/i.test(sid) || (sessionId && sid !== sessionId)) return "CHECK_TARGET";
  const current = im.currentSession;
  if (!current?.sessionId || !im.activeSessionId) return "LOADING";
  const link = one(".im-chat-header__detail",panel);
  if (!link || !one(".im-chat-header__job-title",panel)) return "LOADING";
  if (!eq(im.activeSessionId,sid) || !eq(current.sessionId,sid) || !matches(current) ||
      !eq(current.userId,bound.accountId) || text(one(".im-chat-header__job-title",panel)) !== bound.title ||
      !all(".im-chat-header__meta-text",panel).some(e => eq(text(e),current.companyName)) ||
      link.origin !== target.origin || link.pathname.replace(/\.html?$/, "") !== "/jobdetail/" + jobNo) return "CHECK_TARGET";
  if (step === "after" || step === "receipt") return "APPLIED_IM";
  if (step === "open") return "OPENING";
  if (dialogs.length) return "CHECK_DIALOG";
  const list = one(".im-main-panel__timeline-inner",panel);
  if (!list || !im.timelineFirstLoaded || im.timelineLoading || im.sending) return "LOADING";
  if (im.timelineError || im.hasMoreMsg || !list.querySelector(".im-main-panel__history-tip.is-ending") ||
      list.querySelector(".failed,.send-fail,[aria-busy=true]")) return "CHECK_HISTORY";
  const rows = [...list.children].filter(e => !e.matches(".im-main-panel__history-tip"));
  const millis = t => Number(t) < 1e11 ? Number(t)*1000 : Number(t);
  const messages = [];
  for (const row of rows) {
    const m = row.__vue__?.msg;
    if (!row.matches(".im-message") || !m || m.sendState !== "success" || !m.idServer)
      return step === "verify" ? "LOADING" : "CHECK_HISTORY";
    const mine = m.fromMe === true && !!row.querySelector(".im-message__bubble--me");
    const bubble = row.querySelector(".im-msg-text");
    messages.push({m,mine,time:millis(m.time),value:bubble && mine && m.type === "text" ? bubble.innerText : null});
  }
  const last = messages.at(-1);
  const card = last?.mine && String(last.m.cardType ?? last.m.type) === "177" &&
    last.m.content?.operationScene === "CREATE_SESSION" && last.m.content.jobNumber === jobNo;
  const lastText = card ? messages.at(-2) : last;
  if (lastText?.value === greeting && lastText.m.content === greeting) return "SENT";
  if (step === "verify") return "LOADING";

  // Only this application can account for a fresh default text and/or resume card.
  // Without a readable default, require a matching card or an explicit greeting receipt.
  if (messages.length) {
    const created = millis(current.createTime);
    const recent = t => t >= started-5000 && t <= Math.min(started+15000,Date.now()+5000);
    if (guard?.greetingOnly || !recent(created) || messages.length > (card ? 2 : 1) ||
        !messages.every(x => x.mine && recent(x.time) && Math.abs(x.time-created) <= 5000))
      return "CHECK_HISTORY";
    if (lastText) {
      const value = compact(lastText.value);
      if (!value || value !== compact(lastText.m.content)) return "CHECK_HISTORY";
      if (receipt?.autoGreetingText) {
        if (value !== compact(receipt.autoGreetingText)) return "CHECK_HISTORY";
      } else if ((!card && !receipt?.defaultSent) || Math.abs(lastText.time-started) > 5000 ||
          Math.abs(lastText.time-created) > 2000 || (card && Math.abs(lastText.time-last.time) > 2000))
        return "CHECK_HISTORY";
    }
  }
  // The platform may have sent the requested text before its bubble arrived.
  if (receipt?.autoGreetingText && compact(receipt.autoGreetingText) === compact(greeting))
    return step === "im" ? "LOADING" : "CHECK_HISTORY";
  const editor = one("textarea.im-sender__input",panel);
  if (!editor || !enabled(editor) || editor.readOnly) return "CHECK_EDITOR";
  if (step === "send") {
    const send = one("button.im-sender__send-btn",panel);
    if (editor.dataset.orFirstGreeting !== sid || editor.value !== greeting ||
        !send || text(send) !== "发送" || !enabled(send)) return "CHECK_TEXT";
    send.click();
    return "TEXT_SUBMITTED";
  }
  if (editor.value || document.querySelector("[data-or-first-greeting]")) return "CHECK_DRAFT";
  editor.dataset.orFirstGreeting = sid;
  return {ready:sid};
}

async function zhaopinImageProbe({mode, jobNo, bound, beforeIds, sessionId}) {
  const visible = e => e && e.offsetHeight > 0;
  const body = document.body?.innerText || "";
  const securityText = String(document.title || "") + "\n" + body.slice(0, 2000);
  if (/\/security(?:\/|$)/i.test(location.pathname) ||
      /检测到账号异常访问|请完成微信验证|微信验证|验证通过后即可继续使用|账号异常|安全认证|安全验证|滑块验证|滑动验证|拖动滑块|安全校验|人机验证|请输入验证码/.test(securityText) ||
      [...document.querySelectorAll(".geetest_panel,.nc-container,.captcha-dialog")].some(visible)) return "VERIFICATION_REQUIRED";
  if (/今日投递已达|操作频繁|投递已达上限/.test(body.slice(0,1500))) return "VERIFICATION_REQUIRED";
  if (location.origin !== "https://i.zhaopin.com" || location.pathname !== "/im") return "CHECK_ORIGIN";
  const panels = [...document.querySelectorAll(".im-main-panel")].filter(visible);
  if (panels.length !== 1) return "CHECK_PANEL";
  const panel = panels[0];
  const im = panel.__vue__?.$store?.state?.im;
  if (!im?.user?.Id || !im.selfUserId) return "LOADING";
  const u = im.user;
  if (!(u.Id && String(u.Id) === String(u.userId)) || String(im.selfUserId) !== String(bound.accountId)) return "CHECK_ACCOUNT";
  const sid = new URL(location.href).searchParams.get("sessionId");
  if (!sid || !/^[a-f0-9]{32}$/i.test(sid) || im.activeSessionId !== sid || im.currentSession?.sessionId !== sid) return "LOADING";
  if (String(im.currentSession.jobNumber) !== String(jobNo)) return "CHECK_TARGET";
  const list = panel.querySelector(".im-main-panel__timeline-inner");
  if (!list) return "LOADING";
  const rows = [...list.children].filter(e => e.matches(".im-message"));
  const msgs = rows.map(el => ({el, m: el.__vue__?.msg})).filter(x => x.m);
  if (mode === "prepare") {
    if (im.sending || document.querySelector(".sending,[aria-busy=true]")) return "LOADING";
    const inputs = [...panel.querySelectorAll('input[type=file]')].filter(i => !i.disabled && String(i.accept || "").toLowerCase().includes("image"));
    if (inputs.length !== 1) return "CHECK_IMAGE_INPUT";
    const ids = msgs.map(x => String(x.m.idServer || "")).filter(Boolean);
    for (const el of panel.querySelectorAll("[data-or-zp-img]")) el.removeAttribute("data-or-zp-img");
    inputs[0].setAttribute("data-or-zp-img", "1");
    return {status:"READY", beforeIds:ids};
  }
  if (mode === "verify") {
    const base = new Set(beforeIds || []);
    for (const {m} of msgs) {
      const id = String(m.idServer || "");
      if (id && base.has(id)) continue;
      const tip = m.content && typeof m.content === "object" ? String(m.content.msgc || "") : "";
      if (tip && /发送失败|链接|二维码|敏感|违规|审核/.test(tip)) return {status:"PLATFORM_REJECTED", tip};
    }
    const added = msgs.filter(x => {
      const m = x.m;
      const id = String(m.idServer || "");
      return id && !base.has(id) && m.fromMe === true && m.sendState === "success";
    });
    for (const {el, m} of added) {
      const imgEl = [...el.querySelectorAll(".im-message__bubble img, .im-msg-text img")].some(imEl => !/emoji|avatar/i.test(String(imEl.className) + " " + String(imEl.src || "")));
      const typeImg = m.type === "image" || m.messageType === "image" || String(m.type) === "3" || el.matches(".im-message--image");
      if (typeImg || imgEl) return {status:"SENT", idServer:String(m.idServer), type:m.type, msgType:m.messageType || ""};
    }
    return "LOADING";
  }
  return "CHECK_MODE";
}

async function zhaopinSendImageVerified(page, imagePath, jobNo, bound, sessionId) {
  let before = null;
  for (let p = 0; p < 8; p++) {
    const b = await page.evaluate(zhaopinImageProbe, {mode:"prepare", jobNo, bound, beforeIds:[], sessionId}).catch(() => null);
    if (b && b.status === "READY" && Array.isArray(b.beforeIds)) { before = b; break; }
    if (b && (b.status === "VERIFICATION_REQUIRED" || b.status === "CHECK_ACCOUNT")) return {ok:false, reason:String(b.status)};
    await page.waitForTimeout(450);
  }
  if (!before) return {ok:false, reason:"PREP_NOT_READY"};
  const selector = 'input[data-or-zp-img="1"]';
  try {
    await page.setInputFiles(selector, [imagePath]);
  } catch (e) {
    await page.evaluate(() => document.querySelectorAll("[data-or-zp-img]").forEach(e => e.removeAttribute("data-or-zp-img"))).catch(() => {});
    return {ok:false, reason:"UPLOAD_CALL_FAILED"};
  }
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(500);
    const r = await page.evaluate(zhaopinImageProbe, {mode:"verify", jobNo, bound, beforeIds:before.beforeIds, sessionId}).catch(() => "LOADING");
    await page.evaluate(() => document.querySelectorAll("[data-or-zp-img]").forEach(e => e.removeAttribute("data-or-zp-img"))).catch(() => {});
    if (r && typeof r === "object" && r.status === "SENT") return {ok:true, receiptId:String(r.idServer || "")};
    if (r && typeof r === "object" && r.status === "PLATFORM_REJECTED") return {ok:false, reason:"PLATFORM_REJECTED:" + String(r.tip || "").slice(0, 60)};
    if (r === "VERIFICATION_REQUIRED") return {ok:false, reason:"VERIFICATION_REQUIRED"};
  }
  return {ok:false, reason:"IMAGE_RECEIPT_TIMEOUT"};
}

async function zhaopinDelivery(page,args) {
  const {targetUrl, chatGuard:guard} = args;
  const job = args.batchTarget || args.job;
  const greeting = String(job?.greetingText || args.greetingText || "").trim();
  const params = {targetUrl,job,guard,greeting,started:Date.now()};
  let submitted = false, applied = false, textSent = false, imageSent = false;
  const result = status => ({status,submitted,applied,textSent,imageSent,
    ...(params.receipt?.defaultSent ? {platformDefaultGreetingSent:true,
      platformDefaultGreeting:params.receipt.autoGreetingText} : {})});
  const check = async step => {
    if (args.stopFile && (await import("node:fs")).existsSync(args.stopFile)) return "STOPPED";
    const state = await page.evaluate(zhaopinInspect,{...params,step});
    if (!state?.receipt) return state;
    if (!params.receipt || state.receipt.autoGreetingText) params.receipt = state.receipt;
    if (state.status === "CLOSING") {
      params.closingModal = true;
      return "LOADING";
    }
    return state.status;
  };
  const poll = async (step, fallback, count=18) => {
    for (let i=0;i<count;i++) {
      // Even a lost confirmation response may mean the click took effect.
      const state = await check(step).catch(() => step === "after" ? "CONFIRMED" : "LOADING");
      // The server-rendered button can appear before Vuex has hydrated the user.
      const hydrating = step === "bind" && state === "CHECK_ACCOUNT" && i+1 < count;
      const waitingForButton = step === "open" && state === "LIST" && i < 4;
      if (state !== "LOADING" && !hydrating && !waitingForButton) return state;
      await new Promise(resolve => setTimeout(resolve,250));
    }
    return fallback;
  };
  const binding = await poll("bind","CHECK_TARGET");
  if (!binding?.accountId) return result(binding);
  params.bound = binding;
  if (args.autoSend === false) return result("PREPARED_HANDOFF");
  if (args.strictBatch && !args.autoApply && !guard) return result("CHECK_ACCOUNT");
  if (guard?.greetingOnly && !greeting) return result("CHECK_TEXT");
  let state;
  if (!guard?.greetingOnly) {
    params.started = Date.now();
    // A navigation can destroy the JS context immediately after the click.
    // Only poll for evidence then. Never retry either application button.
    state = await check("apply").catch(() => "SUBMITTED");
    if (state !== "SUBMITTED") return result(state);
    submitted = true;
    state = await poll("after","UNKNOWN");
    if (state === "CONFIRMED") state = await poll("receipt","UNKNOWN");
    if (state !== "APPLIED" && state !== "APPLIED_IM") return result(state);
    applied = true;
    if (params.receipt) {
      const closed = await poll("dismiss","CHECK_DIALOG",12);
      if (greeting && closed !== "CLOSED") return result(closed);
    }
    if (!greeting && !args.sendImagePath) return result("SENT");
  }
  try {
    if (state !== "APPLIED_IM") {
      state = await poll("open","CHECK_DIALOG");
      if (state === "LIST") {
        await page.goto("https://i.zhaopin.com/im",{waitUntil:"domcontentloaded",timeout:10000});
        const match = await poll("list","CHECK_TARGET");
        if (!match?.session) return result(match);
        params.sessionId = match.session;
        await page.goto("https://i.zhaopin.com/im?sessionId="+match.session,{waitUntil:"domcontentloaded",timeout:10000});
      } else if (state !== "OPENING") return result(state);
    }
    state = await poll("im","CHECK_HISTORY",28);
    if (state === "SENT" && greeting) {
      textSent = true;
    } else if (state?.ready) {
      params.sessionId = state.ready;
      if (greeting) {
        await page.fill("textarea.im-sender__input[data-or-first-greeting='"+state.ready+"']",greeting);
        state = await check("send").catch(() => "UNKNOWN_TEXT");
        if (state === "TEXT_SUBMITTED") {
          submitted = true;
          state = await poll("verify","UNKNOWN_TEXT");
        }
        if (state !== "SENT") return result(state);
        textSent = true;
      }
    } else {
      return result(typeof state === "string" ? state : "CHECK_HISTORY");
    }
    if (args.sendImagePath) {
      let imageReason = "";
      const ir = await zhaopinSendImageVerified(page, args.sendImagePath, params.bound.jobNo, params.bound, params.sessionId || "").catch(() => null);
      imageSent = Boolean(ir?.ok);
      if (!imageSent) imageReason = String(ir?.reason || "IMAGE_UNKNOWN");
      return { ...result("SENT"), ...(imageReason ? { imageRejectReason: imageReason } : {}) };
    }
    return result("SENT");
  } catch { return result("UNKNOWN_TEXT"); }
}

const zpProfileId = __ARGS__.profileId || "Profile 1";
const task = typeof __orAcquireReusableSpace === "function"
  ? await __orAcquireReusableSpace("zhaopin-deliver-", zpProfileId)
  : await taskSpace("zhaopin-deliver-" + Date.now(), { profileId: zpProfileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  const url = String(__ARGS__.targetUrl || "");
  let delivery = {status:"CHECK_TARGET",submitted:false,applied:false,textSent:false};
  if (/^https:\/\/www\.zhaopin\.com\/jobdetail\/[a-z0-9_-]+\.html?(?:[?#]|$)/i.test(url)) {
    await page.goto(url,{waitUntil:"domcontentloaded",timeout:22000});
    await page.waitForSelector(".summary-planes__action button",{timeout:7000}).catch(() => {});
    delivery = await nativeDelivery(page,__ARGS__);
    const needsManualHandoff = Boolean(
      delivery.applied ||
      delivery.submitted ||
      ["VERIFICATION_REQUIRED","AUTH_EXPIRED","PREPARED_HANDOFF","UNKNOWN","UNKNOWN_TEXT","CHECK_HISTORY"].includes(delivery.status)
    );
    if (needsManualHandoff && !["SENT","OFFLINE","ALREADY_CONTACTED","STOPPED"].includes(delivery.status)) {
      await task.handOff();
      handedOff = true;
    }
  }
  if (delivery.status === "AUTH_EXPIRED" && !__ARGS__.autoApply) delivery.status = "VERIFICATION_REQUIRED";
  const detail = {
    SENT:delivery.applied ? (delivery.textSent ? "智联投递及自定义首招呼均已核实" :
      delivery.platformDefaultGreetingSent ? "智联简历投递成功，平台已发送默认招呼" : "智联简历投递成功") : "智联自定义首招呼已核实",
    ALREADY_CONTACTED:"智联显示该岗位此前已投递或沟通过",
    CHECK_TARGET:"岗位、公司或会话与目标不符，或页面未加载完整",
    CHECK_ACTION:"无法确定唯一可用的投递或沟通按钮",
    CHECK_DIALOG:"无法确认弹窗内容或安全关闭弹窗",
    CHECK_EDITOR:"未找到唯一可编辑的聊天输入框",
    CHECK_TEXT:"自定义招呼内容、输入框或发送按钮未通过核验",
    CHECK_DRAFT:"聊天输入框已有草稿或标记，已停止操作",
    CHECK_HISTORY:"会话中有其他消息或历史记录无法核实，已停止操作",
    CHECK_RESUME:"当前所选简历与指定简历不符或无法核实",
    CHECK_ACCOUNT:"当前智联账号与指定账号不符或无法核实",
    LOADING:"页面仍在加载，暂时无法核实操作状态",
    UNKNOWN:"已触发智联投递，尚未取得成功回执",
    UNKNOWN_TEXT:"自定义首招呼的发送结果尚未核实",
    LIMIT:"智联提示投递次数不足或操作过于频繁",
    EXPIRED:"本次操作授权已过期",
    AUTH_EXPIRED:"智联登录已失效",
    VERIFICATION_REQUIRED:"智联要求登录或完成安全验证",
    OFFLINE:"该职位已下线或停止招聘",
    STOPPED:"已按要求停止操作",
    PREPARED_HANDOFF:"已打开智联岗位页，等待人工操作",
  }[delivery.status] || "智联操作结果尚未核实";
  const message = delivery.status === "SENT" ? detail :
    (delivery.applied ? "简历已投递。" : "") + detail + "。请人工核对，勿重复投递，勿重复发送。";
  console.log("RESULT_JSON:" + JSON.stringify({...delivery,message,taskSpaceId:handedOff ? task.spaceId : null}));
} finally {
  if (!handedOff) await task.finish({keep:[]}).catch(() => {});
}
