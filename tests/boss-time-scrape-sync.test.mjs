import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-boss-time-"));
process.env.OFFERROUTER_DATA_DIR = tmpDir;
process.env.ROUTER_DB_PATH = path.join(tmpDir, "router.db");

const dbMod = await import("../src/db.mjs");
const {
  parseChatMessageTime,
  mergeChatMessages,
  reconcilePlatformItems,
} = await import("../src/platform-sync.mjs");
const { normalizeBossChatItem } = await import("../src/adapters/boss-adapter.mjs");

test.after(() => {
  try { dbMod.db.close(); } catch (_) {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const bossSyncSource = fs.readFileSync(
  new URL("../src-tauri/ego_scripts/sync_boss_chats.js", import.meta.url),
  "utf8",
);
const bossThreadSource = fs.readFileSync(
  new URL("../src-tauri/ego_scripts/boss_thread.js", import.meta.url),
  "utf8",
);
const openChatSource = fs.readFileSync(
  new URL("../src-tauri/ego_scripts/open_boss_chat.js", import.meta.url),
  "utf8",
);

async function loadExports(source, key) {
  const holder = {};
  const fn = new AsyncFunction("globalThis", source + `\nreturn globalThis.__OR_EGO_EXPORTS__?.[${JSON.stringify(key)}];`);
  return await fn(holder);
}

function localYmd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

test("采集脚本：列表时间优先取第一个非空值并保留 list_order 更新", async () => {
  const S = await loadExports(bossSyncSource, "bossSync");
  assert.equal(S.pickBossListTime({ lastMsgTime: "", lastTime: "", lastMessageTime: "  ", updateTime: "09:16" }, "昨天"), "09:16");
  assert.equal(S.pickBossListTime({ lastMsgTime: "" }, "昨天"), "昨天");
  assert.equal(S.pickBossListTime({ lastMsgTime: 1798450045833 }, "09:16"), "1798450045833");
  assert.equal(S.pickBossListTime({}, "   "), "");

  const merged = S.mergeBossChatSnapshots(
    [{ external_id: "a", list_order: 3, last_msg_at_raw: "昨天", last_msg: "旧" }],
    [
      { external_id: "a", list_order: 0, last_msg_at_raw: "09:16", last_msg: "新" },
      { external_id: "b", list_order: 1, last_msg_at_raw: "昨天" },
    ],
  );
  assert.deepEqual(merged.map((c) => c.external_id), ["a", "b"]);
  assert.equal(merged[0].list_order, 0);
  assert.equal(merged[0].last_msg_at_raw, "09:16");
  assert.equal(merged[1].list_order, 1);
});

test("boss_thread：保留时间分隔符并区分 vue/dom/divider 时间来源", async () => {
  const row = {
    offsetHeight: 1,
    closest: () => row,
    click() {},
    querySelector: () => null,
    __vue__: { _props: { source: { encryptJobId: "job", uid: "peer" } } },
  };
  const makeDivider = (text, cls) => ({
    dataset: {},
    innerText: text,
    querySelector: () => null,
    matches: (q) => q.includes(cls),
    __vue__: { _props: { message: {} } },
  });
  const makeMsg = ({ id, mine, text, time, domTime }) => ({
    dataset: {},
    innerText: text,
    querySelector: (sel) => {
      if (domTime && sel.includes(".item-time")) return { innerText: domTime, getAttribute: () => "" };
      return null;
    },
    matches: (q) => (mine && q === ".item-myself") || q === ".item-system" ? (q === ".item-system" ? false : true) : false,
    __vue__: { _props: { message: { mid: id, text, isSelf: mine, ...(time ? { time } : {}) } } },
  });
  const children = [
    makeDivider("昨天 14:36", ".item-time"),
    makeMsg({ id: "1", mine: false, text: "你好" }),
    makeMsg({ id: "2", mine: true, text: "好的", time: "09:20" }),
    makeDivider("12月28日 17:27", ".time-divider"),
    makeMsg({ id: "3", mine: false, text: "明天聊", domTime: "17:30" }),
    makeMsg({ id: "4", mine: false, text: "无时间" }),
  ];
  const list = { dataset: { historyComplete: "true" }, children, closest: () => null };
  const panel = {
    offsetHeight: 1,
    querySelector: (q) => {
      if (q.includes(".im-list")) return list;
      if (q === ".position-name") return { innerText: "测试" };
      return null;
    },
    querySelectorAll: () => [],
  };
  const document = {
    querySelectorAll: (q) => (q.includes(".im-main-panel") ? [panel] : [row]),
    querySelector: () => null,
  };
  const location = new URL("https://www.zhipin.com/web/geek/chat");
  const holder = {};
  const load = new AsyncFunction("globalThis", "document", "location",
    bossThreadSource + "\nreturn { readBossThread, exports: globalThis.__OR_EGO_EXPORTS__.bossThread };");
  const { readBossThread, exports: BT } = await load(holder, document, location);
  const page = { evaluate: (fn, arg) => fn(arg), waitForTimeout: async () => {} };
  const result = await readBossThread(page, { external_id: "job", job_title: "测试", peer: "peer" }, Date.now() + 10000);
  assert.equal(result.messages.length, 4);
  assert.equal(result.messages[0].time_raw, "昨天 14:36");
  assert.equal(result.messages[0].time_source, "divider");
  assert.equal(result.messages[0].time_divider_raw, "昨天 14:36");
  assert.equal(result.messages[0].time, "昨天 14:36");
  assert.ok(result.messages[0].fetched_at);
  assert.equal(result.messages[1].time_raw, "09:20");
  assert.equal(result.messages[1].time_source, "vue");
  assert.equal(result.messages[1].time_divider_raw, "昨天 14:36");
  assert.equal(result.messages[2].time_raw, "17:30");
  assert.equal(result.messages[2].time_source, "dom");
  assert.equal(result.messages[2].time_divider_raw, "12月28日 17:27");
  assert.equal(result.messages[3].time_raw, "12月28日 17:27");
  assert.equal(result.messages[3].time_source, "divider");

  const existing = [{
    id: "1", sender: "HR", text: "你好", time: "1798450045833", time_raw: "1798450045833",
    time_precision: "exact", msg_ts_ms: 1798450045833, msg_date: "2026-12-28",
  }];
  const incoming = [{
    id: "1", sender: "HR", text: "你好", time: "昨天", time_raw: "昨天",
    time_precision: "date_only", msg_ts_ms: null, msg_date: "2026-12-28",
  }];
  const merged = BT.mergeBossThreadMessages(existing, incoming);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].time, "1798450045833");
  assert.equal(merged[0].time_precision, "exact");
  const upgraded = BT.mergeBossThreadMessages(incoming, existing);
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0].time_precision, "exact");
  assert.equal(upgraded[0].time, "1798450045833");
});

