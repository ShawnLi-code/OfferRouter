// Shared BOSS thread reader. Also exposed to Node tests via globalThis.__OR_EGO_EXPORTS__.bossThread.

function bossThreadMsgNormText(m) {
  return String(m?.text || "").replace(/\s+/g, "");
}

function bossThreadMsgConcreteTime(m) {
  const t = String(m?.time_raw || m?.time || "").trim();
  return t && t !== "最新" && t !== "刚刚" ? t : "";
}

function bossThreadTimeRank(m) {
  const precision = String(m?.time_precision || "").trim();
  if (precision === "exact") return 3;
  if (precision === "date_only") return 2;
  if (precision === "unknown") return 0;
  const raw = String(m?.time_raw || m?.time || "").trim();
  if (!raw || raw === "最新") return 0;
  if (/^\d{13}$/.test(raw) || /^\d{10}$/.test(raw)) return 3;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw)) return 3;
  if (/\d{1,2}[:：]\d{2}/.test(raw)) return 3;
  if (/前$/.test(raw) || raw === "刚刚") return 3;
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(raw)) return 2;
  if (/^(?:今天|昨天|前天|星期.|周.|礼拜.)$/.test(raw)) return 2;
  if (/^\d{1,2}月\d{1,2}日$/.test(raw)) return 2;
  if (/^\d{1,2}[-/]\d{1,2}$/.test(raw)) return 2;
  return 1;
}

function bossThreadUpgradeTime(slot, incoming) {
  if (!slot || !incoming) return;
  const incRank = bossThreadTimeRank(incoming);
  const slotRank = bossThreadTimeRank(slot);
  const slotEmpty = !String(slot?.time ?? "").trim() || slot.time === "最新";
  if (!(incRank > slotRank || (slotEmpty && incRank > 0))) return;
  for (const key of [
    "time",
    "time_raw",
    "msg_ts_ms",
    "msg_date",
    "time_precision",
    "time_source",
    "time_divider_raw",
    "fetched_at",
  ]) {
    if (incoming[key] !== undefined) slot[key] = incoming[key];
  }
  if (incoming.time_raw === undefined && incoming.time !== undefined) slot.time_raw = incoming.time;
}

function bossThreadTimesCompatible(a, b) {
  const ta = bossThreadMsgConcreteTime(a), tb = bossThreadMsgConcreteTime(b);
  if (!ta || !tb || ta === tb) return true;
  if (ta.endsWith(" " + tb) || tb.endsWith(" " + ta)) return true;
  return false;
}

function bossThreadSameMsg(a, b) {
  const sa = String(a?.sender || ""), sb = String(b?.sender || "");
  if (!sa || sa !== sb) return false;
  const ia = String(a?.id || "").trim(), ib = String(b?.id || "").trim();
  if (ia && ib && ia === ib) {
    const pa = String(a?.peer || ""), pb = String(b?.peer || "");
    return !pa || !pb || pa === pb;
  }
  if (!bossThreadTimesCompatible(a, b)) return false;
  const na = bossThreadMsgNormText(a);
  return Boolean(na) && na === bossThreadMsgNormText(b);
}

function mergeBossThreadMessages(existing, incoming) {
  const existingList = (Array.isArray(existing) ? existing : []).filter(Boolean);
  const incomingList = (Array.isArray(incoming) ? incoming : []).filter(Boolean);
  // De-dupe incoming by identity (never include array index in key).
  const inc = [];
  for (const m of incomingList) {
    const id = String(m?.id || "").trim();
    if (id && inc.some((x) => String(x?.id || "").trim() === id)) continue;
    if (inc.length && bossThreadSameMsg(inc[inc.length - 1], m)) continue;
    inc.push(m);
  }
  const out = [];
  for (const m of existingList) {
    const id = String(m?.id || "").trim();
    if (id && out.some((x) => String(x?.id || "").trim() === id)) continue;
    if (out.length && bossThreadSameMsg(out[out.length - 1], m)) continue;
    out.push(m);
  }
  if (!inc.length) return out;

  const maxK = Math.min(out.length, inc.length);
  for (let k = maxK; k >= 1; k--) {
    const base = out.length - k;
    let ok = true;
    for (let j = 0; j < k; j++) if (!bossThreadSameMsg(out[base + j], inc[j])) { ok = false; break; }
    if (ok) {
      const head = out.slice();
      for (let j = 0; j < k; j++) {
        const slot = head[head.length - k + j];
        if (!slot.id && inc[j].id) slot.id = inc[j].id;
        bossThreadUpgradeTime(slot, inc[j]);
      }
      return head.concat(inc.slice(k));
    }
  }
  for (let k = maxK; k >= 1; k--) {
    const base = inc.length - k;
    let ok = true;
    for (let j = 0; j < k; j++) if (!bossThreadSameMsg(inc[base + j], out[j])) { ok = false; break; }
    if (ok) return inc.slice(0, base).concat(out);
  }
  const merged = out.slice();
  for (const m of inc) {
    const hit = merged.find((x) => bossThreadSameMsg(x, m));
    if (!hit) merged.push(m);
    else bossThreadUpgradeTime(hit, m);
  }
  return merged;
}

