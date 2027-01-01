import {createHash} from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const script = readFileSync(new URL("../src-tauri/ego_scripts/deliver_boss.js", import.meta.url), "utf8");
const IMAGE_RECEIPT_POLL_MS = 500;
const run = new AsyncFunction("__ARGS__", "taskSpace", "process", "console", "useTaskSpace", script);

async function simulate(scenario, details = false) {
  const resume=scenario.startsWith("resume");
  const targetUrl = "https://www.zhipin.com/job_detail/example.html";
  let accountChecks=0;
  const actions = [];
  const items = [];
  const clicked = [];
  const waits = [];
  const receiptStates = [];
  let handOffCount = 0;
  let finishCount = 0;
  let imageStatus = scenario === "receiptError" ? "error" : scenario === "receiptLoading" || scenario === "receiptTimeout" ? "loading" : "read";
  let textStatus = scenario === "textError" ? "error" : "read";
  let receiptChecks = 0;
  let quotaDismissed = false;
  let startChatClicks = 0;
  let pickedThread = false;
  let navigatedToChat = false;
  let contextDestroyedOnce = false;
  const exit = Symbol();
  let result;
  const button = scenario === "old" ? "继续沟通" : "立即沟通";
  const noop = async () => {};
  const item = (mine, text = "") => ({
    innerText: text,
    classList: { contains: c => c === "message-item" || c === "item-myself" && mine },
    querySelector: s => {
      if (s.includes("img.message-image")) return mine && !text;
      if (s.includes("message-status")) {
        const state = mine ? (text ? textStatus : imageStatus) : "";
        if (s.includes("status-error")) return state === "error";
        if (s.includes("status-loading")) return state === "loading";
        if (s.includes("status-delivery") || s.includes("status-read") || s.includes("status-delivered")) return state === "delivered" || state === "read";
      }
      return false;
    },
  });
  const page = {
    goto: async()=>assert.ok(!resume), waitForTimeout: async ms => { waits.push(ms); }, waitForSelector: noop, waitForLoadState: noop,
    mouse: { wheel: noop }, url: async () => (scenario === "quotaNavigateContextDestroyed" && navigatedToChat ? "https://www.zhipin.com/web/geek/chat" : targetUrl), fill: noop,
    async evaluate(fn, arg) {
      if (scenario === "quotaNavigateContextDestroyed" && navigatedToChat && fn?.name === "quotaReminderVisible" && !contextDestroyedOnce) {
        contextDestroyedOnce = true;
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      if ((fn?.name === "bossVisibleRisk" || fn?.name === "confirmQuotaReminder" || fn?.name === "quotaReminderVisible")
          && scenario === "quotaReminderObservedDom") {
        const popupActive = startChatClicks >= 1 && !quotaDismissed;
        const pageText = "首页 职位 公司 校园 招聘 APP 登录 注册 高级测试工程师 18-25K 深圳 5-10年 大专 客户公司信息 ".repeat(12);
        const buttonSpan = {
          nodeType: 1,
          tagName: "SPAN",
          className: "btn btn-sure",
          innerText: "好",
          offsetHeight: 18,
          offsetWidth: 18,
          children: [],
          closest: sel => sel && sel.includes("greet-pop") ? popupWrapper : null,
          setAttribute(k, v) { this[k] = v; },
          removeAttribute(k) { delete this[k]; },
          getAttribute(k) { return this[k] || null; },
          querySelectorAll: () => [],
        };
        const popupMessage = {
          nodeType: 1,
          innerText: popupActive ? "您今天已与120位BOSS沟通，还剩30次沟通机会哦" : "",
          offsetHeight: popupActive ? 20 : 0,
          offsetWidth: popupActive ? 220 : 0,
          children: [],
          parentElement: null,
          matches: s => s.includes("tips"),
          setAttribute(k, v) { this[k] = v; },
          removeAttribute(k) { delete this[k]; },
          querySelectorAll: () => [],
        };
        const popupWrapper = {
          nodeType: 1,
          innerText: popupActive ? "温馨提示 您今天已与120位BOSS沟通，还剩30次沟通机会哦 好" : "",
          offsetHeight: popupActive ? 120 : 0,
          offsetWidth: popupActive ? 300 : 0,
          children: [buttonSpan],
          matches: s => s.includes("popup"),
          setAttribute(k, v) { this[k] = v; },
          removeAttribute(k) { delete this[k]; },
          querySelectorAll: sel => sel.includes("span") ? [buttonSpan] : [],
        };
        const pageRoot = {
          nodeType: 1,
          innerText: pageText + (popupActive ? " 温馨提示 您今天已与120位BOSS沟通，还剩30次沟通机会哦 好" : ""),
          offsetHeight: 2000,
          offsetWidth: 1200,
          matches: s => s.includes("dialog"),
          querySelectorAll: sel => sel.includes("a") && !sel.includes("button") ? Array(12).fill({ innerText: "nav" }) : [],
        };
        popupWrapper.parentElement = pageRoot;
        popupMessage.parentElement = popupWrapper;
        const doc = {
          title: "",
          querySelectorAll: sel => {
            if (sel.includes("data-ego-quota-ok")) return [];
            if (sel.includes('dialog_confirm') || sel.includes('span.btn-sure') || sel.includes('greet-pop')) return popupActive ? [buttonSpan] : [];
            if (sel === "a") return [pageRoot];
            return [pageRoot, popupWrapper, popupMessage];
          },
        };
        return Function("document","location","return (" + fn + ")()")(doc, new URL(targetUrl));
      }
      if (fn?.name === "bossVisibleRisk") {
        const doc = {
          title: scenario === "loginTitle" ? "安全验证" : scenario === "safetyJobTitle" ? "安全验证工程师-BOSS直聘" : "",
          body: { innerText: scenario === "jdbodysafety" ? "岗位职责：负责安全验证、验证码、操作频繁场景测试" : "" },
          querySelectorAll: () => {
            const overlays = [];
            const make = (text, cls) => ({
              innerText: text,
              offsetHeight: 28,
              offsetWidth: 200,
              matches: s => s.includes(cls),
            });
            if (scenario === "verify" || scenario === "popupVerify") overlays.push(make("请完成安全验证", ".dialog-wrap"));
            if (scenario === "limit") overlays.push(make("今日沟通已达上限", ".dialog-wrap"));
            if (scenario === "paidPopup" && startChatClicks >= 1) overlays.push(make("付费解锁更多沟通机会", ".dialog-wrap"));
            if (scenario === "receiptVerify" && actions.includes("image")) overlays.push(make("安全验证", ".verify-slider"));
            if (scenario === "quotaReminderZero" && startChatClicks >= 1) overlays.push(make("温馨提示\n您今天已与120位BOSS沟通，还剩0次沟通机会哦\n好", ".dialog-wrap"));
            if (scenario === "quotaReminder" && startChatClicks >= 1 && !quotaDismissed) overlays.push(make("温馨提示\n您今天已与120位BOSS沟通，还剩30次沟通机会哦\n好", ".dialog-wrap"));
            if (scenario === "quotaNavigateContextDestroyed" && startChatClicks >= 1 && !quotaDismissed) overlays.push(make("温馨提示\n您今天已与120位BOSS沟通，还剩30次沟通机会哦\n好", ".dialog-wrap"));
            if (scenario === "hiddenRisk") overlays.push({ innerText: "安全验证", offsetHeight: 0, offsetWidth: 0, matches: () => true });
            return overlays;
          },
        };
        return Function("document","location","return (" + fn + ")()")(doc, new URL(targetUrl));
      }
      if (fn?.name === "confirmQuotaReminder") {
        if ((scenario === "quotaReminder" || scenario === "quotaNavigateContextDestroyed") && startChatClicks >= 1 && !quotaDismissed) {
          return { found: true, matchedBy: "greet_pop_footer_confirm", buttonTag: "SPAN", buttonClass: "btn btn-sure", label: "好" };
        }
        return { found: false, matchedBy: "" };
      }
      if (fn?.name === "quotaReminderVisible") {
        return (scenario === "quotaReminder" || scenario === "quotaNavigateContextDestroyed") && startChatClicks >= 1 && !quotaDismissed;
      }
      if (fn?.name === "inspectAfterStartChat") {
        if (scenario === "chatNotOpened") return { path: "/job_detail/example.html", url: targetUrl, hasInput: false, title: "job", company: "demo" };
        if ((scenario === "quotaReminder" || scenario === "quotaReminderObservedDom") && startChatClicks < 2) return { path: "/job_detail/example.html", url: targetUrl, hasInput: false, title: "job", company: "demo" };
        return { path: "/web/geek/chat", url: "https://www.zhipin.com/web/geek/chat", hasInput: true, title: "job", company: "demo" };
      }
      if (fn?.name === "pickBossChatThread") {
        if (scenario === "pickByMarker") return { found: true, index: 1, count: 3, actualUrl: "https://www.zhipin.com/web/geek/chat", actualCompany: "demo", actualTitle: "job" };
        if (scenario === "targetNotFound" || scenario === "chatNotOpened") return { found: false, index: -1, count: 2, actualUrl: "https://www.zhipin.com/web/geek/chat", actualCompany: "other", actualTitle: "other" };
        return { found: false, index: -1, count: 0, actualUrl: "https://www.zhipin.com/web/geek/chat", actualCompany: "", actualTitle: "" };
      }
      if (fn?.name === "inspectBossJobPage") {
        const doc = {
          querySelector: sel => {
            if (sel.includes("h1")) return { innerText: scenario === "jobTitleMismatch" ? "other" : "job" };
            if (sel.includes("company-info")) return { innerText: scenario === "jobCompanyMismatch" ? "other" : "demo" };
            return null;
          },
          querySelectorAll: sel => {
            if (scenario === "dispatchTag" && sel.includes(".tag")) return [{ innerText: "劳务派遣", offsetHeight: 20, offsetWidth: 50 }];
            if (scenario === "clientCompany" && sel.includes("span,p,div")) return [{ innerText: "客户公司：虚构甲方", offsetHeight: 20, offsetWidth: 100 }];
            return [];
          },
        };
        return Function("document","location","arg","return (" + fn + ")(arg)")(doc, new URL(targetUrl), arg);
      }
      if (arg?.externalId) return scenario !== "limit";
      if (arg?.selector) return scenario !== "draft";
      if (String(fn).includes("window._PAGE")) {
        const chat = resume || accountChecks++>0;
        const uid = chat ? (scenario==="noUid"?null:scenario==="switch" && actions.length ? 456:123) : null;
        const nav = {querySelector:s=>s.includes("label")?{innerText:scenario==="account"||scenario==="missingNav"?"other":"demo"}:{src:"https://test/avatar/123/"+"a".repeat(40)}};
        return Function("window","document","location","return ("+fn+")()")({_PAGE:{userId:uid}},
          {querySelectorAll:()=>scenario==="missingNav"?[]:[nav]},new URL(chat?"https://www.zhipin.com/web/geek/chat":targetUrl));
      }
      if (arg?.stage !== undefined) {
        if (arg.stage === 1 && actions.includes("image") && items.length === 1 && arg.allowDegradedImage === false) {
          receiptStates.push(imageStatus);
          receiptChecks++;
          if (scenario === "receiptLoading" && receiptChecks >= 3) imageStatus = "delivered";
        }
        const label="你与该职位竞争者PK情况";
        const card={...item(false),__vue__:{_props:{message:{type:4,bodyType:16,templateId:scenario==="unknownCard"?2:1,
          messageType:scenario==="fakeCard"?"text":"articles",text:label,isSelf:false}}},querySelector:()=>({innerText:label})};
        const source={encryptJobId:(scenario==="wrong" || ((scenario==="receiptWrong" || scenario==="uploadMismatch") && actions.includes("image"))) ? "other":"example",brandName:scenario==="company"?"other":"demo"};
        const row={parentElement:{__vue__:{_props:{source}}},closest:()=>null,querySelector:()=>null};
        const doc = {
          body: { innerText: scenario === "verify" || scenario === "jdbodysafety" || (scenario === "receiptVerify" && actions.includes("image")) ? "安全验证" : "" },
          querySelector: () => ({innerText:scenario==="title"?"other":"job"}),
          querySelectorAll: s => s.includes("li.active") ? (scenario==="multiple"?[row,row]:[row])
             : s.includes("im-list") ? (scenario==="noList"?[]:[{children:scenario==="resumeEmpty"?[]:
                 (scenario==="receiptHistory" && actions.includes("image") ? [card] : [card,...items])}]) : [],
        };
        return Function("document","location","arg","return (" + fn + ")(arg)")(doc,new URL(targetUrl),arg);
      }
      const src = String(fn);
      if (src.includes("const unavailable")) return { url: targetUrl, chatBtnText: button, unavailable: false };
      if (src.includes("const needVerify")) return { url: targetUrl, chatBtnText: button };
      if (src.includes("data-ego-startchat")) return button;
      if (src.includes("btn-sendimg")) {
        if (scenario === "pickByMarker") return pickedThread ? { found: true, enabled: true } : { found: false, reason: "not selected yet" };
        if (scenario === "targetNotFound" || scenario === "chatNotOpened") return { found: false, reason: "not found" };
        return { found: true, enabled: scenario !== "blocked" };
      }
      if (src.includes("toastTxt")) return scenario === "uploadMismatch" ? { blocked: false, needClickConfirm: true } : { blocked: false, needClickConfirm: false };
      if (src.includes("data-ego-sendbtn")) return true;
      return false;
    },
    async setInputFiles() {
      actions.push("image");
      if (scenario !== "missing") items.push(item(true));
      if (scenario === "reply") items.push(item(false));
    },
    async click(selector) {
      clicked.push(selector);
      if (selector.includes("data-ego-quota-ok")) {
        quotaDismissed = true;
        if (scenario === "quotaNavigateContextDestroyed") navigatedToChat = true;
      }
      if (selector.includes("data-ego-startchat")) startChatClicks++;
      if (selector.includes("data-ego-pickchat")) pickedThread = true;
      if (selector.includes("data-ego-sendbtn")) {
        actions.push("text");
        items.push(item(true, "您好"));
      }
    },
  };
  const task = {
    spaceId: 612,
    pages: async () => [page],
    tabs: async () => [],
    adopt: async () => page,
    handOff: async () => { handOffCount++; },
    finish: async () => { finishCount++; },
  };
  if (scenario==="resumeHistory") items.push(item(true));
  if (scenario==="resumeIncoming") items.push(item(false));
  const continuation=resume?{space:"boss-deliver-1234567890123",userHash:createHash("sha256").update(scenario==="resumeWrong"?"456":"123").digest("hex")}:null;
  try {
    await run({ targetUrl, continuation, chatGuard:{accountId:createHash("sha256").update("demo|"+"a".repeat(40)).digest("hex"),until:scenario==="expired"?1:Date.now()/1000+600}, strictBatch:true, autoSend:true, hasImage:true,
        targetChatMeta:{ externalId:"example",companyName:"demo",jobTitle:"job" }, greetingText:"您好" },
      async () => {assert.ok(!resume);return task;},
      { exit(){ throw exit; } },
      { log(s){ result = JSON.parse(s.slice("RESULT_JSON:".length)); } },async()=>task);
  } catch (e) { if (e !== exit) throw e; }
  if (details) return { status: result.status, imageSent: result.imageSent, textSent: result.textSent, imageDegraded: result.imageDegraded, imageFailureReason: result.imageFailureReason, skipped: result.skipped, spaceClosed: result.spaceClosed, taskSpaceId: result.taskSpaceId, taskSpaceName: result.taskSpaceName, timings: result.timings, uploadAttempted: result.uploadAttempted, quotaRemaining: result.quotaRemaining, quotaReminderHandled: result.quotaReminderHandled, failureReason: result.failureReason, diagnostics: result.diagnostics, actions, clicked, waits, receiptStates, handOffCount, finishCount };
  return [result.status, actions];
}
for (const [scenario,status,actions] of [
  ["resume","SENT_WITH_IMAGE",["image","text"]],
  ["resumeWrong","CHECK_ACCOUNT",[]],
  ["resumeEmpty","CHECK_HISTORY",[]],
  ["resumeHistory","CHECK_HISTORY",[]],
  ["resumeIncoming","CHECK_INCOMING",[]],
  ["missingNav","CHECK_ACCOUNT",[]],
  ["noUid","CHECK_ACCOUNT",[]],
  ["fakeCard","CHECK_INCOMING",[]],
  ["unknownCard","CHECK_INCOMING",[]],
  ["multiple","SKIP_TARGET_MISMATCH",[]],
  ["company","SKIP_TARGET_MISMATCH",[]],
  ["title","SKIP_TARGET_MISMATCH",[]],
  ["noList","SKIP_TARGET_MISMATCH",[]],
  ["limit","LIMIT",[]],
  ["account","CHECK_ACCOUNT",[]],
  ["switch","CHECK_ACCOUNT",["image"]],
  ["expired","EXPIRED",[]],
  ["draft","CHECK_TEXT",["image"]],
  ["new","SENT_WITH_IMAGE",["image","text"]],
  ["old","CHECK_TARGET_OR_HISTORY",[]],
  ["wrong","SKIP_TARGET_MISMATCH",[]],
  ["verify","VERIFICATION_REQUIRED",[]],
  ["blocked","IMAGE_BLOCKED",[]],
  ["missing","CHECK_HISTORY",["image"]],
  ["reply","CHECK_INCOMING",["image"]],
  ["jdbodysafety","SENT_WITH_IMAGE",["image","text"]],
  ["safetyJobTitle","SENT_WITH_IMAGE",["image","text"]],
  ["loginTitle","VERIFICATION_REQUIRED",[]],
  ["hiddenRisk","SENT_WITH_IMAGE",["image","text"]],
  ["dispatchTag","SKIP_DISPATCH_JOB",[]],
  ["clientCompany","SKIP_DISPATCH_JOB",[]],
  ["jobTitleMismatch","SKIP_TARGET_MISMATCH",[]],
  ["jobCompanyMismatch","SKIP_TARGET_MISMATCH",[]],
  ["receiptWrong","CHECK_TARGET",["image"]],
  ["uploadMismatch","CHECK_TARGET",["image"]],
  ["quotaReminder","SENT_WITH_IMAGE",["image","text"]],
  ["quotaReminderObservedDom","SENT_WITH_IMAGE",["image","text"]],
  ["quotaNavigateContextDestroyed","SENT_WITH_IMAGE",["image","text"]],
  ["quotaReminderZero","LIMIT",[]],
  ["paidPopup","LIMIT",[]],
  ["targetNotFound","SKIP_TARGET_MISMATCH",[]],
  ["chatNotOpened","SKIP_TARGET_MISMATCH",[]],
  ["pickByMarker","SENT_WITH_IMAGE",["image","text"]],
]) test("batch " + scenario, async () => assert.deepEqual(await simulate(scenario), [status,actions]));

test("batch normal double receipt includes both receipts and stage timings", async () => {
  const outcome = await simulate("resume", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.equal(outcome.imageSent, true);
  assert.equal(outcome.textSent, true);
  assert.equal(outcome.imageDegraded, false);
  assert.equal(outcome.imageFailureReason, "");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  for (const key of ["imageSelectMs", "imageSubmitMs", "imageReceiptMs", "textSendMs", "textReceiptMs", "totalMs"]) {
    assert.equal(typeof outcome.timings[key], "number", key);
  }
  assert.ok(!outcome.clicked.some(selector => selector.includes("message-status")));
});

test("batch status-error triggers text-only fallback without retrying the image", async () => {
  const outcome = await simulate("receiptError", true);
  assert.equal(outcome.status, "SENT_TEXT_IMAGE_FAILED");
  assert.equal(outcome.imageSent, false);
  assert.equal(outcome.textSent, true);
  assert.equal(outcome.imageDegraded, true);
  assert.equal(outcome.imageFailureReason, "IMAGE_SEND_FAILED");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.deepEqual(outcome.receiptStates, ["error"]);
  assert.equal(outcome.waits.filter(ms => ms === IMAGE_RECEIPT_POLL_MS).length, 0);
  assert.ok(!outcome.clicked.some(selector => selector.includes("message-status")));
  assert.equal(typeof outcome.timings.textReceiptMs, "number");
});

test("batch receiptLoading accepts only a delivered image receipt", async () => {
  const outcome = await simulate("receiptLoading", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.equal(outcome.imageSent, true);
  assert.equal(outcome.textSent, true);
  assert.equal(outcome.imageDegraded, false);
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.equal(outcome.receiptStates[0], "loading");
  assert.ok(outcome.receiptStates.includes("delivered"));
  assert.ok(outcome.waits.filter(ms => ms === IMAGE_RECEIPT_POLL_MS).length >= 2);
});

test("batch 30-second receipt timeout degrades to verified text only without retrying the image", async () => {
  const outcome = await simulate("receiptTimeout", true);
  assert.equal(outcome.status, "SENT_TEXT_IMAGE_FAILED");
  assert.equal(outcome.imageSent, false);
  assert.equal(outcome.textSent, true);
  assert.equal(outcome.imageDegraded, true);
  assert.equal(outcome.imageFailureReason, "IMAGE_RECEIPT_TIMEOUT");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.ok(!outcome.clicked.some(selector => selector.includes("message-status")));
  assert.equal(outcome.receiptStates.length, 60);
  assert.ok(outcome.receiptStates.every(state => state === "loading"));
  assert.equal(outcome.waits.filter(ms => ms === IMAGE_RECEIPT_POLL_MS).length, 60);
  assert.equal(typeof outcome.timings.imageReceiptMs, "number");
  assert.equal(typeof outcome.timings.textReceiptMs, "number");
});

test("batch text receipt error stops immediately after the text send", async () => {
  const outcome = await simulate("textError", true);
  assert.equal(outcome.status, "TEXT_SEND_FAILED");
  assert.equal(outcome.textSent, false);
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.ok(!outcome.clicked.some(selector => selector.includes("message-status")));
});

for (const [scenario, terminal] of [["receiptVerify", "VERIFICATION_REQUIRED"], ["receiptHistory", "CHECK_HISTORY"]]) {
  test("batch " + scenario + " stops immediately without text fallback or retry", async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, terminal);
    assert.equal(outcome.imageSent, false);
    assert.equal(outcome.textSent, false);
    assert.equal(outcome.imageDegraded, false);
    assert.deepEqual(outcome.actions, ["image"]);
    assert.ok(!outcome.clicked.some(selector => selector.includes("message-status")));
  });
}

test("JD正文含安全验证不误报且正常发送", async () => {
  const outcome = await simulate("jdbodysafety", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.equal(outcome.imageSent, true);
  assert.equal(outcome.textSent, true);
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.equal(outcome.handOffCount, 0);
});

test("仅隐藏DOM含安全验证关键字不误报", async () => {
  const outcome = await simulate("hiddenRisk", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.equal(outcome.handOffCount, 0);
});

for (const [scenario, status] of [["popupVerify", "VERIFICATION_REQUIRED"], ["limit", "LIMIT"]]) {
  test("可见弹窗命中真风控立即停机移交：" + scenario, async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, status);
    assert.deepEqual(outcome.actions, []);
    assert.equal(outcome.imageSent, false);
    assert.equal(outcome.textSent, false);
    assert.equal(outcome.handOffCount, 1);
    assert.equal(outcome.finishCount, 0);
  });
}

for (const scenario of ["dispatchTag", "clientCompany"]) {
  test("单家非风控派遣岗自动跳过且不算发送：" + scenario, async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, "SKIP_DISPATCH_JOB");
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.imageSent, false);
    assert.equal(outcome.textSent, false);
    assert.deepEqual(outcome.actions, []);
    assert.equal(outcome.handOffCount, 0);
    assert.equal(outcome.spaceClosed, true);
    assert.equal(outcome.taskSpaceId, null);
    assert.ok(outcome.finishCount >= 1);
  });
}

