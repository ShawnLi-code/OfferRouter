import {createHash} from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const script = readFileSync(new URL("../src-tauri/ego_scripts/deliver_boss.js", import.meta.url), "utf8");
const run = new AsyncFunction("__ARGS__", "taskSpace", "process", "console", "useTaskSpace", script);

async function simulate(scenario) {
  const resume=scenario.startsWith("resume");
  const targetUrl = "https://www.zhipin.com/job_detail/example.html";
  let accountChecks=0;
  const actions = [];
  const items = [];
  const exit = Symbol();
  let result;
  const button = scenario === "old" ? "继续沟通" : "立即沟通";
  const noop = async () => {};
  const item = (mine, text = "") => ({
    innerText: text,
    classList: { contains: c => c === "message-item" || c === "item-myself" && mine },
    querySelector: s => s.includes("img.message-image") && !text,
  });
  const page = {
    goto: async()=>assert.ok(!resume), waitForTimeout: noop, waitForSelector: noop, waitForLoadState: noop,
    mouse: { wheel: noop }, url: async () => targetUrl, fill: noop,
    async evaluate(fn, arg) {
      if (arg?.externalId) return scenario !== "limit";
      if (arg?.selector) return scenario !== "draft";
      if (String(fn).includes("window._PAGE")) {
        const chat = resume || accountChecks++>0;
        const uid = chat ? (scenario==="noUid"?null:scenario==="switch" && actions.length ? 456:123) : null;
        const nav = {querySelector:s=>s.includes("label")?{innerText:scenario==="account"?"other":"demo"}:{src:"https://test/avatar/123/"+"a".repeat(40)}};
        return Function("window","document","location","return ("+fn+")()")({_PAGE:{userId:uid}},
          {querySelectorAll:()=>scenario==="missingNav"?[]:[nav]},new URL(chat?"https://www.zhipin.com/web/geek/chat":targetUrl));
      }
      if (arg?.stage !== undefined) {
        const label="你与该职位竞争者PK情况";
        const card={...item(false),__vue__:{_props:{message:{type:4,bodyType:16,templateId:scenario==="unknownCard"?2:1,
          messageType:scenario==="fakeCard"?"text":"articles",text:label,isSelf:false}}},querySelector:()=>({innerText:label})};
        const source={encryptJobId:scenario==="wrong"?"other":"example",brandName:scenario==="company"?"other":"demo"};
        const row={parentElement:{__vue__:{_props:{source}}},closest:()=>null,querySelector:()=>null};
        const doc = {
          body: { innerText: scenario === "verify" ? "安全验证" : "" },
          querySelector: () => ({innerText:scenario==="title"?"other":"job"}),
          querySelectorAll: s => s.includes("li.active") ? (scenario==="multiple"?[row,row]:[row])
             : s.includes("im-list") ? (scenario==="noList"?[]:[{children:scenario==="resumeEmpty"?[]:[card,...items]}]) : [],
        };
        return Function("document","location","arg","return (" + fn + ")(arg)")(doc,new URL(targetUrl),arg);
      }
      const src = String(fn);
      if (src.includes("const needVerify")) return { url: targetUrl, chatBtnText: button };
      if (src.includes("data-ego-startchat")) return button;
      if (src.includes("btn-sendimg")) return { found: true, enabled: scenario !== "blocked" };
      if (src.includes("toastTxt")) return { blocked: false };
      if (src.includes("data-ego-sendbtn")) return true;
      return false;
    },
    async setInputFiles() {
      actions.push("image");
      if (scenario !== "missing") items.push(item(true));
      if (scenario === "reply") items.push(item(false));
    },
    async click(selector) {
      if (selector.includes("data-ego-sendbtn")) {
        actions.push("text");
        items.push(item(true, "您好"));
      }
    },
  };
  if (scenario==="resumeHistory") items.push(item(true));
  if (scenario==="resumeIncoming") items.push(item(false));
  const continuation=resume?{space:"boss-deliver-1234567890123",userHash:createHash("sha256").update(scenario==="resumeWrong"?"456":"123").digest("hex")}:null;
  try {
    await run({ targetUrl, continuation, chatGuard:{accountId:createHash("sha256").update("demo|"+"a".repeat(40)).digest("hex"),until:scenario==="expired"?1:Date.now()/1000+600}, strictBatch:true, autoSend:true, hasImage:true,
        targetChatMeta:{ externalId:"example",companyName:"demo",jobTitle:"job" }, greetingText:"您好" },
      async () => {assert.ok(!resume);return { pages:async () => [page], handOff:noop, finish:noop };},
      { exit(){ throw exit; } },
      { log(s){ result = JSON.parse(s.slice("RESULT_JSON:".length)); } },async()=>({pages:async()=>[page],handOff:noop,finish:noop}));
  } catch (e) { if (e !== exit) throw e; }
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
  ["multiple","CHECK_TARGET",[]],
  ["company","CHECK_TARGET",[]],
  ["title","CHECK_TARGET",[]],
  ["noList","CHECK_TARGET",[]],
  ["limit","CHECK_TARGET_OR_RISK",[]],
  ["account","CHECK_ACCOUNT",[]],
  ["switch","CHECK_ACCOUNT",["image"]],
  ["expired","EXPIRED",[]],
  ["draft","CHECK_TEXT",["image"]],
  ["new","SENT_WITH_IMAGE",["image","text"]],
  ["old","CHECK_TARGET_OR_HISTORY",[]],
  ["wrong","CHECK_TARGET",[]],
  ["verify","VERIFICATION_REQUIRED",[]],
  ["blocked","IMAGE_BLOCKED",[]],
  ["missing","CHECK_HISTORY",["image"]],
  ["reply","CHECK_INCOMING",["image"]],
]) test("batch " + scenario, async () => assert.deepEqual(await simulate(scenario), [status,actions]));
