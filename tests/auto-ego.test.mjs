import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = readFileSync(new URL("../src-tauri/ego_scripts/auto_greet.js", import.meta.url), "utf8");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const EXIT = Symbol("exit");
const AVATAR = "a".repeat(32);
const JOB_URL = "https://www.zhipin.com/job_detail/job-1.html";

function fixture(overrides = {}) {
  const state = {
    pathname: "/job_detail/job-1.html",
    company: "示例公司",
    title: "测试工程师",
    hrId: "hr-1",
    pageHrId: "hr-1",
    buttonText: "立即沟通",
    buttonDisabled: false,
    jobDetailVisible: true,
    panelPresent: false,
    greetDialogPresent: false,
    listPresent: false,
    editorPresent: true,
    sendButtonPresent: true,
    sendButtonDisabled: false,
    navPresent: true,
    userId: 12,
    bodyText: "",
    docTitle: "测试工程师 - 示例公司 - BOSS直聘",
    messages: [],
    draft: "",
    pending: false,
    blockDialog: false,
    activeSource: { encryptJobId: "job-1", brandName: "示例公司", encryptUid: "hr-1" },
    onStart: null,
    onSend: null,
    onFill: null,
    ...overrides,
  };
  const actions = [];
  const attrs = () => ({});

  const titleEl = { offsetHeight: 1, get innerText() { return state.title; } };
  const companyEl = { offsetHeight: 1, get innerText() { return state.company; } };
  const nav = {
    offsetHeight: 1,
    querySelector(sel) {
      if (sel === "img") return { src: `/avatar/0/${AVATAR}` };
      if (String(sel).includes("label-text")) return { innerText: "demo" };
      return null;
    },
  };
  const jobBox = {
    offsetHeight: 1,
    dataset: {},
    get __vue__() { return { data: { bossInfo: { encryptBossId: state.pageHrId } } }; },
  };
  const startAttrs = {};
  const startButton = {
    offsetHeight: 1,
    get innerText() { return state.buttonText; },
    get disabled() { return state.buttonDisabled; },
    setAttribute(k, v) { startAttrs[k] = v; },
    removeAttribute(k) { delete startAttrs[k]; },
    getAttribute(k) { return startAttrs[k] ?? null; },
  };
  const blocker = { offsetHeight: 1 };

  function messageElement(msg, index) {
    const mine = Boolean(msg.mine);
    return {
      offsetHeight: 1,
      get innerText() { return msg.innerText ?? msg.text ?? ""; },
      dataset: {
        messageId: msg.id || String(index + 1),
        ...(msg.auto ? { autoGreeting: "true" } : {}),
        ...(msg.file ? { fileName: msg.file } : {}),
      },
      matches(sel) {
        if (sel.includes(".item-myself") && mine) return true;
        if (sel.includes(".message-self") && mine) return true;
        if (sel.includes("[data-sender=self]") && mine) return true;
        if (sel.includes(".item-other") && !mine) return true;
        if (sel.includes(".message-other") && !mine) return true;
        if (sel.includes("[data-sender=other]") && !mine) return true;
        if (sel.includes("[data-sender=hr]") && !mine) return true;
        if (sel.includes(".item-system") && msg.system) return true;
        return false;
      },
      querySelector(sel) {
        if (sel.includes(".read-status") && msg.receipt) return {innerText:msg.receipt};
        if (msg.image && String(sel).includes("message-image")) return {};
        if (msg.auto && String(sel).includes("auto-greeting")) return {};
        if (mine && String(sel).includes("im-message__bubble--me")) return {};
        if (msg.failed && String(sel).includes("failed")) return {};
        return null;
      },
      get __vue__() {
        if (msg.vue === false) return undefined;
        return {
          _props: {
            message: {
              text: msg.vueText ?? msg.text ?? "",
              isSelf: mine,
              messageType: msg.image ? "image" : "text",
              mid: msg.id || String(index + 1),
              ...(msg.file ? { fileName: msg.file } : {}),
            },
          },
        };
      },
    };
  }

  const listEl = {
    offsetHeight: 1,
    get children() { return state.messages.map((m, i) => messageElement(m, i)); },
    querySelector(sel) {
      if (String(sel).includes("loading") || String(sel).includes("sending")) return state.pending ? {} : null;
      return null;
    },
  };

  const editorAttrs = {};
  const editorEl = {
    offsetHeight: 1,
    get value() { return state.draft; },
    set value(v) { state.draft = v; },
    get innerText() { return state.draft; },
    setAttribute(k, v) { editorAttrs[k] = v; },
    removeAttribute(k) { delete editorAttrs[k]; },
    getAttribute(k) { return editorAttrs[k] ?? null; },
  };

  const sendAttrs = {};
  const sendButton = {
    offsetHeight: 1,
    innerText: "发送",
    get disabled() { return state.sendButtonDisabled; },
    setAttribute(k, v) { sendAttrs[k] = v; },
    removeAttribute(k) { delete sendAttrs[k]; },
    getAttribute(k) {
      if (k === "aria-disabled") return state.sendButtonDisabled ? "true" : null;
      return sendAttrs[k] ?? null;
    },
  };

  function makePanel(isGreet) {
    const panelAttrs = {};
    return {
      offsetHeight: 1,
      get dataset() {
        return isGreet
          ? { hrId: state.pageHrId, companyName: state.company, jobTitle: state.title }
          : { companyName: state.company, jobTitle: state.title };
      },
      get classList() {
        return { contains: c => isGreet && c === "greet-boss-dialog" };
      },
      closest() { return null; },
      querySelector(sel) {
        const s = String(sel);
        if (s.includes("position-name")) return { offsetHeight: 1, innerText: state.title };
        if (s.includes("loading") || s.includes("sending") || s.includes("failed")) return state.pending ? {} : null;
        if (s.includes("company-name")) return null;
        return null;
      },
      querySelectorAll(sel) {
        const s = String(sel);
        if (s.includes("im-list") || s.includes("message-list") || s.includes("timeline")) {
          return state.listPresent ? [listEl] : [];
        }
        if (s.startsWith("textarea") || s.includes("contenteditable")) {
          return state.editorPresent ? [editorEl] : [];
        }
        if (s.startsWith("button") || s.includes(".btn-send")) {
          return state.sendButtonPresent ? [sendButton] : [];
        }
        if (s.includes("loading") || s.includes("sending") || s.includes("failed")) {
          return state.pending ? [{}] : [];
        }
        return [];
      },
      setAttribute(k, v) { panelAttrs[k] = v; },
      removeAttribute(k) { delete panelAttrs[k]; },
      getAttribute(k) { return panelAttrs[k] ?? null; },
    };
  }
  const panel = makePanel(false);
  const greetDialog = makePanel(true);
  const activeRow = {
    offsetHeight: 1,
    parentElement: null,
    closest() { return null; },
    querySelector() { return null; },
    get __vue__() { return { _props: { source: state.activeSource } }; },
  };

  function matchesSelector(sel, target) {
    if (sel.includes("nav-figure")) return state.navPresent ? [nav] : [];
    if (
      sel.includes("dialog-wrap") ||
      sel.includes("[role=dialog]") ||
      sel.startsWith("dialog") ||
      sel.includes(".el-dialog") ||
      sel.includes(".ant-modal") ||
      sel.includes(".zp-dialog") ||
      sel.includes(".a-dialog")
    ) {
      return state.blockDialog ? [blocker] : [];
    }
    if (sel.includes(".text-city")) return [{innerText:"深圳"}];
    if (sel.includes("btn-startchat") || sel.includes("op-btn-chat")) {
      return state.pathname.startsWith("/job_detail/") ? [startButton] : [];
    }
    if (sel.includes("job-detail-box") || sel.includes("job-boss-info") || sel.includes(".job-detail")) {
      return state.jobDetailVisible ? [jobBox] : [];
    }
    if (sel.includes(".greet-boss-dialog")) return state.greetDialogPresent ? [greetDialog] : [];
    if (
      sel.includes(".im-main-panel") ||
      sel.includes(".chat-conversation") ||
      sel.includes(".chat-panel") ||
      sel.includes(".im-chat-panel") ||
      sel.includes("data-chat-panel")
    ) {
      return state.panelPresent ? [panel] : [];
    }
    if (sel.includes("li.active") || sel.includes("friend-content.active") || sel.includes("friend-content.selected")) {
      return state.panelPresent ? [activeRow] : [];
    }
    if (
      sel.includes("[data-ego-startchat]") ||
      sel.includes("[data-ego-sendbtn]") ||
      sel.includes("[data-ego-autogreet-input]") ||
      sel.includes("[data-hr-id]") ||
      sel.includes("[data-boss-id]") ||
      sel.includes("[data-encrypt-boss-id]") ||
      sel.includes("[data-encrypt-uid]")
    ) {
      return [];
    }
    if (sel === "h1" || sel.includes(".job-banner h1") || sel.includes(".info-primary h1") || sel.includes(".job-name") || sel.includes(".job-title")) {
      return [titleEl];
    }
    if (sel.includes("company-info") || sel.includes(".company-name")) return [companyEl];
    return [];
  }

  const document = {
    body: { get innerText() { return state.bodyText; } },
    get title() { return state.docTitle; },
    querySelectorAll(sel) { return matchesSelector(String(sel)); },
    querySelector(sel) {
      const xs = matchesSelector(String(sel));
      return xs.length ? xs[0] : null;
    },
  };
  const location = {
    get protocol() { return "https:"; },
    get origin() { return "https://www.zhipin.com"; },
    get host() { return "www.zhipin.com"; },
    get pathname() { return state.pathname; },
  };
  const window = { get _PAGE() { return { userId: state.userId }; } };

  const page = {
    goto: async url => { actions.push("goto:" + url); },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    url: async () => "https://www.zhipin.com" + state.pathname,
    evaluate: async (fn, arg) => {
      return fn(arg);
    },
    click: async sel => {
      if (sel.includes("startchat")) {
        actions.push("click:start");
        if (state.onStart) state.onStart(state);
        else {
          state.pathname = "/web/geek/chat";
          state.panelPresent = true;
          state.listPresent = true;
        }
      } else if (sel.includes("sendbtn")) {
        actions.push("click:send");
        if (state.onSend) state.onSend(state);
        else state.messages.push({ text: state.draft, mine: true, receipt:"已读" });
      } else {
        actions.push("click:" + sel);
      }
    },
    fill: async (sel, text) => {
      actions.push("fill:" + text);
      if (state.onFill) state.onFill(state, text);
      else state.draft = text;
    },
  };

  const task = {
    spaceId: 7,
    pages: async () => [page],
    tabs: async () => [{ page }],
    adopt: async () => page,
    finish: async () => { actions.push("finish"); },
    handOff: async () => { actions.push("handoff"); },
  };

  return { state, actions, page, task, document, location, window };
}