for (const scenario of ["jobTitleMismatch", "jobCompanyMismatch"]) {
  test("未外发目标不匹配自动跳过且移交前关闭空间：" + scenario, async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, "SKIP_TARGET_MISMATCH");
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.imageSent, false);
    assert.equal(outcome.textSent, false);
    assert.deepEqual(outcome.actions, []);
    assert.equal(outcome.handOffCount, 0);
    assert.equal(outcome.spaceClosed, true);
    assert.equal(outcome.taskSpaceId, null);
    assert.ok(outcome.finishCount >= 1);
  });
}

test("已发送图片后目标不匹配仍按未知结果停机保留现场", async () => {
  const outcome = await simulate("receiptWrong", true);
  assert.equal(outcome.status, "CHECK_TARGET");
  assert.deepEqual(outcome.actions, ["image"]);
  assert.equal(outcome.handOffCount, 1);
  assert.equal(outcome.finishCount, 0);
  assert.equal(outcome.imageSent, false);
  assert.equal(outcome.textSent, false);
});

test("开聊提醒还剩30次自动点好并补点立即沟通继续发送", async () => {
  const outcome = await simulate("quotaReminder", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.equal(outcome.quotaRemaining, 30);
  assert.equal(outcome.quotaReminderHandled, true);
  assert.equal(outcome.handOffCount, 0);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-startchat")).length, 2);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-quota-ok")).length, 1);
  assert.match(outcome.diagnostics.dialogText, /还剩30次沟通机会/);
  assert.equal(outcome.diagnostics.quotaReminderHandled, true);
});

