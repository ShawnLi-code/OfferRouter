import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = readFileSync(path.join(root, "public/app.js"), "utf8");

function section(start, end) {
  const first = app.indexOf(start);
  const last = app.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `${start} .. ${end}`);
  return app.slice(first, last);
}

function createCtx() {
  const ctx = vm.createContext({
    state: { data: { jobs: [], logs: [] } },
    t: (key, def, vars) => String(def ?? key).replace(/\{(\w+)\}/g, (_m, n) => String(vars?.[n] ?? "")),
    esc: (value) => String(value)
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"),
    CONTACTED_STATUSES: new Set(),
    buildConversationLedger: () => [],
    getPrimaryProfileId: () => "Profile 1",
    nativeKey: () => "",
    nativeMeta: () => ({ chat_url: "" }),
    matchesNativeStage: (entry, platform, stage) => (!stage || stage === "ALL" ? true : String(entry?.platform_stage_key || "") === String(stage)),
    platformShortLabel: (platform) => (platform === "boss" ? "BOSS" : String(platform || "")),
    profileDisplayName: (id) => String(id || ""),
    setTimeout: (fn) => { fn(); return 0; },
    setWorkerBusy: () => {},
    showVerifyBanner: () => {},
    crRenderChatReview: () => {},
    crMaybeAutoSuggest: () => {},
    crAutoRefreshNoteActivity: () => {},
    refreshState: async () => {},
    localizeEgoError: (msg) => String(msg || ""),
    appAlert: () => {},
    api: async () => ({}),
  });
  vm.runInContext([
    section("function crEnsureState(", "function crParseIsoTs("),
    section("function crParseIsoTs(", "function crCleanDisplayText("),
    section("function crCleanDisplayText(", "function crBuildEntries("),
    section("function crBuildEntries(", "function crEnsureSession("),
    section("function crEnsureSession(", "function crIsAdviceFresh("),
    section("function crConvRowHtml(", "function crEmptyListHtml("),
    section("function crWriteBackJobMessages(", "async function crSendToJob("),
  ].join("\n"), ctx);
  return ctx;
}

function buildFixture() {
  const now = new Date();
  const y = now.getFullYear(), mo = now.getMonth(), d = now.getDate();
  const at = (dayOffset, h, m) => new Date(y, mo, d + dayOffset, h, m, 0, 0);
  const dateKeyOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const syncAt = at(0, 9, 13).toISOString();
  const todayKey = dateKeyOf(at(0, 0, 0));
  const yestKey = dateKeyOf(at(-1, 0, 0));
  const baseJob = (id, company, extra = {}) => ({
    id,
    platform: "boss",
    company_name: company,
    job_title: "测试开发工程师",
    status: "CHATTING",
    boss_stage: "CHATTING",
    last_synced_at: syncAt,
    ...extra,
  });
  const jobs = [
    baseJob(100, "法本", {
      chat_messages: [
        { id: "fb1", sender: "HR", text: "您好，方便沟通吗？", time: "09:12", msg_ts_ms: at(0, 9, 12).getTime(), msg_date: todayKey, time_precision: "exact", time_raw: "09:12" },
        { id: "fb2", sender: "ME", text: "您好，方便", time: "09:16", msg_ts_ms: at(0, 9, 16).getTime(), msg_date: todayKey, time_precision: "exact", time_raw: "09:16" },
      ],
    }),
    baseJob(201, "泰科", {
      list_order: 0,
      chat_messages: [
        { id: "tk1", sender: "HR", text: "方便发一份简历吗？", time: "19:22", msg_ts_ms: at(-1, 19, 22).getTime(), msg_date: yestKey, time_precision: "exact", time_raw: "19:22" },
        { id: "tk-preview", sender: "HR", text: "方便发一份简历吗？", time: "昨天", preview: true },
      ],
    }),
    baseJob(202, "经纬", {
      list_order: 1,
      chat_messages: [
        { id: "jw1", sender: "HR", text: "请问还在看机会吗", time: "18:57", preview: true },
        { id: "jw-preview", sender: "HR", text: "请问还在看机会吗", time: "昨天", preview: true },
      ],
    }),
    baseJob(203, "汇英", {
      list_order: 2,
      chat_messages: [
        { id: "hy1", sender: "HR", text: "你好，我们聊聊", msg_ts_ms: at(-1, 17, 43).getTime(), msg_date: yestKey, time_precision: "exact", time: "17:43" },
      ],
    }),
    baseJob(204, "豪恩", {
      list_order: 3,
      chat_messages: [
        { id: "he1", sender: "HR", text: "在吗", msg_ts_ms: at(-1, 17, 39).getTime(), msg_date: yestKey, time_precision: "exact", time: "17:39" },
      ],
    }),
    baseJob(205, "中科", {
      list_order: 4,
      chat_messages: [
        { id: "zk1", sender: "HR", text: "明天方便面试吗", msg_ts_ms: at(-1, 17, 27).getTime(), msg_date: yestKey, time_precision: "exact", time: "17:27" },
      ],
    }),
    baseJob(206, "纯昨日A", {
      list_order: 1,
      chat_messages: [{ id: "da1", sender: "HR", text: "昨天的消息 A", time: "昨天" }],
    }),
    baseJob(207, "纯昨日B", {
      list_order: 0,
      chat_messages: [{ id: "db1", sender: "HR", text: "昨天的消息 B", time: "昨天" }],
    }),
    baseJob(208, "最新未知", {
      list_order: 0,
      chat_messages: [{ id: "unk1", sender: "HR", text: "只有最新标记", time: "最新" }],
    }),
    baseJob(209, "空时间未知", {
      list_order: 1,
      chat_messages: [{ id: "unk2", sender: "HR", text: "没有时间字段", time: "" }],
    }),
  ];
  return { jobs, at, dateKeyOf, syncAt, todayKey, yestKey };
}

