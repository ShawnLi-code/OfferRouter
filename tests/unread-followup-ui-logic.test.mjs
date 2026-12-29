import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  beijingDateKey,
  beijingYesterdayKey,
  resolveFirstGreetingBeijingDate,
  evaluateYesterdayUnread,
  decideYesterdayDraftApply,
  shouldAcceptYesterdayAiResult,
  pickNextJobId,
  escHtml,
  buildYesterdayUnreadTagHtml,
  buildYesterdayContextBannerHtml,
  buildYesterdayComposerTopHtml,
  buildYesterdayComposerActionsHtml,
  buildFollowupConfirmModel,
  buildFollowupConfirmHtml,
} from "../public/chat-followup.js";

// 北京时间墙钟 -> UTC 毫秒（测试不依赖本机时区）
const bjTs = (y, mo, d, h, mi, s = 0) => Date.UTC(y, mo - 1, d, h - 8, mi, s);
const NOW = bjTs(2026, 12, 29, 9, 24); // 北京时间 2026-12-29 09:24

function mkEntry(overrides = {}) {
  return {
    jobId: "job-1",
    platform: "boss",
    company: "星屿科技",
    title: "测试开发工程师",
    hrName: "林女士",
    hrTitle: "招聘经理",
    hrId: "rec-1",
    status: "APPLIED",
    bossStage: "",
    platformStage: "",
    recruiterActive: "",
    unreadCount: 0,
    messages: [
      {
        id: "m1",
        sender: "ME",
        kind: "text",
        text: "您好，想了解贵司测试开发工程师岗位。",
        msg_ts_ms: bjTs(2026, 12, 28, 21, 36),
        receipt: "未读",
      },
    ],
    ...overrides,
  };
}

function msgAt(y, mo, d, h, mi, extra = {}) {
  return {
    id: `m-${y}-${mo}-${d}-${h}-${mi}`,
    sender: "ME",
    kind: "text",
    text: "您好，想了解贵司测试开发工程师岗位。",
    msg_ts_ms: bjTs(y, mo, d, h, mi),
    receipt: "未读",
    ...extra,
  };
}

/* ---------------- AC-01 / AC-09 北京时间边界与 T-114 时间衔接 ---------------- */

test("AC-01 北京时间自然日：UTC 日期边界不影响北京时间日期", () => {
  // 北京时间 2026-12-29 00:30 = UTC 2026-12-28 16:30
  const ts = bjTs(2026, 12, 29, 0, 30);
  assert.equal(new Date(ts).toISOString().slice(0, 10), "2026-12-28");
  assert.equal(beijingDateKey(ts), "2026-12-29");
  assert.equal(beijingYesterdayKey(NOW), "2026-12-28");

  // 昨天 00:00 与 23:59 都属于北京时间昨天
  const y0 = mkEntry({ messages: [msgAt(2026, 12, 28, 0, 0)] });
  const y23 = mkEntry({ messages: [msgAt(2026, 12, 28, 23, 59)] });
  const y2136 = mkEntry({ messages: [msgAt(2026, 12, 28, 21, 36)] });
  assert.equal(evaluateYesterdayUnread(y0, { nowMs: NOW }).eligible, true);
  assert.equal(evaluateYesterdayUnread(y23, { nowMs: NOW }).eligible, true);
  assert.equal(evaluateYesterdayUnread(y2136, { nowMs: NOW }).eligible, true);
  assert.equal(evaluateYesterdayUnread(y2136, { nowMs: NOW }).status, "ELIGIBLE");
});

test("AC-01 今天 09:24 与前天 23:59 均不入选", () => {
  const today = mkEntry({ messages: [msgAt(2026, 12, 29, 9, 24)] });
  const dayBefore = mkEntry({ messages: [msgAt(2026, 12, 27, 23, 59)] });
  const rToday = evaluateYesterdayUnread(today, { nowMs: NOW });
  const rBefore = evaluateYesterdayUnread(dayBefore, { nowMs: NOW });
  assert.equal(rToday.eligible, false);
  assert.equal(rToday.status, "NOT_YESTERDAY");
  assert.equal(rBefore.eligible, false);
  assert.equal(rBefore.status, "NOT_YESTERDAY");
});

