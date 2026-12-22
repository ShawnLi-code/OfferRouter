const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = String(__ARGS__.targetUrl || "");
const autoSend = Boolean(__ARGS__.autoSend !== false);

const task = await taskSpace("job51-deliver-" + Date.now(), { profileId });
let handedOff = false;

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (!targetUrl) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "FAILED", message: "51job 岗位链接为空，请先打开原页查看" }));
    process.exit(0);
  }

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForSelector(".apply-btn-new, .but_sq, .jobapply-wrapper", { timeout: 9000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1200, 1800));

  const check = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 900);
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const isLogin = /login\.51job\.com|passport/i.test(url) || (/密码登录|短信登录|扫码登录/.test(body) && !document.querySelector(".apply-btn-new, .but_sq"));
    const isVerify = /滑动验证|安全验证|拖动滑块|阿里云|访问验证|点击完成验证/.test(body);
    const applyEl = [...document.querySelectorAll(".apply-btn-new, .but_sq div, .op button, .op a")]
      .filter(isVisible)
      .find((el) => /投递|申请/.test((el.innerText || "").trim()));
    const applyText = (applyEl?.innerText || "").replace(/\s+/g, "").trim();
    const alreadyApplied = /^(?:已投递|已申请|已沟通)$/.test(applyText);
    const offline = /职位已过期|职位已下线|暂停招聘|找不到该职位/.test(body);
    return { isLogin, isVerify, alreadyApplied, offline, url, applyText };
  });

  if (check.isVerify || check.isLogin) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: check.isVerify ? "前程无忧触发安全验证，请在 Ego 完成验证" : "前程无忧需要登录，请在 Ego 登录后重试",
    }));
    process.exit(0);
  }

  if (check.offline) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OFFLINE",
      taskSpaceId: task.spaceId,
      message: "该 51job 岗位已下线或过期",
    }));
    process.exit(0);
  }

  if (check.alreadyApplied) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "ALREADY_CONTACTED",
      taskSpaceId: task.spaceId,
      message: "51job 页面显示该岗位此前已投递",
    }));
    process.exit(0);
  }

  if (!autoSend) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: "已在 Ego 打开 51job 岗位页，请核对简历后点击投递",
    }));
    process.exit(0);
  }

  if (__ARGS__.strictBatch) {
    const delivery = await nativeDelivery(page, __ARGS__);
    const { status } = delivery;
    if (status !== "SENT") {
      handedOff = true;
      await task.handOff();
    }
    console.log("RESULT_JSON:" + JSON.stringify({...delivery, taskSpaceId: task.spaceId}));
    return;
  }
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const applyEl = [...document.querySelectorAll(".apply-btn-new, .jobapply-wrapper .apply-btn-new, .but_sq a, .but_sq button")]
      .filter(isVisible)
      .find((el) => /^(?:立即投递|立即申请|申请职位|投递简历)$/.test((el.innerText || "").replace(/\s+/g, "").trim()));
    if (!applyEl) return false;
    applyEl.click();
    return true;
  });

  if (!clicked) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: "未自动匹配到 51job 投递按钮，已交接 Ego 页面请手动投递",
    }));
    process.exit(0);
  }

  await page.waitForTimeout(randDelay(1500, 2200));

  // Handle resume selection dialog or attachment confirm dialog if popped up
  await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const resumeBtn = [...document.querySelectorAll(".apply-component-resume-dialog-footer a.btn, a[sensor_elementid='sensor_my_applyButton']")].find(isVisible);
    if (resumeBtn) { resumeBtn.click(); return; }
    const attachBtn = [...document.querySelectorAll(".attachment_resume_dialog .dialog-footer button")].find((b) => isVisible(b) && /发送|确定/.test(b.innerText || ""));
    if (attachBtn) attachBtn.click();
  }).catch(() => {});

  await page.waitForTimeout(randDelay(1400, 2000));

  const after = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 1200);
    const isLogin = /login\.51job\.com|passport/i.test(url) || [...document.querySelectorAll(".el-dialog__wrapper, [class*='login']")].some((el) => isVisible(el) && /扫码登录|密码登录|短信登录/.test(el.innerText || ""));
    const isVerify = /滑动验证|安全验证|拖动滑块|阿里云|访问验证/.test(body);
    const successOpen = [...document.querySelectorAll(".success-popup-2, .apply-btn-new")]
      .some((el) => isVisible(el) && (/投递成功|申请成功|已投递|已申请/.test(el.innerText || "") || el.classList.contains("success-popup-2")));
    const hintOpen = [...document.querySelectorAll(".apply-component-hint-dialog, .apply_block_dialog, .wsjob")].some(isVisible);
    return { isLogin, isVerify, successOpen, hintOpen };
  });

  if (after.isVerify || after.isLogin) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: after.isVerify ? "51job 投递时触发安全验证，请在 Ego 完成后重试" : "51job 需要登录后才能投递，请在 Ego 登录后重试",
    }));
    process.exit(0);
  }

  if (after.hintOpen && !after.successOpen) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: "51job 弹出补充提示或外链跳转，已交接 Ego 页面处理",
    }));
    process.exit(0);
  }

  console.log("RESULT_JSON:" + JSON.stringify({
    status: after.successOpen ? "SENT" : "UNKNOWN",
    applied: after.successOpen,
    textSent: false,
    imageSent: false,
    taskSpaceId: task.spaceId,
    message: after.successOpen ? "51job 简历投递成功" : "已触发 51job 投递动作",
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
