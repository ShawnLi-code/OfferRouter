// Only the strict batch path uses this routine. Never confirm a second dialog.
async function nativeBatch(page, targetUrl, guard, attempt) {
  const inspect = ({ targetUrl, guard, submit, targetJob, bind }) => {
    const target = new URL(targetUrl);
    const job51 = target.hostname === "jobs.51job.com";
    const visible = e => {
      const style = getComputedStyle(e);
      return e.offsetHeight > 0 && style.visibility !== "hidden" && style.opacity !== "0";
    };
    const all = selector => [...document.querySelectorAll(selector)].filter(visible);
    const body = document.body?.innerText || "";
    const captcha = ".geetest_panel,.nc-container,.captcha-dialog";
    const dialogs = all("[role=dialog],dialog,.el-dialog,.ant-modal,.zp-dialog,.a-modal,.a-dialog,.dialog-wrap,.apply-component-resume-dialog" +
      (job51 ? ",.apply-component-resume-dialog-footer,.attachment_resume_dialog,.el-dialog__wrapper,[class*='login-dialog'],[class*='login-popup']," + captcha : ""));
    if (job51) {
      if (/滑动验证|安全验证|拖动滑块|滑块验证|滑块完成|人机验证|访问验证|点击完成验证|请输入验证码|账号异常/.test(body) ||
          /^(阿里云.*安全验证|waf(?: challenge|拦截))/i.test(document.title) ||
          dialogs.some(el => el.matches?.(captcha))) return "VERIFICATION_REQUIRED";
      if (/^(login|passport)\.51job\.com$/.test(location.hostname) || /^\/login\b/.test(location.pathname) ||
          /扫码登录|密码登录|短信登录|验证码登录|请先登录/.test(body) ||
          dialogs.some(el => /登录|扫码/.test(el.innerText))) return "AUTH_EXPIRED";
      if (/已达上限|今日投递已达|操作频繁/.test(body)) return "LIMIT";
    }
    if (location.origin !== target.origin || location.pathname !== target.pathname) return "CHECK_TARGET";
    if (/安全验证|验证码|扫码登录|拖动滑块|人机验证|操作频繁|账号异常/.test(body)) return "VERIFICATION_REQUIRED";
    if (/限额|次数不足|达到上限|今日已达|开通会员后|支付后/.test(body)) return "LIMIT";
    if ((submit || bind) && dialogs.length) return "CHECK_DIALOG";
    if (targetJob && (!targetJob.company_name || !targetJob.job_title ||
        !body.includes(targetJob.company_name) || !body.includes(targetJob.job_title))) return "CHECK_TARGET";
    if (guard) {
      if (!(Date.now() < guard.until * 1000)) return "EXPIRED";
      const users = all("header [data-user-id],.user-info[data-user-id],.user-avatar[data-user-id]");
      const selected = all("[data-resume-id].selected,[data-resume-id][aria-selected=true],[data-resume-id][aria-checked=true],[data-resume-id]:checked,[data-resume-id]:has(input[type=radio]:checked)");
      const resumes = selected.length ? selected : all("[data-resume-id][data-default=true]:not([aria-selected=false]):not([aria-checked=false]):not(:has(input[type=radio])):not(input)");
      const accountId = users.length === 1 && users[0].dataset.userId;
      const resumeId = resumes.length === 1 && resumes[0].dataset.resumeId;
      if (!accountId || (!bind && accountId !== guard.accountId)) return "CHECK_ACCOUNT";
      if (!resumeId || (!bind && resumeId !== guard.resumeId)) return "CHECK_RESUME";
      if (bind) return {accountId,resumeId};
    }
    const buttons = all("button,a,[role=button],.apply-btn-new");
    const label = b => b.innerText?.trim() || "";
    const jobId = target.pathname.split("/").pop().split(".")[0];
    const belongs = (b, duplicate) => {
      const owner = b.closest?.("[data-job-id],[data-jobid]") || b;
      const id = owner.dataset?.jobId || owner.dataset?.jobid;
      if ((id && id !== jobId) || b.closest?.(".job-list,.job-card,.recommend-list,.similar-jobs")) return false;
      const href = b.getAttribute?.("formaction") || b.closest?.("a[href]")?.getAttribute("href") || b.getAttribute?.("href");
      if (href && !/^(#|javascript:void\(0\);?)$/i.test(href)) {
        try {
          const link = new URL(href, target);
          if (link.origin !== target.origin || link.pathname !== target.pathname || link.search !== target.search) return false;
        } catch { return false; }
      }
      // Equal text alone does not distinguish a sticky action from another job.
      return !duplicate || (jobId && id === jobId) ||
        (job51 && (b.classList?.contains("apply-btn-new") || b.closest?.(".jobapply-wrapper")));
    };
    const receipts = job51 ? [...buttons, ...all(".jobapply-wrapper, .but_sq div")] : buttons;
    const success = job51
      ? all(".success-popup-2").some(el => /(?:投递|申请)成功(?!率)/.test(label(el))) ||
        /(?:^|[\s，,！!：:])(?:您的)?(?:简历|职位)?已?(?:投递|申请)成功(?:$|[\s，,。！!])/.test(body)
      : dialogs.some(el => /^(?:简历|职位)?(?:投递|申请)成功(?:$|[\s，,。！!])/.test(label(el)));
    // A chat label alone does not establish an application on the other sites.
    const sent = success || receipts.some(b => (/^(已投递|已申请)$/.test(label(b)) && (!job51 || belongs(b, false))) ||
      (target.hostname === "www.zhaopin.com" && /^(继续沟通|已沟通)$/.test(label(b))));
    if (!submit) return sent ? "SENT" : "UNKNOWN";
    if (sent) return "ALREADY_CONTACTED";
    const apply = buttons.filter(b => /^(立即投递|立即申请|申请职位|投递简历|一键投递|投简历)$/.test(label(b)));
    if (!apply.length && buttons.some(b=>/^(聊一聊|先聊聊|立即沟通|在线沟通)$/.test(label(b)))) return "CHAT_ONLY";
    const duplicate = apply.length > 1;
    if (!apply.length || (duplicate && !targetJob) || apply.some(b =>
      b.disabled || b.getAttribute?.("aria-disabled") === "true" || b.classList?.contains("disabled") ||
      b.matches?.(":disabled") || label(b) !== label(apply[0]) ||
      ((duplicate || job51) && !belongs(b, duplicate)))) return "CHECK_ACTION";
    apply[0].click();
    return "SUBMITTED";
  };
  if (attempt?.stopFile && (await import("node:fs")).existsSync(attempt.stopFile)) return "STOPPED";
  // Desktop has a selected profile but no CLI account/resume IDs. Bind once,
  // then recheck the same IDs at the click and receipt, just like a CLI batch.
  if (attempt?.bindDesktop) {
    const ids = await page.evaluate(inspect, {targetUrl,guard,bind:true,targetJob:attempt.job});
    if (!ids?.accountId) return ids;
    Object.assign(guard, ids);
  }
  const params = {targetUrl,guard,targetJob:attempt?.job};
  try {
    const first = await page.evaluate(inspect, {...params,submit:true});
    if (first !== "SUBMITTED") return first;
  } catch {
    // An interrupted evaluation may already have clicked. Never try again.
  }
  if (attempt) attempt.submitted = true;
  for (let i = 0; i < 20; i++) {
    try {
      await page.waitForTimeout(500);
      const state = await page.evaluate(inspect, {...params,submit:false});
      if (state !== "UNKNOWN") return state;
    } catch {
      // A navigation may briefly destroy the page context. Retry reads only.
    }
  }
  return "UNKNOWN";
}

// Only operate within the original job page. Never guess a recipient in another tab.
async function nativeDelivery(page, args) {
  // Included only by deliver_zhaopin.js. Its verified chat lives on a different origin.
  if (typeof zhaopinDelivery === "function") return zhaopinDelivery(page, args);
  const {targetUrl, batchTarget:job} = args;
  const greeting = job?.greetingText || "";
  const bindDesktop = args.bindDesktop === true && args.strictBatch && !args.autoApply && !args.chatGuard && !!greeting;
  const guard = bindDesktop ? {until:Date.now()/1000+80} : args.chatGuard;
  let applied = false, textSent = false;
  const attempt = {submitted:false,job,stopFile:args.stopFile,bindDesktop};
  const result = status => ({status, applied, textSent, imageSent:false, submitted:attempt.submitted});
  if (greeting && !guard) return result("CHECK_ACCOUNT");
  if (!guard?.greetingOnly) {
    const status = await nativeBatch(page,targetUrl,guard,attempt);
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
