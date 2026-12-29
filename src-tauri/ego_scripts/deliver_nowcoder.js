const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = String(__ARGS__.targetUrl || "");
const autoSend = Boolean(__ARGS__.autoSend !== false);

const task = await taskSpace("nowcoder-deliver-" + Date.now(), { profileId });
let handedOff = false;

try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  if (!targetUrl) {
    console.log("RESULT_JSON:" + JSON.stringify({ status: "FAILED", message: "牛客岗位链接为空，请先打开原页查看" }));
    return;
  }

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForSelector("button.el-button--primary, [class*='apply']", { timeout: 9000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(randDelay(1200, 1800));

  const check = await page.evaluate(() => {
    const url = location.href;
    const body = (document.body?.innerText || "").slice(0, 900);
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const isLogin = /\/login|passport/i.test(url) || [...document.querySelectorAll(".el-dialog, [class*='login']")].some((el) => isVisible(el) && /扫码登录|短信登录/.test(el.innerText || ""));
    const isVerify = /滑动验证|安全验证|拖动滑块|人机验证/.test(body);
    const btnTexts = [...document.querySelectorAll("button, a.el-button")]
      .filter(isVisible)
      .map((b) => (b.innerText || "").replace(/\s+/g, "").trim())
      .filter(Boolean);
    const alreadyApplied = btnTexts.some((t) => /^(?:已投递|已申请|已内推|继续沟通)$/.test(t));
    const offline = /职位已下线|职位已关闭|停止招聘|不存在/.test(body);
    return { isLogin, isVerify, alreadyApplied, offline, url, btnTexts };
  });

  if (check.isVerify || check.isLogin) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: __ARGS__.autoApply && check.isLogin && !check.isVerify ? "AUTH_EXPIRED" : "VERIFICATION_REQUIRED", submitted: false,
      taskSpaceId: task.spaceId,
      url: check.url,
      message: check.isVerify ? "牛客网触发安全验证，请在 Ego 完成验证" : "牛客网需要登录，请在 Ego 登录后重试",
    }));
    return;
  }

  if (check.offline) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OFFLINE", submitted: false,
      taskSpaceId: null,
      message: "该牛客岗位已下线或关闭",
    }));
    return;
  }

  if (check.alreadyApplied) {
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "ALREADY_CONTACTED", submitted: false,
      taskSpaceId: null,
      message: "牛客页面显示该岗位此前已申请",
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
      message: "已在 Ego 打开牛客岗位页，请核对简历后点击申请",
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
    const candidates = [...document.querySelectorAll("button.el-button--primary, button, a")].filter(isVisible);
    const applyBtn = candidates.find((el) => /^(?:立即申请|立即投递|一键投递|投递简历)$/.test((el.innerText || "").replace(/\s+/g, "").trim()));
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
      message: "未自动匹配到牛客申请按钮，已交接 Ego 页面请手动投递",
    }));
    return;
  }

  await page.waitForTimeout(randDelay(1400, 2200));

  // Confirm modal if resume selection pops up
  await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const btns = [...document.querySelectorAll(".el-dialog button, [class*='modal'] button")].filter(isVisible);
    const confirm = btns.find((b) => /^(?:投递简历|确认投递|确认申请|立即投递|立即申请|确定|确认)$/.test((b.innerText || "").replace(/\s+/g, "").trim()));
    if (confirm) confirm.click();
  }).catch(() => {});

  await page.waitForTimeout(randDelay(1200, 1800));

  const after = await page.evaluate(() => {
    const isVisible = (el) => Boolean(el && el.offsetParent !== null);
    const body = (document.body?.innerText || "").slice(0, 1200);
    const isLogin = [...document.querySelectorAll(".el-dialog, [class*='login']")].some((el) => isVisible(el) && /扫码登录|短信登录|手机号登录/.test(el.innerText || ""));
    const isVerify = /滑动验证|安全验证|拖动滑块|人机验证/.test(body);
    const ok = /投递成功|申请成功|已投递|已申请/.test(body);
    return { isLogin, isVerify, ok };
  });

  if (after.isVerify || after.isLogin) {
    await task.handOff();
    handedOff = true;
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url: await page.url().catch(() => targetUrl),
      message: after.isVerify ? "牛客投递时触发安全验证，请在 Ego 完成后重试" : "牛客需要登录后才能投递，请在 Ego 登录后重试",
    }));
    return;
  }

  console.log("RESULT_JSON:" + JSON.stringify({
    status: after.ok ? "SENT" : "UNKNOWN",
    applied: after.ok,
    textSent: false,
    imageSent: false,
    taskSpaceId: task.spaceId,
    message: after.ok ? "牛客简历投递成功" : "已触发牛客申请动作",
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