if (typeof globalThis !== "undefined") {
  globalThis.__OR_EGO_EXPORTS__ = globalThis.__OR_EGO_EXPORTS__ || {};
  globalThis.__OR_EGO_EXPORTS__.bossThread = {
    mergeBossThreadMessages,
    bossThreadTimeRank,
  };
}

function bossFindPeerRowInDom(t) {
    if (typeof location !== "undefined" && (location.origin !== "https://www.zhipin.com" || location.pathname !== "/web/geek/chat")) return "";
    const hits = new Map();
    const norm = (s) => String(s || "").trim().toLowerCase();
    const rowSource = (row, el) => {
      const vue = row?.__vue__ || el?.__vue__ || {};
      return vue._props?.source || vue.source || vue.friend || vue.data || {};
    };
    const realJobId = (x) => { const s = String(x || "").trim(); return s && !s.startsWith("boss-chat::") ? s : ""; };
    const targetJob = realJobId(t.external_id);
    const genericTitle = (s) => !s || s === "Boss直聘岗位" || s === "BOSS直聘岗位";
    const matchesSource = (v) => {
      const id = String(v.encryptUid || v.encryptBossId || v.uid || "");
      if (t.peer && id !== t.peer) return false;
      if (targetJob) {
        if (String(v.encryptJobId || "") !== targetJob) return false;
      } else if (!t.peer) {
        const company = norm(v.brandName || v.companyName);
        const job = norm(v.sourceTitle || v.positionName || v.jobName || v.title);
        const recruiter = norm(v.name || v.geekName);
        if (t.company_name && !(company === norm(t.company_name) || company.includes(norm(t.company_name)))) return false;
        if (!genericTitle(t.job_title) && !(job === norm(t.job_title) || job.includes(norm(t.job_title)))) return false;
        if (t.recruiter_name && !(recruiter === norm(t.recruiter_name) || recruiter.includes(norm(t.recruiter_name)))) return false;
        if (!company && !job && !recruiter) return false;
      }
      return true;
    };
    for (const el of document.querySelectorAll(".user-list .friend-content,.chat-user .friend-content,li.friend-content,.geek-item,[class*='friend-item']")) {
      const row = el.closest("li") || el;
      const v = rowSource(row, el);
      if (matchesSource(v)) {
        const id = String(v.encryptUid || v.encryptBossId || v.uid || "");
        if (!id) continue;
        const prev = hits.get(id);
        if (!prev) hits.set(id, { el, id, rn: String(v.name || v.geekName || "").toLowerCase() });
      }
    }
    let values = [...hits.values()];
    if (values.length > 1 && t.recruiter_name) {
      const rn = norm(t.recruiter_name);
      const filtered = values.filter((x) => x.rn === rn || x.rn.includes(rn) || rn.includes(x.rn));
      if (filtered.length) values = filtered;
    }
    if (values.length !== 1) return "";
    const { el, id } = values[0];
    if (!id || el.closest?.("button,input,a[href],form,[role=button],[aria-disabled=true]")?.tagName ||
        /投递|发送|登录|验证|提交/.test([el.title, el.getAttribute?.("aria-label")].join(" ")) ||
        /^(?:立即)?(?:申请|投递|发送|登录|验证|提交|打招呼)/.test((el.innerText || "").trim())) return "";
    el.click();
    return id;
}

