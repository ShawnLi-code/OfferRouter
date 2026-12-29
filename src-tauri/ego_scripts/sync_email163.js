// 163 mailbox read-only sync with incremental cursor and bounded full-history pagination.
// Never opens a mail row or changes unread state; only reads visible row summaries and clicks folder/next.
// Pure helpers are exposed through globalThis.__OR_EGO_EXPORTS__.email163Sync.

function normalizeEmailMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function normalizeEmailCursor(cursor) {
  let obj = cursor;
  if (typeof cursor === "string" && cursor.trim()) {
    try { obj = JSON.parse(cursor); } catch (_) { obj = {}; }
  } else if (typeof cursor === "number") {
    obj = { page: cursor };
  } else if (Array.isArray(cursor)) {
    obj = { seen: cursor };
  }
  if (!obj || typeof obj !== "object") obj = {};
  const seenRaw = Array.isArray(obj) ? obj : Array.isArray(obj.seen) ? obj.seen : Array.isArray(obj.seenKeys) ? obj.seenKeys : [];
  const seen = [];
  const set = new Set();
  for (const item of seenRaw) {
    const key = typeof item === "string"
      ? item.trim().toLowerCase()
      : item && typeof item === "object"
        ? mailRowKey(item)
        : "";
    if (!key || set.has(key)) continue;
    set.add(key);
    seen.push(key);
  }
  return {
    page: Number.isFinite(Number(obj.page)) ? Math.max(1, Math.floor(Number(obj.page))) : 1,
    offset: Number.isSafeInteger(obj.offset) && obj.offset > 0 ? obj.offset : 0,
    seen,
    exhausted: Boolean(obj.exhausted),
  };
}

function mailRowKey(row) {
  if (!row) return "";
  return [
    String(row.sender || row.from || "").trim(),
    String(row.subject || "").trim(),
    String(row.date || row.time || "").trim(),
  ].join("|").toLowerCase();
}

function mergeMailRows(existing, incoming, options = {}) {
  const mode = normalizeEmailMode(options.mode);
  const seenSet = new Set((Array.isArray(options.seen) ? options.seen : []).map((k) => String(k).toLowerCase()));
  const staleThreshold = Math.max(1, Number(options.staleThreshold) || 5);
  const out = [];
  const outSeen = new Set();
  let staleRun = 0;
  let stoppedBySeen = false;
  for (const row of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!row) continue;
    const key = mailRowKey(row);
    if (!key || outSeen.has(key)) continue;
    if (mode === "incremental" && seenSet.size > 0 && seenSet.has(key)) {
      staleRun += 1;
      if (staleRun >= staleThreshold) {
        stoppedBySeen = true;
        break;
      }
      continue;
    }
    staleRun = 0;
    outSeen.add(key);
    out.push(row);
  }
  return {
    rows: out,
    keys: [...outSeen],
    stoppedBySeen,
    staleRun,
  };
}

function buildMailCursor(cursorInput, rows, pageNo, options = {}) {
  const prev = normalizeEmailCursor(cursorInput);
  const mode = normalizeEmailMode(options.mode);
  const seenSet = new Set(prev.seen);
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = mailRowKey(row);
    if (key) seenSet.add(key);
  }
  const seen = [...seenSet].slice(-1000);
  const exhausted = Boolean(options.exhausted);
  return {
    page: mode === "full_history" ? (exhausted ? 1 : Math.max(1, Number(pageNo) || 1) + 1) : 1,
    seen,
    exhausted,
    updatedAt: new Date().toISOString(),
  };
}

