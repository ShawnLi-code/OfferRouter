// BOSS chat list sync with incremental cursor truncation and full-history deep reads.
// Pure pagination/merge helpers are exposed through globalThis.__OR_EGO_EXPORTS__.bossSync.

function normalizeBossSyncMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  return value === "full_history" || value === "full" ? "full_history" : "incremental";
}

function normalizeBossCursor(cursor) {
  let obj = cursor;
  if (typeof cursor === "string" && cursor.trim()) {
    try { obj = JSON.parse(cursor); } catch (_) { obj = {}; }
  } else if (typeof cursor === "number") {
    obj = { offset: cursor };
  }
  if (!obj || typeof obj !== "object") obj = {};
  const seenRaw = Array.isArray(obj.seen)
    ? obj.seen
    : Array.isArray(obj.seenKeys)
      ? obj.seenKeys
      : Array.isArray(obj.keys)
        ? obj.keys
        : [];
  const map = new Map();
  for (const item of seenRaw) {
    let entry = null;
    if (typeof item === "string" && item.trim()) {
      entry = { key: item.trim().toLowerCase(), fingerprint: "" };
    } else if (item && typeof item === "object") {
      const key = String(item.key || item.id || "").trim().toLowerCase();
      if (!key) continue;
      entry = {
        key,
        fingerprint: String(item.fingerprint ?? item.last_msg ?? item.lastMsg ?? ""),
      };
    }
    if (entry) map.set(entry.key, entry);
  }
  return {
    offset: Number.isFinite(Number(obj.offset)) ? Math.max(0, Math.floor(Number(obj.offset))) : 0,
    seen: [...map.values()],
    updatedAt: String(obj.updatedAt || ""),
  };
}

