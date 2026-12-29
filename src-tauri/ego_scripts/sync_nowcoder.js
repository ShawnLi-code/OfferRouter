// Nowcoder deliver progress sync + read-only message-center check. Never fabricates messages.
// Pure helpers are exposed through globalThis.__OR_EGO_EXPORTS__.nowcoderSync.

const NOWCODER_MESSAGE_LIMITATION_WARNING = "牛客网当前仅支持投递进度同步，站内私信受平台结构限制";

function normalizeNowcoderMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function mergeNowcoderDeliverItems(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const it of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!it) continue;
    const key = String(it.job_id || "") || [
      String(it.company_name || ""),
      String(it.job_title || ""),
      String(it.job_url || ""),
    ].join("|").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

function paginateNowcoderItems(items, cursorInput, limit) {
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

function extractNowcoderMessages(rows) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(rows) ? rows : []).length; i++) {
    const row = rows[i];
    if (!row) continue;
    const text = String(row.text ?? row.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const sender = row.sender === "ME" || row.mine === true ? "ME" : (row.sender === "HR" || row.sender === "OTHER" ? "HR" : "UNKNOWN");
    const id = String(row.id || row.messageId || ("nc-" + i));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, sender, text, time: String(row.time || "").trim() });
  }
  return out;
}

function classifyNowcoderMessageCenter(input = {}) {
  const data = input && typeof input === "object" ? input : {};
  const messages = extractNowcoderMessages(data.rows || data.messages || []);
  const hasList = Boolean(data.hasMessageList || messages.length > 0);
  if (hasList && messages.length > 0) {
    return { available: true, messages, warnings: [] };
  }
  return {
    available: false,
    messages: [],
    warnings: [NOWCODER_MESSAGE_LIMITATION_WARNING],
  };
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.nowcoderSync = {
    NOWCODER_MESSAGE_LIMITATION_WARNING,
    normalizeNowcoderMode,
    mergeNowcoderDeliverItems,
    paginateNowcoderItems,
    extractNowcoderMessages,
    classifyNowcoderMessageCenter,
  };
}