function extractMailRowsFromPlain(rows, limit = 30) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || out.length >= limit) continue;
    const sender = String(row.sender || row.from || "").trim();
    const subject = String(row.subject || row.title || "").trim();
    const date = String(row.date || row.time || "").trim();
    const snippet = String(row.snippet || row.preview || "").trim().slice(0, 140);
    const key = mailRowKey({ sender, subject, date });
    if (!key.replace(/\|/g, "") || seen.has(key)) continue;
    seen.add(key);
    out.push({ sender, subject, snippet, date, unread: Boolean(row.unread) });
  }
  return out;
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.email163Sync = {
    normalizeEmailMode,
    normalizeEmailCursor,
    mailRowKey,
    mergeMailRows,
    buildMailCursor,
    extractMailRowsFromPlain,
  };
}

async function __orRunEmail163Sync() {
  const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const profileId = __ARGS__.profileId || "Profile 1";
  const syncMode = normalizeEmailMode(__ARGS__.mode);
  const targetCompany = String(__ARGS__.targetCompany || "").trim().toLowerCase();
  const targetJobUrl = String(__ARGS__.targetJobUrl || "").trim();
  const cursorIn = normalizeEmailCursor(targetCompany || targetJobUrl ? {} :
    __ARGS__.cursor ?? __ARGS__.lastCursor?.cursor ?? __ARGS__.lastCursor);
  const task = await taskSpace("email163-sync-" + Date.now(), { profileId });
  const syncDeadline = Date.now() + 62000;
  let page;
  try {
    if (targetJobUrl) {
      console.log("RESULT_JSON:" + JSON.stringify({
        status: "NOT_READY", mode: syncMode, inbox: [], cursor: cursorIn, hasMore: false,
        historyComplete: false, warnings: ["邮件摘要无法核验目标岗位链接"], message: "邮件摘要无法核验目标岗位链接",
      }));
      return;
    }
    page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    if (typeof __orEnableResourceBlock === "function") {
      await __orEnableResourceBlock(page);
    }
    await page.goto("https://mail.163.com/", { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(2200, 3000));

    const authCheck = await page.evaluate(() => {
      const url = location.href;
      const body = (document.body?.innerText || "").slice(0, 900);
      const hasMainNav = /收件箱/.test(body) && (/草稿箱/.test(body) || /已发送/.test(body));
      const isVerify = /请完成安全验证|滑动验证|拖动滑块|安全校验/.test(body);
      // Only positive proof of a logged-out page counts. "URL is not main.jsp" alone also
      // happens while the page is still loading, which used to trip a false breaker.
      const loginForm = /扫码登录|密码登录|账号登录|手机验证码登录|注册新账号/.test(body);
      const loginUrl = /passport\.163\.com|\/login/i.test(url);
      const isLogin = !hasMainNav && (loginForm || loginUrl);
      const notReady = !hasMainNav && !isLogin && !isVerify;
      return { isLogin, isVerify, notReady, url, hasMainNav };
    });

    if (authCheck.isVerify || authCheck.isLogin || authCheck.notReady) {
      const status = authCheck.isVerify
        ? "VERIFICATION_REQUIRED"
        : authCheck.isLogin
          ? "AUTH_EXPIRED"
          : "NOT_READY";
      console.log("RESULT_JSON:" + JSON.stringify({
        status,
        taskSpaceId: null,
        url: authCheck.url.split(/[?#]/)[0],
        inbox: [],
        sentSubjects: [],
        draftSubjects: [],
        message: status === "VERIFICATION_REQUIRED"
          ? "163 邮箱触发安全验证，已单平台熔断"
          : status === "AUTH_EXPIRED"
            ? "163 邮箱登录态失效，请重新登录 Ego Profile 1"
            : "163 邮箱页面未就绪（未检测到登录页也未检测到邮箱主界面），本轮跳过，不熔断",
      }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
      return;
    }

    async function clickFolder(labelRegexStr) {
      const ok = await Promise.resolve(page.evaluate((reStr) => {
        const re = new RegExp(reStr);
        if (location.hostname !== "mail.163.com") return false;
        const folders = document.querySelectorAll("[role=treeitem],.nui-tree-item,.nui-tree-item-text,[data-folder-id],.nui-tree .nui-tree-item-label");
        for (const el of folders) {
          if (!re.test((el.innerText || "").replace(/\s+/g, ""))) continue;
          if (el.closest?.("form,a[href],button,input,[role=row],.rF0,[id^='_mail_list_item'],.nui-table-row,[class*='mail-item'],[class*='mail-body'],[contenteditable=true]")) continue;
          const rect = el.getBoundingClientRect();
          if (rect.x < 0 || rect.x >= 260 || rect.height <= 12 || rect.height >= 48) continue;
          el.click();
          return true;
        }
        return false;
      }, labelRegexStr)).catch(() => false);
      if (ok) await page.waitForTimeout(randDelay(1400, 2000)).catch(() => {});
      return ok;
    }

    async function readMailRows(limit = 30) {
      return Promise.resolve(page.evaluate((cap) => {
        const rows = [...document.querySelectorAll("[role='row'], .rF0, [id^='_mail_list_item'], .nui-table-row, [class*='mail-item']")];
        const out = [];
        const seen = new Set();
        for (const row of rows) {
          if (out.length >= cap) break;
          const r = row.getBoundingClientRect();
          if (r.height < 18 || r.width < 200) continue;
          const text = (row.innerText || "").trim();
          if (!text || text.length < 4) continue;
          const sender = (row.querySelector(".nui-user, .gI0, [title*='@'], [class*='from'], [class*='sender']")?.innerText || "").trim();
          const subject = (row.querySelector(".da0, .cG0, [class*='subject'], [class*='title']")?.innerText || "").trim();
          const date = (row.querySelector(".gJ0, [class*='date'], [class*='time']")?.innerText || "").trim();
          const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
          const resolvedSender = sender || lines[0] || "";
          const resolvedSubject = subject || lines[1] || lines[0] || "";
          const snippet = lines.slice(2).join(" ").slice(0, 140);
          const cls = String(row.className || "");
          const unread = /unread|bold|bB0/i.test(cls) || Boolean(row.querySelector("[class*='unread'], b"));
          const key = (resolvedSender + "|" + resolvedSubject + "|" + date).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ sender: resolvedSender, subject: resolvedSubject, snippet, date, unread });
        }
        return out;
      }, limit)).catch(() => null);
    }

    async function clickNextPage() {
      const clicked = await Promise.resolve(page.evaluate(() => {
        if (location.hostname !== "mail.163.com") return false;
        const candidates = document.querySelectorAll(".nui-page [role=button],.nui-page button,.pagination button,.next-page,.pagination-next,[class*='pagination-next']");
        for (const el of candidates) {
          if (!el.offsetHeight || el.closest?.("form,a[href],input,[type=submit],[role=row],.rF0,[id^='_mail_list_item'],.nui-table-row,[class*='mail-item'],[class*='mail-body'],[contenteditable=true]")) continue;
          const text = String(el.innerText || "").trim();
          const cls = String(el.className || "");
          const aria = String(el.getAttribute?.("aria-label") || el.title || "").trim();
          const next = /^(下一页|下页|next|›|>)$/i;
          if (!next.test(text || aria) || (aria && !next.test(aria))) continue;
          if (el.disabled || el.getAttribute?.("aria-disabled") === "true" || /disabled|is-disabled/.test(cls)) continue;
          if (typeof el.click === "function") {
            el.click();
            return true;
          }
        }
        return false;
      })).catch(() => false);
      return Boolean(clicked);
    }

    const warnings = [];
    const maxPages = Math.min(10, Math.max(1, Number(__ARGS__.maxPages) || (syncMode === "full_history" ? 5 : 1)));
    const staleThreshold = Math.min(50, Math.max(1, Number(__ARGS__.staleThreshold) || 5));
    const maxInboxRows = Math.max(1, Math.min(300, Math.floor(Number(__ARGS__.maxItems)) || 300,
      Math.floor(Number(__ARGS__.maxInboxRows)) || Number(__ARGS__.maxItems) || (syncMode === "full_history" ? 100 : 30)));
    const paginationDeadline = Math.min(syncDeadline, Date.now() + Math.min(30000, Math.max(2000, Number(__ARGS__.paginationBudgetMs) || 30000)));
    const startPage = syncMode === "full_history" && !cursorIn.exhausted ? cursorIn.page : 1;
    let pageNo = 1;
    let offset = 0;
    let inbox = [];
    let exhausted = false;
    let scannedPages = 0;
    const fingerprints = new Set();
    const opened = await clickFolder("^收件箱(?:\\(\\d+\\))?$");
    if (!opened) warnings.push("未确认收件箱导航，跳过读取");
    // A new task always opens at page one. Replay only verified next-page controls.
    for (let step = 0; opened && step < 20 && Date.now() < paginationDeadline; step++) {
      const rows = await readMailRows(1000);
      if (!rows) { warnings.push("收件箱列表读取失败"); break; }
      const key = JSON.stringify(rows.map(mailRowKey));
      if (fingerprints.has(key)) { warnings.push("邮件列表重复，停止翻页"); break; }
      fingerprints.add(key);
      if (pageNo >= startPage) {
        scannedPages++;
        const start = pageNo === startPage && syncMode === "full_history" ? cursorIn.offset : 0;
        const batch = rows.slice(start).filter(row => !targetCompany ||
          [row.sender, row.subject, row.snippet].some(value => value.toLowerCase().includes(targetCompany)));
        const merged = mergeMailRows(inbox, batch, { mode: syncMode, seen: cursorIn.seen, staleThreshold });
        inbox = merged.rows.slice(0, maxInboxRows);
        if (merged.rows.length > maxInboxRows) {
          offset = rows.indexOf(merged.rows[maxInboxRows]);
          break;
        }
        if (merged.stoppedBySeen) { exhausted = true; break; }
        if (scannedPages >= maxPages || inbox.length >= maxInboxRows) {
          pageNo++;
          break;
        }
      }
      if (Date.now() >= paginationDeadline) { pageNo++; break; }
      if (!await clickNextPage()) {
        exhausted = true;
        break;
      }
      pageNo++;
      await page.waitForTimeout(randDelay(1200, 1800)).catch(() => {});
    }
    const cursor = buildMailCursor(cursorIn, inbox, Math.max(0, pageNo - 1), { mode: syncMode, exhausted });
    if (!exhausted && syncMode === "full_history") {
      cursor.page = Math.max(pageNo, startPage);
      cursor.offset = pageNo === startPage && !scannedPages ? cursorIn.offset : offset;
    }
    const hasMore = !exhausted;
    const paginationComplete = exhausted;
    if (!exhausted && !warnings.length) warnings.push("本轮邮件扫描达到上限");
    const readFolder = async (label, limit) => {
      if (!opened || targetCompany || Date.now() >= syncDeadline || !await clickFolder(label)) return [];
      return await readMailRows(limit) || [];
    };
    const sentRows = await readFolder("^已发送(?:\\(\\d+\\))?$", 30);
    const draftRows = await readFolder("^草稿箱(?:\\(\\d+\\))?$", 20);

    console.log("RESULT_JSON:" + JSON.stringify({
      status: opened && (scannedPages || exhausted) ? "OK" : "NOT_READY",
      warnings,
      message: warnings.join("，"),
      historyComplete: paginationComplete,
      mode: syncMode,
      inbox,
      sentSubjects: sentRows.map((r) => ({ to: r.sender, subject: r.subject, date: r.date })),
      draftSubjects: draftRows.map((r) => ({ to: r.sender, subject: r.subject, date: r.date })),
      cursor,
      hasMore,
      paginationComplete,
      scannedPages,
    }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
  } finally {
    await task.finish({ keep: [] });
  }
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunEmail163Sync();
}
