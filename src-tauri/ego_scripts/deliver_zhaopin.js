const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = String(__ARGS__.targetUrl || "");
const autoSend = Boolean(__ARGS__.autoSend !== false);

const task = await taskSpace("zhaopin-deliver-" + Date.now(), { profileId });
let handedOff = false;

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (!targetUrl) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "FAILED", message: "智联岗位链接为空，请先打开原页查看" }));
    process.exit(0);
  }

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForSelector("button.a-button, .job-apply-button, .job-detail-summary__apply", { timeout: 9000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1200, 1800));

  const check = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 900);
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const visibleLoginModal = [...document.querySelectorAll(".zppp-submit, .a-dialog")]
      .some((el) => isVisible(el) && /登录|扫码/.test(el.innerText || ""));
    const isLogin = /passport\.zhaopin\.com|\/login/i.test(url) || visibleLoginModal;
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验|访问过于频繁/.test(body);
    const btnTexts = [...document.querySelectorAll("button.a-button, button.job-detail-summary__apply, .job-apply-button button, a.btn")]
      .filter(isVisible)
      .map((b) => (b.innerText || "").replace(/\s+/g, "").trim())
      .filter(Boolean);
    const alreadyApplied = btnTexts.some((t) => /^(?:已投递|已申请|已沟通|继续沟通)$/.test(t));
    const offline = /职位已下线|职位已关闭|停止招聘/.test(body);
    return { isLogin, isVerify, alreadyApplied, offline, url, btnTexts };
  });

  if (check.isVerify || check.isLogin) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: check.isVerify ? "智联招聘触发安全验证，请在 Ego 完成验证" : "智联招聘需要登录，请在 Ego 登录后重试",
    }));
    process.exit(0);
  }

  if (__ARGS__.strictBatch && (new URL(check.url).origin !== new URL(targetUrl).origin
      || new URL(check.url).pathname !== new URL(targetUrl).pathname)) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "CHECK_TARGET" }));
    process.exit(0);
  }
  if (check.offline) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OFFLINE",
      taskSpaceId: task.spaceId,
      message: "该智联岗位已下线或停止招聘",
    }));
    process.exit(0);
  }

  if (check.alreadyApplied) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "ALREADY_CONTACTED",
      taskSpaceId: task.spaceId,
      message: "智联页面显示该岗位此前已投递",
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
      message: "已在 Ego 打开智联岗位页，请核对简历后点击投递",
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
    const candidates = [...document.querySelectorAll("button.job-detail-summary__apply, button.a-button, button, a, [role='button']")]
      .filter(isVisible);
    const applyBtn = candidates.find((el) => {
      const t = (el.innerText || "").replace(/\s+/g, "").trim();
      return /^(?:立即投递|投递简历|申请职位|一键投递)$/.test(t);
    });
    if (!applyBtn) return false;
    applyBtn.click();
    return true;
  });

  if (!clicked) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: "未自动匹配到智联投递按钮，已交接 Ego 页面请手动点击投递",
    }));
    process.exit(0);
  }

  await page.waitForTimeout(randDelay(1500, 2200));

  // If clicking apply opened a login dialog (not logged in yet), hand off cleanly
  const loginTriggered = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    return [...document.querySelectorAll(".zppp-submit, .a-dialog, [class*='login']")]
      .some((el) => isVisible(el) && /登录\/注册|扫码登录|获取验证码/.test(el.innerText || ""));
  }).catch(() => false);

  if (loginTriggered) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: "智联招聘需要登录后才能投递，请在 Ego 完成登录并点击立即投递",
    }));
    process.exit(0);
  }

  // If a resume selection / confirm modal popped up, click confirm
  await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const btns = [...document.querySelectorAll(".zp-dialog button, .a-modal button, .a-dialog button, [class*='modal'] button, [class*='dialog'] button")].filter(isVisible);
    const confirm = btns.find((b) => /^(?:确认投递|确定投递|立即投递|确定|确认)$/.test((b.innerText || "").replace(/\s+/g, "").trim()));
    if (confirm) confirm.click();
  }).catch(() => {});

  await page.waitForTimeout(randDelay(1200, 1800));

  const after = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const body = (document.body?.innerText || "").slice(0, 1200);
    const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验/.test(body);
    const greetingModalOpen = [...document.querySelectorAll(".deliver-greeting-modal__btn, button.a-button")]
      .some((el) => isVisible(el) && /^(?:已投递|已申请)$/.test((el.innerText || "").replace(/\s+/g, "").trim()));
    const ok = greetingModalOpen || /投递成功|已投递|已申请|简历已发送/.test(body);
    return { isVerify, ok };
  });

  if (after.isVerify) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: "智联投递时触发安全验证，请在 Ego 完成后重试",
    }));
    process.exit(0);
  }

  console.log("RESULT_JSON:" + JSON.stringify({
    status: after.ok ? "SENT" : "UNKNOWN",
    applied: after.ok,
    textSent: false,
    imageSent: false,
    taskSpaceId: task.spaceId,
    message: after.ok ? "智联简历投递成功" : "已触发智联投递动作",
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