async function __orRunNowcoderSync() {
  const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const profileId = __ARGS__.profileId || "Profile 1";
  const deliverUrl = String(__ARGS__.deliverUrl || "https://www.nowcoder.com/jobs/mine/deliver");
  const syncMode = normalizeNowcoderMode(__ARGS__.mode);
  const targetLower = String(__ARGS__.targetCompany || "").trim().toLowerCase();
  const targetJobUrl = String(__ARGS__.targetJobUrl || "").trim();
  const targeted = Boolean(targetLower || targetJobUrl);
  const jobId = (() => {
    if (!targetJobUrl) return "";
    try {
      const url = new URL(targetJobUrl);
      if (!["https://www.nowcoder.com", "https://nowpick.nowcoder.com"].includes(url.origin)) return "";
      return url.pathname.match(/^\/jobs\/detail\/(\d+)\/?$/)?.[1] || url.searchParams.get("jobId") || "";
    } catch { return ""; }
  })();
  const matchesTarget = item => {
    const company = String(item.company_name || "").trim().toLowerCase();
    return (!targetLower || company.includes(targetLower)) &&
      (!targetJobUrl || Boolean(jobId && jobId === item.job_id));
  };
  const cursorIn = targeted || (__ARGS__.lastCursor?.sync_mode && __ARGS__.lastCursor.sync_mode !== syncMode)
    ? {} : __ARGS__.cursor ?? __ARGS__.lastCursor?.cursor ?? __ARGS__.lastCursor;
  const task = await taskSpace("nowcoder-sync-" + Date.now(), { profileId });
  const syncDeadline = Date.now() + 62000;
  let page;
  const wait = async (ms) => {
    if (page && typeof page.waitForTimeout === "function") await page.waitForTimeout(ms);
  };
  try {
    let deliver;
    try { deliver = new URL(deliverUrl); } catch {}
    if (deliver?.origin !== "https://www.nowcoder.com" || !/^\/jobs\/mine\/deliver\/?$/.test(deliver.pathname) ||
        deliver.username || deliver.password) {
      console.log('RESULT_JSON:{"status":"NOT_READY","items":[],"message":"牛客投递记录地址不在只读范围"}');
      return;
    }
    page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    if (typeof __orEnableResourceBlock === "function") {
      await __orEnableResourceBlock(page);
    }
    await page.goto(deliver.origin + deliver.pathname, { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(1800, 2500));

    const authCheck = await page.evaluate(() => {
      const url = location.href;
      const body = (document.body?.innerText || "").slice(0, 800);
      const isLogin = /\/login|passport/i.test(url) || (/登录\/注册/.test(body) && /手机验证码登录|扫码登录/.test(body));
      const isVerify = /请完成安全验证|滑动验证|拖动滑块|行为验证/.test(body);
      return { isLogin, isVerify, url };
    });

    if (authCheck.isLogin || authCheck.isVerify) {
      const status = authCheck.isVerify ? "VERIFICATION_REQUIRED" : "AUTH_EXPIRED";
      console.log("RESULT_JSON:" + JSON.stringify({
        status,
        taskSpaceId: null,
        url: authCheck.url.split(/[?#]/)[0],
        items: [],
        message: authCheck.isVerify ? "牛客网触发安全验证，已单平台熔断" : "牛客网登录态失效，请重新登录 Ego Profile 1",
      }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
      return;
    }

    const extractDeliver = async () => Promise.resolve(page.evaluate((includeHistory) => {
      const pad = (n) => String(n).padStart(2, "0");
      const d = new Date();
      const todayStr = d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate());
      const out = [];
      const seen = new Set();
      const anchors = [...document.querySelectorAll("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']")];
      for (const a of anchors) {
        const idm = a.href.match(/jobId=(\d+)/) || a.href.match(/\/jobs\/detail\/(\d+)/);
        if (!idm) continue;
        const jobId = idm[1];
        let card = a;
        for (let i = 0; i < 6 && card.parentElement; i++) {
          card = card.parentElement;
          const r = card.getBoundingClientRect();
          if (r.height > 60 && r.width > 400) break;
        }
        const text = (card.innerText || "").replace(/\s+/g, " ").trim();
        const dateM = text.match(/\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/);
        if (!dateM || (!includeHistory && !dateM[0].startsWith(todayStr))) continue;
        if (seen.has(jobId)) continue;
        seen.add(jobId);
        const titleEl = card.querySelector("a[href*='nowpick.nowcoder.com'], a[href*='/jobs/detail/']");
        const companyEl = card.querySelector("a[href*='/jobs/school/schedule/'], a[href*='/company/']");
        const stageM = text.match(/(简历待处理|简历初选|被查看|通过初筛|不合适|面试中|面试|笔试|Offer|已结束|待处理)/);
        const salaryM = text.match(/(\d+(?:\.\d+)?[Kk]-\d+(?:\.\d+)?[Kk]|\d+-\d+\/天|薪资面议)/);
        out.push({
          source: "deliver",
          job_id: jobId,
          company_name: (companyEl?.innerText || "").trim(),
          job_title: (titleEl?.innerText || "").replace(/\s+/g, " ").trim(),
          job_url: "https://www.nowcoder.com/jobs/detail/" + jobId,
          stage_text: stageM ? stageM[1] : "已投递",
          salary_range: salaryM ? salaryM[1] : "",
          last_msg: "",
          unread_count: 0,
        });
      }
      return out;
    }, syncMode === "full_history" || targeted)).catch(() => null);

    let deliverItems = [];
    let listComplete = false;
    let stale = 0;
    const deliverRounds = syncMode === "full_history" || targeted ? 8 : 1;
    const deadline = Math.min(syncDeadline, Date.now() + 10000);
    for (let round = 0; round < deliverRounds && Date.now() < deadline; round++) {
      const rows = await extractDeliver();
      if (!Array.isArray(rows)) break;
      const before = deliverItems.length;
      deliverItems = mergeNowcoderDeliverItems(deliverItems, rows);
      stale = deliverItems.length === before ? stale + 1 : 0;
      if (targeted && deliverItems.some(matchesTarget)) { listComplete = true; break; }
      if (stale >= 2) break;
      const scrolled = await Promise.resolve(page.evaluate(() => {
        const el = document.scrollingElement || document.documentElement;
        if (!el || typeof el.scrollHeight !== "number") return false;
        const before = Number(el.scrollTop) || 0;
        const height = el.clientHeight || 800;
        el.scrollTop = Math.min(el.scrollHeight - height, before + height);
        return el.scrollTop > before;
      })).catch(() => false);
      if (!scrolled) { listComplete = true; break; }
      await wait(500);
    }
    const pageInfo = paginateNowcoderItems(deliverItems.filter(matchesTarget), cursorIn, __ARGS__.maxItems);
    deliverItems = pageInfo.items;

    const gatherMessageSignals = async () => Promise.resolve(page.evaluate(() => {
      const visible = (e) => !e || e.offsetHeight > 0 || !e.className;
      const links = [...document.querySelectorAll("a[href],button,[role='button']")];
      let entry = "";
      for (const el of links) {
        const href = String(el.getAttribute?.("href") || el.href || "");
        const text = String(el.innerText || "").trim();
        if (/^\/(?:message|messages|im|chat|letter|notify)(?:\/|\?|$)/i.test(href) || /消息中心|私信|站内信/.test(text)) {
          entry = href;
          break;
        }
      }
      const rows = [...document.querySelectorAll(".message-session,.conversation-item,[data-conversation-id],.msg-item,[class*='message-item']")].filter(visible);
      const out = [];
      const seen = new Set();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const textEl = row.querySelector("[class*='content'],[class*='text'],.message-text,.msg-text") || row;
        const text = String(textEl.innerText || row.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1000);
        if (!text) continue;
        const cls = String(row.className || "");
        const senderAttr = String(row.dataset?.sender || "").toUpperCase();
        const isMine = senderAttr === "ME" || row.dataset?.self === "true" || /(?:^|\s)(?:self|mine|me|right|is-me)(?:\s|$)|--me/.test(cls);
        const sender = senderAttr === "HR" || senderAttr === "OTHER" ? "HR" : (isMine ? "ME" : "UNKNOWN");
        const id = String(row.dataset?.messageId || row.getAttribute?.("data-id") || row.id || ("nc-" + i));
        if (seen.has(id)) continue;
        seen.add(id);
        const time = String(row.querySelector("[class*='time'],[class*='date']")?.innerText || row.dataset?.time || "").trim();
        out.push({ id, sender, text, time });
      }
      return {
        url: String(location.href || ""),
        hostname: String(location.hostname || ""),
        hasMessageEntry: Boolean(entry),
        linkUrl: entry,
        hasMessageList: out.length > 0,
        rows: out,
      };
    })).catch(() => null);

    let msgSignals = targeted ? null : await gatherMessageSignals();
    let messageCheck = classifyNowcoderMessageCenter(msgSignals || {});
    if (!messageCheck.available && msgSignals?.linkUrl) {
      let safeUrl = "";
      try {
        const resolved = new URL(msgSignals.linkUrl, "https://www.nowcoder.com");
        if (resolved.origin === "https://www.nowcoder.com" &&
            /^\/(?:message|messages|im|chat|letter|notify)\/?$/i.test(resolved.pathname)) {
          safeUrl = resolved.origin + resolved.pathname;
        }
      } catch (_) {}
      if (safeUrl) {
        const navigated = await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: 8000 }).then(() => true).catch(() => false);
        if (navigated) {
          await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
          await page.waitForTimeout(randDelay(800, 1400)).catch(() => {});
          const after = await gatherMessageSignals();
          if (after) msgSignals = after;
          messageCheck = classifyNowcoderMessageCenter(msgSignals || {});
        }
      }
    }
    const warnings = messageCheck.available ? [] : [NOWCODER_MESSAGE_LIMITATION_WARNING];
    if (!listComplete) warnings.push("牛客投递列表未确认到底");
    if (targeted && !deliverItems.length) warnings.push("未找到目标岗位的投递记录");

    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OK",
      mode: syncMode,
      items: deliverItems,
      messages: messageCheck.messages,
      messageCenter: { available: messageCheck.available },
      warnings,
      cursor: pageInfo.cursor,
      hasMore: pageInfo.hasMore || !listComplete,
      historyComplete: listComplete && !pageInfo.hasMore && messageCheck.available,
    }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
  } finally {
    await task.finish({ keep: [] });
  }
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunNowcoderSync();
}
