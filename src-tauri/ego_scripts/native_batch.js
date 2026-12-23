// Only the strict batch path uses this routine. Never confirm a second dialog.
async function nativeBatch(page, targetUrl, guard) {
  const inspect = ({ targetUrl, guard, submit }) => {
    const target = new URL(targetUrl);
    const visible = e => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
    const all = selector => [...document.querySelectorAll(selector)].filter(visible);
    const body = document.body.innerText;
    if (location.origin !== target.origin || location.pathname !== target.pathname) return "CHECK_TARGET";
    if (/安全验证|验证码|扫码登录|拖动滑块|人机验证|操作频繁|账号异常/.test(body)) return "VERIFICATION_REQUIRED";
    if (/限额|次数不足|达到上限|今日已达|开通会员后|支付后/.test(body)) return "LIMIT";
    if (all("[role=dialog],dialog,.el-dialog,.ant-modal,.zp-dialog,.a-modal,.a-dialog,.dialog-wrap,.apply-component-resume-dialog").length) return "CHECK_DIALOG";
    if (guard) {
      if (!(Date.now() < guard.until * 1000)) return "EXPIRED";
      const users = all("header [data-user-id],.user-info[data-user-id],.user-avatar[data-user-id]");
      const selected = all("[data-resume-id].selected,[data-resume-id][aria-selected=true],[data-resume-id][aria-checked=true],[data-resume-id]:checked,[data-resume-id]:has(input[type=radio]:checked)");
      const resumes = selected.length ? selected : all("[data-resume-id][data-default=true]:not([aria-selected=false]):not([aria-checked=false]):not(:has(input[type=radio])):not(input)");
      if (users.length !== 1 || users[0].dataset.userId !== guard.accountId) return "CHECK_ACCOUNT";
      if (resumes.length !== 1 || resumes[0].dataset.resumeId !== guard.resumeId) return "CHECK_RESUME";
    }
    const buttons = all("button,a,[role=button],.apply-btn-new");
    const sent = buttons.some(b => /^(已投递|已申请)$/.test(b.innerText.trim()));
    if (!submit) return sent ? "SENT" : "UNKNOWN";
    if (sent) return "ALREADY_CONTACTED";
    const apply = buttons.filter(b => /^(立即投递|立即申请|申请职位|投递简历|一键投递|投简历)$/.test(b.innerText.trim()));
    if (!apply.length && buttons.some(b=>/^(聊一聊|先聊聊|立即沟通|在线沟通)$/.test(b.innerText.trim()))) return "CHAT_ONLY";
    if (apply.length !== 1 || apply[0].disabled || apply[0].getAttribute?.("aria-disabled")==="true") return "CHECK_ACTION";
    apply[0].click();
    return "SUBMITTED";
  };
  const first = await page.evaluate(inspect, {targetUrl,guard,submit:true});
  if (first !== "SUBMITTED") return first;
  await page.waitForTimeout(2500);
  return page.evaluate(inspect, {targetUrl,guard,submit:false});
}

