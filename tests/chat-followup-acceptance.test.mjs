import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

await import(pathToFileURL(path.join(root, "src-tauri/ego_scripts/boss_thread.js")).href);
await import(pathToFileURL(path.join(root, "src-tauri/ego_scripts/sync_zhaopin.js")).href);
const E = globalThis.__OR_EGO_EXPORTS__;

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} found`);
  const parenOpen = src.indexOf("(", start);
  let pDepth = 0, bodyOpen = -1;
  for (let i = parenOpen; i < src.length; i++) {
    if (src[i] === "(") pDepth++;
    else if (src[i] === ")") {
      pDepth--;
      if (pDepth === 0) { bodyOpen = src.indexOf("{", i); break; }
    }
  }
  assert.ok(bodyOpen > 0, `body of ${name} found`);
  let depth = 0;
  for (let i = bodyOpen; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced ${name}`);
}

const appSrc = read("public/app.js");
const crFactory = new Function(
  "t",
  [
    extractFn(appSrc, "crParseIsoTs"),
    extractFn(appSrc, "crParseMessageTime"),
    extractFn(appSrc, "crParseTimeText"),
    extractFn(appSrc, "crCleanDisplayText"),
    extractFn(appSrc, "crSameMsgCore"),
    extractFn(appSrc, "crLastDialogueMessage"),
    extractFn(appSrc, "crHasDialogue"),
    extractFn(appSrc, "crMessagesKey"),
    extractFn(appSrc, "crAiStatus"),
    extractFn(appSrc, "crNormalizeMessages"),
    "return { crNormalize: crNormalizeMessages, parseTime: crParseTimeText, parseMessageTime: crParseMessageTime, aiStatus: crAiStatus };",
  ].join("\n")
);
const tStub = (_k, d) => d;
const { crNormalize, parseTime: crParseTime, parseMessageTime: crParseMessageTime, aiStatus: crAiStatus } = crFactory(tStub);

test("部分可见对话不被误判为缺历史阻止 AI，仅完全无对话才 missing", () => {
  const partialSession = {
    messages: [{ sender: "ME", kind: "text", text: "您好，已发招呼" }, { sender: "HR", kind: "resume_request", text: "我想要一份您的附件简历" }],
    partialContext: true, requiresSync: false, historyMissing: false, adviceBusy: false,
  };
  assert.equal(crAiStatus(partialSession), "empty");
  const hrOnly = { messages: [{ sender: "HR", text: "李想，你好" }], requiresSync: true, historyMissing: true, adviceBusy: false };
  // Even if legacy flags were left true on a session with visible dialogue, frontend guards use !crHasDialogue;
  // crAiStatus still reads flags, and crSyncBoss/crGenerateAdvice now clear them when dialogue exists.
  assert.equal(crAiStatus({ ...partialSession, messages: [] }), "missing");
});

test("裸 HH:mm 无 fetched_at 不猜日期，带 fetched_at 也不解析到未来", () => {
  const base = new Date().toISOString();
  const ts = crParseTime("23:59", base);
  assert.ok(ts > 0 && ts <= Date.now() + 2 * 60 * 1000, `bare HH:mm must not be future: ${new Date(ts).toISOString()}`);
  const yest = crParseTime("昨天 14:36", base);
  assert.ok(yest > 0 && yest < Date.now(), "yesterday time must be in the past");
  // 无 fetched_at 且无 msg_date 的裸 HH:mm 必须保持 unknown，不能按 last_synced_at 猜成今天。
  const bare = crParseMessageTime({ time: "09:13" }, base);
  assert.equal(bare.precision, "unknown");
  assert.equal(bare.ts, null);
  assert.equal(bare.dateKey, null);
  // 空串/裸"昨天"/不可识别文本绝不回退 baseTs。
  assert.equal(crParseTime("", base), 0);
  assert.equal(crParseTime("昨天", base), 0);
  assert.equal(crParseTime("完全无法识别", base), 0);
  // 带自身 fetched_at 的裸 HH:mm 才按 fetched_at 日期定位。
  const fetchedAt = new Date(2026, 11, 29, 9, 13, 0, 0).toISOString();
  const fetched = crParseMessageTime({ time: "09:13", fetched_at: fetchedAt }, "");
  assert.equal(fetched.precision, "exact");
  assert.equal(fetched.ts, new Date(2026, 11, 29, 9, 13, 0, 0).getTime());
  assert.equal(fetched.dateKey, "2026-12-29");
});

