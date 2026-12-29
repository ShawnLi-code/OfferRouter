import {readFileSync} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
const script=name=>readFileSync(new URL("../src-tauri/ego_scripts/"+name+".js",import.meta.url),"utf8");
const batch = Function(script("native_batch")+";return nativeBatch")();
for (const platform of ["liepin","job51","zhaopin","nowcoder"]) {
  test(platform+" strict path",()=>{
    const code=script("deliver_"+platform);
    assert.ok(code.includes("await nativeDelivery("));
    new (Object.getPrototypeOf(async()=>{}).constructor)(script("native_batch")+"\n"+code);
  });
}
for (const [scenario,expected,clicks] of [["ok","SENT",1],["popup","CHECK_DIALOG",0],["limit","LIMIT",0],["wrong","CHECK_ACCOUNT",0],["missing","CHECK_RESUME",0],["conflict","CHECK_RESUME",0],["unknown","UNKNOWN",1],["verify","VERIFICATION_REQUIRED",0]]) {
  test("native "+scenario,async()=>{
    let count=0;
    const target="https://www.liepin.com/job/123.shtml";
    const doc={body:{innerText:scenario==="limit"?"达到上限":scenario==="verify"?"安全验证":""},
      querySelectorAll(s){
        const el={offsetHeight:1,dataset:{userId:scenario==="wrong"?"bad":"u",resumeId:"r"}};
        if(s.startsWith("[role"))return scenario==="popup"?[el]:[];
        if(s.startsWith("[data"))return scenario==="missing"?[]:scenario==="conflict"?[el,el]:[el];
        if(s.startsWith("header"))return [el];
        return [{...el,innerText:count&&scenario!=="unknown"?"已投递":"立即投递",click(){count++}}];
      }};
    const page={waitForTimeout:async()=>{},evaluate:(fn,args)=>Function("document","location","getComputedStyle","args","return ("+fn+")(args)")(doc,new URL(target),()=>({}),args)};
    assert.equal(await batch(page,target,{accountId:"u",resumeId:"r",until:Date.now()/1000+60}),expected);
    assert.equal(count,clicks);
  });
}