test("AC-01 date_only 的 msg_date 与显式日期时间可识别北京时间昨天", () => {
  const dateOnly = mkEntry({
    messages: [{
      sender: "ME", kind: "text", text: "您好",
      time_precision: "date_only", msg_date: "2026-12-28", time: "21:36",
      receipt: "未读",
    }],
  });
  const r1 = evaluateYesterdayUnread(dateOnly, { nowMs: NOW });
  assert.equal(r1.eligible, true);
  assert.equal(r1.firstGreetingDate, "2026-12-28");
  assert.equal(r1.firstGreetingTime, "21:36");

  const isoEntry = mkEntry({
    messages: [{
      sender: "ME", kind: "text", text: "您好",
      sent_at: "2026-12-28T13:36:00Z", // 北京时间 21:36
      receipt: "未读",
    }],
  });
  assert.equal(resolveFirstGreetingBeijingDate(isoEntry, isoEntry.messages), "2026-12-28");
  assert.equal(evaluateYesterdayUnread(isoEntry, { nowMs: NOW }).eligible, true);
});

test("AC-09 syncedAt/updatedAt 为今日但 msg_ts_ms 为昨日仍入选；仅 fetched_at 不猜日期", () => {
  const entry = mkEntry({
    updatedAt: new Date(NOW).toISOString(),
    lastSyncedAt: new Date(NOW).toISOString(),
    synced_at: new Date(NOW).toISOString(),
    messages: [{
      sender: "ME", kind: "text", text: "昨天的首招呼",
      msg_ts_ms: bjTs(2026, 12, 28, 21, 36),
      fetched_at: new Date(NOW).toISOString(),
      receipt: "未读",
    }],
  });
  const res = evaluateYesterdayUnread(entry, { nowMs: NOW });
  assert.equal(res.eligible, true);
  assert.equal(res.firstGreetingDate, "2026-12-28");
  assert.equal(res.firstGreetingTime, "21:36");

  // 没有任何真实消息时间，仅 fetched_at = 今日，绝不能被当成今日或昨天入选
  const onlyFetched = mkEntry({
    updatedAt: new Date(NOW).toISOString(),
    lastSyncedAt: new Date(NOW).toISOString(),
    messages: [{
      sender: "ME", kind: "text", text: "时间未知",
      time_precision: "unknown",
      fetched_at: new Date(NOW).toISOString(),
      receipt: "未读",
    }],
  });
  const r2 = evaluateYesterdayUnread(onlyFetched, { nowMs: NOW });
  assert.equal(r2.eligible, false);
  assert.equal(r2.firstGreetingDate, null);
  assert.equal(r2.status, "NOT_YESTERDAY");
});

/* ---------------- AC-02 明确未读与 9 类排除状态 ---------------- */

test("AC-02 首轮明确未读（receipt=未读 或 read_status=UNREAD）入选", () => {
  const a = evaluateYesterdayUnread(mkEntry(), { nowMs: NOW });
  assert.equal(a.eligible, true);
  assert.equal(a.status, "ELIGIBLE");
  assert.equal(a.platformSupported, true);
  assert.equal(a.receipt, "未读");
  assert.equal(a.firstGreetingText, "您好，想了解贵司测试开发工程师岗位。");
  assert.ok(a.threadKey);
  assert.ok(a.recruiterKey);

  const b = evaluateYesterdayUnread(mkEntry({
    messages: [{
      sender: "ME", kind: "text", text: "您好",
      msg_ts_ms: bjTs(2026, 12, 28, 10, 0),
      receipt: "",
      read_status: "UNREAD",
    }],
  }), { nowMs: NOW });
  assert.equal(b.eligible, true);
});

test("AC-02 仅送达/已送达排除为 DELIVERED_ONLY", () => {
  for (const receipt of ["送达", "已送达"]) {
    const res = evaluateYesterdayUnread(mkEntry({
      messages: [msgAt(2026, 12, 28, 21, 36, { receipt })],
    }), { nowMs: NOW });
    assert.equal(res.eligible, false);
    assert.equal(res.status, "DELIVERED_ONLY", `receipt=${receipt}`);
  }
});