test("真实DOM结构：整页容器被排除，精确greet-pop确认按钮可点掉并续聊", async () => {
  const outcome = await simulate("quotaReminderObservedDom", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.equal(outcome.quotaRemaining, 30);
  assert.equal(outcome.quotaReminderHandled, true);
  assert.equal(outcome.handOffCount, 0);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-startchat")).length, 2);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-quota-ok")).length, 1);
  assert.match(outcome.diagnostics.dialogText, /还剩30次沟通机会/);
  assert.ok(!outcome.diagnostics.dialogText.includes("首页"));
  assert.ok(outcome.diagnostics.dialogText.length <= 160);
  assert.equal(outcome.diagnostics.quotaReminderHandled, true);
  assert.equal(outcome.diagnostics.quotaButtonMatched, true);
  assert.equal(outcome.diagnostics.quotaButtonMatchedBy, "greet_pop_footer_confirm");
  assert.equal(outcome.diagnostics.quotaButtonClicked, true);
  assert.equal(outcome.diagnostics.quotaPopupClosed, true);
  assert.equal(outcome.diagnostics.quotaHandledVia, "popup_closed");
  assert.equal(outcome.diagnostics.quotaNavigateDetected, false);
});

test("点击好按钮后evaluate上下文销毁且跳转聊天页，视为已处理且绝不补点立即沟通", async () => {
  const outcome = await simulate("quotaNavigateContextDestroyed", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.equal(outcome.quotaRemaining, 30);
  assert.equal(outcome.quotaReminderHandled, true);
  assert.equal(outcome.handOffCount, 0);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-startchat")).length, 1);
  assert.equal(outcome.clicked.filter(s => s.includes("data-ego-quota-ok")).length, 1);
  assert.equal(outcome.diagnostics.quotaButtonMatched, true);
  assert.equal(outcome.diagnostics.quotaButtonMatchedBy, "greet_pop_footer_confirm");
  assert.equal(outcome.diagnostics.quotaButtonClicked, true);
  assert.equal(outcome.diagnostics.quotaContextDestroyedTolerated, true);
  assert.equal(outcome.diagnostics.quotaNavigateDetected, true);
  assert.equal(outcome.diagnostics.quotaHandledVia, "navigation");
  assert.equal(outcome.diagnostics.quotaPopupClosed, false);
  assert.equal(outcome.diagnostics.quotaReminderHandled, true);
});

for (const [scenario, label] of [["quotaReminderZero", "开聊提醒还剩0次"], ["paidPopup", "付费解锁弹窗"]]) {
  test(label + "仍硬停机并移交现场", async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, "LIMIT");
    assert.deepEqual(outcome.actions, []);
    assert.equal(outcome.handOffCount, 1);
    assert.equal(outcome.finishCount, 0);
    assert.equal(outcome.textSent, false);
    assert.equal(outcome.imageSent, false);
    assert.ok(outcome.diagnostics.dialogText.length > 0);
    if (scenario === "quotaReminderZero") {
      assert.equal(outcome.quotaRemaining, 0);
      assert.equal(outcome.quotaReminderHandled, false);
    }
  });
}