const baseArgs = {
  url: JOB_URL,
  jobId: "1",
  accountId: "Profile 1",
  identity:Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("12")))).join("-"),
  company: "示例公司",
  title: "测试工程师",
  city: "深圳",
  jd: "接口测试",
  salary: "10-12K",
  mode: "probe",
  hrId: "",
  text: "",
  owner: "demo", stopFile: "nonexistent-stop-990",
  profileId: "Profile 1",
  space: "auto-greet-test-1",
};

async function runScript(args, f, options = {}) {
  const { taskSpace, useTaskSpace } = options;
  const logs = [];
  const process = { exit() { throw EXIT; } };
  const console = { log(line) { logs.push(line); } };
  const run = new AsyncFunction(
    "__ARGS__", "taskSpace", "useTaskSpace", "console", "process",
    "document", "location", "getComputedStyle", "window", source,
  );
  let result = null;
  try {
    await run(
      args,
      taskSpace || (async name => { f.actions.push("taskSpace:" + name); return f.task; }),
      useTaskSpace || (async name => { f.actions.push("useTaskSpace:" + name); return f.task; }),
      console,
      process,
      f.document,
      f.location,
      () => ({ visibility: "visible" }),
      f.window,
    );
  } catch (e) {
    if (e !== EXIT) throw e;
  }
  for (const line of logs) {
    if (line.startsWith("RESULT_JSON:")) result = JSON.parse(line.slice("RESULT_JSON:".length));
  }
  return result;
}