function pickBossListTime(vueData = {}, domText = "") {
  const candidates = [
    vueData?.lastMsgTime,
    vueData?.lastTime,
    vueData?.lastMessageTime,
    vueData?.updateTime,
    domText,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function bossChatKey(ch) {
  const external = String(ch?.external_id || "").trim();
  if (external) return external.toLowerCase();
  return [
    String(ch?.company_name || "").trim(),
    String(ch?.job_title || "").trim(),
    String(ch?.recruiter_name || "").trim(),
  ].join("|").toLowerCase();
}

function bossChatFingerprint(ch) {
  return [
    String(ch?.last_msg || "").trim(),
    Number(ch?.unread_count || 0),
    ch?.hr_replied ? 1 : 0,
  ].join("|");
}

function mergeBossChatSnapshots(existing, incoming, limit = 2000) {
  const map = new Map();
  for (const ch of Array.isArray(existing) ? existing : []) {
    if (!ch) continue;
    const key = bossChatKey(ch);
    if (!map.has(key)) map.set(key, ch);
  }
  for (const ch of Array.isArray(incoming) ? incoming : []) {
    if (!ch) continue;
    const key = bossChatKey(ch);
    if (map.has(key)) {
      const prev = map.get(key);
      map.set(key, { ...prev, ...ch, domIdx: ch.domIdx !== undefined ? ch.domIdx : prev.domIdx });
    } else {
      map.set(key, ch);
    }
  }
  const out = [...map.values()];
  const cap = Number(limit);
  return Number.isFinite(cap) && cap > 0 ? out.slice(0, cap) : out;
}

function matchBossTarget(chat, target = {}) {
  if (!chat) return false;
  const company = String(target.targetCompany || target.companyName || "").trim().toLowerCase();
  const jobUrl = String(target.targetJobUrl || "").trim();
  if (company) {
    const cname = String(chat.company_name || "").trim().toLowerCase();
    if (!cname || !(cname === company || cname.includes(company) || company.includes(cname))) return false;
  }
  if (jobUrl) {
    let wantedId = "";
    try { if (new URL(jobUrl).origin !== "https://www.zhipin.com") return false; } catch { return false; }
    const detailMatch = jobUrl.match(/\/job_detail\/([A-Za-z0-9_-]+)\.html/i);
    if (detailMatch) wantedId = detailMatch[1];
    if (!wantedId) {
      try {
        const u = new URL(jobUrl);
        wantedId = String(u.searchParams.get("jobId") || u.searchParams.get("encryptJobId") || "");
      } catch (_) {}
    }
    const ext = String(chat.external_id || "").trim();
    if (wantedId) {
      if (!ext || ext !== wantedId) return false;
    } else {
      const chatUrl = String(chat.job_url || "");
      if (!chatUrl || chatUrl !== jobUrl) return false;
    }
  }
  return Boolean(company || jobUrl);
}

function selectBossChats(rows, options = {}) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const target = {
    targetCompany: options.targetCompany,
    targetJobUrl: options.targetJobUrl,
    companyName: options.companyName,
  };
  if (target.targetCompany || target.targetJobUrl) {
    return list.filter((ch) => matchBossTarget(ch, target));
  }
  if (normalizeBossSyncMode(options.mode) === "incremental") {
    return list.filter((ch) =>
      Number(ch.unread_count || 0) > 0 || ch.hr_replied === true || Number(ch.relation_type || 0) === 1
    );
  }
  return list;
}

function applyBossCursorPagination(chats, cursorInput, options = {}) {
  const list = Array.isArray(chats) ? chats.filter(Boolean) : [];
  const mode = normalizeBossSyncMode(options.mode);
  const cursor = normalizeBossCursor(cursorInput);
  const limit = Math.max(1, Number(options.limit) || list.length || 1);
  const staleThreshold = Math.max(1, Number(options.staleThreshold) || 3);
  const seenMap = new Map();
  for (const entry of cursor.seen) seenMap.set(entry.key, entry);

  const out = [];
  let stoppedByCursor = false;
  let staleRun = 0;
  let skippedSeen = 0;
  let offset = 0;
  let hasMore = false;

  if (mode === "full_history") {
    const start = Math.min(cursor.offset, list.length);
    for (let i = start; i < list.length && out.length < limit; i++) out.push(list[i]);
    offset = start + out.length;
    hasMore = offset < list.length;
  } else {
    for (const ch of list) {
      const key = bossChatKey(ch);
      const fingerprint = bossChatFingerprint(ch);
      const prev = seenMap.get(key);
      const unchanged = Boolean(prev && (!prev.fingerprint || prev.fingerprint === fingerprint));
      if (unchanged) {
        skippedSeen += 1;
        staleRun += 1;
        if (staleRun >= staleThreshold) {
          stoppedByCursor = true;
          break;
        }
        continue;
      }
      staleRun = 0;
      if (out.length >= limit) {
        hasMore = true;
        break;
      }
      out.push(ch);
    }
    offset = 0;
  }

  const seenOut = new Map(seenMap);
  for (const ch of out) {
    const key = bossChatKey(ch);
    seenOut.set(key, { key, fingerprint: bossChatFingerprint(ch) });
  }
  return {
    chats: out,
    cursor: {
      offset,
      seen: [...seenOut.values()].slice(-2000),
      updatedAt: new Date().toISOString(),
    },
    hasMore,
    stoppedByCursor,
    skippedSeen,
    staleRun,
  };
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.bossSync = {
    normalizeBossSyncMode,
    normalizeBossCursor,
    bossChatKey,
    bossChatFingerprint,
    mergeBossChatSnapshots,
    matchBossTarget,
    selectBossChats,
    applyBossCursorPagination,
    pickBossListTime,
  };
}

async function __orRunBossSync() {
  const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const profileId = __ARGS__.profileId || "Profile 1";
  const maxItems = Math.min(300, Math.max(1, Number(__ARGS__.maxItems) || 300));
  const syncMode = normalizeBossSyncMode(__ARGS__.mode);
  const cursorInput = __ARGS__.cursor ?? __ARGS__.lastCursor?.cursor ?? __ARGS__.lastCursor;
  const targetCompany = String(__ARGS__.targetCompany || "").trim();
  const targetJobUrl = String(__ARGS__.targetJobUrl || "").trim();
  const targetProvided = Boolean(targetCompany || targetJobUrl);
  const staleThreshold = Math.min(20, Math.max(1, Number(__ARGS__.staleThreshold) || 3));
  const task = await taskSpace("boss-sync-chats-" + Date.now(), { profileId });
  const syncDeadline = Date.now() + 62000;
  try {
    const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
    if (typeof __orEnableResourceBlock === "function") {
      await __orEnableResourceBlock(page);
    }
    await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(randDelay(2200, 3200));

    const authStatus = await page.evaluate(() => {
      const body = (document.body?.innerText || "").slice(0, 600);
      if (/verify-slider|security-check|\/security(?:\/|$)/i.test(location.pathname)
          || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常/.test(body)) return "VERIFICATION_REQUIRED";
      if (/\/web\/user(?:\/|$)|\/login/i.test(location.pathname)
          || /扫码登录|手机号登录|密码登录/.test(body)) return "AUTH_EXPIRED";
      return "";
    });
    if (authStatus) {
      const url = "https://www.zhipin.com/web/geek/chat";
      console.log("RESULT_JSON:" + JSON.stringify({
        status: authStatus,
        taskSpaceId: null,
        url,
        chats: [],
        message: "同步 Boss 沟通列表需要登录或安全验证，请在 Ego 完成后重试",
      }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
      return;
    }

    const extractRows = async () => Promise.resolve(page.evaluate(({ limit }) => {
      const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content, .geek-item, [class*='friend-item']")];
      const seen = new Set();
      const out = [];
      const pickTime = (vals) => {
        for (const value of vals) {
          if (typeof value === "number" && Number.isFinite(value)) return String(value);
          if (typeof value === "string" && value.trim()) return value.trim();
        }
        return "";
      };
      for (let nodeIdx = 0; nodeIdx < nodes.length; nodeIdx++) {
        const el = nodes[nodeIdx];
        if (out.length >= limit) break;
        const li = el.closest("li") || el.parentElement;
        const vue = li?.__vue__ || el.__vue__ || {};
        const vueData = vue._props?.source || vue.data || vue.source || vue.friend || {};
        const nameSpan = (el.querySelector(".name-text")?.innerText || "").trim();
        const boxSpans = [...el.querySelectorAll(".name-box > span")]
          .map((s) => (s.innerText || "").trim())
          .filter(Boolean);
        const domCompany = boxSpans.find((t) => t && t !== nameSpan && !/^(?:HR|招聘者|经理|主管|总监|CEO|CTO|人事)$/i.test(t)) || "";
        const companyName = String(vueData.brandName || vueData.companyName || domCompany || "").trim();
        const jobTitle = String(vueData.sourceTitle || vueData.positionName || vueData.jobName || vueData.title || "").trim();
        const recruiterName = String(vueData.name || vueData.geekName || nameSpan || "HR").trim();
        const lastMsg = String(vueData.lastText || vueData.lastMsg || el.querySelector(".last-msg-text")?.innerText || "").trim();
        const domTimeText = String(el.querySelector(".time, .last-time, .friend-time, [class*='time-text']")?.innerText || "").trim();
        const lastMsgAtRaw = pickTime([
          vueData.lastMsgTime,
          vueData.lastTime,
          vueData.lastMessageTime,
          vueData.updateTime,
          domTimeText,
        ]);
        const lastMsgAt = lastMsgAtRaw;
        const externalId = String(vueData.encryptJobId || "").trim();
        const hrReplied = vueData.lastIsSelf === false || vueData.lastIsSelf === 0;
        const unreadCount = Number(vueData.unreadCount || 0);
        const relationType = Number(vueData.relationType || 0);
        const lines = (el.innerText || "").split(/\n+/).map((x) => x.trim()).filter(Boolean);
        const key = (externalId || (companyName + "|" + jobTitle + "|" + recruiterName)).toLowerCase();
        if (!companyName && !lines.length) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          domIdx: nodeIdx,
          list_order: nodeIdx,
          external_id: externalId,
          peer: String(vueData.encryptUid || vueData.encryptBossId || vueData.uid || ""),
          company_name: companyName,
          job_title: jobTitle,
          salary_range: String(vueData.salaryDesc || "").trim(),
          city: String(vueData.locationName || "").trim(),
          recruiter_name: recruiterName,
          last_msg: lastMsg,
          last_msg_at: lastMsgAt,
          last_msg_at_raw: lastMsgAtRaw,
          hr_replied: hrReplied,
          unread_count: unreadCount,
          relation_type: relationType,
          raw_text: lines.join(" | ").slice(0, 140),
        });
      }
      return out;
    }, { limit: Math.min(2000, Math.max(maxItems * 2, 200)) })).catch(() => []);

    const scrollList = async () => Promise.resolve(page.evaluate(() => {
      const boxes = [...document.querySelectorAll(".user-list, .chat-user, .geek-list, .user-list-content, [class*='user-list']")];
      const box = boxes.find((b) => b && typeof b.scrollHeight === "number" && b.scrollHeight > (Number(b.clientHeight) || 0));
      if (!box) return { scrolled: false, atBottom: true };
      const before = Number(box.scrollTop) || 0;
      const max = Math.max(0, (Number(box.scrollHeight) || 0) - (Number(box.clientHeight) || 0));
      const step = Math.max(400, Math.floor((Number(box.clientHeight) || 600) * 0.8));
      const next = Math.min(max, before + step);
      box.scrollTop = next;
      if (typeof box.dispatchEvent === "function") {
        try { box.dispatchEvent(new Event("scroll")); } catch (_) {}
      }
      return { scrolled: next > before, atBottom: next >= max - 2 };
    })).catch(() => null);

    const scrollRounds = Math.min(40, Math.max(1, Number(__ARGS__.listScrollRounds) || (syncMode === "full_history" || targetProvided ? 20 : 3)));
    const listBudgetMs = Math.max(1000, Number(__ARGS__.listBudgetMs) || (syncMode === "full_history" || targetProvided ? 20000 : 6000));
    const listDeadline = Math.min(syncDeadline, Date.now() + Math.min(20000, listBudgetMs));
    let staleRounds = 0;
    let rawRows = [];
    let reachedBottom = false;
    let cursorResult = null;
    const targetForSelect = { targetCompany, targetJobUrl };
    const cursorForPagination = targetProvided || (__ARGS__.lastCursor?.sync_mode && __ARGS__.lastCursor.sync_mode !== syncMode)
      ? {} : cursorInput;

    for (let round = 0; round < scrollRounds && Date.now() < listDeadline; round++) {
      const beforeCount = rawRows.length;
      const snapRows = await extractRows();
      if (Array.isArray(snapRows) && snapRows.length) {
        rawRows = mergeBossChatSnapshots(rawRows, snapRows, 2000);
      }
      staleRounds = rawRows.length === beforeCount ? staleRounds + 1 : 0;
      if (staleRounds >= 2) break;
      const selected = selectBossChats(rawRows, { mode: syncMode, ...targetForSelect });
      cursorResult = applyBossCursorPagination(selected, cursorForPagination, {
        mode: syncMode,
        limit: maxItems,
        staleThreshold,
      });
      if (targetProvided && cursorResult.chats.length) break;
      if (!targetProvided && syncMode === "incremental" && cursorResult.stoppedByCursor) break;
      if (!targetProvided && cursorResult.hasMore) break;
      if (Date.now() >= listDeadline) break;
      const info = await scrollList();
      if (!info) break;
      const atBottom = info.scrolled === false || info.atBottom === true;
      if (atBottom) {
        await page.waitForTimeout(500).catch(() => {});
        const countBeforeCheck = rawRows.length;
        const checkRows = await extractRows();
        if (Array.isArray(checkRows) && checkRows.length) {
          rawRows = mergeBossChatSnapshots(rawRows, checkRows, 2000);
        }
        const selectedAfter = selectBossChats(rawRows, { mode: syncMode, ...targetForSelect });
        cursorResult = applyBossCursorPagination(selectedAfter, cursorForPagination, {
          mode: syncMode,
          limit: maxItems,
          staleThreshold,
        });
        if (rawRows.length <= countBeforeCheck) {
          reachedBottom = true;
          break;
        }
      }
      await page.waitForTimeout(700).catch(() => {});
    }

    if (!cursorResult) {
      const selected = selectBossChats(rawRows, { mode: syncMode, ...targetForSelect });
      cursorResult = applyBossCursorPagination(selected, cursorForPagination, {
        mode: syncMode,
        limit: maxItems,
        staleThreshold,
      });
    }

    const warnings = [];
    const chats = cursorResult.chats.map((ch, idx) => ({ ...ch, idx }));
    if (targetProvided && chats.length === 0) warnings.push("未找到匹配的目标会话");

    // Read both modes within the shared task deadline, recording any skipped threads.
    const threadBudgetMs = Math.max(3000, Number(__ARGS__.threadBudgetMs) || (syncMode === "full_history" ? 45000 : targetProvided ? 25000 : 30000));
    const threadDeadline = Math.min(syncDeadline, Date.now() + Math.min(45000, threadBudgetMs));
    const maxThreadReads = Math.max(1, Math.min(
      60, chats.length || 1,
      Number(__ARGS__.maxThreadReads) || (syncMode === "full_history" ? 40 : targetProvided ? 5 : chats.length || 1)
    ));
    const orderedForThreads = syncMode === "incremental" && !targetProvided
      ? [...chats].sort((a, b) => Number(b.unread_count || 0) - Number(a.unread_count || 0))
      : chats;
    let readCount = 0;
    let firstSkipped = -1;
    for (const ch of orderedForThreads) {
      if (readCount >= maxThreadReads || Date.now() >= threadDeadline) {
        if (firstSkipped < 0) firstSkipped = ch.idx;
        ch.thread = { messages: [], contextComplete: false, truncated: true, historyComplete: false, reason: "TIME_BUDGET" };
        continue;
      }
      readCount += 1;
      const threadTarget = {
        external_id: ch.external_id,
        job_title: ch.job_title,
        company_name: ch.company_name,
        recruiter_name: ch.recruiter_name,
        peer: ch.peer,
        unread_count: ch.unread_count,
      };
      const remaining = threadDeadline - Date.now();
      ch.thread = await readBossThread(page, threadTarget, threadDeadline, {
        readHeader: syncMode === "full_history" && (!ch.job_title || !ch.salary_range),
        maxRounds: syncMode === "full_history" ? 16 : 10,
        budgetMs: Math.min(remaining, syncMode === "full_history" ? 20000 : 12000),
      }).catch(() => ({
        messages: [],
        contextComplete: false,
        truncated: true,
        historyComplete: false,
        reason: "READ_FAILED",
      }));
      if (ch.thread.header) {
        for (const key of ["job_title", "salary_range", "city", "external_id"]) {
          const generic = key === "job_title" && ch[key] === "Boss直聘岗位";
          if ((!ch[key] || generic) && ch.thread.header[key]) ch[key] = ch.thread.header[key];
        }
        delete ch.thread.header;
      }
    }

    const stageKeys = { INTERVIEW: [], EXCHANGED: [], NOT_INTERESTED: [] };
    const tabDefs = [
      { label: "有面试", stage: "INTERVIEW" },
      { label: "有交换", stage: "EXCHANGED" },
      { label: "不感兴趣", stage: "NOT_INTERESTED" },
    ];
    for (const td of tabDefs) {
      if (Date.now() >= syncDeadline) break;
      const clicked = await Promise.resolve(page.evaluate((tabName) => {
        if (location.origin !== "https://www.zhipin.com" || location.pathname !== "/web/geek/chat") return false;
        const moreBtn = [...document.querySelectorAll(".chat-filter span, .label-list span, .user-list-top span")].find((s) => (s.innerText || "").trim().match(/^更多(?:筛选)?$/));
        const findTab = () => [...document.querySelectorAll(".chat-filter span, .label-list span, .user-list-top span, .chat-filter .dropdown-list li")].find((s) => (s.innerText || "").replace(/\d+/g, "").trim() === tabName);
        let el = findTab();
        if ((!el || el.offsetParent === null) && moreBtn && !moreBtn.closest("button,form,a[href],[role=button]")) {
          moreBtn.click();
          el = findTab();
        }
        if (!el || el.closest("button,form,a[href],[role=button]")) return false;
        el.click();
        return true;
      }, td.label)).catch(() => false);
      if (!clicked) continue;
      await page.waitForTimeout(550).catch(() => {});
      const matchedKeys = await Promise.resolve(page.evaluate(() => {
        const nodes = [...document.querySelectorAll(".user-list .friend-content, .chat-user .friend-content, li.friend-content")];
        return nodes.map((el) => {
          const li = el.closest("li") || el.parentElement;
          const vue = li?.__vue__ || el.__vue__ || {};
          const v = vue._props?.source || vue.data || vue.source || vue.friend || {};
          const ext = String(v.encryptJobId || "").trim();
          const brand = String(v.brandName || v.companyName || "").trim();
          const pos = String(v.positionName || v.jobName || "").trim();
          return ext || (brand + "|" + pos).toLowerCase();
        }).filter(Boolean);
      })).catch(() => []);
      stageKeys[td.stage] = matchedKeys;
    }
    const interviewSet = new Set(stageKeys.INTERVIEW);
    const exchangedSet = new Set(stageKeys.EXCHANGED);
    const notIntSet = new Set(stageKeys.NOT_INTERESTED);
    for (const ch of chats) {
      const k = ch.external_id || (ch.company_name + "|" + ch.job_title).toLowerCase();
      if (interviewSet.has(k)) ch.boss_stage = "INTERVIEW";
      else if (exchangedSet.has(k)) ch.boss_stage = "EXCHANGED";
      else if (notIntSet.has(k)) ch.boss_stage = "NOT_INTERESTED";
      else if (ch.relation_type === 1 || (ch.hr_replied && !ch.raw_text)) ch.boss_stage = "NEW_GREET";
      else ch.boss_stage = "CHATTING";
    }

    const listIncomplete = !(targetProvided && chats.length) && !reachedBottom && !cursorResult.stoppedByCursor;
    if (listIncomplete && !cursorResult.hasMore) warnings.push("Boss 列表未确认到底，已停止滚动");
    const partial = chats.some(ch => !ch.thread.historyComplete || !ch.thread.contextComplete);
    if (partial) warnings.push("Boss 部分会话历史未完整加载");
    const finalHasMore = cursorResult.hasMore || listIncomplete || firstSkipped >= 0;
    if (syncMode === "full_history") {
      if (firstSkipped >= 0) cursorResult.cursor.offset -= chats.length - firstSkipped;
      else if (!finalHasMore) cursorResult.cursor.offset = 0;
    } else if (firstSkipped >= 0) {
      const skipped = new Set(chats.filter(ch => ch.thread.reason === "TIME_BUDGET").map(bossChatKey));
      cursorResult.cursor.seen = cursorResult.cursor.seen.filter(entry => !skipped.has(entry.key));
    }
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "OK",
      mode: syncMode,
      captured_at: new Date().toISOString(),
      chats,
      cursor: cursorResult.cursor,
      hasMore: finalHasMore,
      historyComplete: !finalHasMore && !partial && !cursorResult.stoppedByCursor && (chats.length > 0 || !targetProvided),
      warnings,
    }).replaceAll("RESULT_JSON:", "RESULT_JSON\\u003a"));
  } finally {
    await task.finish({ keep: [] });
  }
}

if (typeof __ARGS__ !== "undefined" && typeof taskSpace === "function") {
  await __orRunBossSync();
}