test("选择图片后目标不匹配不得误判零外发跳过", async () => {
  const outcome = await simulate("uploadMismatch", true);
  assert.equal(outcome.status, "CHECK_TARGET");
  assert.notEqual(outcome.skipped, true);
  assert.equal(outcome.uploadAttempted, true);
  assert.deepEqual(outcome.actions, ["image"]);
  assert.equal(outcome.handOffCount, 1);
  assert.equal(outcome.finishCount, 0);
  assert.equal(outcome.failureReason, "CHAT_JOB_ID_MISMATCH");
});

test("聊天列表未找到目标会话时细分诊断并零外发跳过", async () => {
  const outcome = await simulate("targetNotFound", true);
  assert.equal(outcome.status, "SKIP_TARGET_MISMATCH");
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.failureReason, "CHAT_TARGET_NOT_FOUND");
  assert.equal(outcome.diagnostics.failureReason, "CHAT_TARGET_NOT_FOUND");
  assert.equal(outcome.diagnostics.actualUrl, "https://www.zhipin.com/web/geek/chat");
  assert.equal(outcome.diagnostics.actualTitle, "other");
  assert.equal(outcome.diagnostics.actualCompany, "other");
  assert.equal(outcome.diagnostics.activeChatCount, 2);
  assert.equal(outcome.handOffCount, 0);
  assert.ok(outcome.finishCount >= 1);
  assert.deepEqual(outcome.actions, []);
});