test("strict text-only: script never uses file upload APIs or attachment paths", () => {
  assert.ok(source.includes("RESULT_JSON:"));
  for (const forbidden of [
    "setInputFiles", "input[type=file]", "input[type='file']", 'input[type="file"]',
    "normalizedImagePath", "resume-image", "resume-source", "pdf",
  ]) {
    assert.ok(!source.includes(forbidden), `unexpected ${forbidden}`);
  }
});

test("probe READY reads job target and hrId without clicking and closes its own space", async () => {
  const f = fixture();
  const r = await runScript({ ...baseArgs }, f);
  assert.equal(r.status, "READY");
  assert.equal(r.hrId, "hr-1");
  assert.equal(r.taskSpaceId, 7);
  assert.ok(f.actions.includes("goto:" + JOB_URL));
  assert.equal(f.actions.some(a => a.startsWith("click") || a.startsWith("fill")), false);
  assert.equal(f.actions.includes("finish"), true);
  assert.equal(f.actions.includes("handoff"), false);
});

test("probe SKIP for already contacted and unavailable jobs", async () => {
  const a = fixture({ buttonText: "继续沟通" });
  const r1 = await runScript({ ...baseArgs }, a);
  assert.equal(r1.status, "SKIP");
  assert.equal(r1.reason, "ALREADY_CONTACTED");
  assert.equal(a.actions.some(x => x.startsWith("click")), false);
  assert.ok(a.actions.includes("finish"));

  const b = fixture({ bodyText: "职位已关闭" });
  const r2 = await runScript({ ...baseArgs }, b);
  assert.equal(r2.status, "SKIP");
  assert.equal(r2.reason, "JOB_UNAVAILABLE");
  assert.ok(b.actions.includes("finish"));
});

