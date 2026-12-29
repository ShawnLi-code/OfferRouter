// Liepin apply/contact sync. Contact drawer is opened read-only; never sends or acknowledges messages.
// Pure helpers are exposed through globalThis.__OR_EGO_EXPORTS__.liepinSync.

function normalizeLiepinMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function mergeLiepinItems(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const it of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!it) continue;
    const key = it.conversation_id
      ? "conv:" + String(it.conversation_id)
      : [
          String(it.source || ""),
          String(it.job_id || ""),
          String(it.company_name || ""),
          String(it.job_title || ""),
          String(it.recruiter_name || ""),
        ].join("|").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

function mergeLiepinMessages(existing, incoming) {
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

function paginateLiepinItems(items, cursorInput, limit) {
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

function extractLiepinMessages(rows) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(rows) ? rows : []).length; i++) {
    const row = rows[i];
    if (!row) continue;
    const text = String(row.text ?? row.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const sender = row.sender === "ME" || row.mine === true ? "ME" : "HR";
    const id = String(row.id || row.messageId || ("lp-" + (nodes.length - i)));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, sender, text, time: String(row.time || "").trim() });
  }
  return out;
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.liepinSync = {
    normalizeLiepinMode,
    mergeLiepinItems,
    mergeLiepinMessages,
    paginateLiepinItems,
    extractLiepinMessages,
  };
}