test("沟通跟进消息清洗与去重：周期循环折叠、同文不同时间保留、同id/同时间去重", () => {
  const A = { sender: "HR", text: "在吗", time: "最新" };
  const B = { sender: "HR", text: "岗位急招", time: "最新" };
  const C = { sender: "HR", text: "可以聊聊", time: "最新" };
  const dirty = [];
  for (let i = 0; i < 25; i++) dirty.push(A, B, C);
  const cleaned = crNormalize(dirty, "2026-12-28T02:00:00Z", "2026-12-01T00:00:00Z");
  assert.equal(cleaned.length, 3, "periodic duplicate cycles must collapse");

  // Same text at distinct real times is NOT collapsed.
  const distinct = crNormalize([
    { id: "1", sender: "HR", text: "好的", time: "10:00" },
    { id: "2", sender: "HR", text: "好的", time: "10:15" },
    { id: "3", sender: "HR", text: "好的", time: "10:15" },
    { id: "2", sender: "HR", text: "好的", time: "10:15" },
  ], "2026-12-28T02:00:00Z", "2026-12-28T01:00:00Z");
  assert.equal(distinct.length, 2, "distinct times preserved; identical id/time deduped");

  // Dirty DOM text with time/receipt lines is cleaned and matches clean bubble on next merge.
  const dirtyText = crNormalize([
    { sender: "HR", time: "", text: "昨天 14:36\n你好啊，可以聊一聊~\n已读" },
  ], "2026-12-28T02:00:00Z", "2026-12-28T01:00:00Z");
  assert.equal(dirtyText[0].text, "你好啊，可以聊一聊~");
});