test("Node 时间解析：epoch / ISO / 相对日期 / 星期 / 跨年 / 裸 HH:mm / 未知", () => {
  const ref = new Date(2026, 11, 29, 10, 30, 0); // 2026-12-29 10:30 local
  const refYmd = localYmd(ref);

  const ms = parseChatMessageTime(1798450045833, ref);
  assert.equal(ms.time_precision, "exact");
  assert.equal(ms.msg_ts_ms, 1798450045833);
  assert.equal(ms.time, new Date(1798450045833).toISOString());
  assert.equal(ms.time_raw, "1798450045833");

  const sec = parseChatMessageTime("1798450045", ref);
  assert.equal(sec.time_precision, "exact");
  assert.equal(sec.msg_ts_ms, 1798450045000);

  const iso = parseChatMessageTime("2026-12-28T09:16:00.000Z", ref);
  assert.equal(iso.time_precision, "exact");
  assert.equal(iso.msg_ts_ms, Date.parse("2026-12-28T09:16:00.000Z"));

  const ymdhm = parseChatMessageTime("2026-12-28 09:16", ref);
  assert.equal(ymdhm.time_precision, "exact");
  assert.equal(ymdhm.msg_date, "2026-12-28");
  assert.equal(ymdhm.msg_ts_ms, new Date(2026, 11, 28, 9, 16, 0).getTime());

  const today = parseChatMessageTime("今天 09:16", ref);
  assert.equal(today.time_precision, "exact");
  assert.equal(today.msg_date, refYmd);

  const yesterday = parseChatMessageTime("昨天 14:36", ref);
  assert.equal(yesterday.time_precision, "exact");
  assert.equal(yesterday.msg_date, "2026-12-28");
  assert.equal(yesterday.msg_ts_ms, new Date(2026, 11, 28, 14, 36, 0).getTime());

  const yesterdayOnly = parseChatMessageTime("昨天", ref);
  assert.equal(yesterdayOnly.time_precision, "date_only");
  assert.equal(yesterdayOnly.time, "2026-12-28");
  assert.equal(yesterdayOnly.msg_date, "2026-12-28");
  assert.equal(yesterdayOnly.msg_ts_ms, null);
  assert.equal(parseChatMessageTime("前天", ref).msg_date, "2026-12-27");

  const targetDow = (ref.getDay() + 6) % 7; // yesterday
  const names = ["日", "一", "二", "三", "四", "五", "六"];
  const weekday = parseChatMessageTime(`星期${names[targetDow]} 08:00`, ref);
  assert.equal(weekday.time_precision, "exact");
  assert.equal(weekday.msg_date, "2026-12-28");
  const weekdayOnly = parseChatMessageTime(`周${names[targetDow]}`, ref);
  assert.equal(weekdayOnly.time_precision, "date_only");
  assert.equal(weekdayOnly.msg_date, "2026-12-28");

  const cnDate = parseChatMessageTime("12月28日 17:27", ref);
  assert.equal(cnDate.time_precision, "exact");
  assert.equal(cnDate.msg_date, "2026-12-28");
  assert.equal(cnDate.msg_ts_ms, new Date(2026, 11, 28, 17, 27, 0).getTime());
  const cnDateOnly = parseChatMessageTime("12月28日", ref);
  assert.equal(cnDateOnly.time_precision, "date_only");
  assert.equal(cnDateOnly.msg_date, "2026-12-28");
  assert.equal(cnDateOnly.msg_ts_ms, null);
  const dashDate = parseChatMessageTime("12-28 17:27", ref);
  assert.equal(dashDate.time_precision, "exact");
  assert.equal(dashDate.msg_date, "2026-12-28");

  const crossYearRef = new Date(2026, 0, 2, 10, 0, 0);
  const crossYear = parseChatMessageTime("12月28日 17:27", crossYearRef);
  assert.equal(crossYear.time_precision, "exact");
  assert.equal(crossYear.msg_date, "2025-12-28");
  assert.equal(crossYear.msg_ts_ms, new Date(2025, 11, 28, 17, 27, 0).getTime());
  const crossYearDash = parseChatMessageTime("12-28", crossYearRef);
  assert.equal(crossYearDash.time_precision, "date_only");
  assert.equal(crossYearDash.msg_date, "2025-12-28");

  const minsAgo = parseChatMessageTime("5分钟前", ref);
  assert.equal(minsAgo.time_precision, "exact");
  assert.equal(minsAgo.msg_ts_ms, ref.getTime() - 5 * 60 * 1000);
  const hoursAgo = parseChatMessageTime("2小时前", ref);
  assert.equal(hoursAgo.msg_ts_ms, ref.getTime() - 2 * 60 * 60 * 1000);
  const daysAgo = parseChatMessageTime("3天前", ref);
  assert.equal(daysAgo.msg_ts_ms, ref.getTime() - 3 * 24 * 60 * 60 * 1000);
  const justNow = parseChatMessageTime("刚刚", ref);
  assert.equal(justNow.time_precision, "exact");
  assert.equal(justNow.msg_ts_ms, ref.getTime());

  const bareToday = parseChatMessageTime("09:16", ref);
  assert.equal(bareToday.time_precision, "exact");
  assert.equal(bareToday.msg_date, refYmd);
  assert.equal(bareToday.msg_ts_ms, new Date(2026, 11, 29, 9, 16, 0).getTime());
  const bareFutureWithin2Min = parseChatMessageTime("10:31", ref);
  assert.equal(bareFutureWithin2Min.msg_date, refYmd);
  const bareFutureOver2Min = parseChatMessageTime("10:33", ref);
  assert.equal(bareFutureOver2Min.msg_date, "2026-12-28");
  assert.equal(bareFutureOver2Min.msg_ts_ms, new Date(2026, 11, 28, 10, 33, 0).getTime());
  const bareLateNight = parseChatMessageTime("23:50", ref);
  assert.equal(bareLateNight.msg_date, "2026-12-28");

  for (const raw of ["", "最新", "不知道什么时候", "99:99"]) {
    const parsed = parseChatMessageTime(raw, ref);
    assert.equal(parsed.time_precision, "unknown", raw);
    assert.equal(parsed.time, "", raw);
    assert.equal(parsed.msg_ts_ms, null, raw);
    assert.equal(parsed.msg_date, null, raw);
  }
  assert.equal(parseChatMessageTime("", ref).time_raw, "");
  assert.equal(parseChatMessageTime("最新", ref).time_raw, "最新");
});