test("点击后仍未打开聊天页记录 CHAT_NOT_OPENED 并零外发跳过", async () => {
  const outcome = await simulate("chatNotOpened", true);
  assert.equal(outcome.status, "SKIP_TARGET_MISMATCH");
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.failureReason, "CHAT_NOT_OPENED");
  assert.equal(outcome.failureReason, outcome.diagnostics.failureReason);
  assert.equal(outcome.handOffCount, 0);
  assert.deepEqual(outcome.actions, []);
});

test("聊天列表按定位标记点击同一目标节点而不是固定 nth", async () => {
  const outcome = await simulate("pickByMarker", true);
  assert.equal(outcome.status, "SENT_WITH_IMAGE");
  assert.deepEqual(outcome.actions, ["image", "text"]);
  assert.ok(outcome.clicked.includes("[data-ego-pickchat='1']"));
  assert.ok(!outcome.clicked.some(s => s.includes(".user-list .friend-content >> nth=")));
  assert.equal(outcome.diagnostics.actualUrl, "https://www.zhipin.com/web/geek/chat");
  assert.equal(outcome.diagnostics.activeChatCount, 3);
  assert.equal(outcome.diagnostics.actualCompany, "demo");
  assert.equal(outcome.diagnostics.actualTitle, "job");
});