async function readBossThread(page, target, deadline, options = {}) {
  const incomplete = (reason, extra = {}) => ({
    messages: [],
    contextComplete: false,
    visibleVerified: false,
    truncated: true,
    historyComplete: false,
    reason,
    ...extra,
  });
  if (!target || (!target.external_id && !target.company_name && !target.job_title && !target.recruiter_name)) {
    return incomplete("CHECK_TARGET");
  }
  if (deadline && Date.now() >= deadline) return incomplete("TIME_BUDGET");
  let peer = await Promise.resolve(page.evaluate(bossFindPeerRowInDom, target)).catch(() => "");
  if (!peer) {
    const locateBudget = options.fast === true ? 6000 : 14000;
    const locateEnd = Math.min(deadline || Infinity, Date.now() + locateBudget);
    const maxSteps = options.fast === true ? 14 : 20;
    for (let step = 0; step < maxSteps && Date.now() < locateEnd && !peer; step++) {
      if (step > 0) {
        await Promise.resolve(page.evaluate((stepInfo) => {
          const uls = document.querySelectorAll(".user-list-content") || [];
          const sc = (uls && uls[0]) || [...(document.querySelectorAll("div") || [])].find((el) => el && Number(el.scrollHeight) > Number(el.clientHeight) + 50 && el.querySelectorAll && el.querySelectorAll("li").length > 3);
          if (sc) {
            sc.scrollTop = stepInfo.idx * Math.max(200, sc.clientHeight * 0.75);
            if (typeof Event === "function") sc.dispatchEvent(new Event("scroll"));
          }
        }, { idx: step })).catch(() => {});
        await page.waitForTimeout(320);
      }
      peer = await Promise.resolve(page.evaluate(bossFindPeerRowInDom, target)).catch(() => "");
    }
    if (!peer && target.company_name && Date.now() < locateEnd) {
      await Promise.resolve(page.evaluate((kw) => {
        const inp = [...document.querySelectorAll("input[placeholder*='搜索']")].find((el) => el.offsetHeight > 0);
        if (!inp) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (setter) setter.call(inp, kw); else inp.value = kw;
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      }, target.company_name)).catch(() => {});
      await page.waitForTimeout(850);
      for (let k = 0; k < 3 && !peer && Date.now() < locateEnd + 1200; k++) {
        peer = await Promise.resolve(page.evaluate(bossFindPeerRowInDom, target)).catch(() => "");
        if (!peer) await page.waitForTimeout(380);
      }
    }
  }
  if (!peer) return incomplete("CHECK_TARGET");

  const maxRounds = Math.max(2, Math.min(40, Number(options.maxRounds) || 12));
  const budgetMs = Math.min(20000, Math.max(1000, Number(options.budgetMs) || 15000));
  const effectiveDeadline = Math.min(Number(deadline) || Date.now() + budgetMs, Date.now() + budgetMs);
  let previousKey = "";
  let mergedMessages = [];
  let lastResult = null;
  const threadFetchedAt = new Date().toISOString();

  for (let i = 0; i < maxRounds && Date.now() < effectiveDeadline; i++) {
    await page.waitForTimeout(i ? 450 : 850);
    if (Date.now() >= effectiveDeadline) break;
    const result = await page.evaluate(({ target: t, peer: expectedPeer, readHeader, fetchedAt }) => {
      const all = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.offsetHeight > 0);
      const rows = all(".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
      const panels = all(".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
      if (rows.length !== 1 || panels.length !== 1) return null;
      const panel = panels[0];
      const row = rows[0];
      const norm = (s) => String(s || "").trim().toLowerCase();
      const sources = [row, row.querySelector(".friend-content"), row.parentElement]
        .map((e) => e?.__vue__?._props?.source || e?.__vue__?.source)
        .filter(Boolean);
      const realJobId = (x) => { const s = String(x || "").trim(); return s && !s.startsWith("boss-chat::") ? s : ""; };
      const targetJob = realJobId(t.external_id);
      const genericTitle = (s) => !s || s === "Boss直聘岗位" || s === "BOSS直聘岗位";
      const matchesSource = (v) => {
        const id = String(v.encryptUid || v.encryptBossId || v.uid || "");
        if (expectedPeer && id !== expectedPeer) return false;
        if (targetJob) {
          if (String(v.encryptJobId || "") !== targetJob) return false;
        } else if (!expectedPeer) {
          const company = norm(v.brandName || v.companyName);
          const job = norm(v.sourceTitle || v.positionName || v.jobName || v.title);
          const recruiter = norm(v.name || v.geekName);
          if (t.company_name && !(company === norm(t.company_name) || company.includes(norm(t.company_name)))) return false;
          if (!genericTitle(t.job_title) && !(job === norm(t.job_title) || job.includes(norm(t.job_title)))) return false;
          if (t.recruiter_name && !(recruiter === norm(t.recruiter_name) || recruiter.includes(norm(t.recruiter_name)))) return false;
        }
        return true;
      };
      if (!sources.length || sources.some((v) => !matchesSource(v))) return null;
      const title = panel.querySelector(".position-name")?.innerText.trim() || "";
      if (t.job_title && !genericTitle(t.job_title) && title) {
        const posFromSource = norm(sources[0]?.positionName || sources[0]?.jobName || "");
        const wantTitle = norm(t.job_title);
        const titleOk = title.includes(t.job_title) || t.job_title.includes(title) || (posFromSource && (posFromSource === wantTitle || posFromSource.includes(wantTitle)));
        if (!titleOk) return null;
      }
      const list = panel.querySelector(".chat-message .im-list,.im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]");
      if (!list || panel.querySelector(".loading,[aria-busy=true]")) return null;
      const messages = [];
      const seen = new Set();
      let uncertain = !!panel.querySelector(".sending,.failed,.send-fail");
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
        const sender = system
          ? "SYSTEM"
          : typeof m.isSelf === "boolean" && m.isSelf === e.matches(".item-myself")
            ? (m.isSelf ? "ME" : "HR")
            : "UNKNOWN";
        const file = e.dataset?.fileName || m.fileName || m.body?.fileName || "";
        const raw = (e.innerText || "").trim();
        const receiptNodeText = typeof e.querySelector === "function"
          ? String(e.querySelector(".read-status,.message-status,.status-read,.message-read")?.innerText || "").trim()
          : "";
        const receiptRe = /^(已读|送达|已送达|未读|等待对方确认|发送失败)$/;
        const receipt = (receiptRe.test(receiptNodeText) ? receiptNodeText : "")
          || raw.split(/\n/).map((s) => s.trim()).find((s) => receiptRe.test(s))
          || "";
        const imageUrl = e.querySelector(".message-image img,img.message-image,.image-content img,.item-image img")?.src || "";
        const isImage = Boolean(imageUrl) || m.messageType === "image" || e.querySelector(".message-image,img.message-image,.image-content,.item-image");
        const cleanRaw = raw.split(/\n+/).map((s) => s.trim()).filter((s) => s &&
          !/^(已读|送达|已送达|未读|等待对方确认|发送失败)$/.test(s) &&
          !/^(昨天|今天|前天)?\s*\d{1,2}[:：]\d{2}$/.test(s) && !/^(昨天|今天|前天)$/.test(s)).join("\n");
        const primary = [typeof m.text === "string" && m.text.trim() ? m.text.trim() : "", typeof m.body?.title === "string" && m.body.title.trim() ? m.body.title.trim() : "", file]
          .filter(Boolean);
        let text = primary.length ? primary[0] : (isImage ? "[图片]" : (cleanRaw || "[未解析消息]"));
        const tLines = text.split("\n").map((s) => s.trim()).filter(Boolean);
        if (tLines.length > 1 && tLines.every((s) => s === tLines[0])) text = tLines[0];
        const kind = /想要.*简历|请求.*简历|索要.*简历|请发.*简历|发.*简历.*[吗么？?]/.test(text) && sender !== "ME"
          ? "resume_request"
          : file || /附件简历|\.pdf\b/i.test(text)
            ? "resume"
            : isImage
              ? "image"
              : e.querySelector(".message-card,.message-card-wrap")
                ? "card"
                : "text";
        if (!id || seen.has(id) || sender === "UNKNOWN") uncertain = true;
        if (id) seen.add(id);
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
        messages.push({
          id,
          peer: expectedPeer,
          sender,
          text,
          kind,
          file,
          receipt,
          time: timeRaw,
          time_raw: timeRaw,
          time_source: timeSource,
          time_divider_raw: currentDividerTime || "",
          fetched_at: fetchedAt || "",
          ...(imageUrl ? { imageUrl } : {}),
        });
      }
      const hrCount = messages.filter((m) => m.sender === "HR" || m.kind === "resume_request").length;
      if (hrCount < (Number(t.unread_count) || 0)) uncertain = true;

      // Only use an explicit history control in this verified panel, never message content.
      const loadMore = panel.querySelector(".load-more,[data-load-more],.history-load-more,.load-more-btn");
      const canLoad = (typeof location === "undefined" ||
        (location.origin === "https://www.zhipin.com" && location.pathname === "/web/geek/chat")) &&
        loadMore && loadMore.offsetHeight > 0 && !loadMore.disabled &&
        !loadMore.closest?.("form,a[href],input,[type=submit],[aria-disabled=true],.message-item,[data-message-id],.message-card") &&
        !list.contains?.(loadMore) && !/投递|发送|登录|验证|提交/.test([loadMore.title, loadMore.getAttribute?.("aria-label")].join(" ")) &&
        /^(?:查看更多历史消息|查看更早消息|加载更多(?:历史消息)?|点击加载更多)$/.test((loadMore.innerText || "").trim());
      const hasLoadMoreNode = !!panel.querySelector(".load-more");
      const virtualList = !!panel.querySelector(".virtual-list,[data-virtualized=true]");
      const markedComplete = list.dataset?.historyComplete === "true" ||
        list.__vue__?.hasMore === false ||
        !!panel.querySelector("[data-history-start=true],.no-more-message");
      const start = markedComplete && !hasLoadMoreNode && !loadMore && !virtualList;
      const scroll = list.closest(".chat-message") || list.parentElement || null;
      if (!start && scroll && typeof scroll.scrollTop === "number") {
        scroll.scrollTop = 0;
      }
      const input = panel.querySelector(".btn-sendimg input[type=file],[aria-label='发送图片'] input[type=file]");
      const historyComplete = start && !uncertain;
      const box = readHeader && panel.querySelector(".chat-position-content, .position-main");
      const vue = box?.__vue__ || {};
      const position = vue._props?.data || vue.data || vue.positionInfo || {};
      const header = box ? {
        job_title: title || position.positionName || "",
        salary_range: box.querySelector(".salary")?.innerText || position.salaryDesc || "",
        city: box.querySelector(".city")?.innerText || position.locationName || "",
        external_id: String(position.encryptJobId || ""),
      } : null;
      if (header?.external_id && t.external_id && header.external_id !== t.external_id) return null;
      if (canLoad) loadMore.click();
      return {
        messages,
        ...(header ? { header } : {}),
        contextComplete: start && !uncertain && messages.length > 0,
        historyComplete,
        uncertain,
        start,
        loadMore: Boolean(loadMore),
        clicked: Boolean(canLoad),
        truncated: !historyComplete,
        reason: !start ? "HISTORY_START_UNKNOWN" : uncertain ? "UNRESOLVED_MESSAGE" : "",
        canSendImage: !!input && !input.disabled && !input.closest(".disabled,.unable"),
        visibleVerified: messages.some((m) => m.sender === "HR" || m.sender === "ME"),
      };
    }, { target, peer, readHeader: Boolean(options.readHeader), fetchedAt: threadFetchedAt });

    if (!result) {
      previousKey = "";
      if (i >= 3) break;
      continue;
    }
    lastResult = result;
    if (options.fast === true) {
      return {
        ...result,
        messages: result.messages || [],
        contextComplete: false,
        historyComplete: false,
        truncated: true,
        visibleVerified: Boolean(result.visibleVerified),
        reason: result.visibleVerified ? "VISIBLE_CONTEXT" : "NO_VISIBLE_MESSAGES",
      };
    }
    mergedMessages = mergeBossThreadMessages(mergedMessages, result.messages || []);
    const snapshotMessages = Array.isArray(result.messages) ? result.messages : [];
    const key = JSON.stringify(snapshotMessages.map(({ fetched_at, ...rest }) => rest));
    const complete = Boolean(result.start && !result.uncertain && !result.loadMore);

    if (complete) {
      if (key === previousKey) {
        return {
          ...result,
          messages: mergedMessages.length ? mergedMessages : snapshotMessages,
          contextComplete: Boolean(result.contextComplete),
          historyComplete: true,
          truncated: !result.contextComplete,
        };
      }
      previousKey = key;
      continue;
    }

    if (key === previousKey && i >= 3) break;
    if (!result.clicked) {
      await Promise.resolve(page.evaluate(() => {
        const lists = [...document.querySelectorAll(".chat-message .im-list,.im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]")]
          .filter((e) => e.offsetHeight > 0);
        let scrolled = false;
        for (const list of lists) {
          const scroller = list.closest?.(".chat-message") || list.parentElement || list;
          if (!scroller) continue;
          const before = Number(scroller.scrollTop) || 0;
          scroller.scrollTop = 0;
          if (before !== 0 || typeof scroller.dispatchEvent === "function") {
            try { scroller.dispatchEvent(new Event("scroll")); } catch (_) {}
            scrolled = true;
          }
        }
        return scrolled;
      })).catch(() => false);
    }

    previousKey = key;
  }

  if (lastResult && mergedMessages.length) {
    return {
      ...lastResult,
      messages: mergedMessages,
      contextComplete: false,
      historyComplete: false,
      truncated: true,
      reason: Date.now() >= effectiveDeadline ? "TIME_BUDGET" : "HISTORY_START_UNKNOWN",
    };
  }
  return incomplete(Date.now() >= effectiveDeadline ? "TIME_BUDGET" : "UNSTABLE_HISTORY");
}
