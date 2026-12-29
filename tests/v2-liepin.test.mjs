import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const AsyncFunction = Object.getPrototypeOf(async()=>{}).constructor;
async function simulate(platform, body, applications=[], contacts=[], chatBody="", timeout=false) {
  const source = readFileSync(new URL("../src-tauri/ego_scripts/sync_"+platform+".js",import.meta.url),"utf8");
  const run = new AsyncFunction("taskSpace","__ARGS__","console",source);
  let result, finished = false, location, clicked = 0;
  const page = {
    goto: async url => {
      location = new URL(url);
      if (platform === "liepin") assert.equal(location.pathname,"/job/record/apply");
      if (timeout && location.hostname==="we.51job.com") throw Error("navigation timed out");
    },
    evaluate: async (fn,arg) => {
      const isChat = platform==="job51" && location.hostname==="we.51job.com";
      const doc = {body:{innerText:isChat?chatBody:body}, title:"",
        querySelectorAll:s=>s.includes("contact-list-item")? (clicked ? contacts : []) :
          s.startsWith("li[") || s.startsWith(".apox") ? applications : [],
        querySelector:s=>s.includes("basic-entry")?{classList:{contains:()=>false},click(){clicked++}}:null};
      let clock = 0;
      class Clock extends Date { static now(){return clock+=1000} }
      return Function("document","location","getComputedStyle","arg","Date","setTimeout","return ("+fn+")(arg)")(
        doc,location,()=>({}),arg,Clock,f=>f());
    }
  };
  const task = {pages:async()=>[page],finish:async()=>{finished=true;}};
  await run(async()=>task,{profileId:"Demo 7",handOffOnVerify:false},{log:line=>{
    result=JSON.parse(line.slice("RESULT_JSON:".length));
  }});
  assert.ok(finished);
  assert.ok(clicked <= 1);
  return result;
}

test("猎聘和 51job 区分明确登录、验证、加载中和有效空记录",async()=>{
  for(const platform of ["liepin","job51"]){
    for(const [body,code] of [["扫码登录","AUTH_EXPIRED"],["请完成安全验证","VERIFICATION_REQUIRED"],
        ["加载中","NOT_READY"],["暂无投递记录","OK"]]) {
      const result = await simulate(platform,body);
      assert.equal(result.status,code);
      if (code==="OK") assert.deepEqual(result.items,[]);
    }
  }
});

test("猎聘读取模块化卡片和列表属性，同一岗位合并，未打开会话",async()=>{
  const row={offsetHeight:30,querySelector:s=>s.includes("a[href]")?{href:"https://www.liepin.com/job/19999999.shtml?trace=demo"}:
    s.includes("companyName")?{innerText:"虚构企业"}:s.includes("jobTitleBox")?{title:"产品经理"}:{innerText:"面试邀约\n2026-01-02 12:00"}};
  const contact = {oppositeImId:"other",imId:"self",latestMsgSendImId:"other",company:"虚构企业",
    unReadCnt:2,jobId:"19999999",latestMsgTime:Date.now(),title:"人事经理"};
  const session = {offsetHeight:40,__reactInternalInstance$demo:{return:{memoizedProps:{contact}}},
    querySelector:s=>s.includes("last-message")?{innerText:"邀请面试"}:null};
  const result=await simulate("liepin","投递记录",[row,row],[session]);
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].stage_text,"面试邀约");
  assert.equal(result.items[0].job_title,"产品经理");
  assert.equal(result.items[0].job_url,"https://www.liepin.com/job/19999999.shtml");
  assert.equal(result.status,"OK");
  assert.equal(result.items[0].last_sender,"HR");
  assert.equal(result.items[0].last_msg,"邀请面试");
  assert.equal(result.items[0].unread_count,2);
  const partial=await simulate("liepin","投递记录",[row]);
  assert.equal(partial.status,"OK");
  assert.equal(partial.chatCount,null);
  assert.equal(partial.items[0].last_msg_at,"2026-01-02 12:00");
  assert.ok(partial.warnings.length);
});

