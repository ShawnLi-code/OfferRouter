// Open (or focus) the Boss conversation for a specific job in a reusable Ego workbench space and hand it to the user.
const profileId = __ARGS__.profileId || "Profile 1";
const targetExt = String(__ARGS__.externalId || "");
const companyName = String(__ARGS__.companyName || "");
const jobTitle = String(__ARGS__.jobTitle || "");
const recruiterName = String(__ARGS__.recruiterName || "");
const spaceName = "boss-chat-workbench";

function findOrClickBossRow(meta) {
  const rowSource = (row, el) => {
    const vue = row?.__vue__ || el?.__vue__ || {};
    return vue._props?.source || vue.source || vue.friend || vue.data || {};
  };
  const norm = (s) => String(s || "").trim().toLowerCase();
  const matchesRow = (el) => {
    const row = el.closest("li") || el;
    const v = rowSource(row, el);
    if (meta.encryptJobId && v.encryptJobId) return String(v.encryptJobId) === meta.encryptJobId;
    const brand = norm(v.brandName || v.companyName);
    const rn = norm(v.name || v.geekName);
    if (!brand || !companyMatch(brand)) return false;
    if (meta.recruiterName && rn && rn !== norm(meta.recruiterName)) return false;
    return true;
  };
  const companyMatch = (brand) => {
    const c = norm(meta.companyName);
    return Boolean(c) && (brand === c || brand.includes(c) || c.includes(brand));
  };
  const rows = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content, .user-list li, .chat-user li")];
  const byConv = new Map();
  for (const el of rows) {
    if (!matchesRow(el)) continue;
    const row = el.closest("li") || el;
    const v = rowSource(row, el);
    const key = String(v.encryptUid || v.encryptBossId || v.uid || v.encryptJobId || el);
    if (!byConv.has(key)) byConv.set(key, el);
  }
  const hits = [...byConv.values()];
  if (hits.length >= 1) {
    const el = hits[0];
    const li = el.closest("li") || el;
    const r = li.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return { action: "NOT_IN_DOM" };
    return { action: "CLICK", x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  return { action: "NOT_IN_DOM" };
}

let task = null;
let handedOff = false;
try {
  const list = await listTaskSpaces().catch(() => []);
  const found = (Array.isArray(list) ? list : []).find((s) => s.name === spaceName);
  if (found) {
    // User clicking the open/jump button is an explicit request to operate this workbench space.
    try {
      task = typeof takeOverTaskSpace === "function" ? await takeOverTaskSpace(spaceName) : await useTaskSpace(spaceName);
    } catch (_) { task = null; }
    if (!task) {
      try { task = await useTaskSpace(spaceName); } catch (_) { task = null; }
    }
  }
  if (!task) {
    try { task = await taskSpace(spaceName, { profileId }); }
    catch (_) {
      // Name busy or user-owned: create isolated workbench fallback.
      task = await taskSpace("boss-chat-workbench-" + Date.now(), { profileId });
    }
  }
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  const curUrl = await page.url().catch(() => "");
  if (!/^https:\/\/www\.zhipin\.com\/web\/geek\/chat(?:[?#]|$)/.test(curUrl)) {
    await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 22000 });
    await page.waitForSelector(".user-list .friend-content, .chat-user .friend-content, li.friend-content", { timeout: 10000 }).catch(() => {});
  }
  await page.waitForTimeout(800);

  const verify = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 800);
    return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  });
  if (verify) {
    await page.cdp("Page.bringToFront").catch(() => {});
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({ status: "VERIFICATION_REQUIRED", taskSpaceId: task.spaceId, message: "Boss 需要登录或安全验证，已在 Ego 打开页面交给你处理" }));
    process.exit(0);
  }

  let located = false;
  const deadline = Date.now() + 14000;
  let clickedOnce = false;
  let scrollStep = 0;
  while (Date.now() < deadline) {
    if (!clickedOnce) {
      const r = await page.evaluate(findOrClickBossRow, { encryptJobId: targetExt, companyName, jobTitle, recruiterName }).catch(() => "ERR");
      if (r && r.action === "CLICK") {
        await page.mouse.move(r.x, r.y);
        await page.mouse.click(r.x, r.y);
        clickedOnce = true;
        await page.waitForTimeout(1200);
        continue;
      }
      // Boss user list puts newest conversations at scrollTop=0; sweep from top with absolute positions.
      await page.evaluate((stepIdx) => {
        const sc = document.querySelectorAll(".user-list-content")[0];
        if (sc && sc.scrollHeight > sc.clientHeight) {
          sc.scrollTop = stepIdx === 0 ? 0 : (stepIdx - 1) * Math.max(200, sc.clientHeight * 0.75);
          if (typeof Event === "function") sc.dispatchEvent(new Event("scroll"));
        }
      }, scrollStep++).catch(() => {});
      await page.waitForTimeout(380);
      continue;
    }
    // After clicking exactly one target row, poll read-only for panel to settle with messages.
    const ready = await page.evaluate(({ ext, titleHint }) => {
      const panels = [...document.querySelectorAll(".chat-conversation,.im-main-panel,.chat-panel")].filter((el) => el.offsetHeight > 0);
      const panel = panels[0];
      if (!panel) return false;
      const posTitle = (panel.querySelector(".position-name")?.innerText || document.querySelector(".position-name")?.innerText || "").trim();
      const list = [...panel.querySelectorAll(".im-list")].find((el) => el.children && el.children.length > 0) ||
                   [...panel.querySelectorAll(".chat-message-list,.message-list")].find((el) => el.children && el.children.length > 0);
      const titleOk = titleHint ? (posTitle.includes(titleHint) || titleHint.includes(posTitle.slice(0, 8))) : Boolean(posTitle);
      return Boolean(posTitle && titleOk && list && list.children.length > 0);
    }, { ext: targetExt, titleHint: jobTitle && !/Boss直聘岗位/i.test(jobTitle) ? jobTitle.slice(0, 8) : "" }).catch(() => false);
    if (ready) { located = true; break; }
    await page.waitForTimeout(500);
  }

  // Read visible bubbles in the active panel (no scroll-up, fast).
  const snapshot = located ? await page.evaluate((meta) => {
    const vis = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.offsetHeight > 0);
    const panels = vis(".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
    const panel = panels[0] || document;
    const list = [...panel.querySelectorAll(".im-list,.chat-message-list,.message-list")].find((el) => el.children && el.children.length > 0);
    const title = (panel.querySelector(".position-name")?.innerText || document.querySelector(".chat-conversation .position-name, .position-name")?.innerText || "").trim();
    if (!list) return { messages: [], title };
    const messages = [];
    const seen = new Set();
    const fetchedAt = String(meta?.fetchedAt || "");
    let currentDividerTime = "";
    const pickTimeRaw = (vals) => {
      for (const value of vals) {
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
        if (typeof value === "string") {
          const s = value.trim();
          if (s && s !== "最新") return s;
        }
      }
      return "";
    };
    for (const e of list.children) {
      const m = e.__vue__?._props?.message || e.__vue__?.message || {};
      if (m.messageType === "articles" && m.text === "你与该职位竞争者PK情况") continue;
      const isTimeNode = (typeof e.matches === "function" && e.matches(".item-time,.time-divider,[data-message-type='time']"))
        || String(e.dataset?.messageType || e.getAttribute?.("data-message-type") || "") === "time"
        || m.messageType === "time";
      if (isTimeNode) {
        const dividerText = String(e.innerText || m.text || "").replace(/\s+/g, " ").trim();
        if (dividerText && dividerText !== "最新") currentDividerTime = dividerText;
        continue;
      }
      const id = String(e.dataset?.messageId || m.mid || m.messageId || "");
      const system = e.matches(".item-system");
      const sender = system ? "SYSTEM" : typeof m.isSelf === "boolean" ? (m.isSelf ? "ME" : "HR") : (e.matches(".item-myself") ? "ME" : e.matches(".item-friend") ? "HR" : "UNKNOWN");
      const file = e.dataset?.fileName || m.fileName || m.body?.fileName || "";
      const imageUrl = e.querySelector(".message-image img,img.message-image,.image-content img,.item-image img")?.src || "";
      const isImage = Boolean(imageUrl) || m.messageType === "image";
      const raw = String(m.text || m.body?.title || file || (isImage ? "[图片]" : (e.innerText || "").trim())).trim();
      if (!raw) continue;
      const lines = raw.split("\n").map((x) => x.trim()).filter(Boolean);
      const text = lines.length > 1 && lines.every((x) => x === lines[0]) ? lines[0] : raw;
      const vueTimeRaw = pickTimeRaw([m.time, m.timestamp, m.createTime, m.sendTime]);
      const domTimeEl = typeof e.querySelector === "function"
        ? e.querySelector(".item-time,.message-time,.msg-time,.time-divider,[data-message-type='time'],.time")
        : null;
      const domTimeRaw = pickTimeRaw([
        domTimeEl?.innerText,
        typeof domTimeEl?.getAttribute === "function" ? domTimeEl.getAttribute("data-time") : "",
      ]);
      const timeSource = vueTimeRaw ? "vue" : domTimeRaw ? "dom" : currentDividerTime ? "divider" : "none";
      const timeRaw = vueTimeRaw || domTimeRaw || currentDividerTime || "";
      const key = id || sender + "|" + text + "|" + timeRaw;
      if (seen.has(key) || sender === "UNKNOWN") continue;
      seen.add(key);
      messages.push({
        id,
        sender,
        text,
        kind: isImage ? "image" : file ? "resume" : "text",
        file,
        time: timeRaw,
        time_raw: timeRaw,
        time_source: timeSource,
        time_divider_raw: currentDividerTime || "",
        fetched_at: fetchedAt,
        ...(imageUrl ? { imageUrl } : {}),
        peer: "",
      });
    }
    return { messages, title };
  }, { encryptJobId: targetExt, fetchedAt: new Date().toISOString() }).catch(() => ({ messages: [], title: "" })) : { messages: [], title: "" };

  // Clear search box filter if we used it, so workbench list returns to normal.
  await page.evaluate(() => {
    const inp = [...document.querySelectorAll("input[placeholder*='搜索']")].find((i) => i.offsetHeight > 0);
    if (!inp || !inp.value) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(inp, ""); else inp.value = "";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  }).catch(() => {});

  const winInfo = await page.cdp("Browser.getWindowForTarget").catch(() => null);
  if (winInfo?.windowId) {
    await page.cdp("Browser.setWindowBounds", { windowId: winInfo.windowId, bounds: { windowState: "normal" } }).catch(() => {});
  }
  await page.cdp("Page.bringToFront").catch(() => {});
  handedOff = true;
  await task.handOff();
  console.log("RESULT_JSON:" + JSON.stringify({
    status: located ? "HANDOFF_CHAT" : "HANDOFF_CHAT_NOT_FOUND",
    windowId: winInfo?.windowId || null,
    taskSpaceId: task.spaceId,
    located,
    messages: snapshot.messages || [],
    title: snapshot.title || jobTitle,
    message: located ? "已在 Ego 打开该会话并交给你操作" : "已在 Ego 打开沟通页，可搜索公司名查看会话",
  }));
} finally {
  if (!handedOff && task) await task.finish({ keep: [] }).catch(() => {});
}