test("沟通跟进未知时间不回退到每次变动的 updated_at/last_synced_at，也不强制单调覆盖", () => {
  const msgs = crNormalize([
    { sender: "ME", text: "首招呼", time: "" },
    { sender: "HR", text: "新回复", time: "最新" },
    { sender: "HR", text: "刚刚这条", time: "1798427000000" },
    { sender: "HR", text: "没有时间", time: "无法识别" },
  ], "2026-12-28T05:53:00Z", "2026-12-20T00:00:00Z");
  assert.equal(msgs.length, 4);
  for (const m of msgs.slice(0, 2)) {
    assert.equal(m.timePrecision, "unknown", `${m.text} must stay unknown`);
    assert.equal(m.ts, 0, `${m.text} must not borrow sync/anchor time`);
    assert.equal(m.dateKey, null);
  }
  assert.equal(msgs[2].timePrecision, "exact");
  assert.equal(msgs[2].ts, 1798427000000);
  assert.equal(msgs[3].timePrecision, "unknown");
  assert.equal(msgs[3].ts, 0, "unknown tail must not be forced monotonic to previous ts");
  // 同步时间/updated_at/anchor 改变时，未知时间消息的解析结果必须保持不变。
  const again = crNormalize([
    { sender: "ME", text: "首招呼", time: "" },
    { sender: "HR", text: "新回复", time: "最新" },
  ], "2030-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
  assert.ok(again.every((m) => m.ts === 0 && m.timePrecision === "unknown" && m.dateKey === null));
  // 裸"昨天"只给出日期，绝不补 00:00 或拉取时刻。
  const syncAt = new Date(2026, 11, 29, 9, 13, 0, 0).toISOString();
  const dateOnly = crNormalize([{ sender: "HR", text: "纯昨天", time: "昨天" }], syncAt, "");
  assert.equal(dateOnly[0].timePrecision, "date_only");
  assert.equal(dateOnly[0].ts, 0);
  assert.equal(dateOnly[0].dateKey, "2026-12-28");
});

test("Boss/智联滚动窗口合并去掉下标 key：无消息 id 位移也不重复，不同时间同文保留", () => {
  const oldWin = [
    { sender: "HR", text: "A", time: "" },
    { sender: "HR", text: "B", time: "" },
  ];
  const shifted = [
    { sender: "HR", text: "0", time: "" },
    { sender: "HR", text: "A", time: "" },
    { sender: "HR", text: "B", time: "" },
  ];
  const bMerged = E.bossThread.mergeBossThreadMessages(oldWin, shifted);
  assert.equal(bMerged.length, 3);
  const zMerged = E.zhaopinSync.mergeZhaopinMessages(oldWin, shifted);
  assert.equal(zMerged.length, 3);

  const sameTextDiffTime = [
    { sender: "HR", text: "收到", time: "1798427000000" },
    { sender: "HR", text: "收到", time: "1798427060000" },
  ];
  assert.equal(E.bossThread.mergeBossThreadMessages(sameTextDiffTime, sameTextDiffTime).length, 2);
  assert.equal(E.zhaopinSync.mergeZhaopinMessages(sameTextDiffTime, sameTextDiffTime).length, 2);
});

test("智联投递脚本 prechat 继续沟通防重与图片回执严格判定", () => {
  const zSrc = read("src-tauri/ego_scripts/deliver_zhaopin.js");
  const zInspect = new Function(`${extractFn(zSrc, "zhaopinInspect")}; return zhaopinInspect;`)();
  const zImgProbe = new Function(`${extractFn(zSrc, "zhaopinImageProbe")}; return zhaopinImageProbe;`)();

  const mkEl = (textValue, extra = {}) => ({
    innerText: textValue, offsetHeight: 30, disabled: false, dataset: {},
    getAttribute: () => null, querySelectorAll: () => [], click() {}, ...extra,
  });
  const applyBtn = mkEl("立即投递");
  const prechatBtn = mkEl("继续沟通");
  const summary = mkEl("", {
    querySelectorAll: (s) => s === ".summary-planes__title" ? [mkEl("测试工程师")] : [],
    __vue__: {
      positionDetail: { positionNumber: "J1", positionName: "测试工程师" },
      companyDetail: { companyId: 9, companyName: "虚构科技公司" },
      $store: { state: { user: { Id: 123, userId: 123, Name: "测试" }, resumes: [{ id: 456 }] } },
    },
  });
  const origDoc = globalThis.document;
  const origLoc = globalThis.location;
  const origGcs = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ visibility: "visible" });
  try {
    globalThis.location = new URL("https://www.zhaopin.com/jobdetail/J1.htm");
    globalThis.document = {
      body: { innerText: "职位详情" },
      querySelectorAll: (sel) => {
        if (sel === ".summary-planes") return [summary];
        if (sel === ".summary-planes__title") return [mkEl("测试工程师")];
        if (sel === ".company-info__name") return [mkEl("虚构科技公司")];
        if (sel === ".c-login__top__name") return [mkEl("测试")];
        if (sel === ".summary-planes__action button") return [applyBtn];
        if (sel === ".summary-planes__action button, .summary-planes__prechat") return [applyBtn, prechatBtn];
        if (sel.startsWith(".a-dialog")) return [];
        return [];
      },
    };
    const st = zInspect({
      step: "bind", targetUrl: "https://www.zhaopin.com/jobdetail/J1.htm",
      job: { company_name: "虚构科技公司", job_title: "测试工程师" },
      guard: { accountId: 123, resumeId: 456, until: Date.now() / 1000 + 60 },
      greeting: "您好", started: Date.now(),
    });
    assert.equal(st, "ALREADY_CONTACTED", "prechat button outside action container blocks re-apply");
  } finally {
    globalThis.document = origDoc;
    globalThis.location = origLoc;
    globalThis.getComputedStyle = origGcs;
  }

  // Image receipt requires a new fromMe image bubble with idServer & sendState success.
  const mkRow = (m, hasImg = false) => ({
    matches: (s) => s === ".im-message",
    __vue__: { msg: m },
    querySelector: (sel) => (hasImg && sel.includes("img")) ? { className: "photo", src: "https://cdn.x/a.png" } : null,
    querySelectorAll: (sel) => (hasImg && sel.includes("img")) ? [{ className: "photo", src: "https://cdn.x/a.png" }] : [],
  });
  const sid = "a".repeat(32);
  const textRow = mkRow({ idServer: "1", fromMe: true, sendState: "success", type: "text", content: "hi" });
  const rows = [textRow];
  const fakeInput = { disabled: false, accept: "image/*", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const imStore = {
    user: { Id: 123, userId: 123 }, selfUserId: 123,
    activeSessionId: sid, currentSession: { sessionId: sid, jobNumber: "J1" },
    sending: false,
  };
  const fakePanel = {
    offsetHeight: 100,
    __vue__: { $store: { state: { im: imStore } } },
    querySelectorAll: (sel) => {
      if (sel.includes("input[type=file]")) return [fakeInput];
      return [];
    },
    querySelector: (sel) => sel.includes("timeline") ? { children: rows } : null,
  };
  globalThis.location = new URL("https://i.zhaopin.com/im?sessionId=" + sid);
  globalThis.document = {
    body: { innerText: "聊天" },
    querySelectorAll: (sel) => sel === ".im-main-panel" ? [fakePanel] : [],
    querySelector: (sel) => sel === ".im-main-panel" ? fakePanel : null,
  };
  try {
    const prep = zImgProbe({ mode: "prepare", jobNo: "J1", bound: { accountId: 123 }, beforeIds: [], sessionId: sid });
    assert.equal(prep.status, "READY");
    assert.deepEqual(prep.beforeIds, ["1"]);
    // Only a text message arrived since prepare -> not an image receipt.
    rows.push(mkRow({ idServer: "2", fromMe: true, sendState: "success", type: "text", content: "text" }));
    const notImg = zImgProbe({ mode: "verify", jobNo: "J1", bound: { accountId: 123 }, beforeIds: prep.beforeIds, sessionId: sid });
    assert.equal(notImg, "LOADING");
    // A verified image bubble with new idServer arrives -> SENT.
    rows.push(mkRow({ idServer: "3", fromMe: true, sendState: "success", type: "image" }, true));
    const okImg = zImgProbe({ mode: "verify", jobNo: "J1", bound: { accountId: 123 }, beforeIds: prep.beforeIds, sessionId: sid });
    assert.equal(okImg.status, "SENT");
    assert.equal(okImg.idServer, "3");
    // Platform moderation rejection tip is surfaced immediately.
    const rejRows = rows.filter(r => r.__vue__.msg.idServer !== "3");
    rejRows.push(mkRow({ idServer: "99", fromMe: true, sendState: "success", type: "custom", cardType: "99", content: { msgc: "发送失败，图片包含链接/二维码等敏感信息" } }));
    const savedChildren = fakePanel.querySelector(".im-main-panel__timeline-inner").children;
    fakePanel.querySelector = (sel) => sel.includes("timeline") ? { children: rejRows } : null;
    const rej = zImgProbe({ mode: "verify", jobNo: "J1", bound: { accountId: 123 }, beforeIds: prep.beforeIds, sessionId: sid });
    assert.equal(rej.status, "PLATFORM_REJECTED");
    fakePanel.querySelector = (sel) => sel.includes("timeline") ? { children: savedChildren } : null;
  } finally {
    globalThis.document = origDoc;
    globalThis.location = origLoc;
    globalThis.getComputedStyle = origGcs;
  }
});