async function __orRunLiepinSync() {
  const syncMode = normalizeLiepinMode(__ARGS__.mode);
  const targetLower = String(__ARGS__.targetCompany || "").trim().toLowerCase();
  const targetJobUrl = String(__ARGS__.targetJobUrl || "").trim();
  const targeted = Boolean(targetLower || targetJobUrl);
  const jobId = (() => {
    if (!targetJobUrl) return "";
    try {
      const url = new URL(targetJobUrl);
      if (url.origin !== "https://www.liepin.com") return "";
      return url.pathname.match(/^\/(?:job|a)\/(\d+)\.shtml$/)?.[1] || "";
    } catch { return ""; }
  })();
  const matchesTarget = item => {
    const company = String(item.company_name || "").trim().toLowerCase();
    return (!targetLower || company.includes(targetLower)) &&
      (!targetJobUrl || Boolean(jobId && jobId === item.job_id));
  };
  const cursorIn = targeted || (__ARGS__.lastCursor?.sync_mode && __ARGS__.lastCursor.sync_mode !== syncMode)
    ? {} : __ARGS__.cursor ?? __ARGS__.lastCursor?.cursor ?? __ARGS__.lastCursor;
  const task = await taskSpace("liepin-sync-" + Date.now(), { profileId: __ARGS__.profileId || "Profile 1" });
  const syncDeadline = Date.now() + 62000;
  let page;
  const wait = async (ms) => {
    if (page && typeof page.waitForTimeout === "function") await page.waitForTimeout(ms);
  };
  try {
    page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    const url = "https://c.liepin.com/job/record/apply";
    const inspect = async (chat, mode) => page.evaluate(async (payload) => {
      const chat = typeof payload === "object" && payload !== null ? Boolean(payload.chat) : Boolean(payload);
      const visible = (e) => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
      const field = (row, s) => row.querySelector(s)?.innerText?.trim() || "";
      // The contact list renders the preview, but keeps direction, IDs and unread totals in React props.
      const prop = (row, key) => {
        let fiber = row[Object.keys(row).find((k) => /^__react(Fiber|InternalInstance)\$/.test(k))];
        for (let i = 0; fiber && i < 5; i++, fiber = fiber.return) {
          const value = fiber.memoizedProps?.[key];
          if (value) return value;
        }
      };
      const end = Date.now() + (chat ? 6000 : 8000);
      let opened = false;
      let polls = 0;
      do {
        const body = document.body?.innerText || "";
        if (/安全验证|滑动验证|拖动滑块|请完成验证|人机验证/.test(body.slice(0, 1200)) ||
            /\/(?:captcha|verify)(?:\/|$)/i.test(location.pathname)) return { status: "VERIFICATION_REQUIRED" };
        if (location.hostname === "passport.liepin.com" || /\/login(?:\/|$)/i.test(location.pathname) ||
            /扫码登录|请先登录/.test(body.slice(0, 1200))) return { status: "AUTH_EXPIRED" };
        if (location.origin !== "https://c.liepin.com" || location.pathname !== "/job/record/apply") return null;
        const items = [];
        if (!chat) {
          const seen = new Set();
          for (const row of document.querySelectorAll("li[class*='item--'],[data-apply-id]")) {
            if (!visible(row)) continue;
            const a = row.querySelector(".jobDetailBox a[href], [class*='jobDetailBox--'] a[href]");
            if (!a) continue;
            const u = new URL(a.href);
            const id = u.pathname.match(/^\/(?:job|a)\/(\d+)\.shtml$/)?.[1];
            if (u.origin !== "https://www.liepin.com" || !id || seen.has(id)) continue;
            const title = row.querySelector(".jobTitleBox > :first-child,[class*='jobTitleBox--'] > :first-child");
            const job_title = (title?.title || title?.innerText || "").trim();
            const company_name = field(row, ".companyName,[class*='companyName--']");
            const state = field(row, "[class*='status-box--'],[class*='job-end--']");
            const date = state.match(/\d{4}-\d\d-\d\d\s+\d\d:\d\d/)?.[0] || "";
            if (!job_title || !company_name || !state) continue;
            seen.add(id);
            items.push({
              source: "apply",
              job_id: id,
              company_name,
              job_title,
              job_url: u.origin + u.pathname,
              stage_text: state.replace(date, "").trim(),
              last_msg_at: date,
              applied_at: prop(row, "jobCard")?.applyInfo?.applyTime,
            });
          }
          if (items.length || /暂无投递记录|暂无应聘记录|还没有投递|暂无申请记录/.test(body)) return { items };
        } else {
          const rows = [...document.querySelectorAll(".im-ui-contact-list-item")].filter(visible);
          const seen = new Set();
          for (const row of rows) {
            const c = prop(row, "contact");
            if (!c?.oppositeImId || !c.company) continue;
            const conversation_id = String(c.oppositeImId);
            if (seen.has(conversation_id)) continue;
            seen.add(conversation_id);
            const last_sender = !c.latestMsgSendImId ? "UNKNOWN" :
              c.latestMsgSendImId === c.oppositeImId ? "HR" : c.latestMsgSendImId === c.imId ? "ME" : "UNKNOWN";
            items.push({
              source: "chat",
              conversation_id,
              company_name: c.company.trim(),
              recruiter_name: c.name || "",
              job_id: String(c.jobId || ""),
              job_title: c.jobTitle || "",
              last_sender,
              last_msg: field(row, ".im-ui-last-message").slice(0, 300),
              lastMessage: field(row, ".im-ui-last-message").slice(0, 300),
              unread_count: Number(c.unReadCnt) || 0,
              last_msg_at: Number.isFinite(c.latestMsgTime) ? new Date(c.latestMsgTime).toISOString() : "",
            });
          }
          if (items.length) return { items, incomplete: items.length < rows.length };
          const list = document.querySelector(".im-ui-contact-list-wrapper");
          if (list && /暂无会话|暂无消息|暂无联系人|暂无沟通/.test(list.innerText)) return { items };
          const entry = document.querySelector(".im-ui-basic-entry.im-ui-basic-entry-c");
          if (!opened && !list && entry && !entry.classList.contains("active") &&
              !entry.closest?.("form,button,input,a[href],[role=button],[type=submit],[aria-disabled=true]") &&
              !/(?:投递|发送|登录|验证|提交|立即申请|打招呼)/.test([entry.getAttribute?.("aria-label"), entry.title, entry.className].join(" ")) &&
              !/^(?:立即)?(?:投递|发送|登录|验证|提交|申请|打招呼)/.test((entry.innerText || "").trim())) {
            opened = true;
            entry.click();
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      } while (++polls < 40 && Date.now() < end);
      return null;
    }, { chat, mode: mode || "incremental" });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 18000 }).catch(() => {});
    const apply = await inspect(false, syncMode).catch(() => null);
    let chat = apply?.status ? null : await inspect(true, syncMode).catch(() => null);

    if (!apply?.status && chat && !chat.status && (syncMode === "full_history" || targeted)) {
      const listRounds = Math.max(1, Math.min(20, Number(__ARGS__.listScrollRounds) || 8));
      const listDeadline = Math.min(syncDeadline - 6500, Date.now() + Math.min(15000, Math.max(1500, Number(__ARGS__.listBudgetMs) || 12000)));
      let reachedEnd = false;
      for (let round = 0; round < listRounds && Date.now() < listDeadline; round++) {
        const scrolled = await Promise.resolve(page.evaluate(() => {
          const wrapper = document.querySelector(".im-ui-contact-list-wrapper");
          if (!wrapper || typeof wrapper.scrollHeight !== "number" || typeof wrapper.scrollTop !== "number") return false;
          const before = Number(wrapper.scrollTop) || 0;
          const max = Math.max(0, (Number(wrapper.scrollHeight) || 0) - (Number(wrapper.clientHeight) || 0));
          const next = Math.min(max, before + Math.max(300, (Number(wrapper.clientHeight) || 500) * 0.8));
          wrapper.scrollTop = next;
          if (typeof wrapper.dispatchEvent === "function") {
            try { wrapper.dispatchEvent(new Event("scroll")); } catch (_) {}
          }
          return next > before;
        })).catch(() => false);
        if (!scrolled) { reachedEnd = true; break; }
        await wait(500);
        const more = await inspect(true, syncMode).catch(() => null);
        if (more?.status) { chat = more; break; }
        if (!more) break;
        if (Array.isArray(more.items) && more.items.length) {
          const beforeLen = chat.items.length;
          chat.items = mergeLiepinItems(chat.items, more.items);
          chat.incomplete ||= Boolean(more.incomplete);
          if (chat.items.length === beforeLen) break;
        } else break;
      }
      if (!reachedEnd) chat.incomplete = true;
    }

    const status = apply?.status || chat?.status;
    let result;
    if (status) {
      result = {
        status,
        url,
        taskSpaceId: null,
        message: status === "AUTH_EXPIRED" ? "请登录猎聘" : "请在猎聘完成人工验证",
      };
    } else {
      const warnings = [];
      if (!apply) warnings.push("猎聘投递记录未就绪");
      if (!chat || chat.incomplete) warnings.push("猎聘会话列表未完整加载");
      const records = apply?.items || [];
      const allContacts = mergeLiepinItems([], chat?.items || []);
      const merged = [...records];
      for (const c of allContacts) {
        // A recruiter's title is not a job title. Only infer a missing job for a unique
        // company pair with a recent application and a corresponding contact timestamp.
        const candidates = records.filter((r) => {
          if (c.job_id) return r.job_id === c.job_id;
          if (c.company_name !== r.company_name) return false;
          if (c.job_title) return c.job_title === r.job_title;
          const delta = Date.parse(c.last_msg_at) - r.applied_at;
          return delta >= -2000 && delta <= 3600000 &&
            allContacts.filter((x) => x.company_name === c.company_name).length === 1;
        });
        if (candidates.length === 1 && !candidates[0].conversation_id) {
          const r = candidates[0];
          Object.assign(r, c, { job_id: r.job_id, job_title: r.job_title, company_name: r.company_name });
        } else merged.push(c);
      }
      const selected = merged.filter(matchesTarget);
      const paged = paginateLiepinItems(selected, cursorIn, __ARGS__.maxItems);
      const items = paged.items;
      const contacts = items.filter(item => item.conversation_id);
      if (targeted && !contacts.length) warnings.push("未找到目标岗位的会话");
      for (const item of contacts) {
        item.messages = [];
        item.historyComplete = false;
      }
      let limited = false;
      const shouldExpand = syncMode === "full_history" || targeted;
      let expandedCount = 0;
      if (chat && contacts.length && shouldExpand) {
        const threadBudget = Math.max(2000, Number(__ARGS__.threadBudgetMs) || 30000);
        const threadDeadline = Math.min(syncDeadline, Date.now() + Math.min(30000, threadBudget));
        const maxThreads = Math.max(1, Math.min(30, contacts.length, Number(__ARGS__.maxThreadThreads) || (syncMode === "full_history" ? 15 : 3)));
        for (const contact of contacts) {
          if (expandedCount >= maxThreads || Date.now() >= threadDeadline) {
            limited = true;
            paged.cursor.offset = selected.indexOf(contacts[expandedCount]);
            warnings.push("猎聘会话读取达到时间预算或数量上限，部分会话未展开");
            break;
          }
          expandedCount += 1;
          const expected = {
            conversation_id: String(contact.conversation_id || ""),
            company: String(contact.company_name || "").toLowerCase(),
            name: String(contact.recruiter_name || "").toLowerCase(),
          };
          const opened = await Promise.resolve(page.evaluate((target) => {
            if (location.origin !== "https://c.liepin.com" || location.pathname !== "/job/record/apply") return false;
            const visible = (e) => e.offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden";
            const prop = (row, key) => {
              let fiber = row[Object.keys(row).find((k) => /^__react(Fiber|InternalInstance)\$/.test(k))];
              for (let i = 0; fiber && i < 5; i++, fiber = fiber.return) {
                const value = fiber.memoizedProps?.[key];
                if (value) return value;
              }
            };
            const rows = [...document.querySelectorAll(".im-ui-contact-list-item")].filter(visible);
            for (const row of rows) {
              const c = prop(row, "contact");
              const conv = c?.oppositeImId ? String(c.oppositeImId) : "";
              const company = String(c?.company || row.querySelector("[class*='company']")?.innerText || "").trim().toLowerCase();
              const name = String(c?.name || row.querySelector("[class*='name']")?.innerText || "").trim().toLowerCase();
              const matched = target.conversation_id
                ? conv === target.conversation_id
                : Boolean(company && (company === target.company || company.includes(target.company)) &&
                    (!target.name || !name || name === target.name || name.includes(target.name)));
              if (matched) {
                if (typeof row.click === "function" && !row.closest?.("form,button,input,a[href],[role=button],[type=submit],[aria-disabled=true]") &&
                    !/(?:投递|发送|登录|验证|提交|立即申请|打招呼)/.test([row.getAttribute?.("aria-label"), row.title, row.className].join(" ")) &&
                    !/^(?:立即)?(?:投递|发送|登录|验证|提交|申请|打招呼)/.test((row.innerText || "").trim())) {
                  row.click();
                  return true;
                }
                return false;
              }
            }
            return false;
          }, expected)).catch(() => false);
          if (!opened) {
            contact.messages = [];
            contact.historyComplete = false;
            warnings.push("猎聘会话未能展开：" + (contact.company_name || contact.recruiter_name || ""));
            continue;
          }
          await wait(800);
          const maxRounds = syncMode === "full_history" ? 8 : 4;
          let mergedMessages = [];
          let lastSnapshot = null;
          let historyComplete = false;
          let stableKey = "";
          let stableCount = 0;
          for (let round = 0; round < maxRounds && Date.now() < threadDeadline; round++) {
            const detail = await Promise.resolve(page.evaluate((target) => {
              const header = document.querySelector(".im-ui-chat-header,.im-ui-chat-title,[class*='chat-header'],[class*='conversation-header']");
              const headerText = (header?.innerText || "").replace(/\s+/g, " ").trim().toLowerCase();
              if (!headerText || !headerText.includes(target.company) || (target.name && !headerText.includes(target.name))) {
                return { mismatch: true };
              }
              const container = document.querySelector(".im-ui-chat-message-list,.im-ui-message-list,.im-chat-message-list,.chat-message-list,[class*='message-list'],[class*='chat-record']");
              if (!container) return { messages: [], noContainer: true };
              const nodes = [...container.querySelectorAll("[class*='message-item'],[class*='msg-item'],.im-message,.im-ui-message")]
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
                const id = String(el.dataset?.messageId || el.getAttribute?.("data-id") || el.id || ("lp-" + i));
                if (seen.has(id)) continue;
                seen.add(id);
                const time = String(el.querySelector("[class*='time'],[class*='date']")?.innerText || el.dataset?.time || "").trim();
                messages.push({ id, sender, text, time, mine: sender === "ME" });
              }
              const last = messages[messages.length - 1];
              const loadMore = container.querySelector?.(".load-more,[class*='load-more'],[data-load-more]") || null;
              const markedStart = Boolean(container.querySelector?.("[data-history-start=true],.no-more-message") || container.dataset?.historyComplete === "true");
              const scroller = container.closest?.("[class*='chat-content'],[class*='message-panel'],[class*='chat-panel']") || container.parentElement || null;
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
            }, expected)).catch(() => null);
            if (!detail) break;
            if (detail.mismatch) {
              lastSnapshot = detail;
              break;
            }
            lastSnapshot = detail;
            mergedMessages = mergeLiepinMessages(mergedMessages, detail.messages || []);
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
              const container = document.querySelector(".im-ui-chat-message-list,.im-ui-message-list,.im-chat-message-list,.chat-message-list,[class*='message-list'],[class*='chat-record']");
              if (!container) return false;
              const scroller = container.closest?.("[class*='chat-content'],[class*='message-panel'],[class*='chat-panel']") || container.parentElement || null;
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
            contact.messages = mergedMessages;
            contact.historyComplete = Boolean(historyComplete);
            if (lastSnapshot.lastMessage) {
              contact.last_msg = lastSnapshot.lastMessage;
              contact.lastMessage = lastSnapshot.lastMessage;
              contact.last_sender = lastSnapshot.lastSender || contact.last_sender;
            }
            if (!historyComplete) warnings.push("猎聘会话历史未完整加载：" + (contact.company_name || contact.recruiter_name || ""));
          } else {
            contact.messages = [];
            contact.historyComplete = false;
            warnings.push("猎聘会话切换未确认：" + (contact.company_name || contact.recruiter_name || ""));
          }
        }
      }
      const historyComplete = Boolean(apply && chat && !chat.incomplete && !paged.hasMore &&
        (!targeted || contacts.length) && contacts.every(item => item.historyComplete));

      result = {
        status: apply || contacts.length ? "OK" : "NOT_READY",
        mode: syncMode,
        items,
        warnings,
        message: warnings.join("，"),
        applyCount: apply ? items.filter(item => records.includes(item)).length : null,
        chatCount: chat ? contacts.length : null,
        historyComplete,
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
  await __orRunLiepinSync();
}
