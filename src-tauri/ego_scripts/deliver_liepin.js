const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = String(__ARGS__.targetUrl || "");
const autoSend = Boolean(__ARGS__.autoSend !== false);

const task = await taskSpace("liepin-deliver-" + Date.now(), { profileId });
let handedOff = false;

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (!targetUrl) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "FAILED", message: "猎聘岗位链接为空，请先打开原页查看" }));
    return;
  }

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForSelector("a.btn-main, a.btn-chat, [class*='apply']", { timeout: 9000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1200, 1800));

  const check = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 900);
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const modalLogin = [...document.querySelectorAll(".ant-modal, [class*='login-dialog']")].some((el) => isVisible(el) && /扫码登录|短信登录|密码登录/.test(el.innerText || ""));
    const isLogin = /passport\.liepin\.com|\/login/i.test(url) || modalLogin;
    const isVerify = /滑动验证|安全验证|拖动滑块|人机验证/.test(body);
    const btnTexts = [...document.querySelectorAll("a.btn-main, a.btn-chat, button")]
      .filter(isVisible)
      .map((b) => (b.innerText || "").replace(/\s+/g, "").trim())
      .filter(Boolean);
    const alreadyApplied = btnTexts.some((t) => /^(?:已投递|已申请|继续沟通|已沟通)$/.test(t));
    const offline = /职位已下线|职位已暂停|暂停招聘|不存在/.test(body);
    return { isLogin, isVerify, alreadyApplied, offline, url, btnTexts };
  });

  if (check.isVerify || check.isLogin) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: __ARGS__.autoApply && check.isLogin && !check.isVerify ? "AUTH_EXPIRED" : "VERIFICATION_REQUIRED", submitted: false,
      taskSpaceId: task.spaceId,
      url: check.url,
      message: check.isVerify ? "猎聘触发安全验证，请在 Ego 完成验证" : "猎聘需要登录，请在 Ego 登录后重试",
    }));
    return;
  }

  if (__ARGS__.strictBatch && (new URL(check.url).origin !== new URL(targetUrl).origin
      || new URL(check.url).pathname !== new URL(targetUrl).pathname)) {
    if (__ARGS__.autoApply) {
      await task.handOff();
      handedOff = true;
    }
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "CHECK_TARGET", submitted: false, taskSpaceId: handedOff ? task.spaceId : null
    }));
    return;
  }
  if (check.offline) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OFFLINE", submitted: false,
      taskSpaceId: null,
      message: "该猎聘岗位已下线或暂停招聘",
    }));
    return;
  }

  if (check.alreadyApplied) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "ALREADY_CONTACTED", submitted: false,
      taskSpaceId: null,
      message: "猎聘页面显示该岗位此前已沟通过或已投递",
    }));
    return;
  }

  if (!autoSend) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF", submitted: false,
      taskSpaceId: task.spaceId,
      url: check.url,
      message: "已在 Ego 打开猎聘岗位页，请核对后点击聊一聊/投简历",
    }));
    return;
  }

  if (__ARGS__.strictBatch) {
    const delivery = await nativeDelivery(page, __ARGS__);
    const { status } = delivery;
    if (status !== "SENT") {
      await task.handOff();
      handedOff = true;
    }
    console.log("RESULT_JSON:" + JSON.stringify({...delivery, taskSpaceId: handedOff ? task.spaceId : null}));
    return;
  }
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const candidates = [...document.querySelectorAll("a.btn-main, a.btn-chat, button, a")].filter(isVisible);
    const applyBtn = candidates.find((el) => /^(?:立即投递|投简历|一键投递)$/.test((el.innerText || "").replace(/\s+/g, "").trim()));
    if (!applyBtn) return false;
    applyBtn.click();
    return true;
  });

  if (!clicked) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "PREPARED_HANDOFF",
      taskSpaceId: task.spaceId,
      url: check.url,
      message: "未自动匹配到猎聘投递/沟通按钮，已交接 Ego 页面处理",
    }));
    return;
  }

  await page.waitForTimeout(randDelay(1400, 2200));

  const loginTriggered = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    return [...document.querySelectorAll(".login-submit-btn, .ant-modal, [class*='login']")]
      .some((el) => isVisible(el) && /扫码登录|短信登录|密码登录|登录/.test(el.innerText || ""));
  }).catch(() => false);

  if (loginTriggered) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: "猎聘需要登录后才能投递或沟通，请在 Ego 登录后重试",
    }));
    return;
  }

  await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const btns = [...document.querySelectorAll(".ant-modal button, [class*='modal'] button")].filter(isVisible);
    const confirm = btns.find((b) => /^(?:确认投递|立即投递|发送简历|确定|确认)$/.test((b.innerText || "").replace(/\s+/g, "").trim()));
    if (confirm) confirm.click();
  }).catch(() => {});

  await page.waitForTimeout(randDelay(1200, 1800));

  const after = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 1200);
    const isVerify = /滑动验证|安全验证|拖动滑块|人机验证/.test(body);
    const ok = /投递成功|已投递|申请成功|已申请/.test(body);
    return { isVerify, ok };
  });

  if (after.isVerify) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: "猎聘投递时触发安全验证，请在 Ego 完成后重试",
    }));
    return;
  }

  console.log("RESULT_JSON:" + JSON.stringify({
    status: after.ok ? "SENT" : "UNKNOWN",
    applied: after.ok,
    textSent: false,
    imageSent: false,
    taskSpaceId: task.spaceId,
    message: after.ok ? "猎聘投递成功" : "猎聘投递结果未确认",
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
