import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const recovery = readFileSync(
  new URL("../src-tauri/examples/offerrouter/batch/recovery.rs", import.meta.url),
  "utf8",
);
const start = recovery.indexOf('const INCOMING_PROBE_JS: &str = r#"');
assert.ok(start > 0);
const bodyStart = start + 'const INCOMING_PROBE_JS: &str = r#"'.length;
const bodyEnd = recovery.indexOf('\n"#;', bodyStart);
assert.ok(bodyEnd > bodyStart);
const probe = recovery.slice(bodyStart + 1, bodyEnd);
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const run = new AsyncFunction(
  "__ARGS__", "useTaskSpace", "console", "process",
  "document", "location", "window", "crypto", "TextEncoder", probe,
);

function simulate(options = {}) {
  const space = options.space || "boss-deliver-1234567890123";
  const jobId = options.jobId || "demo2296";
  const company = options.company || "虚构公司";
  const title = options.title || "测试工程师";
  const sourceJobId = options.sourceJobId || jobId;
  const sourceCompany = options.sourceCompany || company;
  const sourceTitle = options.sourceTitle || title;
  const actions = [];
  const msg = options.messages || [
    { id: "hr-1", mine: false, text: "您好，方便沟通吗" },
    { id: "hr-2", mine: false, text: "可以发一份简历吗" },
  ];
  const rows = msg.map((m) => {
    const mine = Boolean(m.mine);
    const classes = new Set(["message-item"]);
    if (mine) classes.add("item-myself");
    if (m.system) classes.add("item-system");
    let message;
    if (m.pk) {
      message = {
        messageType: "articles", type: 4, bodyType: 16, templateId: 1,
        isSelf: false, text: "你与该职位竞争者PK情况",
      };
    } else {
      message = {
        isSelf: m.isSelf === undefined ? mine : m.isSelf,
        mid: m.id,
        messageId: m.id,
        text: m.text,
        ...(m.type ? { messageType: m.type } : {}),
      };
    }
    return {
      classList: { contains: (c) => classes.has(c) },
      matches: (s) => {
        if (s === ".item-myself") return mine;
        if (s === ".item-system") return Boolean(m.system);
        if (s.includes(".item-system") && Boolean(m.system)) return true;
        if (s.includes(".message-self") && mine) return true;
        return false;
      },
      dataset: {
        ...(m.auto ? { autoGreeting: "true" } : {}),
        ...(m.id ? { messageId: m.id } : {}),
      },
      __vue__: { _props: { message } },
      innerText: m.text || "",
      querySelector: (s) => {
        if (s === ".articles-center .message-card-top-title") {
          return m.pk ? { innerText: "你与该职位竞争者PK情况" } : null;
        }
        if (s.startsWith(".message-card,")) {
          return m.card || m.imageDom ? {} : null;
        }
        if (s === ".im-message__bubble--me") return null;
        if (s.includes("auto-greeting")) return m.auto ? {} : null;
        if (s.includes("sending")) return m.sending ? {} : null;
        return null;
      },
    };
  });
  const list = {
    children: rows,
    scrollHeight: options.scrollHeight ?? 100,
    clientHeight: options.clientHeight ?? 100,
    scrollTop: options.scrollTop ?? 0,
  };
  const panel = {
    querySelector(sel) {
      if (sel === ".position-name") return { innerText: sourceTitle };
      if (sel.includes(".loading")) return options.loading ? {} : null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === ".chat-message .im-list") return [list];
      return [];
    },
  };
  const source = {
    encryptJobId: sourceJobId,
    brandName: sourceCompany,
    encryptUid: "hr-demo-123",
  };
  const active = {
    parentElement: null,
    closest: () => null,
    querySelector: () => null,
    __vue__: { _props: { source } },
  };
  const nav = {
    querySelector(sel) {
      if (sel === ".label-text") return { innerText: "虚构用户" };
      if (sel === "img") {
        return { src: "https://www.zhipin.com/avatar/123/" + "a".repeat(40) };
      }
      return null;
    },
  };
  const document = {
    body: { innerText: options.body || "" },
    querySelectorAll(sel) {
      if (sel.startsWith(".dialog-wrap")) return options.dialog ? [{ offsetHeight: 100 }] : [];
      if (sel === ".user-nav .nav-figure") return options.noNav ? [] : [nav];
      if (sel.includes("li.active")) return options.noActive ? [] : [active];
      if (sel === ".chat-conversation") {
        return options.noPanel ? [] : options.twoPanels ? [panel, panel] : [panel];
      }
      return [];
    },
    querySelector(sel) {
      if (sel === ".chat-conversation") return options.noPanel ? null : panel;
      return null;
    },
  };
  const location = {
    protocol: "https:",
    host: options.host || "www.zhipin.com",
    pathname: options.pathname || "/web/geek/chat",
    href: "https://www.zhipin.com/web/geek/chat",
  };
  const window = { _PAGE: { userId: options.noUser ? null : 123 } };
  const pages = options.twoPages
    ? [{ evaluate: async () => { throw new Error("unexpected evaluate"); } }, {}]
    : [{
        evaluate: async (fn, arg) => fn(arg),
      }];
  let result;
  const task = {
    pages: async () => pages,
    handOff: async () => { actions.push("handoff"); },
    finish: async () => { actions.push("finish"); },
  };
  const console = {
    log(line) {
      if (line.startsWith("RESULT_JSON:")) result = JSON.parse(line.slice(12));
    },
  };
  return run(
    { space, jobId, company, title },
    async (name) => { actions.push("use:" + name); return task; },
    console,
    process,
    document,
    location,
    window,
    globalThis.crypto,
    globalThis.TextEncoder,
  ).then(() => ({ result, actions }));
}