test("AC-02 回执空/未知/发送中/失败排除为 RECEIPT_UNKNOWN", () => {
  for (const receipt of ["", "未知", "发送中", "发送失败", "失败"]) {
    const res = evaluateYesterdayUnread(mkEntry({
      messages: [msgAt(2026, 12, 28, 21, 36, { receipt })],
    }), { nowMs: NOW });
    assert.equal(res.eligible, false);
    assert.equal(res.status, "RECEIPT_UNKNOWN", `receipt=${receipt}`);
  }
});

test("AC-02 已读排除为 ALREADY_READ（含 read_status=READ）", () => {
  const r1 = evaluateYesterdayUnread(mkEntry({
    messages: [msgAt(2026, 12, 28, 21, 36, { receipt: "已读" })],
  }), { nowMs: NOW });
  assert.equal(r1.status, "ALREADY_READ");
  const r2 = evaluateYesterdayUnread(mkEntry({
    messages: [msgAt(2026, 12, 28, 21, 36, { receipt: "", read_status: "READ" })],
  }), { nowMs: NOW });
  assert.equal(r2.status, "ALREADY_READ");
});

test("AC-02 有 HR 来信 / 收件箱未读 / 进入沟通阶段排除为 HR_REPLIED", () => {
  const hrMsg = evaluateYesterdayUnread(mkEntry({
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      { sender: "HR", kind: "text", text: "方便聊聊吗", msg_ts_ms: bjTs(2026, 12, 28, 22, 0) },
    ],
  }), { nowMs: NOW });
  assert.equal(hrMsg.status, "HR_REPLIED");

  const unread = evaluateYesterdayUnread(mkEntry({ unreadCount: 2 }), { nowMs: NOW });
  assert.equal(unread.status, "HR_REPLIED");

  const resumeReq = evaluateYesterdayUnread(mkEntry({
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      { sender: "SYSTEM", kind: "resume_request", text: "请求简历" },
    ],
  }), { nowMs: NOW });
  assert.equal(resumeReq.status, "HR_REPLIED");

  for (const stage of ["CHATTING", "INTERVIEW", "EXCHANGED"]) {
    const res = evaluateYesterdayUnread(mkEntry({ bossStage: stage }), { nowMs: NOW });
    assert.equal(res.status, "HR_REPLIED", `bossStage=${stage}`);
  }
});

test("AC-02 拒绝/岗位关闭/失效排除为 JOB_INACTIVE_OR_REJECTED", () => {
  assert.equal(evaluateYesterdayUnread(mkEntry({ status: "REJECTED" }), { nowMs: NOW }).status, "JOB_INACTIVE_OR_REJECTED");
  assert.equal(evaluateYesterdayUnread(mkEntry({ bossStage: "NOT_INTERESTED" }), { nowMs: NOW }).status, "JOB_INACTIVE_OR_REJECTED");
  for (const text of ["不合适", "已关闭", "停止招聘", "已下架", "已结束", "失效", "OFFLINE", "JOB_UNAVAILABLE"]) {
    const a = evaluateYesterdayUnread(mkEntry({ platformStage: text }), { nowMs: NOW });
    assert.equal(a.status, "JOB_INACTIVE_OR_REJECTED", `platformStage=${text}`);
    const b = evaluateYesterdayUnread(mkEntry({ recruiterActive: text }), { nowMs: NOW });
    assert.equal(b.status, "JOB_INACTIVE_OR_REJECTED", `recruiterActive=${text}`);
  }
});

test("AC-02 已追加跟进消息排除为 ALREADY_FOLLOWED_UP", () => {
  const secondText = evaluateYesterdayUnread(mkEntry({
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      msgAt(2026, 12, 28, 21, 40, { id: "m2", text: "再补充一句" }),
    ],
  }), { nowMs: NOW });
  assert.equal(secondText.eligible, false);
  assert.equal(secondText.status, "ALREADY_FOLLOWED_UP");

  const lateAttachment = evaluateYesterdayUnread(mkEntry({
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      {
        id: "att", sender: "ME", kind: "image", text: "[图片]",
        msg_ts_ms: bjTs(2026, 12, 28, 21, 47), receipt: "未读",
      },
    ],
  }), { nowMs: NOW });
  assert.equal(lateAttachment.status, "ALREADY_FOLLOWED_UP");

  // 同轮 5 分钟内追加的附件不视为已跟进
  const sameRoundAttachment = evaluateYesterdayUnread(mkEntry({
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      {
        id: "att2", sender: "ME", kind: "image", text: "[图片]",
        msg_ts_ms: bjTs(2026, 12, 28, 21, 40), receipt: "未读",
      },
    ],
  }), { nowMs: NOW });
  assert.equal(sameRoundAttachment.eligible, true);
});

