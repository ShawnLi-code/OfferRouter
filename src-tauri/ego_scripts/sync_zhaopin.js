// Zhaopin IM sync with configurable list pagination, full-history bubbles and single-company deep read.
// Pure helpers are exposed through globalThis.__OR_EGO_EXPORTS__.zhaopinSync.

function normalizeZhaopinMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function mergeZhaopinItems(existing, incoming) {
  const out = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(out.map((it) => [
    String(it?.company_name || ""),
    String(it?.job_title || ""),
    String(it?.recruiter_name || ""),
  ].join("|").toLowerCase()));
  for (const it of Array.isArray(incoming) ? incoming : []) {
    if (!it) continue;
    const key = [
      String(it.company_name || ""),
      String(it.job_title || ""),
      String(it.recruiter_name || ""),
    ].join("|").toLowerCase();
    if (!key.replace(/\|/g, "") || seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

function zpSameMsg(a, b) {
  if (String(a?.sender || "") !== String(b?.sender || "") || !a?.sender) return false;
  const ia = String(a?.id || "").trim(), ib = String(b?.id || "").trim();
  if (ia && ib && !ia.startsWith("zp-") && !ib.startsWith("zp-") && ia === ib) return true;
  const ta = String(a?.time ?? "").trim(), tb = String(b?.time ?? "").trim();
  const ca = ta && ta !== "最新" && ta !== "刚刚", cb = tb && tb !== "最新" && tb !== "刚刚";
  if (ca && cb && ta !== tb) return false;
  const na = String(a?.text || "").replace(/\s+/g, "");
  return Boolean(na) && na === String(b?.text || "").replace(/\s+/g, "");
}

function mergeZhaopinMessages(existing, incoming) {
  const existingList = (Array.isArray(existing) ? existing : []).filter(Boolean);
  const incomingList = (Array.isArray(incoming) ? incoming : []).filter(Boolean);
  const inc = [];
  for (const m of incomingList) {
    const id = String(m?.id || "").trim();
    if (id && !id.startsWith("zp-") && inc.some((x) => String(x?.id || "") === id)) continue;
    if (inc.length && zpSameMsg(inc[inc.length - 1], m)) continue;
    inc.push(m);
  }
  const out = [];
  for (const m of existingList) {
    const id = String(m?.id || "").trim();
    if (id && !id.startsWith("zp-") && out.some((x) => String(x?.id || "") === id)) continue;
    if (out.length && zpSameMsg(out[out.length - 1], m)) continue;
    out.push(m);
  }
  if (!inc.length) return out;
  const maxK = Math.min(out.length, inc.length);
  for (let k = maxK; k >= 1; k--) {
    const base = out.length - k;
    let ok = true;
    for (let j = 0; j < k; j++) if (!zpSameMsg(out[base + j], inc[j])) { ok = false; break; }
    if (ok) return out.concat(inc.slice(k));
  }
  for (let k = maxK; k >= 1; k--) {
    const base = inc.length - k;
    let ok = true;
    for (let j = 0; j < k; j++) if (!zpSameMsg(inc[base + j], out[j])) { ok = false; break; }
    if (ok) return inc.slice(0, base).concat(out);
  }
  for (const m of inc) if (!out.some((x) => zpSameMsg(x, m))) out.push(m);
  return out;
}

function paginateZhaopinItems(items, cursorInput, limit) {
  const list = Array.isArray(items) ? items : [];
  let obj = cursorInput;
  if (typeof cursorInput === "string" && cursorInput.trim()) {
    try { obj = JSON.parse(cursorInput); } catch (_) { obj = {}; }
  } else if (typeof cursorInput === "number") {
    obj = { offset: cursorInput };
  }
  if (!obj || typeof obj !== "object") obj = {};
  const start = Number.isFinite(Number(obj.offset)) ? Math.max(0, Math.floor(Number(obj.offset))) : 0;
  const cap = Math.min(300, Math.max(1, Math.floor(Number(limit)) || list.length || 1));
  const slice = list.slice(start, start + cap);
  const nextOffset = start + slice.length;
  return {
    items: slice,
    cursor: { offset: nextOffset < list.length ? nextOffset : 0, updatedAt: new Date().toISOString() },
    hasMore: nextOffset < list.length,
  };
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.zhaopinSync = {
    normalizeZhaopinMode,
    mergeZhaopinItems,
    mergeZhaopinMessages,
    paginateZhaopinItems,
  };
}

async function __orRunZhaopinSync() {
  const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const profileId = __ARGS__.profileId || "Profile 1";
  const task = await taskSpace("zhaopin-sync-" + Date.now(), { profileId });
  const syncDeadline = Date.now() + 62000;
  try {
    const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    if (typeof __orEnableResourceBlock === "function") {
      await __orEnableResourceBlock(page);
    }
    await page.goto("https://i.zhaopin.com/im?refcode=4019", { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1800, 2600));

    const authCheck = await page.evaluate(() => {
      const url = location.href;
      const body = (document.body?.innerText || "").slice(0, 800);
      const isLogin = /passport\.zhaopin\.com|\/login/i.test(url) || /扫码登录|手机验证码登录|立即登录/.test(body);
      const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验|访问过于频繁/.test(body);
      return { isLogin, isVerify, url };
    });

    if (authCheck.isLogin || authCheck.isVerify) {
      const status = authCheck.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED";
      console.log("RESULT_JSON:" + JSON.stringify({
        status,
        taskSpaceId: null,
        url: authCheck.url.split(/[?#]/)[0],
        items: [],
        message: authCheck.isVerify ? "智联招聘触发安全验证，已单平台熔断" : "智联招聘登录态失效，请重新登录 Ego Profile 1",
      }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
      return;
    }

    // The block below is also sliced by tests/zhaopin-direction.test.mjs; keep it self-contained
    // and only use page/document/location/task/randDelay plus guarded __ARGS__.
    let listComplete = false;
    const imItems = await (async () => {
      const args = (typeof __ARGS__ !== "undefined" && __ARGS__) ? __ARGS__ : {};
      const mode = typeof normalizeZhaopinMode === "function" ? normalizeZhaopinMode(args.mode) : "incremental";
      const targetCompany = String(args.targetCompany || "").trim().toLowerCase();
      const targetJobUrl = String(args.targetJobUrl || "").trim();
      const targeted = Boolean(targetCompany || targetJobUrl);
      const jobNumber = href => {
        try {
          const url = new URL(href);
          if (url.origin !== "https://jobs.zhaopin.com") return "";
          return url.pathname.match(/^\/([\w-]+)\.html?$/i)?.[1] || "";
        } catch { return ""; }
      };
      const wanted = jobNumber(targetJobUrl);
      const scrollRounds = Math.max(1, Math.min(40, Number(args.listScrollRounds) || (mode === "full_history" || targeted ? 12 : 4)));
      const listBudgetMs = Math.max(1000, Number(args.listBudgetMs) || (mode === "full_history" || targeted ? 15000 : 4000));
      const extractPageRows = async () => Promise.resolve(page.evaluate(() => {
        const SYSTEM_PREVIEW_RE = /^(?:已发送(?:附件)?简历[。！!]?$|你投递了|已投递|\[新招呼\]|收到你的投递|感谢投递|对方已收到)/;
        const nodes = [...document.querySelectorAll(".im-session-item")];
        const out = [];
        const seen = new Set();
        for (const el of nodes.slice(0, 2000)) {
          const q = (sel) => (el.querySelector(sel)?.innerText || "").replace(/\s+/g, " ").trim();
          const hrName = q(".im-session-item__name");
          const company = q(".im-session-item__company-name");
          const jobTitle = q(".im-session-item__job");
          const lastMsg = q(".im-session-item__preview-text");
          const timeStr = q(".im-session-item__time");
          const unreadRaw = (q(".im-session-item__badge") || "").replace(/[^\d]/g, "");
          const unreadCount = unreadRaw ? Number(unreadRaw) : 0;
          if (!company && !hrName) continue;
          const key = (company + "|" + jobTitle + "|" + hrName).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const isSystem = !lastMsg || SYSTEM_PREVIEW_RE.test(lastMsg);
          out.push({
            source: "im",
            company_name: company,
            job_title: jobTitle,
            recruiter_name: hrName,
            last_msg: lastMsg.slice(0, 200),
            lastMessage: lastMsg.slice(0, 200),
            last_msg_at: timeStr || "最新",
            unread_count: unreadCount,
            last_sender: isSystem ? "SYSTEM" : "UNKNOWN",
            hr_replied: false,
            stage_text: "",
            job_number: String(el.dataset?.jobNumber || el.dataset?.jobId || ""),
            job_url: el.querySelector("a[href^='https://jobs.zhaopin.com/']")?.href?.split(/[?#]/)[0] || "https://i.zhaopin.com/im?refcode=4019",
          });
        }
        return out;
      }));

      const mergeItems = (existing, incoming) => {
        const out = existing.slice();
        const seen = new Set(out.map((it) => (it.company_name + "|" + it.job_title + "|" + it.recruiter_name).toLowerCase()));
        for (const it of incoming) {
          const key = (it.company_name + "|" + it.job_title + "|" + it.recruiter_name).toLowerCase();
          if (!key.replace(/\|/g, "") || seen.has(key)) continue;
          seen.add(key);
          out.push(it);
        }
        return out;
      };
      const matchesCompany = (item, target) => {
        if (targetJobUrl && (!wanted || (item.job_number || jobNumber(item.job_url)) !== wanted)) return false;
        if (!target) return true;
        const cname = String(item.company_name || "").trim().toLowerCase();
        return cname.includes(target);
      };

      let items = [];
      const deadline = Math.min(typeof syncDeadline === "number" ? syncDeadline : Infinity, Date.now() + Math.min(18000, listBudgetMs));
      let stale = 0;
      for (let round = 0; round < scrollRounds && Date.now() < deadline; round++) {
        const rows = await extractPageRows().catch(() => null);
        if (!rows) break;
        const beforeCount = items.length;
        items = mergeItems(items, Array.isArray(rows) ? rows : []);
        stale = items.length === beforeCount ? stale + 1 : 0;
        if (stale >= 2) break;
        if (targeted && items.some(it => matchesCompany(it, targetCompany))) {
          if (typeof listComplete !== "undefined") listComplete = true;
          break;
        }
        if (round === scrollRounds - 1) break;
        const scrollResult = await Promise.resolve(page.evaluate(() => {
          const nodes = [...document.querySelectorAll(".im-session-list, .im-session-item, .im-session-item-list")];
          let scroller = null;
          for (const node of nodes) {
            const parent = node?.parentElement;
            if (parent && typeof parent.scrollHeight === "number" && parent.scrollHeight > (Number(parent.clientHeight) || 0) && typeof parent.scrollTop === "number") {
              scroller = parent;
              break;
            }
            if (node && typeof node.scrollHeight === "number" && node.scrollHeight > (Number(node.clientHeight) || 0) && typeof node.scrollTop === "number") {
              scroller = node;
              break;
            }
          }
          if (!scroller) return { scrolled: false, atBottom: true };
          const before = Number(scroller.scrollTop) || 0;
          const max = Math.max(0, (Number(scroller.scrollHeight) || 0) - (Number(scroller.clientHeight) || 0));
          const next = Math.min(max, before + Math.max(400, (Number(scroller.clientHeight) || 600) * 0.8));
          scroller.scrollTop = next;
          if (typeof scroller.dispatchEvent === "function") {
            try { scroller.dispatchEvent(new Event("scroll")); } catch (_) {}
          }
          return { scrolled: next > before, atBottom: next >= max - 2 };
        })).catch(() => ({ scrolled: false, atBottom: true }));
        if (!scrollResult || scrollResult.scrolled === false || scrollResult.atBottom) {
          if (scrollResult?.scrolled && typeof page.waitForTimeout === "function") await page.waitForTimeout(500);
          const rows2 = await extractPageRows().catch(() => null);
          if (!rows2) break;
          const countBeforeRecheck = items.length;
          const merged2 = mergeItems(items, Array.isArray(rows2) ? rows2 : []);
          const grew = merged2.length > countBeforeRecheck;
          items = merged2;
          if (!grew) {
            if (typeof listComplete !== "undefined") listComplete = true;
            break;
          }
        }
        if (typeof page.waitForTimeout === "function") await page.waitForTimeout(randDelay(500, 800));
      }
      if (targeted) items = items.filter((it) => matchesCompany(it, targetCompany));
      return items;
    })();

    const __zpArgs = (typeof __ARGS__ !== "undefined" && __ARGS__) ? __ARGS__ : {};
    const __zpMode = typeof normalizeZhaopinMode === "function" ? normalizeZhaopinMode(__zpArgs.mode) : "incremental";
    const __zpTarget = Boolean(__zpArgs.targetCompany || __zpArgs.targetJobUrl);
    const __zpWarnings = [];
    const previous = __zpArgs.lastCursor;
    const cursorIn = __zpTarget || (previous?.sync_mode && previous.sync_mode !== __zpMode)
      ? {} : __zpArgs.cursor ?? previous?.cursor ?? previous;
    const paged = typeof paginateZhaopinItems === "function"
      ? paginateZhaopinItems(imItems, cursorIn, __zpArgs.maxItems)
      : { items: imItems, hasMore: false };
    const selected = paged.items;
    for (const item of selected) {
      item.messages = [];
      item.historyComplete = false;
    }
    const __zpHistoryRounds = Math.max(1, Math.min(20, Number(__zpArgs.historyScrollRounds) || (__zpMode === "full_history" || __zpTarget ? 8 : 4)));
    const __zpDeepBudgetMs = Math.max(2000, Number(__zpArgs.threadBudgetMs) || (__zpMode === "full_history" || __zpTarget ? 35000 : 25000));
    const __zpDeepDeadline = Math.min(typeof syncDeadline === "number" ? syncDeadline : Infinity, Date.now() + Math.min(35000, __zpDeepBudgetMs));
    const __zpMaxDeepDive = Math.min(40, Math.max(1, Number(__zpArgs.maxDeepDive) || (__zpMode === "full_history" || __zpTarget ? 30 : 25)));

    const __zpMergeMessages = (existing, incoming) => {
      const sameM = (a, b) => {
        if (String(a?.sender || "") !== String(b?.sender || "") || !a?.sender) return false;
        const ia = String(a?.id || "").trim(), ib = String(b?.id || "").trim();
        if (ia && ib && !ia.startsWith("zp-") && !ib.startsWith("zp-") && ia === ib) return true;
        const ta = String(a?.time ?? "").trim(), tb = String(b?.time ?? "").trim();
        const ca = ta && ta !== "最新" && ta !== "刚刚", cb = tb && tb !== "最新" && tb !== "刚刚";
        if (ca && cb && ta !== tb) return false;
        const na = String(a?.text || "").replace(/\s+/g, "");
        return Boolean(na) && na === String(b?.text || "").replace(/\s+/g, "");
      };
      const inc = [];
      for (const m of (Array.isArray(incoming) ? incoming : [])) {
        if (!m) continue;
        const id = String(m.id || "").trim();
        if (id && !id.startsWith("zp-") && inc.some((x) => String(x.id || "") === id)) continue;
        if (inc.length && sameM(inc[inc.length - 1], m)) continue;
        inc.push(m);
      }
      const out = [];
      for (const m of (Array.isArray(existing) ? existing : [])) {
        if (!m) continue;
        const id = String(m.id || "").trim();
        if (id && !id.startsWith("zp-") && out.some((x) => String(x.id || "") === id)) continue;
        if (out.length && sameM(out[out.length - 1], m)) continue;
        out.push(m);
      }
      if (!inc.length) return out;
      const maxK = Math.min(out.length, inc.length);
      for (let k = maxK; k >= 1; k--) {
        const base = out.length - k;
        let ok = true;
        for (let j = 0; j < k; j++) if (!sameM(out[base + j], inc[j])) { ok = false; break; }
        if (ok) return out.concat(inc.slice(k));
      }
      for (let k = maxK; k >= 1; k--) {
        const base = inc.length - k;
        let ok = true;
        for (let j = 0; j < k; j++) if (!sameM(inc[base + j], out[j])) { ok = false; break; }
        if (ok) return inc.slice(0, base).concat(out);
      }
      for (const m of inc) if (!out.some((x) => sameM(x, m))) out.push(m);
      return out;
    };

    // The list preview cannot distinguish my own message from the recruiter's, so open each
    // conversation with unread 0 and read real bubbles: `im-message__bubble--me` marks mine.
    // full_history / targetCompany opens all selected conversations and collects visible bubbles.
    let deepDived = 0;
    let limited = false;
    for (const item of selected) {
      if (Date.now() >= __zpDeepDeadline) {
        limited = true;
        paged.cursor.offset = imItems.indexOf(item);
        __zpWarnings.push("智联会话读取达到时间预算，部分会话未展开");
        break;
      }
      if (!__zpTarget && __zpMode !== "full_history" && (item.unread_count > 0 || item.last_sender !== "UNKNOWN")) continue;
      if (deepDived >= __zpMaxDeepDive) {
        limited = true;
        paged.cursor.offset = imItems.indexOf(item);
        __zpWarnings.push("智联会话数量超过深度读取上限，部分会话未展开");
        break;
      }
      const ok = await Promise.resolve(page.evaluate((target) => {
        const hits = [...document.querySelectorAll(".im-session-item")].filter((node) => {
          const q = (sel) => (node.querySelector(sel)?.innerText || "").replace(/\s+/g, " ").trim();
          return (q(".im-session-item__company-name") + "|" + q(".im-session-item__job") + "|" + q(".im-session-item__name")).toLowerCase() === target;
        });
        const el = hits[0];
        if (location.origin && (location.origin !== "https://i.zhaopin.com" || location.pathname !== "/im")) return false;
        if (hits.length !== 1 || el.closest?.("form,button,input,a[href],[role=button],[type=submit],[aria-disabled=true]") ||
            /投递|发送|登录|验证|提交|立即申请|打招呼/.test([el.getAttribute?.("aria-label"), el.title, el.className].join(" ")) ||
            /^(?:立即)?(?:投递|发送|登录|验证|提交|申请|打招呼)/.test((el.innerText || "").trim())) return false;
        el.click();
        return true;
      }, (item.company_name + "|" + item.job_title + "|" + item.recruiter_name).toLowerCase())).catch(() => false);
      deepDived += 1;
      if (!ok) { __zpWarnings.push("智联会话未能安全展开"); continue; }
      if (typeof page.waitForTimeout === "function") await page.waitForTimeout(randDelay(700, 1100));

      let mergedMessages = [];
      let lastSnapshot = null;
      let historyComplete = false;
      let stableKey = "";
      let stableCount = 0;
      for (let round = 0; round < __zpHistoryRounds && Date.now() < __zpDeepDeadline; round++) {
        const detail = await Promise.resolve(page.evaluate((expectedName) => {
          const timeline = document.querySelector(".im-main-panel__timeline-inner");
          if (!timeline) return null;
          // Guard against reading the previous conversation when the panel has not switched yet.
          const headerName = (document.querySelector(".im-chat-header__name")?.innerText || "").replace(/\s+/g, " ").trim();
          if (!expectedName || headerName !== expectedName) return { mismatch: true };
          const nodes = [...timeline.querySelectorAll(":scope > .im-message:not(.im-message--tip)")];
          const messages = [];
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            const bubble = el.querySelector(".im-message__bubble");
            if (!bubble) continue;
            const mObj = el.__vue__?.msg || {};
            const isMine = mObj.fromMe === true || Boolean(bubble.classList?.contains?.("im-message__bubble--me"));
            const inner = el.querySelector(".im-message__bubble-inner");
            const cardType = String(mObj.cardType ?? "");
            let text = (typeof mObj.content === "string" && mObj.type === "text" && mObj.content.trim())
              ? mObj.content.trim()
              : (inner?.innerText || bubble.innerText || "").replace(/\s+/g, " ").trim();
            if (cardType === "177" && !text) text = "[简历卡]";
            if (!text) continue;
            const id = String(
              mObj.idServer || el.dataset?.messageId || el.getAttribute?.("data-id") || mObj.id || ""
            );
            const vueTime = mObj.time != null && mObj.time !== "" ? String(mObj.time).trim() : "";
            const time = vueTime || String(el.querySelector(".im-message__time")?.innerText || el.dataset?.time || "").trim();
            messages.push({ id, sender: isMine ? "ME" : "HR", text, time, mine: isMine });
          }
          const last = messages[messages.length - 1];
          const loadMore = timeline.querySelector?.(".load-more,.history-load-more,[data-load-more]") || null;
          const markedStart = Boolean(
            timeline.querySelector?.("[data-history-start=true],.no-more-message") ||
            timeline.dataset?.historyComplete === "true"
          );
          const scroller = timeline.closest?.(".im-main-panel__chat-list,.im-main-panel__timeline,.chat-message,.im-main-panel") || timeline.parentElement || null;
          const scrollable = Boolean(scroller && typeof scroller.scrollTop === "number" && typeof scroller.scrollHeight === "number" && scroller.scrollHeight > (Number(scroller.clientHeight) || 0));
          const atTop = scrollable ? (Number(scroller.scrollTop) || 0) <= 0 : true;
          return {
            messages,
            lastMessage: last?.text || "",
            lastSender: last ? (last.mine ? "ME" : "HR") : "UNKNOWN",
            historyComplete: markedStart && !loadMore,
            hasLoadMore: Boolean(loadMore),
            scrollable,
            atTop,
          };
        }, item.recruiter_name)).catch(() => null);
        if (!detail) break;
        if (detail.mismatch) {
          lastSnapshot = detail;
          break;
        }
        lastSnapshot = detail;
        mergedMessages = __zpMergeMessages(mergedMessages, detail.messages || []);
        const key = JSON.stringify(detail.messages || []);
        if (detail.historyComplete) {
          historyComplete = true;
          break;
        }
        if (key === stableKey) stableCount += 1;
        else {
          stableKey = key;
          stableCount = 0;
        }
        if (stableCount >= 2 || (stableCount >= 1 && (detail.scrollable === false || detail.atTop))) {
          historyComplete = !detail.hasLoadMore && mergedMessages.length > 0 && (detail.scrollable === false || detail.atTop);
          break;
        }
        const scrolled = await Promise.resolve(page.evaluate(() => {
          const timelines = [...document.querySelectorAll(".im-main-panel__timeline-inner")];
          let scroller = null;
          for (const timeline of timelines) {
            const candidate = timeline.closest?.(".im-main-panel__chat-list,.im-main-panel__timeline,.chat-message,.im-main-panel") || timeline.parentElement || null;
            if (candidate && typeof candidate.scrollTop === "number" && typeof candidate.scrollHeight === "number" && candidate.scrollHeight > (Number(candidate.clientHeight) || 0)) {
              scroller = candidate;
              break;
            }
          }
          if (!scroller) return false;
          scroller.scrollTop = 0;
          if (typeof scroller.dispatchEvent === "function") {
            try { scroller.dispatchEvent(new Event("scroll")); } catch (_) {}
          }
          return true;
        })).catch(() => false);
        if (!scrolled) {
          if (stableCount >= 1) break;
          if (typeof page.waitForTimeout === "function") await page.waitForTimeout(randDelay(400, 600));
        } else if (typeof page.waitForTimeout === "function") {
          await page.waitForTimeout(randDelay(450, 700));
        }
      }
      if (lastSnapshot && !lastSnapshot.mismatch) {
        const lastMsg = lastSnapshot.lastMessage || "";
        if (lastMsg) {
          item.last_msg = lastMsg;
          item.lastMessage = lastMsg;
          item.last_sender = lastSnapshot.lastSender || item.last_sender;
          item.hr_replied = lastSnapshot.lastSender === "HR";
        }
        item.messages = mergedMessages;
        item.historyComplete = Boolean(historyComplete);
        if (!historyComplete) {
          __zpWarnings.push("智联会话历史未完整加载：" + (item.company_name || item.recruiter_name || ""));
        }
      } else if (lastSnapshot && lastSnapshot.mismatch) {
        // Leave the sender UNKNOWN rather than risk attributing another conversation's message.
        item.messages = [];
        item.historyComplete = false;
        __zpWarnings.push("智联会话切换未确认：" + (item.company_name || item.recruiter_name || ""));
      } else {
        item.messages = [];
        item.historyComplete = false;
      }
    }

    if (__zpTarget && imItems.length === 0) {
      __zpWarnings.push("未找到目标公司的智联会话");
    }

    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OK",
      mode: __zpMode,
      items: selected,
      cursor: paged.cursor,
      hasMore: paged.hasMore || limited || !listComplete,
      historyComplete: listComplete && !paged.hasMore && !limited && (!__zpTarget || selected.length > 0) && selected.every(item => item.historyComplete),
      warnings: listComplete ? __zpWarnings : [...__zpWarnings, "智联列表未确认到底"],
    }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
  } finally {
    await task.finish({ keep: [] });
  }
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunZhaopinSync();
}