test("todayStr 使用本地日历日而不是 UTC 切片", () => {
  assert.equal(dbMod.todayStr(new Date(2026, 0, 2, 0, 30, 0)), "2026-01-02");
  assert.equal(dbMod.todayStr(new Date(2026, 11, 31, 23, 59, 0)), "2026-12-31");
});

test("预览消息去重与裸 HH:mm + 昨天日期合并", () => {
  const ref = new Date(2026, 11, 29, 10, 30, 0);
  const existingFull = [{
    sender: "HR",
    text: "你好，我看了你的简历，方便聊聊吗？",
    time: new Date(2026, 11, 28, 14, 36, 0).toISOString(),
    time_raw: "昨天 14:36",
    msg_ts_ms: new Date(2026, 11, 28, 14, 36, 0).getTime(),
    msg_date: "2026-12-28",
    time_precision: "exact",
  }];
  const preview = {
    sender: "HR",
    text: "你好，我看了你的...",
    time: "2026-12-28",
    time_raw: "昨天",
    msg_ts_ms: null,
    msg_date: "2026-12-28",
    time_precision: "date_only",
    fetched_at: ref.toISOString(),
    preview: true,
  };
  const merged = mergeChatMessages(existingFull, [preview], { referenceDate: ref, fetchedAt: ref.toISOString() });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].preview, undefined);
  assert.equal(merged[0].time_precision, "exact");
  assert.equal(merged[0].text, existingFull[0].text);

  const sameTextPreview = mergeChatMessages(existingFull, [{ ...preview, text: existingFull[0].text }], { referenceDate: ref });
  assert.equal(sameTextPreview.length, 1);
  assert.equal(sameTextPreview.filter((m) => m.preview).length, 0);

  const oldPreview = [{
    sender: "HR",
    text: "你好，我看了你的简历，方便聊聊吗？",
    time: "09:12",
    preview: true,
  }];
  const yesterdayPreview = {
    sender: "HR",
    text: "你好，我看了你的简历，方便聊聊吗？",
    time: "2026-12-28",
    time_raw: "昨天",
    msg_ts_ms: null,
    msg_date: "2026-12-28",
    time_precision: "date_only",
    preview: true,
    fetched_at: ref.toISOString(),
  };
  const combined = mergeChatMessages(oldPreview, [yesterdayPreview], { referenceDate: ref, fetchedAt: ref.toISOString() });
  assert.equal(combined.length, 1);
  assert.equal(combined[0].preview, undefined);
  assert.equal(combined[0].time_precision, "exact");
  assert.equal(combined[0].msg_date, "2026-12-28");
  assert.equal(combined[0].msg_ts_ms, new Date(2026, 11, 28, 9, 12, 0).getTime());
  assert.equal(combined[0].time, new Date(2026, 11, 28, 9, 12, 0).toISOString());
  assert.match(combined[0].time_raw, /09:12/);

  const repeated = mergeChatMessages(combined, [yesterdayPreview], { referenceDate: ref });
  assert.equal(repeated.length, 1);
});