const names = (list) => Array.from(list, (entry) => entry.company);

const baseState = () => ({
  scope: "all",
  platform: "all",
  nativeStage: "ALL",
  coreStage: "ALL",
  time: "all",
  needsReply: false,
  aiPending: false,
  search: "",
  selectedJobId: null,
  stickyJobId: null,
  readJobIds: new Set(),
});

test("截图场景：真实消息时间、去重预览、排序与时间筛选", () => {
  const ctx = createCtx();
  const fx = buildFixture();
  ctx.state.data.jobs = fx.jobs;

  const entries = ctx.crBuildEntries();
  const byName = Object.fromEntries(entries.map((e) => [e.company, e]));

  // 精确 epoch + 重复 preview 被去重；裸 19:22 与 "昨天" 预览合并为昨日精确时间。
  assert.equal(byName["泰科"].messages.length, 1);
  assert.equal(byName["泰科"].messages[0].timePrecision, "exact");
  assert.equal(byName["泰科"].lastTs, fx.at(-1, 19, 22).getTime());
  assert.equal(byName["经纬"].messages.length, 1);
  assert.equal(byName["经纬"].messages[0].timePrecision, "exact");
  assert.equal(byName["经纬"].messages[0].dateKey, fx.yestKey);
  assert.equal(byName["经纬"].messages[0].ts, fx.at(-1, 18, 57).getTime());

  // 纯"昨天"只保留日期，不补 00:00 / 同步时刻。
  assert.equal(byName["纯昨日A"].messages[0].timePrecision, "date_only");
  assert.equal(byName["纯昨日A"].messages[0].ts, 0);
  assert.equal(byName["纯昨日A"].lastDateKey, fx.yestKey);
  assert.equal(byName["纯昨日A"].lastTimePrecision, "date_only");
  // "最新"/空时间保持 unknown。
  for (const name of ["最新未知", "空时间未知"]) {
    assert.equal(byName[name].lastTimePrecision, "unknown", name);
    assert.equal(byName[name].lastTs, 0, name);
    assert.equal(byName[name].lastDateKey, null, name);
  }

  // 列表展示真实消息时间，绝不出现同步时刻 09:13 或伪造的 00:00。
  assert.equal(ctx.crFmtListTime(byName["泰科"].lastMsgTime), "昨天 19:22");
  assert.equal(ctx.crFmtListTime(byName["经纬"].lastMsgTime), "昨天 18:57");
  assert.equal(ctx.crFmtListTime(byName["纯昨日A"].lastMsgTime), "昨天");
  assert.equal(ctx.crFmtListTime(byName["最新未知"].lastMsgTime), "时间未知");
  assert.equal(ctx.crFmtListTime(byName["法本"].lastMsgTime), "09:16");
  assert.equal(ctx.crFmtFullTime(byName["纯昨日A"].lastMsgTime), fx.yestKey);
  assert.equal(ctx.crFmtFullTime(byName["最新未知"].lastMsgTime), "时间未知");
  assert.doesNotMatch(ctx.crFmtFullTime(byName["纯昨日A"].lastMsgTime), /00:00/);
  assert.equal(ctx.crFmtDivider(byName["纯昨日A"].lastMsgTime), "昨天");
  assert.doesNotMatch(ctx.crFmtDivider(byName["纯昨日A"].lastMsgTime), /00:00/);
  assert.equal(ctx.crFmtDivider(byName["最新未知"].lastMsgTime), "");

  const listHtml = ctx.crVisibleEntries(entries, baseState()).map((e) => ctx.crConvRowHtml(e, baseState())).join("");
  assert.doesNotMatch(listHtml, /09:13/);
  assert.doesNotMatch(listHtml, /00:00/);
  assert.match(listHtml, /昨天 19:22/);
  assert.match(listHtml, /昨天 18:57/);
  assert.match(listHtml, /时间未知/);

  // 全部与沟通中：法本（今日 09:16 ME 回复）排首，不处于待回复。
  const allList = ctx.crVisibleEntries(entries, { ...baseState(), coreStage: "ALL" });
  assert.equal(allList[0].company, "法本");
  const chatting = ctx.crVisibleEntries(entries, { ...baseState(), coreStage: "CHATTING" });
  assert.deepEqual(names(chatting), ["法本"]);

  // 待回复：法本不出现；昨日真实消息按时间倒序；同精度同时间按 list_order。
  const pending = ctx.crVisibleEntries(entries, { ...baseState(), coreStage: "PENDING_REPLY" });
  assert.ok(!pending.some((e) => e.company === "法本"));
  assert.deepEqual(names(Array.from(pending.slice(0, 5))), ["泰科", "经纬", "汇英", "豪恩", "中科"]);
  assert.deepEqual(
    names(Array.from(pending).filter((e) => e.lastTimePrecision === "date_only")),
    ["纯昨日B", "纯昨日A"],
  );
  assert.deepEqual(
    names(Array.from(pending).filter((e) => e.lastTimePrecision === "unknown")),
    ["最新未知", "空时间未知"],
  );

  // "今日"筛选只包含今天真实日期会话，排除昨天和未知时间。
  const todayList = ctx.crVisibleEntries(entries, { ...baseState(), time: "today" });
  assert.deepEqual(names(todayList), ["法本"]);
  assert.equal(ctx.crTimeMatch(byName["最新未知"].lastMsgTime, "today"), false);
  assert.equal(ctx.crTimeMatch(byName["纯昨日A"].lastMsgTime, "today"), false);
  assert.equal(ctx.crTimeMatch(byName["最新未知"].lastMsgTime, "all"), true);
  assert.equal(ctx.crTimeMatch({ precision: "date_only", ts: null, dateKey: fx.todayKey }, "d3"), true);
  assert.equal(ctx.crTimeMatch({ precision: "date_only", ts: null, dateKey: fx.todayKey }, "older"), false);
  // 未来日期不匹配 today / d3 / d7。
  const tomorrowKey = fx.dateKeyOf(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + 1));
  assert.equal(ctx.crTimeMatch({ precision: "date_only", ts: null, dateKey: tomorrowKey }, "today"), false);
  assert.equal(ctx.crTimeMatch({ precision: "date_only", ts: null, dateKey: tomorrowKey }, "d3"), false);
  assert.equal(ctx.crTimeMatch({ precision: "date_only", ts: null, dateKey: tomorrowKey }, "d7"), false);

  // 左侧列表不因 sticky 把不匹配筛选的会话插到首位。
  const stickyList = ctx.crVisibleEntries(entries, {
    ...baseState(), coreStage: "PENDING_REPLY", selectedJobId: 100, stickyJobId: 100,
  });
  assert.equal(stickyList[0].company, "泰科");
  assert.ok(!stickyList.some((e) => e.company === "法本"));
});

