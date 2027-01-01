import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const read = path => readFileSync(new URL("../"+path,import.meta.url),"utf8");
const source = read("src-tauri/ego_scripts/native_batch.js")+"\n"+read("src-tauri/ego_scripts/deliver_zhaopin.js");
const run = new (Object.getPrototypeOf(async()=>{}).constructor)("__ARGS__","taskSpace","console","setTimeout",source);
test("桌面、CLI、npm 和两份锁文件的本包版本一致",()=>{
  const version = JSON.parse(read("src-tauri/tauri.conf.json")).version;
  const npm = JSON.parse(read("package-lock.json"));
  const toml = read("src-tauri/Cargo.toml").match(/^version = "(.*)"$/m)[1];
  const cargo = read("src-tauri/Cargo.lock").match(/name = "boss-ai-router"\r?\nversion = "(.*)"/)[1];
  for(const actual of [JSON.parse(read("package.json")).version,npm.version,npm.packages[""].version,toml,cargo])
    assert.equal(actual,version);
  assert.match(version,/^\d+\.\d+\.\d+$/);
});

async function simulate(mode,{only=false,strict=true,greet=true}={}) {
  const targetUrl="https://www.zhaopin.com/jobdetail/TEST001.htm";
  const sid="1".repeat(32), url="https://i.zhaopin.com/im?sessionId="+sid;
  const greeting="你好，想了解岗位";
  const job={company_name:"虚构科技有限公司",job_title:"自动化测试"};
  const user={Id:123,userId:123,Name:"测试用户",Resume:{Id:456}};
  const args={targetUrl,job,profileId:"Demo",autoSend:true,strictBatch:strict};
  if(strict) {
    args.batchTarget={...job,greetingText:greet?greeting:""};
    args.chatGuard={accountId:mode==="badAccount"?"321":"123",until:Date.now()/1000+100,
      resumeId:mode==="badResume"?"654":"456",greetingOnly:only};
  } else args.greetingText=greet?greeting:"";
  if(mode==="auto") {args.autoApply=true;delete args.chatGuard}
  const actions=[];
  let loc=new URL(targetUrl), clicked=false,confirmed=false,result,handed=false,closed=false;
  const el=(innerText="",props={})=>({innerText,offsetHeight:30,dataset:{},getAttribute:()=>null,...props});
  const summary=el("",{__vue__:{positionDetail:{positionNumber:"TEST001",positionName:job.job_title},
    companyDetail:{companyId:8,companyName:job.company_name},$store:{state:{user,resumes:[{id:456}]}}},
    querySelectorAll:s=>s===".summary-planes__title"?[el(job.job_title)]:[]});
  const prior=["继续沟通","已投递","已申请","已沟通"].includes(mode);
  const currentSession={jobNumber:mode==="wrongJob"?"TEST002":"TEST001",jobTitle:job.job_title,
    companyId:mode==="wrongCompany"?9:8,companyName:"虚构科技",userId:123,sessionId:sid,createTime:Date.now()};
  const im={user,selfUserId:"123",activeSessionId:sid,currentSession,sessions:[currentSession],timelineFirstLoaded:true};
  const message=(value,mine=true,card=false)=>{
    const msg={time:Date.now(),type:card?"custom":"text",fromMe:mine,sendState:"success",idServer:"ok",content:value};
    if(card)Object.assign(msg,{cardType:"177",content:{jobNumber:"TEST001",operationScene:"CREATE_SESSION"}});
    return el("",{__vue__:{msg},matches:s=>s===".im-message",
      querySelector:s=>s===".im-msg-text"&&!card?el(value):s.endsWith("--me")&&mine?el():null});
  };
  const rows=[];
  if(mode==="history")rows.push(message("以前的消息"));
  if(mode==="hr")rows.push(message("对方回复",false));
  if(mode==="same")rows.push(message(greeting));
  if(mode==="autoCard")rows.push(message("平台默认招呼"),message("",true,true));
  const list=el("",{children:rows,querySelector:s=>s.includes("is-ending")?el():null});
  const editor=el("",{value:""});
  const send=el("发送",{click(){
    actions.push("send");
    if(mode!=="unknownText")rows.push(message(mode==="mismatch"?"其他文本":greeting));
  }});
  const panel=el("",{__vue__:{$store:{state:{im}}},querySelectorAll:s=>({
    ".im-chat-header__detail":[Object.assign(new URL(targetUrl+"l"),{offsetHeight:20})],".im-chat-header__job-title":[el(job.job_title)],
    ".im-chat-header__meta-text":[el("虚构科技")],".im-main-panel__timeline-inner":[list],
    "textarea.im-sender__input":[editor],"button.im-sender__send-btn":[send]
  }[s]||[])});
  const modal=el("确认投递简历",{querySelectorAll:s=>s==="button"?[el("确定投递",{click(){confirmed=true;actions.push("confirm")}})]:[]});
  const doc={title:mode==="security"?"安全认证":"",body:{innerText:mode==="verify"?"拖动滑块":
    (mode==="security"||mode==="securityText")?"检测到账号异常访问，请完成微信验证|$|验证通过后即可继续使用":""},querySelector:()=>null,querySelectorAll:s=>{
    if(s.startsWith(".a-dialog"))return clicked&&mode==="confirm"&&!confirmed?[modal]:
      clicked&&mode==="login"?[el("扫码登录")]:[];
    if(s===".c-login__top__name")return [el(user.Name)];
    if(s===".summary-planes")return [summary];
    if(s===".company-info__name")return [el(job.company_name)];
    if(s===".im-main-panel")return [panel];
    if(s.startsWith(".summary-planes__action")){
      const success=clicked&&mode!=="unknown"&&mode!=="login"&&(mode!=="confirm"||confirmed);
      const label=prior?mode:mode==="wrongButton"?"一键投递":only||success?mode==="list"?"已投递":"继续沟通":"立即投递";
      return [el(label,{click(){
        if(label==="继续沟通"){loc=new URL(url);actions.push("open");return}
        actions.push("apply"); clicked=true;
        if(mode==="direct"||mode==="wrongJob")loc=new URL(url);
      }})];
    }
    return [];
  }};
  const page={goto:async u=>{loc=new URL(u);if(mode==="security"||mode==="securityUrl")loc=new URL("https://i.zhaopin.com/security/certification")},waitForSelector:async()=>{},
    evaluate:async (fn,o)=>Function("document","location","getComputedStyle","arg","return ("+fn+")(arg)")(doc,loc,()=>({}),o),
    fill:async(s,v)=>{actions.push("fill");editor.value=v;if(mode==="switch")im.activeSessionId="other";if(mode==="incoming")rows.push(message("新消息",false))}};
  const task={spaceId:77,pages:async()=>[page],finish:async()=>{closed=true},handOff:async()=>{handed=true}};
  await run(args,async()=>task,{log:s=>{result=JSON.parse(s.slice(12))}},f=>f());
  assert.notEqual(handed,closed);
  return {...result,actions,handed,closed};
}

