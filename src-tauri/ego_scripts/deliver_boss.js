const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetUrl = __ARGS__.targetUrl;
const greetingText = String(__ARGS__.greetingText || "");
const onlySendImage = Boolean(__ARGS__.onlySendImage);
const shouldAutoSend = Boolean(__ARGS__.autoSend !== false);
const allowAlreadyContacted = Boolean(__ARGS__.allowAlreadyContacted);
const shouldSendImg = Boolean(__ARGS__.hasImage);
const imgFilePath = String(__ARGS__.normalizedImagePath || "");
const targetChatMeta = __ARGS__.targetChatMeta || { externalId: "", companyName: "", jobTitle: "" };

const task = await taskSpace("boss-deliver-" + Date.now(), { profileId });
const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));

await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
await page.waitForTimeout(randDelay(2200, 3600));

const verifyState = await page.evaluate(() => {
  const title = document.title || "";
  const body = (document.body?.innerText || "").slice(0, 900);
  const needVerify = /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
    || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  const chatBtn = document.querySelector(".btn-startchat, .op-btn-chat");
  const unavailable = !needVerify && (
    /页面不存在/.test(title)
    || /您访问的页面不存在|职位已关闭|该职位已下线|停止招聘|职位不存在/.test(body)
    || (!chatBtn && /\/job_detail\//i.test(location.pathname))
  );
  return {
    needVerify,
    unavailable,
    url: location.href,
    chatBtnText: (chatBtn?.innerText || "").trim(),
  };
});

if (verifyState.needVerify) {
  await task.handOff();
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "VERIFICATION_REQUIRED",
    taskSpaceId: task.spaceId,
    url: verifyState.url,
    message: "Boss直聘需要登录或安全验证，请在 Ego 中完成后再继续",
  }));
  process.exit(0);
}

if (verifyState.unavailable) {
  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "JOB_UNAVAILABLE",
    taskSpaceId: task.spaceId,
    url: verifyState.url,
    message: "Boss 上该职位已下线或停止招聘，无法发起沟通",
  }));
  process.exit(0);
}

await page.mouse.wheel(0, 220, { label: "review job before chat" }).catch(() => {});
await page.waitForTimeout(randDelay(1000, 1800));

const taggedStartChat = await page.evaluate(() => {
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

if ((taggedStartChat || verifyState.chatBtnText).includes("立即沟通")) {
  await page.click("[data-ego-startchat='1']", { label: "click start chat" });
  await page.waitForTimeout(randDelay(2200, 3400));
} else if ((taggedStartChat || verifyState.chatBtnText).includes("继续沟通")) {
  await page.click("[data-ego-startchat='1']", { label: "open existing chat" });
  await page.waitForTimeout(randDelay(2000, 3000));
}

if (await page.evaluate(() => /verify-slider|security-check|\/security(?:\/|$)/i.test(location.pathname) || /请完成安全验证|拖动滑块/.test(document.body?.innerText || ""))) {
  const verifyUrl = await page.url().catch(() => "");
  await task.handOff();
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "VERIFICATION_REQUIRED",
    taskSpaceId: task.spaceId,
    url: verifyUrl,
    message: "点击沟通后触发安全验证，已移交给你在 Ego 浏览器处理",
  }));
  process.exit(0);
}

const inputSelector = "div.chat-input[contenteditable='true'], textarea.input-area, .edit-area [contenteditable='true'], .greet-boss-dialog textarea, .chat-conversation [contenteditable='true']";
const hasInput = await page.waitForSelector(inputSelector, { state: "visible", timeout: 8000 }).then(() => true).catch(() => false);

const alreadyContactedOnBoss = Boolean(!onlySendImage && !allowAlreadyContacted && verifyState.chatBtnText.includes("继续沟通"));
const shouldSendText = Boolean(greetingText && !onlySendImage && !alreadyContactedOnBoss);
let textSent = alreadyContactedOnBoss;
let imageSent = false;
let imageBlockedReason = "";