test("probe RISK on verification or limit pages, no action", async () => {
  for (const [patch, reason] of [[{ bodyText: "请完成安全验证" }, "VERIFICATION_REQUIRED"], [{ bodyText: "今日沟通已达上限" }, "LIMIT"]]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs }, f);
    assert.equal(r.status, "RISK");
    assert.equal(r.reason, reason);
    assert.ok(f.actions.includes("handoff"));
    assert.equal(f.actions.some(x => x.startsWith("click") || x.startsWith("fill")), false);
  }
});

test("probe UNKNOWN on target/account/hrId/argument problems", async () => {
  for (const [patch, argsPatch] of [
    [{ company: "其他公司" }, {}],
    [{ pageHrId: "" }, {}],
    [{ navPresent: false }, {}],
    [{ buttonText: "未知按钮" }, {}],
    [{}, { attachments: ["x"] }],
    [{}, { mode: "other" }],
  ]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs, ...argsPatch }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(f.actions.some(x => x.startsWith("click") || x.startsWith("fill")), false);
  }
});

test("send SENT clicks start, fills exact text once, clicks unique send and verifies one text bubble", async () => {
  const text = "您好，我想了解一下这个岗位。";
  const f = fixture();
  const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text }, f);
  assert.equal(r.status, "SENT");
  assert.equal(r.textSent, true);
  assert.equal(r.imageSent, false);
  assert.deepEqual(f.actions.filter(x => x.startsWith("click") || x.startsWith("fill")), [
    "click:start",
    "fill:" + text,
    "click:send",
  ]);
  assert.equal(f.state.messages.length, 1);
  assert.equal(f.state.messages[0].text, text);
  assert.equal(f.state.messages[0].mine, true);
  assert.ok(f.actions.includes("finish"));
});

test("send blocks existing history, automatic greeting and non-empty draft before any fill/send", async () => {
  for (const [patch, reason] of [
    [{ messages: [{ text: "您好", mine: false }] }, "CHECK_INCOMING"],
    [{ messages: [{ text: "我发过", mine: true }] }, "AUTO_GREETING_OR_HISTORY"],
    [{ messages: [{ text: "自动招呼", mine: true, auto: true }] }, "AUTO_GREETING"],
    [{ draft: "旧草稿" }, "CHECK_DRAFT"],
  ]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, reason);
    assert.equal(f.actions.includes("fill:您好"), false);
    assert.equal(f.actions.includes("click:send"), false);
    assert.ok(f.actions.includes("handoff") || f.actions.includes("finish"));
  }
});