test("BOSS 适配器透传采集时间与 list_order，不写死最新", () => {
  const item = normalizeBossChatItem({
    company_name: "虚构公司",
    job_title: "测试工程师",
    external_id: "job-1",
    last_msg: "你好",
    last_msg_at: "昨天 09:16",
    last_msg_at_raw: "昨天 09:16",
    list_order: 2,
  });
  assert.equal(item.last_msg_at, "昨天 09:16");
  assert.equal(item.last_msg_at_raw, "昨天 09:16");
  assert.equal(item.list_order, 2);
  assert.notEqual(item.last_msg_at, "最新");
  const missing = normalizeBossChatItem({ company_name: "虚构公司", external_id: "job-2" });
  assert.equal(missing.last_msg_at, "");
  assert.equal(missing.list_order, null);
});

test("full_history 与首见历史早于今日的消息不产生 NEW_REPLY", () => {
  const fullHistoryRec = reconcilePlatformItems("boss", [{
    company_name: "虚构全量公司",
    job_title: "测试工程师",
    external_id: "boss-full-1",
    last_msg: "历史消息",
    last_msg_at: "刚刚",
    last_msg_at_raw: "刚刚",
    hr_replied: true,
    unread_count: 0,
    mapped_status: "REPLIED",
  }], { mode: "full_history" });
  assert.ok(!fullHistoryRec.newEvents.some((e) => e.event_type === "NEW_REPLY"));

  const yesterdayCandidates = new Set();
  const captureYesterday = () => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    yesterdayCandidates.add(localYmd(d));
  };
  captureYesterday();
  const oldHistoryRec = reconcilePlatformItems("boss", [{
    company_name: "虚构历史公司",
    job_title: "测试工程师",
    external_id: "boss-old-1",
    last_msg: "昨天的消息",
    last_msg_at: "昨天 09:16",
    last_msg_at_raw: "昨天 09:16",
    hr_replied: true,
    unread_count: 0,
    mapped_status: "REPLIED",
  }]);
  captureYesterday();
  assert.ok(!oldHistoryRec.newEvents.some((e) => e.event_type === "NEW_REPLY"));
  const oldJob = dbMod.listJobs().find((j) => j.company_name === "虚构历史公司");
  assert.equal(oldJob.chat_messages.length, 1);
  assert.equal(oldJob.chat_messages[0].time_precision, "exact");
  assert.ok(yesterdayCandidates.has(oldJob.chat_messages[0].msg_date));
  assert.equal(oldJob.chat_messages[0].preview, true);

  const freshRec = reconcilePlatformItems("boss", [{
    company_name: "虚构新回复公司",
    job_title: "测试工程师",
    external_id: "boss-fresh-1",
    last_msg: "今天的新消息",
    last_msg_at: "刚刚",
    last_msg_at_raw: "刚刚",
    hr_replied: true,
    unread_count: 0,
    mapped_status: "REPLIED",
  }]);
  assert.ok(freshRec.newEvents.some((e) => e.event_type === "NEW_REPLY"));

  const samePreviewAgain = reconcilePlatformItems("boss", [{
    company_name: "虚构历史公司",
    job_title: "测试工程师",
    external_id: "boss-old-1",
    last_msg: "昨天的消息",
    last_msg_at: "昨天 09:16",
    last_msg_at_raw: "昨天 09:16",
    hr_replied: true,
    unread_count: 0,
    mapped_status: "REPLIED",
  }]);
  assert.ok(!samePreviewAgain.newEvents.some((e) => e.event_type === "NEW_REPLY"));
  const oldJobAgain = dbMod.listJobs().find((j) => j.company_name === "虚构历史公司");
  assert.equal(oldJobAgain.chat_messages.length, 1);
});