test("AC-02 非 BOSS 平台排除为 UNSUPPORTED_PLATFORM", () => {
  for (const platform of ["zhaopin", "51job", "nowcoder", "liepin"]) {
    const res = evaluateYesterdayUnread(mkEntry({ platform }), { nowMs: NOW });
    assert.equal(res.eligible, false);
    assert.equal(res.platformSupported, false);
    assert.equal(res.status, "UNSUPPORTED_PLATFORM", `platform=${platform}`);
  }
});

test("AC-02 空消息与全 preview 排除为 PREVIEW_ONLY_UNKNOWN", () => {
  const empty = evaluateYesterdayUnread(mkEntry({ messages: [] }), { nowMs: NOW });
  assert.equal(empty.status, "PREVIEW_ONLY_UNKNOWN");

  const preview = evaluateYesterdayUnread(mkEntry({
    messages: [
      { sender: "ME", text: "您好…", preview: true, receipt: "未读" },
      { sender: "ME", text: "您好，完整首招呼", preview: true, receipt: "未读" },
    ],
  }), { nowMs: NOW });
  assert.equal(preview.status, "PREVIEW_ONLY_UNKNOWN");
});

test("AC-02 账本防重：SENT -> FOLLOWED_UP，UNKNOWN/PENDING -> LOCKED_UNKNOWN", () => {
  const followed = evaluateYesterdayUnread(mkEntry(), {
    nowMs: NOW,
    ledgerLocks: { "boss:job-1": "SENT" },
  });
  assert.equal(followed.eligible, false);
  assert.equal(followed.status, "FOLLOWED_UP");
  assert.equal(followed.followedUp, true);
  assert.equal(followed.locked, true);

  for (const st of ["UNKNOWN", "PENDING"]) {
    const locked = evaluateYesterdayUnread(mkEntry(), {
      nowMs: NOW,
      ledgerLocks: { "rec-1": { status: st } },
    });
    assert.equal(locked.eligible, false);
    assert.equal(locked.status, "LOCKED_UNKNOWN", `ledger=${st}`);
    assert.equal(locked.locked, true);
  }

  // 按招聘者跨任务防重
  const byRecruiter = evaluateYesterdayUnread(mkEntry({ jobId: "job-2", hrId: "rec-1" }), {
    nowMs: NOW,
    ledgerLocks: new Map([["boss:rec-1", "SENT"]]),
  });
  assert.equal(byRecruiter.status, "FOLLOWED_UP");
});

test("AC-02 后端结构化 yesterdayUnread 可信任；本地消息变化时实时重算", () => {
  const trust = evaluateYesterdayUnread({
    jobId: "job-9", platform: "boss",
    yesterdayUnread: {
      eligible: true, status: "ELIGIBLE", reason: "ok",
      firstGreetingDate: "2026-12-28", firstGreetingTime: "21:36",
      firstGreetingText: "您好", receipt: "未读",
    },
  }, { nowMs: NOW });
  assert.equal(trust.eligible, true);
  assert.equal(trust.status, "ELIGIBLE");
  assert.equal(trust.firstGreetingTime, "21:36");

  // 刷新后回执变已读：即使 entry.yesterdayUnread 仍为旧值，也必须实时重算为 false
  const changed = evaluateYesterdayUnread(mkEntry({
    yesterdayUnread: { eligible: true, status: "ELIGIBLE" },
    messages: [msgAt(2026, 12, 28, 21, 36, { receipt: "已读" })],
  }), { nowMs: NOW });
  assert.equal(changed.eligible, false);
  assert.equal(changed.status, "ALREADY_READ");

  // 刷新后新增 HR 回复：立即失效
  const replied = evaluateYesterdayUnread(mkEntry({
    yesterdayUnread: { eligible: true, status: "ELIGIBLE" },
    messages: [
      msgAt(2026, 12, 28, 21, 36),
      { sender: "HR", kind: "text", text: "你好", msg_ts_ms: bjTs(2026, 12, 29, 8, 0) },
    ],
  }), { nowMs: NOW });
  assert.equal(replied.eligible, false);
  assert.equal(replied.status, "HR_REPLIED");
});