test("单条会话部分同步拿到今日 09:20 新 HR 回复后立即回写并排到待回复/全部首位", async () => {
  const ctx = createCtx();
  const fx = buildFixture();
  ctx.state.data.jobs = fx.jobs;
  const targetId = 205;
  const before = ctx.crBuildEntries().find((e) => String(e.jobId) === String(targetId));
  assert.equal(before.company, "中科");
  ctx.crEnsureSession(before);

  const oldRaw = ctx.state.data.jobs.find((j) => j.id === targetId).chat_messages.slice();
  const newHr = {
    id: "zk-new",
    sender: "HR",
    text: "明天 10 点来面试吧",
    time: "09:20",
    msg_ts_ms: fx.at(0, 9, 20).getTime(),
    msg_date: fx.todayKey,
    time_precision: "exact",
    time_raw: "09:20",
  };
  // 部分同步响应：有新消息但缺 res.job，必须回写到内存 job.chat_messages。
  ctx.api = async () => ({
    ok: false,
    contextComplete: false,
    status: "OK",
    canSendImage: false,
    messages: [...oldRaw, newHr],
  });
  await ctx.crSyncBoss(targetId);

  const jobAfter = ctx.state.data.jobs.find((j) => j.id === targetId);
  assert.ok(jobAfter.chat_messages.some((m) => m.id === "zk-new"), "new message written back to in-memory job");

  const entriesAfter = ctx.crBuildEntries();
  const after = entriesAfter.find((e) => String(e.jobId) === String(targetId));
  assert.equal(after.lastTimePrecision, "exact");
  assert.equal(after.lastDateKey, fx.todayKey);
  assert.equal(after.lastTs, fx.at(0, 9, 20).getTime());
  assert.equal(after.latestHr, true);
  assert.equal(ctx.crEntryNeedsReply(after), true);

  const pendingAfter = ctx.crVisibleEntries(entriesAfter, { ...baseState(), coreStage: "PENDING_REPLY" });
  assert.equal(pendingAfter[0].company, "中科");
  const allAfter = ctx.crVisibleEntries(entriesAfter, { ...baseState(), coreStage: "ALL" });
  assert.equal(allAfter[0].company, "中科");
});