// Only operate within the original job page. Never guess a recipient in another tab.
async function nativeDelivery(page, args) {
  const {targetUrl, chatGuard:guard, batchTarget:job} = args;
  const greeting = job?.greetingText || "";
  let applied = false, textSent = false;
  const result = status => ({status, applied, textSent, imageSent:false});
  if (greeting && !guard) return result("CHECK_ACCOUNT");
  if (!guard?.greetingOnly) {
    const status = await nativeBatch(page,targetUrl,guard);
    if (status !== "SENT") return result(status);
    applied = true;
    if (!greeting) return result("SENT");
  }
  if (!greeting) return result("CHECK_TEXT");
  const inspect = ({stage,guard,job,targetUrl}) => {
    const url = new URL(targetUrl);
    const visible = e=>e.offsetHeight>0 && getComputedStyle(e).visibility!=="hidden";
    const all = (root,s)=>[...root.querySelectorAll(s)].filter(visible);
    const body = document.body.innerText;
    if (location.origin!==url.origin || location.pathname!==url.pathname) return "CHECK_TARGET";
    if (/安全验证|验证码|扫码登录|滑动验证|人机验证|操作频繁|账号异常/.test(body)) return "VERIFICATION_REQUIRED";
    if (/限额|次数不足|达到上限|今日已达|开通会员后|支付后/.test(body)) return "LIMIT";
    if (all(document,"[role=dialog],dialog,.el-dialog,.ant-modal,.zp-dialog,.a-modal,.a-dialog,.dialog-wrap").length) return "CHECK_DIALOG";
    if (!(Date.now()<guard.until*1000)) return "EXPIRED";
    const users=all(document,"header [data-user-id],.user-info[data-user-id],.user-avatar[data-user-id]");
    if (users.length!==1 || users[0].dataset.userId!==guard.accountId) return "CHECK_ACCOUNT";
    const panels=all(document,".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
    if (!panels.length && stage==="open") {
      const buttons=all(document,"a,button,[role=button],.btn-chat");
      if (buttons.some(e=>/^(已沟通|继续沟通|已聊过)$/.test(e.innerText.trim()))) return "CHECK_HISTORY";
      const chat=buttons.filter(e=>/^(聊一聊|先聊聊|立即沟通|在线沟通|立即聊天|和TA聊聊)$/.test(e.innerText.trim()));
      if (chat.length!==1 || chat[0].disabled || chat[0].target==="_blank") return "NO_VERIFIED_CHAT";
      chat[0].click();
      return "OPENING";
    }
    if (panels.length!==1) return "NO_VERIFIED_CHAT";
    const panel=panels[0];
    const id=url.pathname.split("/").pop().split(".")[0];
    const attr=(key,sel)=>panel.dataset[key] || panel.querySelector(sel)?.innerText.trim();
    if (!id || panel.dataset.jobId!==id ||
        attr("companyName",".im-chat-header__company,.company-name")!==job.company_name ||
        attr("jobTitle",".im-chat-header__job,.job-title")!==job.job_title) return "CHECK_TARGET";
    const lists=all(panel,".im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]");
    if (lists.length!==1 || panel.querySelector(".loading,.sending,.failed,.send-fail,[aria-busy=true]")) return "CHECK_HISTORY";
    const items=[...lists[0].children];
    const mine=e=>e.matches(".item-myself,.message-self,[data-sender=self]") || e.querySelector(".im-message__bubble--me");
    if (items.some(e=>!mine(e))) return "CHECK_INCOMING";
    if (items.some(e=>e.dataset?.autoGreeting==="true" || e.dataset?.messageType==="auto_greeting" ||
        e.querySelector(".auto-greeting,[data-auto-greeting=true]"))) return "AUTO_GREETING";
    if (stage==="verify") {
      if (items.length!==1) return "UNKNOWN_TEXT";
      const text=(items[0].querySelector(".im-message__bubble-inner,.message-text")||items[0]).innerText.trim();
      return text===job.greetingText ? "SENT" : "UNKNOWN_TEXT";
    }
    if (items.length) return "AUTO_GREETING_OR_HISTORY";
    const editors=all(panel,"textarea,[contenteditable=true]");
    if (editors.length!==1) return "CHECK_EDITOR";
    const editor=editors[0];
    const text=editor.value??editor.innerText;
    if (stage==="send") {
      const btn=all(panel,"button,[role=button],.btn-send").filter(e=>e.innerText.trim()==="发送");
      if (text!==job.greetingText || btn.length!==1 || btn[0].disabled || btn[0].getAttribute("aria-disabled")==="true") return "CHECK_TEXT";
      btn[0].click();
      return "SUBMITTED";
    }
    if (text.trim() || document.querySelector("[data-or-first-greeting]")) return "CHECK_DRAFT";
    editor.setAttribute("data-or-first-greeting","1");
    return "READY";
  };
  const check=stage=>page.evaluate(inspect,{stage,guard,job,targetUrl});
  try {
    let state=await check("open");
    if (state==="OPENING") {
      await page.waitForTimeout(1800);
      state=await check("inspect");
    }
    if (state!=="READY") return result(state);
    await page.fill("[data-or-first-greeting='1']",greeting);
    await page.waitForTimeout(350);
    state=await check("send");
    if (state!=="SUBMITTED") return result(state);
    await page.waitForTimeout(2400);
    state=await check("verify");
    textSent=state==="SENT";
    return result(state);
  } catch { return result("UNKNOWN_TEXT"); }
}