test("incoming probe only reads original space and verifies two genuine HR messages", async () => {
  const { result, actions } = await simulate();
  assert.equal(result.status, "INCOMING_VERIFIED");
  assert.equal(result.space, "boss-deliver-1234567890123");
  assert.equal(result.jobId, "demo2296");
  assert.equal(result.company, "虚构公司");
  assert.equal(result.title, "测试工程师");
  assert.equal(result.incoming, 2);
  assert.equal(result.self, 0);
  assert.equal(result.total, 2);
  assert.equal(result.sent, false);
  assert.equal(result.readOnly, true);
  assert.match(result.profile, /^[a-f0-9]{64}$/);
  assert.match(result.user, /^[a-f0-9]{64}$/);
  assert.match(result.witness, /^[a-f0-9]{64}$/);
  assert.deepEqual(actions, [
    "use:boss-deliver-1234567890123",
    "handoff",
  ]);
  assert.doesNotMatch(probe, /\.click\(|\.fill\(|\.goto\(|\.setInputFiles\(|\.press\(|task\.finish|navigate/);
});

test("incoming probe ignores only the exact competitor card", async () => {
  const { result } = await simulate({
    messages: [
      { pk: true },
      { id: "hr-1", mine: false, text: "您好" },
      { id: "hr-2", mine: false, text: "在吗" },
    ],
  });
  assert.equal(result.status, "INCOMING_VERIFIED");
  assert.equal(result.incoming, 2);
  assert.equal(result.total, 2);
});

for (const [name, options, status] of [
  ["self row", { messages: [{ id: "hr-1", mine: false, text: "你好" }, { id: "me-1", mine: true, text: "你好" }] }, "CHECK_INCOMING"],
  ["one incoming", { messages: [{ id: "hr-1", mine: false, text: "你好" }] }, "CHECK_INCOMING"],
  ["three incoming", { messages: [{ id: "a", mine: false, text: "1" }, { id: "b", mine: false, text: "2" }, { id: "c", mine: false, text: "3" }] }, "CHECK_INCOMING"],
  ["wrong company", { sourceCompany: "其他公司" }, "CHECK_TARGET"],
  ["wrong job", { sourceJobId: "other" }, "CHECK_TARGET"],
  ["wrong title", { sourceTitle: "其他岗位" }, "CHECK_TARGET"],
  ["no active chat", { noActive: true }, "CHECK_TARGET"],
  ["wrong host", { host: "example.invalid" }, "CHECK_TARGET"],
  ["wrong path", { pathname: "/job_detail/demo2296.html" }, "CHECK_TARGET"],
  ["risk page", { body: "请完成安全验证" }, "VERIFICATION_REQUIRED"],
  ["limit page", { body: "今日沟通已达上限" }, "VERIFICATION_REQUIRED"],
  ["dialog", { dialog: true }, "CHECK_DIALOG"],
  ["loading", { loading: true }, "CHECK_HISTORY"],
  ["missing nav", { noNav: true }, "CHECK_ACCOUNT"],
  ["missing user id", { noUser: true }, "CHECK_ACCOUNT"],
  ["missing panel", { noPanel: true }, "CHECK_TARGET"],
  ["two panels", { twoPanels: true }, "CHECK_TARGET"],
  ["scrolled old history", { scrollHeight: 400, clientHeight: 100, scrollTop: 20 }, "CHECK_HISTORY"],
  ["duplicate id", { messages: [{ id: "dup", mine: false, text: "1" }, { id: "dup", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["missing id", { messages: [{ id: "", mine: false, text: "1" }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["empty text", { messages: [{ id: "a", mine: false, text: " " }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["system row", { messages: [{ id: "a", mine: false, text: "1", system: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["article card", { messages: [{ id: "a", mine: false, text: "卡片", type: "articles" }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["card dom", { messages: [{ id: "a", mine: false, text: "卡片", card: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["image message", { messages: [{ id: "a", mine: false, text: "图片", type: "image" }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["image dom", { messages: [{ id: "a", mine: false, text: "图片", imageDom: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["automatic row", { messages: [{ id: "a", mine: false, text: "1", auto: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["inconsistent self flag", { messages: [{ id: "a", mine: false, text: "1", isSelf: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["sending row", { messages: [{ id: "a", mine: false, text: "1", sending: true }, { id: "b", mine: false, text: "2" }] }, "CHECK_HISTORY"],
  ["two pages", { twoPages: true }, "CHECK_SPACE"],
]) {
  test("incoming probe rejects " + name, async () => {
    const { result, actions } = await simulate(options);
    assert.equal(result.status, status);
    assert.equal(result.sent, false);
    assert.equal(result.readOnly, true);
    if (status !== "CHECK_INCOMING" || !options.messages?.some((m) => !m.mine)) {
      // Failure paths still keep the original space handed off, never finished.
    }
    assert.equal(actions.at(-1), "handoff");
    assert.ok(!actions.includes("finish"));
  });
}
