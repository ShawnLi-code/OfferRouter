const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetMeta = {
  externalId: String(__ARGS__.externalId || ""),
  companyName: String(__ARGS__.companyName || ""),
  jobTitle: String(__ARGS__.jobTitle || ""),
};

const task = await taskSpace("boss-read-chat-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(2000, 2800));

  const verify = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 600);
    return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  });
  if (verify) {
    handedOff = true;
    const url = await page.url().catch(() => "");
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url,
      messages: [],
      message: "拉取 Boss 对话需要登录或安全验证，请在 Ego 完成后重试",
    }));
    process.exit(0);
  }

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
  }, targetMeta);

  if (pickIdx < 0) {
    await task.finish({ keep: [] });
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "NOT_FOUND",
      messages: [],
      canSendImage: false,
      message: "当前账号最近聊天列表中未找到该公司的会话，可能尚未开聊或需切换另一个账号。",
    }));
    process.exit(0);
  }

  await page.click(".user-list .friend-content >> nth=" + pickIdx, { label: "select target chat thread" });
  await page.waitForTimeout(randDelay(1500, 2200));

  const extracted = await page.evaluate(() => {
    const msgEls = [...document.querySelectorAll(".chat-message .message-item, .message-content li.message-item, [class*='message-item']")].slice(-25);
    const messages = [];
    for (const el of msgEls) {
      const cls = String(el.className || "");
      if (cls.includes("item-system")) continue;
      const sender = cls.includes("item-myself") ? "ME" : "HR";
      const raw = (el.innerText || "").trim();
      if (/与该职位竞争者PK情况|查看详细分析|你撤回了一条消息|正在加载/.test(raw)) continue;
      const lines = raw ? raw.split(/\n+/).map((x) => x.trim()).filter(Boolean) : [];
      let time = "";
      if (lines[0] && /^(\d{1,2}:\d{2}|昨天|前天|\d+月\d+日)$/.test(lines[0])) {
        time = lines.shift();
      }
      if (lines[0] && /^(已读|送达|未读)$/.test(lines[0])) {
        lines.shift();
      }
      const chatImgEl = el.querySelector("img.message-image, .message-image-content img, .msg-img img, .image-content img, .item-image img, [class*='image'] img:not(.figure img):not(.avatar img)");
      const imageUrl = chatImgEl?.getAttribute("src") || chatImgEl?.src || "";
      const vue = el.__vue__ || el.closest("li")?.__vue__ || {};
      const vMsg = vue.message || vue.data || vue.msg || vue._props?.message || {};
      const vBody = vMsg.body || {};
      const resumeCardEl = el.querySelector(".item-resume, [class*='resume'], .message-card-wrap, .message-card, .file-card, [class*='attach'], a[href*='resume']");
      const cardTitle = (
        el.querySelector(".message-card-top-title, .resume-name, .file-name, .card-title")?.innerText
        || vBody.title
        || vBody.fileName
        || vMsg.pushText
        || ""
      ).trim();
      const isResumeCard = Boolean(
        resumeCardEl
        || /resume/i.test(cls)
        || /附件简历|微简历|已发送.*简历|\.pdf\b/i.test(`${raw} ${cardTitle}`)
      );
      let cleanText = lines.join("\n").trim();
      if (isResumeCard && !cleanText) {
        cleanText = cardTitle || (sender === "ME" ? "[已发送附件简历]" : "[对方发送的简历]");
      }
      if (!cleanText && !imageUrl) continue;
      messages.push({
        sender,
        time,
        text: cleanText || "[图片消息]",
        ...(imageUrl ? { kind: "image", imageUrl } : isResumeCard ? { kind: "resume" } : {}),
      });
    }
    const imgWrap = document.querySelector(".btn-sendimg, [aria-label='发送图片']");
    const imgInp = imgWrap?.querySelector("input[type='file']");
    const imgCls = [imgWrap?.className || "", imgWrap?.parentElement?.className || ""].join(" ");
    const imgTip = (imgWrap?.innerText || imgWrap?.getAttribute("title") || "").trim();
    const canSendImage = Boolean(imgInp && !imgInp.disabled && !/unable|disable/i.test(imgCls) && !/回复后/.test(imgTip));
    return { messages, canSendImage };
  });

  await task.finish({ keep: [] });
  console.log("RESULT_JSON:" + JSON.stringify({
    status: "OK",
    messages: extracted.messages,
    canSendImage: extracted.canSendImage,
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