test("send blocks wrong thread, wrong hrId and missing/disabled send controls", async () => {
  for (const patch of [
    { activeSource: { encryptJobId: "job-1", brandName: "示例公司", encryptUid: "hr-2" } },
    { activeSource: { encryptJobId: "job-1", brandName: "其他公司", encryptUid: "hr-1" } },
    { sendButtonPresent: false },
    { sendButtonDisabled: true },
    { editorPresent: false },
  ]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(f.actions.includes("click:send"), false);
  }
});

test("send blocks changed draft after fill before clicking send", async () => {
  const f = fixture({ onFill: s => { s.draft = "被改写的文本"; } });
  const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
  assert.equal(r.status, "UNKNOWN");
  assert.equal(r.reason, "CHECK_TEXT");
  assert.equal(f.actions.includes("click:send"), false);
});

test("send never claims SENT on wrong text, extra incoming message, image/file or failure", async () => {
  for (const onSend of [
    s => s.messages.push({ text: "不是定稿", mine: true }),
    s => s.messages.push({ text: "您好", mine: true }, { text: "HR 回复", mine: false }),
    s => s.messages.push({ text: "您好", mine: true, image: true }),
    s => s.messages.push({ text: "您好", mine: true, file: "demo.pdf" }),
    s => s.messages.push({ text: "您好", mine: true, failed: true }),
  ]) {
    const f = fixture({ onSend });
    const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.textSent, false);
    assert.notEqual(r.status, "SENT");
  }
});

test("send RISK after clicking start stops before fill/send", async () => {
  const f = fixture({ onStart: s => { s.pathname = "/web/geek/chat"; s.bodyText = "操作频繁"; } });
  const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
  assert.equal(r.status, "RISK");
  assert.equal(r.reason, "VERIFICATION_REQUIRED");
  assert.equal(f.actions.includes("fill:您好"), false);
  assert.equal(f.actions.includes("click:send"), false);
  assert.ok(f.actions.includes("handoff"));
});

test("stopFile prevents probe and send actions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "auto-ego-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = join(dir, "stop.flag");
  writeFileSync(stop, "stop");
  const a = fixture();
  const r1 = await runScript({ ...baseArgs, stopFile: stop }, a);
  assert.equal(r1.status, "SKIP");
  assert.equal(r1.reason, "STOPPED");
  assert.equal(a.actions.some(x => x.startsWith("goto")), false);

  const b = fixture();
  const r2 = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好", stopFile: stop }, b);
  assert.equal(r2.status, "UNKNOWN");
  assert.equal(r2.reason, "STOPPED");
  assert.equal(b.actions.some(x => x.startsWith("click") || x.startsWith("fill")), false);
});

test("send supports the original-page greeting dialog and verifies hrId/company/title", async () => {
  const text = "您好，期待交流。";
  const f = fixture({
    greetDialogPresent: false,
    onStart: s => {
      s.greetDialogPresent = true;
      s.listPresent = true;
    },
    onSend: s => s.messages.push({ text: s.draft, mine: true, receipt:"已送达" }),
  });
  const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text }, f);
  assert.equal(r.status, "SENT");
  assert.equal(r.textSent, true);
  assert.deepEqual(f.actions.filter(x => x.startsWith("click") || x.startsWith("fill")), [
    "click:start",
    "fill:" + text,
    "click:send",
  ]);
});




test("账号、岗位或明确送达回执缺失时不能认定成功",async()=>{
  const args={...baseArgs,mode:"send",hrId:"hr-1",text:"您好"};
  for (const change of [{owner:"另一个人"},{identity:"other"},{hrId:"another"}]){
    const f=fixture();
    assert.notEqual((await runScript({...args,...change},f)).status,"SENT");
    assert.equal(f.actions.some(a=>a.startsWith("click")),false);
  }
  const wrong=fixture({activeSource:{encryptJobId:"other",brandName:"示例公司",encryptUid:"hr-1"}});
  assert.notEqual((await runScript(args,wrong)).status,"SENT");
  assert.equal(wrong.actions.includes("click:send"),false);
  const unknown=fixture({onSend:s=>s.messages.push({text:s.draft,mine:true})});
  assert.equal((await runScript(args,unknown)).status,"UNKNOWN");
  assert.equal(unknown.actions.filter(a=>a==="click:send").length,1);
});