const delivery = Function(script("native_batch")+";return nativeDelivery")();
async function simulate(platform,scenario,only=true,desktop=false){
  const origins={liepin:"www.liepin.com/job",zhaopin:"www.zhaopin.com/jobdetail",job51:"jobs.51job.com/all",nowcoder:"www.nowcoder.com/jobs/detail"};
  const targetUrl="https://"+origins[platform]+"/123.html";
  const guard={accountId:"u",resumeId:only?null:"r",greetingOnly:only,until:Date.now()/1000+60};
  const job={greetingText:"您好",job_title:"测试",company_name:"示例"};
  const actions=[];
  const el={offsetHeight:1};
  const editor={...el,value:"",setAttribute(){}};
  const message=mine=>({...el,innerText:job.greetingText,matches:()=>mine,querySelector:()=>null});
  const list={...el,children:scenario==="marked"?[{...message(true),dataset:{autoGreeting:"true"}}]:scenario==="auto"?[message(true)]:[]};
  const panel={...el,dataset:{jobId:scenario==="wrong"?"other":"123",jobTitle:"测试",companyName:"示例"},
    querySelector:()=>null,
    querySelectorAll(s){
      if(s.includes("timeline"))return [list];
      if(s.includes("textarea"))return [editor];
      return [{...el,innerText:"发送",getAttribute:()=>null,click(){
        actions.push("text");
        if(scenario!=="unknown") list.children.push(message(true));
        if(scenario==="reply")list.children.push(message(false));
      }}];
    }};
  const doc={body:{innerText:"示例 测试"},querySelector:()=>null,querySelectorAll(s){
    if(s.startsWith("header"))return scenario==="noUser"?[]:[{...el,dataset:{userId:scenario==="switch"&&editor.value?"other":"u"}}];
    if(s.startsWith("[role"))return scenario==="dialog"?[el]:[];
    if(s.startsWith("[data"))return scenario==="noResume"?[]:[{...el,dataset:{resumeId:"r"}}];
    if(s.startsWith(".im-main"))return actions.includes("open")?[panel]:[];
    const buttons=[{...el,innerText:platform==="zhaopin"?"先聊聊":"聊一聊",click(){actions.push("open")}}];
    if(scenario!=="chatOnly") buttons.push({...el,innerText:actions.includes("apply")?"已投递":"立即投递",click(){actions.push("apply")}});
    return buttons;
  }};
  const page={waitForTimeout:async()=>{},fill:async(s,t)=>{editor.value=t;if(scenario==="incoming")list.children.push(message(false))},
    evaluate:(fn,arg)=>Function("document","location","getComputedStyle","arg","return ("+fn+")(arg)")(doc,new URL(targetUrl),()=>({}),arg)};
  const r=await delivery(page,{targetUrl,strictBatch:true,batchTarget:job,
    ...(desktop ? {bindDesktop:true} : {chatGuard:guard})});
  return [r.status,r.applied,r.textSent,actions];
}
test("桌面多选绑定当前账号和简历，投递核实后才发送首招呼",async()=>{
  for(const platform of ["liepin","job51","nowcoder"]){
    assert.deepEqual(await simulate(platform,"ok",false,true),["SENT",true,true,["apply","open","text"]]);
  }
  for(const [scenario,status] of [["noUser","CHECK_ACCOUNT"],["noResume","CHECK_RESUME"]]){
    assert.deepEqual(await simulate("liepin",scenario,false,true),[status,false,false,[]]);
  }
  assert.deepEqual(await simulate("job51","switch",false,true),["CHECK_ACCOUNT",true,false,["apply","open"]]);
  assert.deepEqual(await simulate("nowcoder","incoming",false,true),["CHECK_INCOMING",true,false,["apply","open"]]);
});
for(const platform of ["liepin","zhaopin","job51","nowcoder"]){
  test(platform+" automatic greeting stops after application",async()=>assert.deepEqual(await simulate(platform,"marked",false),["AUTO_GREETING",true,false,["apply","open"]]));
  test(platform+" explicit greeting only",async()=>assert.deepEqual(await simulate(platform,"chatOnly"),["SENT",false,true,["open","text"]]));
  test(platform+" application then greeting",async()=>assert.deepEqual(await simulate(platform,"ok",false),["SENT",true,true,["apply","open","text"]]));
}
for(const [scenario,status] of [["wrong","CHECK_TARGET"],["auto","AUTO_GREETING_OR_HISTORY"],["incoming","CHECK_INCOMING"],["switch","CHECK_ACCOUNT"],["dialog","CHECK_DIALOG"],["reply","CHECK_INCOMING"],["unknown","UNKNOWN_TEXT"]]){
  test("greeting stop "+scenario,async()=>{
    const [state,applied,sent,actions]=await simulate("zhaopin",scenario,false);
    assert.equal(state,status); assert.equal(sent,false);
    assert.equal(applied,scenario!=="dialog");
    assert.equal(actions.filter(x=>x==="text").length,["reply","unknown"].includes(scenario)?1:0);
  });
}
test("no fallback from apply to chat",async()=>assert.deepEqual(await simulate("liepin","chatOnly",false),["CHAT_ONLY",false,false,[]]));
test("zhaopin sync closes once",async()=>{
  const run=new (Object.getPrototypeOf(async()=>{}).constructor)("__ARGS__","taskSpace","console",script("sync_zhaopin"));
  let closes=0;
  const noop=async()=>{};
  const page={goto:noop,waitForLoadState:noop,waitForTimeout:noop,evaluate:async fn=>String(fn).includes("isLogin")?{}:[]};
  await run({},async()=>({pages:async()=>[page],finish:async()=>{closes++}}),{log(){}});
  assert.equal(closes,1);
});