/* ---------------- AC-05 手写稿保护 ---------------- */

test("AC-05 手写稿保护：手写内容不被覆盖，空响应不覆盖", () => {
  const manual = decideYesterdayDraftApply({
    currentReplyText: "我手写的跟进内容",
    composerFromAi: false,
    aiText: "AI 建议话术",
  });
  assert.equal(manual.action, "keep_manual");
  assert.equal(manual.nextReplyText, "我手写的跟进内容");
  assert.equal(manual.preservedManual, true);
  assert.equal(manual.notice, "已保留你手写的内容，AI 建议展示在上方供参考或手动替换。");

  // 空响应/空白响应不覆盖手写稿
  const empty = decideYesterdayDraftApply({
    currentReplyText: "我手写的跟进内容",
    composerFromAi: false,
    aiText: "   ",
  });
  assert.equal(empty.action, "noop");
  assert.equal(empty.nextReplyText, "我手写的跟进内容");
  assert.equal(empty.preservedManual, true);

  const nullResp = decideYesterdayDraftApply({
    currentReplyText: "手写",
    composerFromAi: false,
    aiText: "",
  });
  assert.equal(nullResp.action, "noop");
  assert.equal(nullResp.nextReplyText, "手写");

  // 输入框为空或来自 AI 时允许填入，并去除首尾空白
  const fill = decideYesterdayDraftApply({
    currentReplyText: "   ",
    composerFromAi: false,
    aiText: "  AI 建议  ",
  });
  assert.equal(fill.action, "fill_input");
  assert.equal(fill.nextReplyText, "AI 建议");
  assert.equal(fill.preservedManual, false);

  const replaceAi = decideYesterdayDraftApply({
    currentReplyText: "上一版 AI 稿",
    composerFromAi: true,
    aiText: "新版 AI 稿",
  });
  assert.equal(replaceAi.action, "fill_input");
  assert.equal(replaceAi.nextReplyText, "新版 AI 稿");

  const emptyBoth = decideYesterdayDraftApply({
    currentReplyText: "",
    composerFromAi: false,
    aiText: "",
  });
  assert.equal(emptyBoth.action, "noop");
  assert.equal(emptyBoth.preservedManual, false);
});

/* ---------------- AC-06 竞态与失效 ---------------- */

test("AC-06 迟到 AI 响应：切会话 B / token 过期 / 消息变化 / 失效均拒绝", () => {
  const base = {
    originJobId: "job-A",
    activeJobId: "job-A",
    originToken: "tok-1",
    currentToken: "tok-1",
    originMsgKey: "k-1",
    currentMsgKey: "k-1",
    stillEligible: true,
  };
  assert.deepEqual(shouldAcceptYesterdayAiResult(base), { accept: true, reason: "" });

  const switched = shouldAcceptYesterdayAiResult({ ...base, activeJobId: "job-B" });
  assert.equal(switched.accept, false);
  assert.equal(switched.reason, "job_changed");

  const expired = shouldAcceptYesterdayAiResult({ ...base, currentToken: "tok-2" });
  assert.equal(expired.accept, false);
  assert.equal(expired.reason, "token_expired");

  const msgChanged = shouldAcceptYesterdayAiResult({ ...base, currentMsgKey: "k-2" });
  assert.equal(msgChanged.accept, false);
  assert.equal(msgChanged.reason, "messages_changed");

  const ineligible = shouldAcceptYesterdayAiResult({ ...base, stillEligible: false });
  assert.equal(ineligible.accept, false);
  assert.equal(ineligible.reason, "not_eligible");
});

/* ---------------- AC-07 确认弹窗与下一位语义 ---------------- */