test("旧版写入的今日 preview 裸 HH:mm（带同日 last_synced_at）正常排首，无同步时间的历史裸 HH:mm 保持未知", () => {
  const ctx = createCtx();
  const fx = buildFixture();
  const liveSyncAt = fx.at(0, 11, 54).toISOString();
  ctx.state.data.jobs = [
    ...fx.jobs,
    {
      id: 301,
      platform: "boss",
      company_name: "虚构今日新回",
      job_title: "AI测试工程师",
      status: "REPLIED",
      boss_stage: "CHATTING",
      last_synced_at: liveSyncAt,
      chat_messages: [
        { sender: "HR", text: "熟悉英文测试环境吗", time: "10:23", preview: true },
        { sender: "HR", text: "项目周期 10 个月可以接受吗", time: "11:50", preview: true },
      ],
    },
    {
      id: 302,
      platform: "boss",
      company_name: "虚构远古裸时分",
      job_title: "软件测试工程师",
      status: "REPLIED",
      boss_stage: "CHATTING",
      last_synced_at: "",
      created_at: "2026-11-22T14:09:52.506Z",
      updated_at: "2026-12-04T01:11:29.377Z",
      chat_messages: [
        { sender: "HR", text: "之前沟通过一次", time: "16:38" },
      ],
    },
  ];
  const entries = ctx.crBuildEntries();
  const todayReply = entries.find((e) => e.jobId === 301);
  assert.equal(todayReply.lastTimePrecision, "exact");
  assert.equal(todayReply.lastDateKey, fx.todayKey);
  assert.equal(ctx.crFmtListTime(todayReply.lastMsgTime), "11:50");

  const ancient = entries.find((e) => e.jobId === 302);
  assert.equal(ancient.lastTimePrecision, "unknown");
  assert.equal(ctx.crFmtListTime(ancient.lastMsgTime), "时间未知");

  const pending = ctx.crVisibleEntries(entries, { ...baseState(), coreStage: "PENDING_REPLY" });
  assert.equal(pending[0].company, "虚构今日新回");
  assert.equal(pending[1].company, "泰科");
  assert.equal(pending[pending.length - 1].company, "虚构远古裸时分");
});