test("open_boss_chat 快照保留时间分隔符并记录 time_raw/time_source", async () => {
  const list = {
    children: [],
  };
  const divider = {
    dataset: {},
    innerText: "昨天 14:36",
    matches: (q) => q.includes(".item-time"),
    querySelector: () => null,
    __vue__: { _props: { message: {} } },
  };
  const msg = {
    dataset: {},
    innerText: "你好",
    matches: (q) => q === ".item-friend",
    querySelector: () => null,
    __vue__: { _props: { message: { mid: "1", text: "你好", isSelf: false } } },
  };
  list.children = [divider, msg];
  const panel = {
    offsetHeight: 1,
    querySelector: (q) => {
      if (q === ".position-name") return { innerText: "测试" };
      if (q.includes(".im-list")) return list;
      return null;
    },
    querySelectorAll: (q) => (String(q).includes(".im-list") ? [list] : []),
  };
  const row = {
    closest: () => row,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }),
    __vue__: { _props: { source: { encryptJobId: "job-open", uid: "peer", brandName: "虚构公司", name: "HR" } } },
  };
  const document = {
    body: { innerText: "消息列表" },
    querySelectorAll: (q) => {
      if (q.includes(".im-main-panel")) return [panel];
      if (q.includes(".friend-content")) return [row];
      return [];
    },
    querySelector: (q) => (q === ".position-name" ? { innerText: "测试" } : null),
  };
  let output = "";
  const page = {
    url: async () => "https://www.zhipin.com/web/geek/chat",
    goto: async () => {},
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn, arg) => fn(arg),
    mouse: { move: async () => {}, click: async () => {} },
    cdp: async () => null,
  };
  const task = {
    spaceId: "space-1",
    pages: async () => [page],
    handOff: async () => {},
    finish: async () => {},
  };
  const location = new URL("https://www.zhipin.com/web/geek/chat");
  const run = new AsyncFunction(
    "__ARGS__", "console", "listTaskSpaces", "taskSpace", "document", "location", "process", "globalThis",
    openChatSource,
  );
  await run(
    { profileId: "Profile 1", externalId: "job-open", companyName: "虚构公司", jobTitle: "测试" },
    { log: (line) => { output += line; } },
    async () => [],
    async () => task,
    document,
    location,
    { exit: () => {} },
    {},
  );
  assert.ok(output.startsWith("RESULT_JSON:"));
  const result = JSON.parse(output.slice("RESULT_JSON:".length));
  assert.equal(result.status, "HANDOFF_CHAT");
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].time_raw, "昨天 14:36");
  assert.equal(result.messages[0].time_source, "divider");
  assert.equal(result.messages[0].time_divider_raw, "昨天 14:36");
  assert.ok(result.messages[0].fetched_at);
});