test("智联预检识别既有投递，拒绝其他按钮、账号和简历",async()=>{
  for(const [mode,status] of [["继续沟通","ALREADY_CONTACTED"],["已投递","ALREADY_CONTACTED"],["已申请","ALREADY_CONTACTED"],
    ["已沟通","ALREADY_CONTACTED"],["wrongButton","CHECK_ACTION"],["badAccount","CHECK_ACCOUNT"],
    ["badResume","CHECK_RESUME"],["verify","VERIFICATION_REQUIRED"]]){
    const r=await simulate(mode);
    assert.deepEqual([r.status,r.submitted,r.actions],[status,false,[]],mode);
  }
});
test("智联单次及自动投递识别继续沟通、确认弹窗和直接 IM 跳转",async()=>{
  for(const mode of ["single","auto","direct","confirm"]){
    const r=await simulate(mode,{strict:mode==="auto",greet:false});
    assert.deepEqual([r.status,r.applied,r.submitted,r.textSent],["SENT",true,true,false],mode);
    assert.deepEqual(r.actions,mode==="confirm"?["apply","confirm"]:["apply"]);
  }
  for(const [mode,status] of [["wrongJob","CHECK_TARGET"],["login","VERIFICATION_REQUIRED"],["unknown","UNKNOWN"]]){
    const r=await simulate(mode,{strict:false,greet:false});
    assert.deepEqual([r.status,r.applied,r.actions],[status,false,["apply"]]);
  }
});
test("智联安全认证页与账号异常微信验证文案均返回VERIFICATION_REQUIRED并handOff零外发",async()=>{
  for(const mode of ["securityUrl","security","securityText"]){
    const r=await simulate(mode);
    assert.deepEqual([r.status,r.submitted,r.applied,r.textSent,r.imageSent,r.handed,r.closed,r.taskSpaceId],
      ["VERIFICATION_REQUIRED",false,false,false,false,true,false,77],mode);
    assert.deepEqual(r.actions,[],mode);
  }
});
test("智联首招呼按同一会话复验最新我方气泡，忽略本次默认招呼和附件卡片",async()=>{
  for(const mode of ["direct","autoCard","list","single"]){
    const r=await simulate(mode,{strict:mode!=="single"});
    assert.deepEqual([r.status,r.applied,r.textSent],["SENT",true,true],mode);
    assert.deepEqual(r.actions,["direct","list"].includes(mode)?["apply","fill","send"]:["apply","open","fill","send"]);
  }
  const only=await simulate("only",{only:true});
  assert.deepEqual([only.applied,only.submitted,only.textSent,only.actions],[false,true,true,["open","fill","send"]]);
  const same=await simulate("same",{only:true});
  assert.deepEqual([same.status,same.submitted,same.textSent,same.actions],["SENT",false,true,["open"]]);
});
test("智联历史、竞态、目标不符和未确认文本统一停止，不再投递",async()=>{
  for(const [mode,status] of [["history","CHECK_HISTORY"],["hr","CHECK_HISTORY"],["incoming","CHECK_HISTORY"],
    ["switch","CHECK_TARGET"],["wrongCompany","CHECK_TARGET"],["mismatch","UNKNOWN_TEXT"],["unknownText","UNKNOWN_TEXT"]]){
    const r=await simulate(mode);
    assert.deepEqual([r.status,r.applied,r.textSent,r.handed],[status,true,false,true],mode);
    assert.equal(r.actions.filter(x=>x==="apply").length,1);
    assert.equal(r.actions.filter(x=>x==="send").length,status==="UNKNOWN_TEXT"?1:0);
  }
});