for (const [scenario, reason, extra] of [
  ["company", "CHAT_COMPANY_MISMATCH", { actualCompany: "other", actualTitle: "job", activeChatCount: 1 }],
  ["title", "CHAT_TITLE_MISMATCH", { actualCompany: "demo", actualTitle: "other", activeChatCount: 1 }],
  ["wrong", "CHAT_JOB_ID_MISMATCH", { actualCompany: "demo", actualTitle: "job", activeChatCount: 1 }],
  ["multiple", "CHAT_ACTIVE_COUNT_INVALID", { actualTitle: "job", activeChatCount: 2 }],
  ["noList", "CHAT_LIST_MISSING", { actualCompany: "demo", actualTitle: "job", activeChatCount: 1 }],
]) {
  test("聊天页目标细分诊断落盘：" + scenario, async () => {
    const outcome = await simulate(scenario, true);
    assert.equal(outcome.status, "SKIP_TARGET_MISMATCH");
    assert.equal(outcome.failureReason, reason);
    assert.equal(outcome.diagnostics.failureReason, reason);
    assert.equal(outcome.diagnostics.actualUrl, "https://www.zhipin.com/job_detail/example.html");
    for (const [key, value] of Object.entries(extra)) {
      assert.equal(outcome.diagnostics[key], value, key);
    }
    assert.equal(outcome.skipped, true);
  });
}

test("派遣岗跳过同样保留岗位页诊断字段", async () => {
  const outcome = await simulate("dispatchTag", true);
  assert.equal(outcome.status, "SKIP_DISPATCH_JOB");
  assert.equal(outcome.diagnostics.actualTitle, "job");
  assert.equal(outcome.diagnostics.actualCompany, "demo");
  assert.equal(outcome.diagnostics.actualUrl, "https://www.zhipin.com/job_detail/example.html");
});