test("AC-07 确认弹窗展示准确收件人与编辑后的最终正文，支持 submitting 防双击", () => {
  const entry = mkEntry({
    company: "星屿科技",
    title: "测试开发工程师",
    hrName: "林女士",
    hrTitle: "招聘经理",
    jobId: "job-1",
  });
  const evalRes = evaluateYesterdayUnread(entry, { nowMs: NOW });
  const edited = "林女士您好，想再请教一下测试开发工程师岗位目前更看重哪些方向？\n方便时期待回复，谢谢！";
  const model = buildFollowupConfirmModel(entry, edited, evalRes);

  assert.equal(model.platformLabel, "BOSS 直聘");
  assert.equal(model.company, "星屿科技");
  assert.equal(model.jobTitle, "测试开发工程师");
  assert.equal(model.recipientName, "林女士");
  assert.equal(model.recipientTitle, "招聘经理");
  assert.ok(model.recipient.includes("林女士"));
  assert.equal(model.finalText, edited);
  assert.equal(model.firstGreetingText, "您好，想了解贵司测试开发工程师岗位。");
  assert.equal(model.firstGreetingDate, "2026-12-28");
  assert.equal(model.firstGreetingTime, "21:36");
  assert.ok(model.threadKey);

  const html = buildFollowupConfirmHtml(model);
  assert.ok(html.includes('id="cr-followup-confirm"'));
  assert.ok(html.includes("cr-yu-confirm-grid"));
  assert.ok(html.includes("data-cr-yu-confirm"));
  assert.ok(html.includes("data-cr-yu-cancel"));
  assert.ok(html.includes("林女士 · 招聘经理"));
  assert.ok(html.includes("星屿科技"));
  assert.ok(html.includes("测试开发工程师"));
  assert.ok(html.includes(escHtml(edited)));
  assert.ok(html.includes("您好，想了解贵司测试开发工程师岗位。"));
  assert.ok(!html.includes("disabled"));

  const submittingHtml = buildFollowupConfirmHtml({ ...model, submitting: true });
  assert.ok(/data-cr-yu-confirm\s+disabled/.test(submittingHtml));
  assert.ok(/data-cr-yu-cancel\s+disabled/.test(submittingHtml));
  assert.ok(submittingHtml.includes("发送中…"));

  // XSS 转义
  const xssModel = buildFollowupConfirmModel({
    ...entry,
    company: '<img src=x onerror="alert(1)">',
    hrName: "<b>王先生</b>",
    messages: [msgAt(2026, 12, 28, 21, 36, { text: "<script>alert(1)</script>" })],
  }, "<script>alert('x')</script>", evalRes);
  const xssHtml = buildFollowupConfirmHtml(xssModel);
  assert.ok(!xssHtml.includes("<script>alert"));
  assert.ok(!xssHtml.includes("<img src=x"));
  assert.ok(xssHtml.includes("&lt;script&gt;"));
  assert.ok(xssHtml.includes("&lt;img src=x"));
});

test("AC-07 下一位循环切换；移出当前后自动选原位置下一位或前一位", () => {
  assert.equal(pickNextJobId(["a", "b", "c"], "b"), "c");
  assert.equal(pickNextJobId(["a", "b", "c"], "c"), "a");
  assert.equal(pickNextJobId(["a", "b", "c"], "a"), "b");
  assert.equal(pickNextJobId(["a"], "a"), "a");
  assert.equal(pickNextJobId([], "a"), null);
  assert.equal(pickNextJobId(["a", "b"], null), "a");

  // removedCurrent: 原列表仍包含当前项
  assert.equal(pickNextJobId(["a", "b", "c"], "b", { removedCurrent: true }), "c");
  assert.equal(pickNextJobId(["a", "b", "c"], "a", { removedCurrent: true }), "b");
  assert.equal(pickNextJobId(["a", "b", "c"], "c", { removedCurrent: true }), "b");
  assert.equal(pickNextJobId(["a"], "a", { removedCurrent: true }), null);
  assert.equal(pickNextJobId([], "a", { removedCurrent: true }), null);

  // removedCurrent: 列表已移除当前项
  assert.equal(pickNextJobId(["b", "c"], "a", { removedCurrent: true }), "b");
});

/* ---------------- UI 片段生成器 ---------------- */

