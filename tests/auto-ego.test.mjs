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
    propsBossHrId: "",
    jobInfoEncryptId: "",
    jobInfoEncryptJobId: "",
    jobInfoHrId: "",
    recruiterCardPresent: false,
    recruiterAttrs: {},
    startHrAttrs: {},
    buttonText: "立即沟通",
    buttonDisabled: false,
    jobDetailVisible: true,
    panelPresent: false,
    greetDialogPresent: false,
    listPresent: false,
    editorPresent: true,
    sendButtonPresent: true,
    sendButtonDisabled: false,
    imageInputPresent: true,
    imageInputCount: 1,
    imageInputAccept: "image/*,.png,.jpg,.jpeg",
    imageInputDisabled: false,
    imageInputFiles: [],
    confirmDialogPresent: false,
    confirmDialogPreview: true,
    confirmDialogButtons: 1,
    confirmButtonText: "发送",
    confirmButtonDisabled: false,
    uploadThrows: false,
    confirmThrows: false,
    onUpload: null,
    onConfirm: null,
    onEvaluate: null,
    toastText: "",
    navPresent: true,
    userId: 12,
    owner: "demo",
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
      if (String(sel).includes("label-text")) return { innerText: state.owner };
      return null;
    },
  };
  const jobBox = {
    offsetHeight: 1,
    dataset: {},
    get __vue__() {
      const vue = { data: { bossInfo: { encryptBossId: state.pageHrId } } };
      if (state.propsBossHrId) {
        vue._props = { bossInfo: { encryptBossId: state.propsBossHrId } };
      }
      const jobInfo = {};
      if (state.jobInfoEncryptId) jobInfo.encryptId = state.jobInfoEncryptId;
      if (state.jobInfoEncryptJobId) jobInfo.encryptJobId = state.jobInfoEncryptJobId;
      if (state.jobInfoHrId) jobInfo.bossInfo = { encryptBossId: state.jobInfoHrId };
      if (Object.keys(jobInfo).length) vue.data.jobInfo = jobInfo;
      return vue;
    },
  };
  const recruiterCard = {
    offsetHeight: 1,
    getAttribute(k) { return state.recruiterAttrs?.[k] ?? null; },
    querySelectorAll() { return []; },
  };
  const startAttrs = {};
  const startButton = {
    offsetHeight: 1,
    get innerText() { return state.buttonText; },
    get dataset() { return {url: "/wapi/zpgeek/friend/add.json?jobId=job-1"}; },
    get disabled() { return state.buttonDisabled; },
    setAttribute(k, v) { startAttrs[k] = v; },
    removeAttribute(k) { delete startAttrs[k]; },
    getAttribute(k) { return startAttrs[k] ?? state.startHrAttrs?.[k] ?? null; },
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

  const imageInputAttrs = {};
  const imageInputEl = {
    offsetHeight: 0,
    get accept() { return state.imageInputAccept; },
    get disabled() { return state.imageInputDisabled; },
    get files() { return state.imageInputFiles; },
    setAttribute(k, v) { imageInputAttrs[k] = v; },
    removeAttribute(k) { delete imageInputAttrs[k]; },
    getAttribute(k) {
      if (k === "aria-disabled") return state.imageInputDisabled ? "true" : null;
      return imageInputAttrs[k] ?? null;
    },
  };

  const confirmAttrs = {};
  const confirmButton = {
    offsetHeight: 1,
    get innerText() { return state.confirmButtonText; },
    get disabled() { return state.confirmButtonDisabled; },
    getAttribute(k) {
      if (k === "aria-disabled") return state.confirmButtonDisabled ? "true" : null;
      return confirmAttrs[k] ?? null;
    },
    setAttribute(k, v) { confirmAttrs[k] = v; },
    removeAttribute(k) { delete confirmAttrs[k]; },
  };
  const confirmDialog = {
    offsetHeight: 1,
    querySelector(sel) {
      if (String(sel).includes("img[src^='blob:']") || String(sel).includes("img")) {
        return state.confirmDialogPreview ? { src: "blob:resume-preview" } : null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (String(sel).includes("button")) {
        return Array.from({ length: state.confirmDialogButtons }, () => confirmButton);
      }
      return [];
    },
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
        if (s.includes("input[type=file]")) {
          return state.imageInputPresent ? Array.from({ length: state.imageInputCount }, () => imageInputEl) : [];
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
      const dialogs = [];
      if (state.blockDialog) dialogs.push(blocker);
      if (state.confirmDialogPresent) dialogs.push(confirmDialog);
      return dialogs;
    }
    if (sel.includes(".text-city")) return [{innerText:"深圳"}];
    if (sel.includes("btn-startchat") || sel.includes("op-btn-chat")) {
      return state.pathname.startsWith("/job_detail/") ? [startButton] : [];
    }
    if (sel.includes("job-boss-info")) {
      return state.recruiterCardPresent ? [recruiterCard] : [];
    }
    if (sel.includes("job-detail-box") || sel.includes(".job-detail")) {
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
    if (sel.includes("toast") || sel.includes("boss-popup__content")) {
      return state.toastText ? [{ offsetHeight: 1, get innerText() { return state.toastText; } }] : [];
    }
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
    href: JOB_URL,
    get protocol() { return "https:"; },
    get origin() { return "https://www.zhipin.com"; },
    get host() { return "www.zhipin.com"; },
    get pathname() { return state.pathname; },
  };
  const window = { _jobInfo: state.detailInfo, get _PAGE() { return state.pageAccount || { userId: state.userId }; } };

 

  const page = {
    goto: async url => { actions.push("goto:" + url); },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    url: async () => "https://www.zhipin.com" + state.pathname,
    evaluate: async (fn, arg) => {
      if (state.onEvaluate) state.onEvaluate(state, arg);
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
      } else if (sel.includes("autogreet-confirm")) {
        actions.push("click:confirm-image");
        if (state.confirmThrows) throw new Error("confirm failed");
        if (state.onConfirm) state.onConfirm(state);
        else {
          state.confirmDialogPresent = false;
          state.messages.push({ image: true, mine: true, receipt: "已送达" });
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
    setInputFiles: async (sel, files) => {
      actions.push("upload:" + files.join(","));
      if (state.uploadThrows) throw new Error("upload failed");
      if (state.onUpload) state.onUpload(state, files);
      else state.confirmDialogPresent = true;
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

test("仅授权单张图片上传路径，不含其他附件或联系方式外发逻辑", () => {
  assert.ok(source.includes("RESULT_JSON:"));
  assert.equal((source.match(/setInputFiles/g) || []).length, 1);
  assert.ok(source.includes('page.setInputFiles("[data-ego-autogreet-image=\'1\']", [imagePath])'));
  for (const forbidden of [
    "normalizedImagePath", "resume-image", "resume-source",
    "application/pdf", ".pdf", "input[type='file']", 'input[type="file"]',
  ]) {
    assert.ok(!source.includes(forbidden), `unexpected ${forbidden}`);
  }
  assert.ok(source.includes("containsContactExchange"));
});

test("详情页 uid 和 jobInfo 必须与当前岗位及按钮一致", async () => {
  const info = {user_id:"test~hr-123",job_id:"job-1",job_name:baseArgs.title,company:baseArgs.company};
  for (const [patch,status] of [[{},"READY"],[{job_id:"other"},"UNKNOWN"],[{company:"其他"},"UNKNOWN"]]) {
    const f = fixture({pageHrId:"",pageAccount:{uid:12},detailInfo:{...info,...patch}});
    const r = await runScript({...baseArgs},f);
    assert.equal(r.status,status,r.reason);
    if(status==="READY") assert.equal(r.hrId,info.user_id);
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
    if (patch.pageHrId === "") assert.equal(r.reason, "MISSING_HR_ID");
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

test("BOSS 未读回执视为发送成功，等待确认/失败/待确认/发送中仍判失败", async () => {
  for (const receipt of ["已读", "送达", "已送达", "未读"]) {
    const f = fixture({ onSend: s => s.messages.push({ text: s.draft, mine: true, receipt }) });
    const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
    assert.equal(r.status, "SENT", receipt);
    assert.equal(r.textSent, true, receipt);
  }
  for (const receipt of ["等待对方确认", "发送失败", "待确认", "发送中"]) {
    const f = fixture({ onSend: s => s.messages.push({ text: s.draft, mine: true, receipt }) });
    const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, f);
    assert.equal(r.status, "UNKNOWN", receipt);
    assert.equal(r.textSent, false, receipt);
  }
});

test("图片先发模式同样接受未读回执，仍拒绝等待确认/发送失败/发送中", async t => {
  const p = tempResumeImage(t);
  const text = "您好，我想了解一下这个岗位。";
  for (const receipt of ["未读", "已送达"]) {
    const f = fixture({
      onUpload: s => { s.confirmDialogPresent = true; },
      onConfirm: s => {
        s.confirmDialogPresent = false;
        s.messages.push({ id: "img-1", image: true, mine: true, receipt });
      },
      onSend: s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "未读" }),
    });
    const r = await runScript(imageSendArgs(p, { text }), f);
    assert.equal(r.status, "SENT", receipt);
    assert.equal(r.imageSent, true, receipt);
    assert.equal(r.imageStatus, "SENT", receipt);
    assert.equal(r.textSent, true, receipt);
  }
  for (const receipt of ["等待对方确认", "发送失败", "发送中"]) {
    const f = fixture({
      onUpload: s => { s.confirmDialogPresent = true; },
      onConfirm: s => {
        s.confirmDialogPresent = false;
        s.messages.push({ id: "img-1", image: true, mine: true, receipt });
      },
    });
    const r = await runScript(imageSendArgs(p, { text }), f);
    assert.equal(r.status, "UNKNOWN", receipt);
    assert.equal(r.imageSent, false, receipt);
    assert.equal(r.textSent, false, receipt);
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

test("新 HR 来源可安全读取：唯一招聘卡、立即沟通按钮、Vue props、同岗位 jobInfo", async () => {
  const cases = [
    ["card encryptBossId", { pageHrId: "", recruiterCardPresent: true, recruiterAttrs: { "data-encrypt-boss-id": "hr-card" } }, "hr-card"],
    ["card hrId", { pageHrId: "", recruiterCardPresent: true, recruiterAttrs: { "data-hr-id": "hr-card2" } }, "hr-card2"],
    ["start encryptBossId", { pageHrId: "", startHrAttrs: { "data-encrypt-boss-id": "hr-btn" } }, "hr-btn"],
    ["start hrId", { pageHrId: "", startHrAttrs: { "data-hr-id": "hr-btn2" } }, "hr-btn2"],
    ["vue props bossInfo", { pageHrId: "", propsBossHrId: "hr-props" }, "hr-props"],
    ["jobInfo encryptId bound", { pageHrId: "", jobInfoEncryptId: "job-1", jobInfoHrId: "hr-jobinfo" }, "hr-jobinfo"],
    ["jobInfo encryptJobId bound", { pageHrId: "", jobInfoEncryptJobId: "job-1", jobInfoHrId: "hr-jobinfo2" }, "hr-jobinfo2"],
    ["same id across sources", { pageHrId: "hr-same", recruiterCardPresent: true, recruiterAttrs: { "data-hr-id": "hr-same" }, startHrAttrs: { "data-hr-id": "hr-same" }, propsBossHrId: "hr-same", jobInfoEncryptId: "job-1", jobInfoHrId: "hr-same" }, "hr-same"],
  ];
  for (const [name, patch, expected] of cases) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs }, f);
    assert.equal(r.status, "READY", name + ": " + JSON.stringify(r));
    assert.equal(r.hrId, expected, name);
    assert.equal(f.actions.some(a => a.startsWith("click") || a.startsWith("fill")), false, name);
  }
  const sendFixture = fixture({
    pageHrId: "",
    recruiterCardPresent: true,
    recruiterAttrs: { "data-hr-id": "hr-1" },
  });
  const sent = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text: "您好" }, sendFixture);
  assert.equal(sent.status, "SENT");
  assert.deepEqual(sendFixture.actions.filter(x => x.startsWith("click") || x.startsWith("fill")), [
    "click:start", "fill:您好", "click:send",
  ]);
});

test("多源 HR 标识冲突返回 HR_ID_CONFLICT 且不点击", async () => {
  const conflicts = [
    { pageHrId: "hr-1", startHrAttrs: { "data-hr-id": "hr-2" } },
    { pageHrId: "hr-1", recruiterCardPresent: true, recruiterAttrs: { "data-encrypt-boss-id": "hr-2" } },
    { pageHrId: "hr-1", propsBossHrId: "hr-2" },
    { pageHrId: "hr-1", jobInfoEncryptId: "job-1", jobInfoHrId: "hr-2" },
  ];
  for (const patch of conflicts) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "HR_ID_CONFLICT");
    assert.equal(f.actions.some(a => a.startsWith("click") || a.startsWith("fill")), false);
  }
});

test("跨岗或未绑定 jobInfo 不可用且不覆盖当前合法来源", async () => {
  for (const patch of [
    { pageHrId: "", jobInfoEncryptId: "job-other", jobInfoHrId: "hr-other" },
    { pageHrId: "", jobInfoEncryptJobId: "job-other", jobInfoHrId: "hr-other" },
    { pageHrId: "", jobInfoHrId: "hr-unbound" },
    { pageHrId: "", jobInfoEncryptId: "job-1", jobInfoEncryptJobId: "job-other", jobInfoHrId: "hr-other" },
  ]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "MISSING_HR_ID");
    assert.equal(f.actions.some(a => a.startsWith("click") || a.startsWith("fill")), false);
  }
  const mixed = fixture({ pageHrId: "hr-1", jobInfoEncryptId: "job-other", jobInfoHrId: "hr-other" });
  const r = await runScript({ ...baseArgs }, mixed);
  assert.equal(r.status, "READY");
  assert.equal(r.hrId, "hr-1");
});

test("缺少 HR 时账号异常仍然停整轮", async () => {
  const f = fixture({ pageHrId: "", userId: 0 });
  const r = await runScript({ ...baseArgs }, f);
  assert.equal(r.reason, "CHECK_ACCOUNT");
  assert.equal(f.actions.some(a => a.startsWith("click")), false);
});

test("所有来源仍缺失返回 MISSING_HR_ID", async () => {
  for (const patch of [
    { pageHrId: "" },
    { pageHrId: "", recruiterCardPresent: true },
    { pageHrId: "", startHrAttrs: { "data-hr-id": "null" } },
    { pageHrId: "", jobInfoEncryptId: "job-1" },
    { pageHrId: "", propsBossHrId: "", startHrAttrs: {} },
  ]) {
    const f = fixture(patch);
    const r = await runScript({ ...baseArgs }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "MISSING_HR_ID");
    assert.equal(f.actions.some(a => a.startsWith("click") || a.startsWith("fill")), false);
  }
});

test("预检后换人 send 重核并零点击", async () => {
  const a = fixture({ pageHrId: "hr-1" });
  const probe = await runScript({ ...baseArgs }, a);
  assert.equal(probe.status, "READY");
  assert.equal(probe.hrId, "hr-1");
  a.state.pageHrId = "hr-2";
  a.actions.length = 0;
  const swapped = await runScript({ ...baseArgs, mode: "send", hrId: probe.hrId, text: "您好" }, a);
  assert.notEqual(swapped.status, "SENT");
  assert.equal(swapped.status, "UNKNOWN");
  assert.equal(a.actions.some(x => x.startsWith("click") || x.startsWith("fill")), false);

  const b = fixture({ pageHrId: "hr-1" });
  const probe2 = await runScript({ ...baseArgs }, b);
  assert.equal(probe2.status, "READY");
  b.state.startHrAttrs = { "data-hr-id": "hr-2" };
  b.actions.length = 0;
  const conflicted = await runScript({ ...baseArgs, mode: "send", hrId: probe2.hrId, text: "您好" }, b);
  assert.equal(conflicted.status, "UNKNOWN");
  assert.equal(conflicted.reason, "HR_ID_CONFLICT");
  assert.equal(b.actions.some(x => x.startsWith("click") || x.startsWith("fill")), false);
});

function tempResumeImage(t, name = "resume-image.png") {
  const dir = mkdtempSync(join(tmpdir(), "auto-ego-img-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, name);
  writeFileSync(p, "fake-image");
  return p;
}

function imageSendArgs(path, extra = {}) {
  return {
    ...baseArgs,
    mode: "send",
    hrId: "hr-1",
    text: "您好，我想了解一下这个岗位。",
    imageFirst: true,
    imagePath: path,
    ...extra,
  };
}

function imageActions(f) {
  return f.actions.filter(a => a.startsWith("click:") || a.startsWith("fill:") || a.startsWith("upload:"));
}

test("图片契约参数校验：probe 不接受图片参数，send 仅接受显式 imageFirst 与绝对存在的图片路径", async t => {
  const p = tempResumeImage(t);
  for (const args of [
    { ...baseArgs, imageFirst: true, imagePath: p },
    { ...baseArgs, imageFirst: false, imagePath: p },
  ]) {
    const f = fixture();
    const r = await runScript(args, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "CHECK_ARGS");
    assert.equal(r.imageSent, false);
    assert.equal(r.imageStatus, "NONE");
    assert.equal(f.actions.length, 0);
  }
  const missing = join(tmpdir(), "auto-ego-missing-" + Date.now() + ".png");
  for (const patch of [
    { imageFirst: "true", imagePath: p },
    { imageFirst: true, imagePath: "" },
    { imageFirst: true, imagePath: "relative/resume.png" },
    { imageFirst: true, imagePath: missing },
    { imageFirst: true, imagePath: join(tmpdir(), "resume.pdf") },
    { imageFirst: false, imagePath: p },
    { imageFirst: undefined, imagePath: p },
    { imageFirst: true, imagePath: p, attachments: ["other.pdf"] },
  ]) {
    const f = fixture();
    const r = await runScript({ ...imageSendArgs(p), ...patch }, f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "CHECK_ARGS");
    assert.equal(r.imageSent, false);
    assert.equal(r.textSent, false);
    assert.equal(f.actions.length, 0, JSON.stringify(patch));
  }
  const f2 = fixture();
  const r2 = await runScript(imageSendArgs(join(tmpdir(), "resume.pdf")), f2);
  assert.equal(r2.imageStatus, "UNKNOWN");
});

test("禁止交换联系方式：含微信/手机号/邮箱的招呼语在动作前拒绝", async t => {
  const p = tempResumeImage(t);
  for (const text of [
    "方便的话加我微信聊聊",
    "电话联系 13800138000",
    "请发邮箱 test@example.com",
  ]) {
    const f = fixture();
    const r = await runScript(imageSendArgs(p, { text }), f);
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.reason, "CHECK_TEXT");
    assert.equal(r.imageSent, false);
    assert.equal(r.imageStatus, "UNKNOWN");
    assert.equal(f.actions.some(a => a.startsWith("taskSpace") || a.startsWith("goto") || a.startsWith("upload")), false);
  }
});

test("明确授权图片优先全流程：先确认本人新图片回执，再复核后发文字，仅一次上传与一次文字发送", async t => {
  const p = tempResumeImage(t);
  const text = "您好，我想了解一下这个岗位。";
  const f = fixture({
    onUpload: s => { s.confirmDialogPresent = true; },
    onConfirm: s => {
      s.confirmDialogPresent = false;
      s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
    },
    onSend: s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读" }),
  });
  const r = await runScript(imageSendArgs(p, { text }), f);
  assert.equal(r.status, "SENT");
  assert.equal(r.textSent, true);
  assert.equal(r.imageSent, true);
  assert.equal(r.imageStatus, "SENT");
  assert.equal(r.imageId, "img-1");
  assert.equal(r.hrId, "hr-1");
  assert.deepEqual(imageActions(f), [
    "click:start",
    "upload:" + p,
    "click:confirm-image",
    "fill:" + text,
    "click:send",
  ]);
  assert.deepEqual(f.state.messages.map(m => ({ text: m.text, image: !!m.image, mine: m.mine })), [
    { text: undefined, image: true, mine: true },
    { text, image: false, mine: true },
  ]);
  assert.ok(f.actions.includes("finish"));
  assert.equal(f.actions.includes("handoff"), false);
});

test("图片上传无需确认弹窗时，以消息 innerText 的送达回执确认后继续发文字", async t => {
  const p = tempResumeImage(t);
  const text = "您好，期待交流。";
  const f = fixture({
    onUpload: s => s.messages.push({ id: "img-1", image: true, mine: true, innerText: "已送达" }),
    onSend: s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读" }),
  });
  const r = await runScript(imageSendArgs(p, { text }), f);
  assert.equal(r.status, "SENT");
  assert.equal(r.imageSent, true);
  assert.equal(r.imageStatus, "SENT");
  assert.deepEqual(imageActions(f), [
    "click:start",
    "upload:" + p,
    "fill:" + text,
    "click:send",
  ]);
});

test("未授权图片时保持纯文字流程且 imageStatus 为 NONE", async () => {
  const text = "您好，保持文字招呼。";
  const f = fixture();
  const r = await runScript({ ...baseArgs, mode: "send", hrId: "hr-1", text }, f);
  assert.equal(r.status, "SENT");
  assert.equal(r.textSent, true);
  assert.equal(r.imageSent, false);
  assert.equal(r.imageStatus, "NONE");
  assert.equal(f.actions.some(a => a.startsWith("upload:")), false);
  assert.deepEqual(imageActions(f), ["click:start", "fill:" + text, "click:send"]);
});

test("图片上传前复核失败：历史/草稿/HR/账号/风险/停止/附件控件异常均不上传不发文字", async t => {
  const p = tempResumeImage(t);
  const basePatchCases = [
    [{ messages: [{ text: "HR 已回复", mine: false }] }, "CHECK_INCOMING"],
    [{ messages: [{ text: "本人历史", mine: true, receipt: "已读" }] }, "AUTO_GREETING_OR_HISTORY"],
    [{ draft: "旧草稿" }, "CHECK_DRAFT"],
    [{ activeSource: { encryptJobId: "job-1", brandName: "示例公司", encryptUid: "hr-2" } }, "CHECK_TARGET"],
    [{ owner: "other-owner" }, "CHECK_ACCOUNT"],
    [{ title: "其他岗位" }, "CHECK_TARGET"],
    [{ imageInputPresent: false }, "CHECK_ATTACHMENT"],
    [{ imageInputCount: 2 }, "CHECK_ATTACHMENT"],
    [{ imageInputAccept: ".pdf,application/pdf" }, "CHECK_ATTACHMENT"],
    [{ imageInputDisabled: true }, "CHECK_ATTACHMENT"],
    [{ imageInputFiles: [{ name: "old.png" }] }, "CHECK_ATTACHMENT"],
  ];
  for (const [patch, reason] of basePatchCases) {
    const f = fixture(patch);
    const r = await runScript(imageSendArgs(p), f);
    assert.equal(r.status, "UNKNOWN", JSON.stringify(patch));
    assert.equal(r.reason, reason, JSON.stringify(patch));
    assert.equal(r.imageSent, false, JSON.stringify(patch));
    assert.equal(r.imageStatus, "UNKNOWN", JSON.stringify(patch));
    assert.equal(r.textSent, false, JSON.stringify(patch));
    assert.equal(f.actions.some(a => a.startsWith("upload:") || a.startsWith("fill:")), false, JSON.stringify(patch));
    assert.equal(f.actions.includes("click:send"), false);
  }
  const risk = fixture({ onStart: s => { s.pathname = "/web/geek/chat"; s.bodyText = "操作频繁"; } });
  const rr = await runScript(imageSendArgs(p), risk);
  assert.equal(rr.status, "RISK");
  assert.equal(rr.reason, "VERIFICATION_REQUIRED");
  assert.equal(rr.imageSent, false);
  assert.equal(rr.imageStatus, "UNKNOWN");
  assert.equal(risk.actions.some(a => a.startsWith("upload:") || a.startsWith("fill:") || a === "click:send"), false);

  const dir = mkdtempSync(join(tmpdir(), "auto-ego-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = join(dir, "stop.flag");
  writeFileSync(stop, "stop");
  const stopped = fixture();
  const rs = await runScript(imageSendArgs(p, { stopFile: stop }), stopped);
  assert.equal(rs.status, "UNKNOWN");
  assert.equal(rs.reason, "STOPPED");
  assert.equal(rs.imageSent, false);
  assert.equal(rs.imageStatus, "UNKNOWN");
  assert.equal(stopped.actions.some(a => a.startsWith("goto") || a.startsWith("upload:") || a.startsWith("fill:")), false);
});

test("图片上传异常/不明严格 UNKNOWN 且不重试、不发文字", async t => {
  const p = tempResumeImage(t);
  const cases = [
    ["upload throws", { uploadThrows: true }],
    ["upload no result", { onUpload: () => {} }],
    ["upload toast blocked", { onUpload: s => { s.toastText = "回复后才能发送图片"; } }],
    ["upload pending", { onUpload: s => { s.confirmDialogPresent = true; s.pending = true; } }],
    ["confirm no preview", { onUpload: s => { s.confirmDialogPresent = true; s.confirmDialogPreview = false; } }],
    ["confirm extra dialog", { onUpload: s => { s.confirmDialogPresent = true; s.blockDialog = true; } }],
    ["confirm no button", { onUpload: s => { s.confirmDialogPresent = true; s.confirmDialogButtons = 0; } }],
    ["confirm button wrong text", { onUpload: s => { s.confirmDialogPresent = true; s.confirmButtonText = "取消"; } }],
    ["confirm button disabled", { onUpload: s => { s.confirmDialogPresent = true; s.confirmButtonDisabled = true; } }],
    ["confirm throws", { onUpload: s => { s.confirmDialogPresent = true; }, confirmThrows: true }],
    ["image no receipt", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true }); } }],
    ["image waiting receipt", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true, receipt: "等待对方确认" }); } }],
    ["image failed", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true, receipt: "发送失败", failed: true }); } }],
    ["image plus incoming", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" }, { id: "m2", text: "HR", mine: false }); } }],
    ["two images", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" }, { id: "img-2", image: true, mine: true, receipt: "已送达" }); } }],
    ["image with file", { onConfirm: s => { s.confirmDialogPresent = false; s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达", file: "resume.pdf" }); } }],
  ];
  for (const [name, patch] of cases) {
    const f = fixture(patch);
    const r = await runScript(imageSendArgs(p), f);
    assert.equal(r.status, "UNKNOWN", name + ": " + JSON.stringify(r));
    assert.equal(r.textSent, false, name);
    assert.equal(r.imageSent, false, name);
    assert.equal(r.imageStatus, "UNKNOWN", name);
    assert.equal(f.actions.filter(a => a.startsWith("upload:")).length, 1, name);
    assert.equal(f.actions.some(a => a.startsWith("fill:") || a === "click:send"), false, name);
    assert.ok(f.actions.includes("handoff"), name);
  }
});

test("图片上传后检测风险立即停整轮、不确认不发文字", async t => {
  const p = tempResumeImage(t);
  const f = fixture({ onUpload: s => { s.confirmDialogPresent = true; s.bodyText = "操作频繁"; } });
  const r = await runScript(imageSendArgs(p), f);
  assert.equal(r.status, "RISK");
  assert.equal(r.reason, "VERIFICATION_REQUIRED");
  assert.equal(r.imageSent, false);
  assert.equal(r.imageStatus, "UNKNOWN");
  assert.equal(r.textSent, false);
  assert.equal(f.actions.includes("click:confirm-image"), false);
  assert.equal(f.actions.some(a => a.startsWith("fill:") || a === "click:send"), false);
  assert.ok(f.actions.includes("handoff"));
});

test("停止信号：上传后不确认；图片已确认后则回报 imageSent 但停止发文字", async t => {
  const p = tempResumeImage(t);
  const dir = mkdtempSync(join(tmpdir(), "auto-ego-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = join(dir, "stop.flag");

  const beforeConfirm = fixture({
    onUpload: s => {
      s.confirmDialogPresent = true;
      writeFileSync(stop, "stop");
    },
  });
  const r1 = await runScript(imageSendArgs(p, { stopFile: stop }), beforeConfirm);
  assert.equal(r1.status, "UNKNOWN");
  assert.equal(r1.reason, "STOPPED");
  assert.equal(r1.imageSent, false);
  assert.equal(r1.imageStatus, "UNKNOWN");
  assert.equal(beforeConfirm.actions.includes("click:confirm-image"), false);
  assert.equal(beforeConfirm.actions.some(a => a.startsWith("fill:") || a === "click:send"), false);

  const stop2Dir = mkdtempSync(join(tmpdir(), "auto-ego-stop2-"));
  t.after(() => rmSync(stop2Dir, { recursive: true, force: true }));
  const stop2 = join(stop2Dir, "stop.flag");
  const afterImage = fixture({
    onUpload: s => { s.confirmDialogPresent = true; },
    onConfirm: s => {
      s.confirmDialogPresent = false;
      s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
      writeFileSync(stop2, "stop");
    },
  });
  const r2 = await runScript(imageSendArgs(p, { stopFile: stop2 }), afterImage);
  assert.equal(r2.status, "UNKNOWN");
  assert.equal(r2.reason, "STOPPED");
  assert.equal(r2.imageSent, true);
  assert.equal(r2.imageStatus, "SENT");
  assert.equal(r2.textSent, false);
  assert.equal(afterImage.actions.some(a => a.startsWith("fill:") || a === "click:send"), false);
  assert.ok(afterImage.actions.includes("handoff"));
});

test("图片确认后发文字前复核账号/HR/岗位/历史/草稿/风险/停止，变化则不发文字并回报 imageSent", async t => {
  const p = tempResumeImage(t);
  const dir = mkdtempSync(join(tmpdir(), "auto-ego-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ["account userId", s => { s.userId = 99; }, "UNKNOWN", "CHECK_ACCOUNT"],
    ["owner", s => { s.owner = "other-owner"; }, "UNKNOWN", "CHECK_ACCOUNT"],
    ["hr", s => { s.activeSource = { encryptJobId: "job-1", brandName: "示例公司", encryptUid: "hr-2" }; }, "UNKNOWN", "CHECK_TARGET"],
    ["job", s => { s.activeSource = { encryptJobId: "job-2", brandName: "示例公司", encryptUid: "hr-1" }; }, "UNKNOWN", "CHECK_JOB"],
    ["title", s => { s.title = "其他岗位"; }, "UNKNOWN", "CHECK_TARGET"],
    ["incoming", s => { s.messages.push({ id: "hr-2", text: "HR 新消息", mine: false }); }, "UNKNOWN", "CHECK_INCOMING"],
    ["extra image", s => { s.messages.push({ id: "img-2", image: true, mine: true, receipt: "已送达" }); }, "UNKNOWN", "CHECK_HISTORY"],
    ["image receipt lost", s => { s.messages[0].receipt = "等待对方确认"; }, "UNKNOWN", "CHECK_HISTORY"],
    ["draft", s => { s.draft = "旧草稿"; }, "UNKNOWN", "CHECK_DRAFT"],
    ["send disabled", s => { s.sendButtonDisabled = true; }, "UNKNOWN", "CHECK_TEXT"],
    ["risk", s => { s.bodyText = "操作频繁"; }, "RISK", "VERIFICATION_REQUIRED"],
  ];
  for (const [name, mutate, status, reason] of cases) {
    const f = fixture({
      onUpload: s => { s.confirmDialogPresent = true; },
      onConfirm: s => {
        s.confirmDialogPresent = false;
        s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
      },
      onEvaluate: (s, arg) => {
        if (arg?.stage === "prepare_text_after_image") mutate(s);
      },
    });
    const r = await runScript(imageSendArgs(p), f);
    assert.equal(r.status, status, name + ": " + JSON.stringify(r));
    assert.equal(r.reason, reason, name + ": " + JSON.stringify(r));
    assert.equal(r.imageSent, true, name);
    assert.equal(r.imageStatus, "SENT", name);
    assert.equal(r.textSent, false, name);
    assert.equal(f.actions.some(a => a.startsWith("fill:") || a === "click:send"), false, name);
    assert.equal(f.actions.filter(a => a.startsWith("upload:")).length, 1, name);
  }

  const stopPath = join(dir, "stop.flag");
  const stopped = fixture({
    onUpload: s => { s.confirmDialogPresent = true; },
    onConfirm: s => {
      s.confirmDialogPresent = false;
      s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
    },
    onEvaluate: (s, arg) => {
      if (arg?.stage === "prepare_text_after_image") writeFileSync(stopPath, "stop");
    },
  });
  const rs = await runScript(imageSendArgs(p, { stopFile: stopPath }), stopped);
  assert.equal(rs.status, "UNKNOWN");
  assert.equal(rs.reason, "STOPPED");
  assert.equal(rs.imageSent, true);
  assert.equal(rs.imageStatus, "SENT");
  assert.equal(rs.textSent, false);
  assert.equal(stopped.actions.some(a => a.startsWith("fill:") || a === "click:send"), false);
});

test("图片已确认后文字失败/不明严格 UNKNOWN 不重试，保留 imageSent=true 与 imageStatus=SENT", async t => {
  const p = tempResumeImage(t);
  const text = "您好，我想了解一下这个岗位。";
  const cases = [
    ["wrong text", s => s.messages.push({ id: "txt-1", text: "不是定稿", mine: true, receipt: "已读" })],
    ["missing receipt", s => s.messages.push({ id: "txt-1", text: s.draft, mine: true })],
    ["failed", s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读", failed: true })],
    ["incoming after", s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读" }, { id: "m2", text: "HR", mine: false })],
    ["file extra", s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读", file: "demo.pdf" })],
    ["image extra", s => s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读", image: true })],
    ["first image changed", s => { s.messages[0].receipt = "发送中"; s.messages.push({ id: "txt-1", text: s.draft, mine: true, receipt: "已读" }); }],
  ];
  for (const [name, onSend] of cases) {
    const f = fixture({
      onUpload: s => { s.confirmDialogPresent = true; },
      onConfirm: s => {
        s.confirmDialogPresent = false;
        s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
      },
      onSend,
    });
    const r = await runScript(imageSendArgs(p, { text }), f);
    assert.equal(r.status, "UNKNOWN", name + ": " + JSON.stringify(r));
    assert.equal(r.textSent, false, name);
    assert.equal(r.imageSent, true, name);
    assert.equal(r.imageStatus, "SENT", name);
    assert.equal(f.actions.filter(a => a === "upload:" + p).length, 1, name);
    assert.equal(f.actions.filter(a => a === "click:send").length, 1, name);
    assert.ok(f.actions.includes("handoff"), name);
  }

  const changedDraft = fixture({
    onUpload: s => { s.confirmDialogPresent = true; },
    onConfirm: s => {
      s.confirmDialogPresent = false;
      s.messages.push({ id: "img-1", image: true, mine: true, receipt: "已送达" });
    },
    onFill: s => { s.draft = "被改写的文本"; },
  });
  const rd = await runScript(imageSendArgs(p, { text }), changedDraft);
  assert.equal(rd.status, "UNKNOWN");
  assert.equal(rd.reason, "CHECK_TEXT");
  assert.equal(rd.textSent, false);
  assert.equal(rd.imageSent, true);
  assert.equal(rd.imageStatus, "SENT");
  assert.equal(changedDraft.actions.includes("click:send"), false);
  assert.equal(changedDraft.actions.filter(a => a.startsWith("upload:")).length, 1);
});
