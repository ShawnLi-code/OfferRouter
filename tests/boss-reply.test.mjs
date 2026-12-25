import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const script = readFileSync(new URL("../src-tauri/ego_scripts/send_boss_reply.js", import.meta.url),"utf8");
const run = new (async()=>{}).constructor("__ARGS__", "taskSpace", "console", "process", "document", "location", "getComputedStyle", script);

async function simulate(mode) {
  const strict = mode.startsWith("expected");
  const baseExpected = [
    {id:"m1",sender:"HR",kind:"text",text:"hello",file:""},
    {id:"m2",sender:"ME",kind:"text",text:"hi",file:""}
  ];
  const args = {
    externalId:"job-A",companyName:"Mock Co",jobTitle:"Mock QA",replyText:"mock reply",
    hasImage:mode.startsWith("image") || mode.startsWith("expected-image"),
  };
  if (mode === "expected-stale") args.expectedMessages = [{...baseExpected[0], text:"old"}, baseExpected[1]];
  else if (mode === "expected-incomplete") args.expectedMessages = [{...baseExpected[0], id:""}, baseExpected[1]];
  else if (mode === "expected-receipt") args.expectedMessages = [{...baseExpected[0], text:"hello\n已读"}, baseExpected[1]];
  else if (strict) args.expectedMessages = baseExpected;
  const source = {encryptJobId:args.externalId,brandName:args.companyName,encryptUid:"peer-A"};
  const vue = {_props:{source}};
  const li = {querySelector:()=>row};
  const row = {closest:()=>li,parentElement:li,querySelector:()=>null};
  if (mode==="self") row.__vue__=vue;
  else li.__vue__=vue;
  if (mode==="conflict") row.__vue__={source:{...source,encryptUid:"peer-B"}};
  if (mode==="missing") delete source.encryptUid;
  const message = (text,self=false,image=false,id="",isSelf=undefined)=>{
    const payload={mid:id,text,messageType:image?"image":"text"};
    if(isSelf!==undefined) payload.isSelf=isSelf;
    return {
      innerText:text,classList:{contains:c=>self && c==="item-myself"},querySelector:()=>null,
      __vue__:{_props:{message:payload}}
    };
  };
  const children=strict
    ? [message("hello",false,false,"m1",false),message("hi",true,false,"m2",true)]
    : [message("hello")];
  if(mode==="expected-live-incomplete") children[0]=message("hello",false,false,"",false);
  if(mode==="duplicate") children.push(message(args.replyText,true));
  const list={children,get lastElementChild(){return children.at(-1)},querySelector:()=>mode==="pending"?{}:null};
  let preview=false;
  const button={innerText:"发送",offsetHeight:60,querySelectorAll:()=>[button],getAttribute(){},setAttribute(){},querySelector:()=>button};
  const document={
    body:{innerText:mode==="risk"?"操作频繁":""},
    querySelectorAll(sel){
      if(sel===".user-list .friend-content") return mode==="ambiguous"?[row,row]:[row];
      if(sel.startsWith(".dialog-wrap") && (preview || mode==="dialog")) return [button];
      if(sel.includes(".selected")) return mode==="multiple"?[row,li]:[row];
      if(sel.includes(".im-list")) return [list];
      return [];
    },
    querySelector(sel){
      if(sel.includes(".position-name")) return {innerText:mode==="title"?"Other":args.jobTitle};
      if(sel.includes(".im-list")) return list;
      return button;
    }
  };
  const actions=[];
  const page={
    goto(){},async waitForLoadState(){},waitForTimeout(){},
    async waitForSelector(){if(mode==="image-switch") source.encryptUid="peer-B"},
    async evaluate(fn,arg){return fn(structuredClone(arg))},
    async click(sel){
      if(sel.includes("confirm-reply-img")){
        actions.push("confirm");
        preview=false;
        children.push(message("",true,true));
      } else if(sel.includes("nth=")){
        if(mode==="wrong-job") source.encryptJobId="job-B";
        if(mode==="wrong-company") source.brandName="Other";
        if(mode==="wrong-peer") source.encryptUid="peer-B";
      } else if(sel.includes("reply-send")){
        actions.push("send");
        children.push(message(args.replyText,true));
      }
    },
    async setInputFiles(){
      actions.push("image");
      if(mode.startsWith("image-confirm") || mode.includes("image-confirm")){
        preview=true;
        if(mode==="image-confirm-switch") source.encryptUid="peer-B";
        if(mode==="expected-image-confirm-incoming") children.push(message("new",false,false,"m3",false));
      } else children.push(message("",true,true));
    },
    async fill(){
      if(mode==="switch") source.encryptUid="peer-B";
      if(mode==="incoming") children.push(message("new"));
      if(mode==="expected-incoming") children.push(message("new",false,false,"m3",false));
    }
  };
  const task={pages:()=>[page],async finish(){},handOff(){}};
  let result;
  const exit=Symbol();
  try {
    await run(args,()=>task,{log:s=>result=JSON.parse(s.slice("RESULT_JSON:".length))},
      {exit(){throw exit}},document,{origin:"https://www.zhipin.com",pathname:"/web/geek/chat"},()=>({display:"block",visibility:"visible"}));
  } catch(e){if(e!==exit) throw e}
  return [result.status,actions];
}

for (const [mode,actions] of [
  ["parent",["send"]], ["self",["send"]], ["image",["image","send"]],
  ["image-confirm",["image","confirm","send"]],
  ["expected-ok",["send"]], ["expected-receipt",["send"]], ["expected-image-ok",["image","send"]],
  ["expected-image-confirm-ok",["image","confirm","send"]]
]) test("BOSS reply "+mode,async()=>{
  assert.deepEqual(await simulate(mode),["SENT",actions]);
});

for (const mode of [
  "expected-stale","expected-incomplete","expected-live-incomplete","expected-incoming"
]) test("BOSS blocks "+mode+" before clicking send",async()=>{
  assert.deepEqual(await simulate(mode),["CHECK_HISTORY",[]]);
});

test("BOSS blocks expected-image-confirm-incoming before confirming image",async()=>{
  assert.deepEqual(await simulate("expected-image-confirm-incoming"),["CHECK_HISTORY",["image"]]);
});

for (const [status,modes] of Object.entries({
  NOT_FOUND:["conflict","missing","ambiguous"],
  CHECK_TARGET:["wrong-job","wrong-company","wrong-peer","title","multiple","duplicate","pending","risk","dialog"],
  UNKNOWN:["switch","incoming","image-switch","image-confirm-switch"]
})) {
  for (const mode of modes) test("BOSS blocks "+mode,async()=>{
    assert.deepEqual(await simulate(mode),[status,mode==="image-confirm-switch"?["image"]:[]]);
  });
}