test("UI 片段：对方未读标签、顶部提示条、工具栏、状态提示与操作按钮", () => {
  const eligible = { eligible: true, status: "ELIGIBLE" };
  assert.equal(buildYesterdayUnreadTagHtml(eligible), '<span class="cr-yu-tag">对方未读</span>');
  assert.equal(buildYesterdayUnreadTagHtml({ eligible: false, status: "ALREADY_READ" }), "");

  assert.ok(buildYesterdayContextBannerHtml(eligible).includes("昨天的招呼对方还没读，可以再跟进一次。"));
  assert.ok(buildYesterdayContextBannerHtml({ eligible: false, status: "FOLLOWED_UP", followedUp: true })
    .includes("已跟进 · 本次会话已锁定，不会重复发送。"));
  assert.ok(buildYesterdayContextBannerHtml({ eligible: false, status: "LOCKED_UNKNOWN", locked: true })
    .includes("上次跟进结果未知，已锁定停发，请先核实原会话。"));
  assert.equal(buildYesterdayContextBannerHtml({ eligible: false, status: "ALREADY_READ" }), "");

  const top = buildYesterdayComposerTopHtml({
    eligible: true, locked: false, followedUp: false, busy: false,
    errorMsg: "<未配置 AI>", preservedManual: true, hasAiDraft: true,
  });
  assert.ok(top.includes("data-cr-yu-generate"));
  assert.ok(top.includes("跟进一下"));
  assert.ok(top.includes("填入建议话术，可编辑"));
  assert.ok(top.includes("已保留你手写的内容"));
  assert.ok(top.includes("&lt;未配置 AI&gt;"));
  assert.ok(!top.includes("<未配置 AI>"));

  const busy = buildYesterdayComposerTopHtml({ eligible: true, busy: true });
  assert.ok(/data-cr-yu-generate\s+disabled/.test(busy));
  assert.ok(busy.includes("生成中…"));

  const lockedTop = buildYesterdayComposerTopHtml({ eligible: false, locked: true });
  assert.ok(!lockedTop.includes("data-cr-yu-generate"));
  assert.ok(lockedTop.includes("上次跟进结果未知"));

  const actions = buildYesterdayComposerActionsHtml({ sending: false, disabled: false, hasNext: true });
  assert.ok(actions.includes("data-cr-yu-next"));
  assert.ok(actions.includes("data-cr-yu-send"));
  assert.ok(actions.includes("下一位"));
  assert.ok(actions.includes("发送跟进"));
  assert.ok(!/data-cr-yu-send[^>]*disabled/.test(actions));

  const sending = buildYesterdayComposerActionsHtml({ sending: true, disabled: false, hasNext: false });
  assert.ok(/data-cr-yu-next\s+disabled/.test(sending));
  assert.ok(/data-cr-yu-send\s+disabled/.test(sending));
  assert.ok(sending.includes("发送中…"));

  const noNext = buildYesterdayComposerActionsHtml({ sending: false, disabled: false, hasNext: false });
  assert.ok(/data-cr-yu-next\s+disabled/.test(noNext));
  assert.ok(!/data-cr-yu-send[^>]*disabled/.test(noNext));
});

test("escHtml 转义 & < > 引号", () => {
  assert.equal(escHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  assert.equal(escHtml(null), "");
});

test("CSS 覆盖黑金/浅色双主题与 960px 窄屏规则", () => {
  const css = readFileSync(new URL("../public/chat-followup.css", import.meta.url), "utf8");
  for (const cls of [
    ".cr-yu-tag", ".cr-stage-tab.is-yesterday-unread", ".cr-yu-banner",
    ".cr-yu-toolbar", ".cr-yu-status-note", "dialog#cr-followup-confirm",
    ".cr-yu-confirm-grid", ".cr-yu-confirm-quote", ".cr-yu-confirm-body", ".cr-yu-confirm-actions",
  ]) {
    assert.ok(css.includes(cls), `CSS missing ${cls}`);
  }
  assert.ok(css.includes('data-theme="light"'));
  assert.ok(css.includes("@media (max-width: 960px)"));
  assert.ok(css.includes("overflow-wrap: anywhere"));
});