test("51job 白屏或聊天导航超时保留真实岗位，过滤广告并提取阶段",async()=>{
  const row=(href,stage)=>({offsetHeight:10,innerText:stage,querySelector:s=>s.startsWith("a.zhn")?
    {href,innerText:"测试工程师"}:s.startsWith(".gs")?{innerText:"虚构企业"}:null});
  const apps=[row("http://app.51job.com/index.html","APP下载"),row("https://other.invalid/12345678.html","已申请"),
    ...["已查阅","感兴趣","邀面试","申请于2026-12-01"].map((s,i)=>row("https://jobs.51job.com/all/1234567"+i+".html",s))];
  for (const timeout of [false,true]) {
    const r=await simulate("job51","我的申请",apps,[],"",timeout);
    assert.equal(r.status,"OK");
    assert.equal(r.chatCount,null);
    assert.match(r.message,/聊天页未就绪/);
    assert.deepEqual(r.items.map(x=>x.stage_text),["已查阅","感兴趣","邀面试","已申请"]);
  }
  assert.equal((await simulate("job51","我的申请",apps,[],"拖动滑块")).status,"VERIFICATION_REQUIRED");
});

test("原生投递区分点击前交接、点击后未确认及已核实回执", async()=>{
  const code=readFileSync(new URL("../src-tauri/ego_scripts/native_batch.js",import.meta.url),"utf8");
  const deliver=Function(code+"\nreturn nativeDelivery")();
  for(const scenario of ["handoff","unknown","applied","verify"]){
    let clicked=0;
    const url=new URL("https://www.liepin.com/job/123.shtml");
    const doc={body:{innerText:scenario==="verify"?"安全验证":scenario==="handoff"?"虚构企业":"虚构企业 产品经理"},
      querySelectorAll(sel){
        if(!sel.startsWith("button"))return [];
        return [{offsetHeight:10,innerText:clicked && scenario==="applied"?"已投递":"投递简历",click:()=>clicked++}];
      }};
    const page={waitForTimeout:async()=>{}, evaluate:(fn,args)=>Function("document","location","getComputedStyle","args","return ("+fn+")(args)")(doc,url,()=>({}),args)};
    const result=await deliver(page,{autoApply:true,targetUrl:url.href,batchTarget:{company_name:"虚构企业",job_title:"产品经理"}});
    assert.equal(result.submitted,["unknown","applied"].includes(scenario));
    assert.equal(clicked,result.submitted?1:0);
    assert.equal(result.applied,scenario==="applied");
    assert.equal(result.status,({applied:"SENT",unknown:"UNKNOWN",verify:"VERIFICATION_REQUIRED",handoff:"CHECK_TARGET"})[scenario]);
  }
});

test("BOSS 后台只读同步区分认证和验证，返回固定入口并清理任务",async()=>{
  const js=readFileSync(new URL("../src-tauri/ego_scripts/sync_boss_chats.js",import.meta.url),"utf8");
  const sync = new (Object.getPrototypeOf(async()=>{}).constructor)("taskSpace","__ARGS__","console",js);
  for (const [text,status] of [["扫码登录","AUTH_EXPIRED"],["请完成安全验证","VERIFICATION_REQUIRED"]]) {
    let result, closed=0;
    const page={goto:async()=>{},waitForLoadState:async()=>{},waitForTimeout:async()=>{},
      evaluate:fn=>Function("document","location","return ("+fn+")()")(
        {body:{innerText:text}},new URL("https://www.zhipin.com/web/user/?demo=1"))};
    const task={pages:async()=>[page],finish:async()=>{closed++;}};
    await sync(async()=>task,{profileId:"Demo 3",handOffOnVerify:false},{log:s=>{result=JSON.parse(s.slice(12));}});
    assert.equal(closed,1);
    assert.equal(result.status,status);
    assert.equal(result.url,"https://www.zhipin.com/web/geek/chat");
  }
});