async function trySendTextGreeting() {
  const activeInput = await page.waitForSelector(inputSelector, { state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
  if (!activeInput) return false;
  await page.click(inputSelector, { label: "focus chat input" });
  await page.waitForTimeout(450);
  await page.fill(inputSelector, greetingText).catch(async () => {
    await page.keyboard.paste(greetingText);
  });
  await page.waitForTimeout(randDelay(700, 1200));
  if (shouldAutoSend) {
    const hasUniqueSendBtn = await page.evaluate(() => {
      document.querySelectorAll("[data-ego-sendbtn]").forEach((el) => el.removeAttribute("data-ego-sendbtn"));
      const btn = document.querySelector(".greet-boss-dialog .btn-send, .chat-conversation button.btn-send, button.btn-send, .btn-send");
      if (!btn) return false;
      btn.setAttribute("data-ego-sendbtn", "1");
      return true;
    }).catch(() => false);
    if (hasUniqueSendBtn) {
      await page.click("[data-ego-sendbtn='1']", { label: "send greeting message" }).catch(async () => {
        await page.press(inputSelector, "Enter");
      });
    } else {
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

    const pickIdx = await page.evaluate((meta) => {
      const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content, .geek-item, [class*='friend-item']")];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const li = el.closest("li") || el.parentElement;
        const vue = li?.__vue__ || el.__vue__ || {};
        const src = vue._props?.source || vue.data || vue.source || vue.friend || {};
        if (meta.externalId && src.encryptJobId === meta.externalId) return i;
      }
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const li = el.closest("li") || el.parentElement;
        const vue = li?.__vue__ || el.__vue__ || {};
        const src = vue._props?.source || vue.data || vue.source || vue.friend || {};
        const brand = String(src.brandName || src.companyName || el.innerText || "");
        const pos = String(src.positionName || src.jobName || "");
        if (meta.companyName && brand.includes(meta.companyName)) {
          if (!meta.jobTitle || !pos || pos.includes(meta.jobTitle) || meta.jobTitle.includes(pos)) return i;
        }
      }
      return -1;
    }, targetChatMeta).catch(() => -1);

    if (pickIdx >= 0) {
      await page.click(".user-list .friend-content >> nth=" + pickIdx, { label: "select chat thread for resume image" }).catch(() => {});
      await page.waitForTimeout(randDelay(1400, 2000));
      imgBtnState = await inspectChatImgBtn();
    } else {
      imgBtnState = { found: false, reason: "聊天列表暂未找到该岗位会话，可在沟通记录点「补发图片简历」" };
    }
  }

  if (imgBtnState.found && imgBtnState.enabled) {
    await page.setInputFiles("input[data-ego-chat-img='1']", [imgFilePath]);
    await page.waitForTimeout(1600);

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
          btn.setAttribute("data-ego-confirm-img", "1");
          return { blocked: false, needClickConfirm: true };
        }
      }
      return { blocked: false, needClickConfirm: false };
    }, shouldAutoSend);

    if (afterSet.blocked) {
      imageBlockedReason = afterSet.reason;
    } else {
      if (afterSet.needClickConfirm && shouldAutoSend) {
        await page.click("[data-ego-confirm-img='1'] >> nth=0", { label: "confirm send resume image" }).catch(() => {});
      }
      await page.waitForTimeout(1800);
      if (shouldAutoSend) imageSent = true;
    }
  } else if (imgBtnState.found && !imgBtnState.enabled) {
    imageBlockedReason = imgBtnState.reason || "需对方回复后才可发图";
  } else if (allowNavigateChat) {
    imageBlockedReason = imgBtnState.reason || "需对方回复后才可发图";
  }
  return imgBtnState;
}

if (shouldSendImg) {
  await trySendResumeImage(Boolean(onlySendImage || alreadyContactedOnBoss || !shouldSendText));
}
if (shouldSendText) {
  await trySendTextGreeting();
}
if (shouldSendImg && !imageSent && textSent && !imageBlockedReason) {
  await trySendResumeImage(true);
}

if (alreadyContactedOnBoss) {
  const finalUrl = await page.url().catch(() => "");
  await task.finish({ keep: [] });
  const message = imageSent
    ? "🛡️ 检测到 Boss 之前已与该岗位沟通过（「继续沟通」），已跳过重复发文字并直接补发图片简历！"
    : "🛡️ 检测到 Boss 上此前已和该岗位沟通过（「继续沟通」），已拦截重复发招呼语并自动同步记录";
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "ALREADY_CONTACTED_ON_BOSS",
    alreadyContactedOnBoss: true,
    textSent: true,
    imageSent,
    imageBlockedReason,
    taskSpaceId: task.spaceId,
    url: finalUrl,
    message,
  }));
  process.exit(0);
}

if (shouldAutoSend && (textSent || imageSent)) {
  const finalUrl = await page.url().catch(() => "");
  await task.finish({ keep: [] });
  const status = imageSent
    ? "SENT_WITH_IMAGE"
    : (shouldSendImg ? "SENT_TEXT_PENDING_IMAGE" : "SENT");
  const message = imageSent && textSent
    ? "✅ 已自动发出专属招呼语 + 高清图片简历！"
    : imageSent
      ? "✅ 已自动发出高清图片简历！"
      : shouldSendImg
        ? `✅ 已发出专属招呼语（${imageBlockedReason || "对方回复前暂不可发图"}，HR 回复后点「补发图片简历」秒发）`
        : "✅ 已自动发出专属打招呼话术";
  console.log("RESULT_JSON:" + JSON.stringify({
    status,
    textSent,
    imageSent,
    imageBlockedReason,
    taskSpaceId: task.spaceId,
    url: finalUrl,
    message,
  }));
  process.exit(0);
}

const handoffUrl = await page.url().catch(() => "");
await task.handOff();
console.log("RESULT_JSON:" + JSON.stringify({
  status: "PREPARED_HANDOFF",
  textSent,
  imageSent,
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
}));
