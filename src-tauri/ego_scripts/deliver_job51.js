const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = String(__ARGS__.targetUrl || "");
const autoSend = __ARGS__.autoSend !== false;

// Recheck the page and the receipt in the same evaluation as each permitted click.
function job51Inspect({ targetUrl, step }) {
  const target = new URL(targetUrl);
  const body = document.body?.innerText || "";
  const visible = el => {
    const style = getComputedStyle(el);
    return el.offsetHeight > 0 && style.visibility !== "hidden" && style.opacity !== "0";
  };
  const all = selector => [...document.querySelectorAll(selector)].filter(visible);
  const text = el => (el.innerText || "").trim();
  const enabled = el => !el.disabled && el.getAttribute("aria-disabled") !== "true" &&
    !el.classList.contains("disabled") && !el.matches?.(":disabled");
  if (/滑动验证|安全验证|拖动滑块|滑块验证|滑块完成|人机验证|访问验证|点击完成验证|请输入验证码|账号异常/.test(body) ||
      /^(阿里云.*安全验证|waf(?: challenge|拦截))/i.test(document.title) ||
      all(".geetest_panel,.nc-container,.captcha-dialog").length) return "VERIFICATION_REQUIRED";
  if (/^(login|passport)\.51job\.com$/.test(location.hostname) || /^\/login\b/.test(location.pathname) ||
      /扫码登录|密码登录|短信登录|验证码登录|请先登录/.test(body) ||
      all("[role=dialog],.el-dialog__wrapper,.el-dialog,[class*='login-dialog'],[class*='login-popup']")
        .some(el => /登录|扫码/.test(text(el)))) return "AUTH_EXPIRED";
  if (location.origin !== target.origin || location.pathname !== target.pathname) return "CHECK_TARGET";
  if (/验证码/.test(body)) return "VERIFICATION_REQUIRED";
  if (/限额|次数不足|达到上限|已达上限|今日已达|今日投递已达|操作频繁|开通会员后|支付后/.test(body)) return "LIMIT";

  const initial = step === "check" || step === "apply";
  if (initial && /职位已过期|职位已下线|暂停招聘|找不到该职位/.test(body.slice(0, 900))) return "OFFLINE";
  const jobId = target.pathname.split("/").pop().split(".")[0];
  const sameJob = el => {
    const owner = el.closest("[data-job-id],[data-jobid]") || el;
    const id = owner.dataset.jobId || owner.dataset.jobid;
    if ((id && id !== jobId) || el.closest(".job-list,.job-card,.recommend-list,.similar-jobs")) return false;
    const href = el.getAttribute("formaction") || el.closest("a[href]")?.getAttribute("href") || el.getAttribute("href");
    if (!href || /^(#|javascript:void\(0\);?)$/i.test(href)) return true;
    try {
      const link = new URL(href, target);
      return link.origin === target.origin && link.pathname === target.pathname && link.search === target.search;
    } catch { return false; }
  };
  const controls = all(".apply-btn-new, .jobapply-wrapper button, .jobapply-wrapper a, .jobapply-wrapper [role=button], .but_sq div, .but_sq a, .but_sq button, .op button, .op a");
  const sent = [...controls, ...all(".jobapply-wrapper, button, [role=button]")]
    .some(el => /^(已投递|已申请)$/.test(text(el)) && sameJob(el));
  const success = all(".success-popup-2").some(el => /(?:投递|申请)成功(?!率)/.test(text(el))) ||
    /(?:^|[\s，,！!：:])(?:您的)?(?:简历|职位)?已?(?:投递|申请)成功(?:$|[\s，,。！!])/.test(body);
  if (sent || success) return initial ? "ALREADY_CONTACTED" : "SENT";
  if (step === "check") return "READY";
  if (all(".apply-component-hint-dialog, .apply_block_dialog, .wsjob").length) return "PREPARED_HANDOFF";
  if (step === "apply") {
    if (all("[role=dialog],dialog,.el-dialog,.apply-component-resume-dialog,.apply-component-resume-dialog-footer,.attachment_resume_dialog").length) return "CHECK_DIALOG";
    const button = controls.find(el => /^(立即投递|立即申请|申请职位|投递简历)$/.test(text(el)) &&
      enabled(el) && sameJob(el));
    if (!button) return "PREPARED_HANDOFF";
    button.click();
    return "SUBMITTED";
  }
  if (step === "confirm") {
    const confirmations = all(".apply-component-resume-dialog-footer a.btn, a[sensor_elementid='sensor_my_applyButton'], .attachment_resume_dialog .dialog-footer button")
      .filter(el => !controls.includes(el) && enabled(el) && sameJob(el) &&
        /^(确认投递|确定投递|确认申请|立即投递|投递简历|发送简历|确认发送|确定发送|发送|确定|确认)$/.test(text(el)));
    if (confirmations.length === 1) {
      confirmations[0].click();
      return "CONFIRMED";
    }
    if (confirmations.length > 1) return "CHECK_DIALOG";
  }
  return "UNKNOWN";
}

async function job51Delivery(page) {
  const inspect = step => page.evaluate(job51Inspect, { targetUrl, step });
  const before = await inspect("check");
  if (before !== "READY") return { status: before, submitted: false };
  if (!autoSend) return { status: "PREPARED_HANDOFF", submitted: false };
  if (__ARGS__.strictBatch) return await nativeDelivery(page, __ARGS__);

  let canConfirm = true;
  try {
    const first = await inspect("apply");
    if (first !== "SUBMITTED") return { status: first, submitted: false };
  } catch {
    // Navigation can lose the click response. Only read the page from here on.
    canConfirm = false;
  }
  // 18 × 750 ms. Only look for a single known confirmation in the first six seconds.
  for (let i = 0; i <= 18; i++) {
    try {
      if (i) await page.waitForTimeout(750);
      const status = await inspect(canConfirm && i <= 8 ? "confirm" : "receipt");
      if (status === "CONFIRMED") canConfirm = false;
      else if (status !== "UNKNOWN") return { status, submitted: true, applied: status === "SENT" };
    } catch {
      canConfirm = false;
    }
  }
  return { status: "UNKNOWN", submitted: true };
}

const task = await taskSpace("job51-deliver-" + Date.now(), { profileId });
let handedOff = false;
try {
  if (!/^https:\/\/jobs\.51job\.com\/[a-z0-9-]+\/\d+\.s?html?(?:[?#]|$)/i.test(targetUrl)) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "CHECK_TARGET", submitted: false, applied: false, message: "51job 岗位链接无效，请核对原页",
    }));
    return;
  }
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForSelector(".apply-btn-new, .but_sq, .jobapply-wrapper", { timeout: 9000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1200, 1800));

  const delivery = await job51Delivery(page);
  const { status } = delivery;
  if (!["SENT", "ALREADY_CONTACTED", "OFFLINE", "STOPPED"].includes(status)) {
    handedOff = true;
    await task.handOff();
  }
  const message = {
    SENT: delivery.textSent ? (delivery.applied ? "51job 投递和首招呼均已确认" : "51job 首招呼已确认") : "51job 简历投递成功",
    UNKNOWN: "已触发 51job 投递，但尚未确认成功回执，请到『我的申请』核实，勿重复投递",
    ALREADY_CONTACTED: "51job 页面显示该岗位此前已投递",
    OFFLINE: "该 51job 岗位已下线或过期",
    AUTH_EXPIRED: "51job 需要登录，请在 Ego 核实登录状态",
    VERIFICATION_REQUIRED: "51job 触发安全验证，请在 Ego 完成验证",
    LIMIT: "51job 已限制投递，请核实平台提示",
    PREPARED_HANDOFF: !autoSend ? "已在 Ego 打开 51job 岗位页，请核对简历后点击投递" : "请在 Ego 核对 51job 岗位页面和投递状态",
    CHECK_ACTION: "51job 投递入口不明确，请在 Ego 核对",
    CHECK_DIALOG: "51job 弹窗需人工核对",
    CHECK_TARGET: "51job 岗位页面与目标不符，请核实",
    CHECK_ACCOUNT: "请核实 51job 登录账号",
    CHECK_RESUME: "请核实 51job 所选简历",
    UNKNOWN_TEXT: "请核实 51job 首招呼回执，勿重复发送",
  }[status] || status;
  console.log("RESULT_JSON:" + JSON.stringify({
    applied: false, textSent: false, imageSent: false, ...delivery, message,
    taskSpaceId: handedOff ? task.spaceId : null, url: handedOff ? targetUrl : undefined,
  }));
} finally {
  if (!handedOff) await task.finish({ keep: [] }).catch(() => {});
}
