// 51job apply/chat sync with list pagination, mode/targetCompany and read-only conversation history.
// Pure helpers are exposed through globalThis.__OR_EGO_EXPORTS__.job51Sync.

function normalizeJob51Mode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function job51RowKey(row) {
  if (!row) return "";
  if (row.source === "chat" && row.job_id) return "chat:" + row.job_id + "|" + row.recruiter_name;
  if (row.source === "my_apply") return "apply:" + String(row.job_id || row.job_url || row.job_title || "").toLowerCase();
  return [
    String(row.source || "chat"),
    String(row.company_name || ""),
    String(row.job_title || ""),
    String(row.recruiter_name || ""),
  ].join("|").toLowerCase();
}

function mergeJob51Rows(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const row of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!row) continue;
    const key = job51RowKey(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function paginateJob51Rows(rows, cursorInput, limit) {
  const list = Array.isArray(rows) ? rows : [];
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

function mergeJob51Messages(existing, incoming) {
  const incomingList = Array.isArray(incoming) ? incoming : [];
  const existingList = Array.isArray(existing) ? existing : [];
  const out = [];
  const seen = new Set();
  const keyOf = (m, index) => {
    const id = String(m?.id || "").trim();
    if (id) return "id:" + id;
    return "row:" + String(m?.sender || "") + "|" + String(m?.text || "") + "|" + String(m?.time || "") + "|" + index;
  };
  for (let i = 0; i < incomingList.length; i++) {
    const m = incomingList[i];
    const key = keyOf(m, i);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  for (let i = 0; i < existingList.length; i++) {
    const m = existingList[i];
    const key = keyOf(m, i);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

function extractJob51Messages(rows) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(rows) ? rows : []).length; i++) {
    const row = rows[i];
    if (!row) continue;
    const text = String(row.text ?? row.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const sender = row.sender === "ME" || row.mine === true || row.isSelf === true ? "ME" : "HR";
    const id = String(row.id || row.messageId || ("j51-" + (nodes.length - i)));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      sender,
      text,
      time: String(row.time || "").trim(),
    });
  }
  return out;
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.job51Sync = {
    normalizeJob51Mode,
    job51RowKey,
    mergeJob51Rows,
    paginateJob51Rows,
    mergeJob51Messages,
    extractJob51Messages,
  };
}

async function __orRunJob51Sync() {
  const profileId = __ARGS__.profileId || "Profile 1";
  const syncMode = normalizeJob51Mode(__ARGS__.mode);
  const targetLower = String(__ARGS__.targetCompany || "").trim().toLowerCase();
  const targetJobUrl = String(__ARGS__.targetJobUrl || "").trim();
  const targeted = Boolean(targetLower || targetJobUrl);
  const jobId = (() => {
    if (!targetJobUrl) return "";
    try {
      const url = new URL(targetJobUrl);
      if (url.origin !== "https://jobs.51job.com") return "";
      return url.pathname.match(/\/(\d{6,12})\.html$/i)?.[1] || url.searchParams.get("jobid") || "";
    } catch { return ""; }
  })();
  const matchesTarget = item => {
    const company = String(item.company_name || "").trim().toLowerCase();
    return (!targetLower || company.includes(targetLower)) &&
      (!targetJobUrl || Boolean(jobId && jobId === item.job_id));
  };
  const cursorIn = targeted || (__ARGS__.lastCursor?.sync_mode && __ARGS__.lastCursor.sync_mode !== syncMode)
    ? {} : __ARGS__.cursor ?? __ARGS__.lastCursor?.cursor ?? __ARGS__.lastCursor;
  const task = await taskSpace("job51-sync-" + Date.now(), { profileId });
  const syncDeadline = Date.now() + 62000;
  const wait = async (ms) => {
    if (typeof page !== "undefined" && typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(ms);
    }
  };
  let page;
  try {
    page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    if (typeof __orEnableResourceBlock === "function") await __orEnableResourceBlock(page);

    // Both navigation and evaluation can stall on the blank chat SPA.
    const read = async (chat, timeout) => {
      const url = chat ? "https://we.51job.com/pc/my/chat" : "https://i.51job.com/userset/my_apply.php";
      let timer;
      const load = async () => {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeout - 500 });
        const listDeadline = Math.min(syncDeadline, Date.now() + timeout - 500);
        const maxRounds = chat
          ? (syncMode === "full_history" || targeted ? 12 : 4)
          : (syncMode === "full_history" ? 6 : 1);
        let items = [];
        for (let round = 0; round < maxRounds && Date.now() < listDeadline; round++) {
          const snap = await page.evaluate(async ({ chat, url, mode }) => {
            const current = new URL(url);
            const visible = (e) => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
            const text = (node, sel) => node.querySelector(sel)?.innerText?.trim() || "";
            const seen = new Set();
            const end = Date.now() + (chat ? 2300 : 5000);
            let polls = 0;
            do {
              const body = document.body?.innerText || "";
              if (/滑动验证|安全验证|拖动滑块|访问验证|点击完成验证/.test(body.slice(0, 800)) ||
                  /^(阿里云.*安全验证|waf(?: challenge|拦截))/i.test(document.title)) return { status: "VERIFICATION_REQUIRED" };
              if (/^(login|passport)\.51job\.com$/.test(location.hostname) ||
                  /\/login(?:[/.]|$)/i.test(location.pathname) || /扫码登录|请先登录|密码登录|短信登录/.test(body.slice(0, 800))) {
                return { status: "AUTH_EXPIRED" };
              }
              if (location.origin !== current.origin || location.pathname !== current.pathname) return null;
              const rowsOut = [];
              if (!chat) {
                for (const row of document.querySelectorAll(".apox .e, .apply-list .item, [data-apply-id]")) {
                  if (!visible(row)) continue;
                  const link = row.querySelector("a.zhn, a[href*='jobs.51job.com/']");
                  if (!link?.href) continue;
                  const u = new URL(link.href);
                  const id = u.pathname.match(/\/(\d{6,12})\.html$/i)?.[1] || u.searchParams.get("jobid");
                  if (!/^https?:$/.test(u.protocol) || u.hostname !== "jobs.51job.com" || !/^\d{6,12}$/.test(id) || seen.has(id)) continue;
                  const company = text(row, ".gs, [class*='company'], a[href*='/co']");
                  const title = link.innerText.trim();
                  if (!company || !title) continue;
                  const status = text(row, ".status,.progress,.state,[class*='status']") || row.innerText;
                  const stage = status.match(/面试邀请|邀请面试|邀面试|有意向|已查阅|感兴趣|已被查看|被查看|已查看|不合适|已申请|已投递|停止招聘/)?.[0];
                  seen.add(id);
                  rowsOut.push({
                    source: "my_apply",
                    job_id: id,
                    company_name: company,
                    job_title: title,
                    job_url: u.origin + u.pathname + (u.pathname.endsWith(".html") ? "" : "?jobid=" + id),
                    stage_text: stage || "已申请",
                    last_msg_at: text(row, ".rq span,.date"),
                    last_msg: "",
                  });
                }
                if (rowsOut.length || /暂无申请记录|暂无投递记录|还没有申请过|没有符合条件的申请/.test(body)) {
                  return { items: rowsOut, atBottom: true };
                }
              } else {
                for (const row of document.querySelectorAll("[class*='chat-item'],[class*='session-item'],[class*='contact-item']")) {
                  if (!visible(row)) continue;
                  const company = text(row, "[class*='company']");
                  const title = text(row, "[class*='job'],[class*='position']");
                  const msg = text(row, "[class*='msg'],[class*='last-message']");
                  if (!company || !title || !msg) continue;
                  const n = parseInt(text(row, "[class*='unread'],[class*='badge']"), 10) || 0;
                  const key = [row.dataset?.jobId || "", company, title, text(row, "[class*='name']")].join("|").toLowerCase();
                  if (seen.has(key)) continue;
                  seen.add(key);
                  rowsOut.push({
                    source: "chat",
                    job_id: /^\d{6,12}$/.test(row.dataset?.jobId || "") ? row.dataset.jobId : "",
                    company_name: company,
                    job_title: title,
                    recruiter_name: text(row, "[class*='name']"),
                    last_msg: msg.slice(0, 300),
                    lastMessage: msg.slice(0, 300),
                    unread_count: n,
                    stage_text: n ? "HR回复" : "沟通中",
                    job_url: url,
                  });
                }
                if (rowsOut.length || /暂无会话|暂无聊天记录/.test(body)) {
                  const list = document.querySelector("[class*='chat-list'],[class*='session-list'],[class*='contact-list']");
                  let atBottom = true;
                  if (list && typeof list.scrollHeight === "number" && typeof list.scrollTop === "number") {
                    atBottom = (Number(list.scrollTop) || 0) + (Number(list.clientHeight) || 0) >= (Number(list.scrollHeight) || 0) - 2;
                  }
                  return { items: rowsOut, atBottom };
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 200));
            } while (++polls < 40 && Date.now() < end);
            return null;
          }, { chat, url, mode: syncMode });
          if (!snap) return null;
          if (snap.status) return { status: snap.status };
          if (!Array.isArray(snap.items)) return null;
          const beforeCount = items.length;
          items = mergeJob51Rows(items, snap.items);
          if (!chat) {
            if (syncMode !== "full_history" || snap.atBottom !== false) return { items };
          } else if (snap.atBottom !== false) {
            return { items };
          }
          if ((items.length === beforeCount && round > 0) || Date.now() >= listDeadline) return { items, incomplete: true };
          const scrolled = await Promise.resolve(page.evaluate(() => {
            const list = document.querySelector("[class*='chat-list'],[class*='session-list'],[class*='contact-list']");
            if (!list || typeof list.scrollHeight !== "number") return false;
            const before = Number(list.scrollTop) || 0;
            const max = Math.max(0, (Number(list.scrollHeight) || 0) - (Number(list.clientHeight) || 0));
            const next = Math.min(max, before + Math.max(400, (Number(list.clientHeight) || 600) * 0.8));
            list.scrollTop = next;
            if (typeof list.dispatchEvent === "function") {
              try { list.dispatchEvent(new Event("scroll")); } catch (_) {}
            }
            return next > before;
          })).catch(() => false);
          if (!scrolled) return { items, incomplete: true };
          await wait(500);
        }
        return items.length ? { items, incomplete: true } : null;
      };
      try {
        return await Promise.race([load(), new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeout); })]);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const readThread = async (item, budgetMs, threadDeadline) => {
      const key = (item.company_name + "|" + item.job_title + "|" + (item.recruiter_name || "")).toLowerCase();
      const opened = await Promise.resolve(page.evaluate(({ expectedKey, jobId }) => {
        if (location.origin !== "https://we.51job.com" || location.pathname !== "/pc/my/chat") return false;
        const visible = (e) => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
        const field = (row, sel) => row.querySelector(sel)?.innerText?.trim() || "";
        const rows = [...document.querySelectorAll("[class*='chat-item'],[class*='session-item'],[class*='contact-item']")].filter(visible);
        const matches = rows.filter(row => {
          const company = field(row, "[class*='company']");
          const title = field(row, "[class*='job'],[class*='position']");
          const name = field(row, "[class*='name']");
          const rowKey = (company + "|" + title + "|" + name).toLowerCase();
          return rowKey === expectedKey && (!jobId || row.dataset?.jobId === jobId);
        });
        if (matches.length !== 1) return false;
        const [row] = matches;
        if (row.closest?.("form,button,input,a[href],[role=button],[type=submit],[aria-disabled=true]") ||
            /投递|发送|登录|验证|提交|立即申请|打招呼/.test([row.getAttribute?.("aria-label"), row.title, row.className].join(" ")) ||
            /^(?:立即)?(?:投递|发送|登录|验证|提交|申请|打招呼)/.test((row.innerText || "").trim())) return false;
        row.click();
        return true;
      }, { expectedKey: key, jobId: item.job_id })).catch(() => false);
      if (!opened) return { opened: false, messages: [], historyComplete: false, reason: "OPEN_FAILED" };
      await wait(800);
      const full = syncMode === "full_history" || targeted;
      const maxRounds = full ? 10 : 4;
      const deadline = Math.min(threadDeadline, Date.now() + budgetMs);
      let mergedMessages = [];
      let lastSnapshot = null;
      let historyComplete = false;
      let stableKey = "";
      let stableCount = 0;
      for (let round = 0; round < maxRounds && Date.now() < deadline; round++) {
        const detail = await Promise.resolve(page.evaluate((expected) => {
          const header = document.querySelector("[class*='chat-header'],[class*='chat-title'],[class*='session-title'],[class*='conversation-title']");
          const headerText = (header?.innerText || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (!headerText || !headerText.includes(expected.company) ||
              !(headerText.includes(expected.title) || (expected.name && headerText.includes(expected.name)))) {
            return { mismatch: true };
          }
          const container = document.querySelector(".chat-message-list,.message-list,.chat-record-list,[class*='message-list'],[class*='chat-msg-list'],[class*='chat-record']");
          if (!container) return { messages: [], noContainer: true };
          const nodes = [...container.querySelectorAll("[class*='message-item'],[class*='msg-item'],[class*='im-message'],.message-item,.msg-item")]
            .filter((el) => el.offsetHeight > 0 || !el.className);
          const messages = [];
          const seen = new Set();
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            const textEl = el.querySelector("[class*='content'],[class*='text'],.message-text,.msg-text") || el;
            const text = (textEl.innerText || el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2000);
            if (!text) continue;
            const cls = String(el.className || "");
            const senderAttr = String(el.dataset?.sender || "").toUpperCase();
            const isMine = senderAttr === "ME" || senderAttr === "SELF" || el.dataset?.self === "true" ||
              /(?:^|\s)(?:self|mine|me|right|is-me)(?:\s|$)|--me/.test(cls);
            const sender = senderAttr === "HR" || senderAttr === "OTHER" ? "HR" : (isMine ? "ME" : "UNKNOWN");
            const id = String(el.dataset?.messageId || el.getAttribute?.("data-id") || el.id || ("j51-" + i));
            if (seen.has(id)) continue;
            seen.add(id);
            const time = String(el.querySelector("[class*='time'],[class*='date']")?.innerText || el.dataset?.time || "").trim();
            messages.push({ id, sender, text, time, mine: sender === "ME" });
          }
          const last = messages[messages.length - 1];
          const loadMore = container.querySelector?.(".load-more,[class*='load-more'],[data-load-more]") || null;
          const markedStart = Boolean(container.querySelector?.("[data-history-start=true],.no-more-message") || container.dataset?.historyComplete === "true");
          const scroller = container.closest?.("[class*='chat-content'],[class*='message-panel']") || container.parentElement || null;
          const scrollable = Boolean(scroller && typeof scroller.scrollTop === "number" && typeof scroller.scrollHeight === "number" && scroller.scrollHeight > (Number(scroller.clientHeight) || 0));
          return {
            messages,
            lastMessage: last?.text || "",
            lastSender: last ? last.sender : "UNKNOWN",
            historyComplete: markedStart && !loadMore,
            hasLoadMore: Boolean(loadMore),
            scrollable,
            atTop: scrollable ? (Number(scroller.scrollTop) || 0) <= 0 : true,
          };
        }, { company: String(item.company_name || "").toLowerCase(), title: String(item.job_title || "").toLowerCase(), name: String(item.recruiter_name || "").toLowerCase() })).catch(() => null);
        if (!detail) break;
        if (detail.mismatch) {
          lastSnapshot = detail;
          break;
        }
        lastSnapshot = detail;
        mergedMessages = mergeJob51Messages(mergedMessages, detail.messages || []);
        const msgKey = JSON.stringify(detail.messages || []);
        if (detail.historyComplete) {
          historyComplete = true;
          break;
        }
        if (msgKey === stableKey) stableCount += 1;
        else {
          stableKey = msgKey;
          stableCount = 0;
        }
        if (stableCount >= 2 || (stableCount >= 1 && (detail.noContainer || detail.scrollable === false || detail.atTop))) {
          historyComplete = !detail.hasLoadMore && !detail.noContainer && mergedMessages.length > 0 &&
            (detail.scrollable === false || detail.atTop === true);
          break;
        }
        const scrolled = await Promise.resolve(page.evaluate(() => {
          const container = document.querySelector(".chat-message-list,.message-list,.chat-record-list,[class*='message-list'],[class*='chat-msg-list'],[class*='chat-record']");
          if (!container) return false;
          const scroller = container.closest?.("[class*='chat-content'],[class*='message-panel']") || container.parentElement || null;
          if (!scroller || typeof scroller.scrollTop !== "number") return false;
          scroller.scrollTop = 0;
          if (typeof scroller.dispatchEvent === "function") {
            try { scroller.dispatchEvent(new Event("scroll")); } catch (_) {}
          }
          return true;
        })).catch(() => false);
        if (!scrolled) {
          if (stableCount >= 1) break;
          await wait(400);
        } else {
          await wait(500);
        }
      }
      if (lastSnapshot && !lastSnapshot.mismatch) {
        return {
          opened: true,
          messages: mergedMessages,
          historyComplete: Boolean(historyComplete),
          lastMessage: lastSnapshot.lastMessage || "",
          lastSender: lastSnapshot.lastSender || "UNKNOWN",
        };
      }
      return {
        opened: true,
        messages: mergedMessages,
        historyComplete: false,
        reason: lastSnapshot?.mismatch ? "MISMATCH" : "NO_MESSAGES",
      };
    };

    const apply = await read(false, 19000);
    const chatTimeout = syncMode === "full_history" || targeted ? 9000 : 5500;
    const chat = apply?.status ? null : await read(true, chatTimeout);
    const status = apply?.status || chat?.status;
    let result;
    if (status) {
      result = {
        status,
        items: [],
        taskSpaceId: null,
        message: status === "AUTH_EXPIRED" ? "请登录前程无忧" : "请在前程无忧完成人工验证",
      };
    } else {
      const warnings = [];
      if (!apply) warnings.push("申请记录未就绪");
      if (!chat) warnings.push("聊天页未就绪，保留已有会话状态");
      const records = (apply?.items || []).filter(matchesTarget);
      const selected = (chat?.items || []).filter(matchesTarget);
      if (targeted && !selected.length) warnings.push("未找到目标岗位的会话");
      const paged = paginateJob51Rows([...selected, ...records], cursorIn, __ARGS__.maxItems);
      const chatItems = paged.items.filter(item => item.source === "chat");
      for (const item of chatItems) {
        item.messages = [];
        item.historyComplete = false;
      }
      let limited = false;
      if (chat && chatItems.length) {
        const threadBudget = Math.max(2000, Number(__ARGS__.threadBudgetMs) || 25000);
        const threadDeadline = Math.min(syncDeadline, Date.now() + Math.min(30000, threadBudget));
        const maxThreads = Math.max(1, Math.min(30, chatItems.length, Number(__ARGS__.maxThreadThreads) || (syncMode === "full_history" || targeted ? 20 : 5)));
        let expanded = 0;
        for (const item of chatItems) {
          if (expanded >= maxThreads || Date.now() >= threadDeadline) {
            limited = true;
            paged.cursor.offset = selected.indexOf(chatItems[expanded]);
            warnings.push("聊天会话读取达到时间预算或数量上限，部分会话未展开");
            break;
          }
          expanded += 1;
          const thread = await readThread(item, Math.min(8000, threadDeadline - Date.now()), threadDeadline);
          item.messages = thread.messages || [];
          item.historyComplete = Boolean(thread.historyComplete);
          if (thread.lastMessage) {
            item.last_msg = thread.lastMessage;
            item.lastMessage = thread.lastMessage;
            item.last_sender = thread.lastSender;
          }
          if (!thread.opened) warnings.push("聊天会话未能展开：" + (item.company_name || item.recruiter_name || ""));
          else if (!thread.historyComplete) warnings.push("聊天会话历史未完整加载：" + (item.company_name || item.recruiter_name || ""));
        }
      }

      const applications = paged.items.filter(item => item.source === "my_apply");
      const items = [...applications, ...chatItems];
      if (chat?.incomplete) warnings.push("聊天列表未确认到底");
      result = {
        status: apply || chat?.items.length ? "OK" : "NOT_READY",
        mode: syncMode,
        items,
        warnings,
        message: warnings.join("，"),
        applyCount: apply ? applications.length : null,
        chatCount: chat ? chatItems.length : null,
        historyComplete: Boolean(apply && chat && !chat.incomplete && !paged.hasMore &&
          (!targeted || chatItems.length) && chatItems.every(item => item.historyComplete)),
        cursor: paged.cursor,
        hasMore: paged.hasMore || limited || Boolean(chat?.incomplete),
      };
    }
    console.log("RESULT_JSON:" + JSON.stringify(result).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
  } finally {
    await task.finish({ keep: [] });
  }
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunJob51Sync();
}
