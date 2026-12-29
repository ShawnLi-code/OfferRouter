import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const script = name => readFileSync(new URL("../src-tauri/ego_scripts/"+name+".js",import.meta.url),"utf8");
const run = new (Object.getPrototypeOf(async()=>{}).constructor)(
  "__ARGS__","taskSpace","console","setTimeout","Date",script("native_batch")+"\n"+script("deliver_zhaopin"));
const start = 1800000000000;
const targetUrl = "https://www.zhaopin.com/jobdetail/DEMO001.htm";
const sid = "a".repeat(32);
const imUrl = "https://i.zhaopin.com/im";
const greeting = "您好，我想了解测试工具开发岗位。";
const defaultText = "您好，我对贵公司的职位感兴趣。";
const text = (content=defaultText,props={}) => ({type:"text",content,...props});
const card = (props={}) => ({type:"custom",cardType:"177",
  content:{operationScene:"CREATE_SESSION",jobNumber:"DEMO001"},...props});

// Execute both production scripts. Each evaluate gets only the current fake page and serialized inputs.
async function simulate(options={}) {
  let now = start, location, applied = !!options.prior || !!options.only, confirming = false;
  let hideAt = Infinity, result, handed = false, finished = false, switching = options.transition;
  const clock = {now:()=>now};
  const actions = [];
  const job = {company_name:"虚构星河科技",job_title:"测试工具开发"};
  const user = {Id:12,userId:12,Name:"测试用户",Resume:{Id:34}};
  const args = {targetUrl:options.url ?? targetUrl,job,autoSend:true,greetingText:options.greeting ?? greeting};
  if (options.batch) {
    args.strictBatch = args.autoApply = true;
    args.batchTarget = job;
    delete args.greetingText;
  }
  if (options.only) {
    args.strictBatch = true;
    args.chatGuard = {greetingOnly:true,accountId:12,until:start/1000+100};
  }
  const el = (innerText="",props={}) => ({innerText,offsetHeight:24,dataset:{},getAttribute:()=>null,...props});
  const select = (selector,map) => [...new Set(selector.split(",").flatMap(s=>map[s.trim()] || []))];
  const summary = el("",{
    __vue__:{positionDetail:{positionNumber:"DEMO001",positionName:job.job_title},
      companyDetail:{companyId:56,companyName:job.company_name},$store:{state:{user,resumes:[{id:34}]}}},
    querySelectorAll:s=>select(s,{".summary-planes__title":[el(job.job_title)]})
  });
  const apply = el("立即投递",{click(){
    actions.push("apply");
    confirming = !!options.confirm;
    applied = !confirming;
  }});
  const confirm = el("确认投递简历",{querySelectorAll:s=>select(s,{button:[el("确认投递",{click(){
    actions.push("confirm");
    confirming = false;
    applied = true;
  }})]})});
  const stay = el("留在此页",{click(){
    actions.push("stay");
    hideAt = now + (options.closeDelay ?? 0);
  }});
  const other = el("继续沟通",{click(){actions.push("modal-open")}});
  const stays = options.duplicateStay ? [stay,{...stay}] : [stay];
  const header = options.header ?? "已向对方发送简历和打招呼语";
  const content = options.content ?? defaultText;
  const modal = el([header,content,"留在此页","继续沟通"].join("\n"),{querySelectorAll:s=>select(s,{
    ".deliver-greeting-modal__header":[el(header)],".deliver-greeting-modal__title":[el(header)],
    ".deliver-greeting-modal__content-text":options.contentOnly ? [] : [el("  "+content+"\n")],
    ".deliver-greeting-modal__content":[el("  "+content+"\n")],
    ".deliver-greeting-modal__btn--secondary":stays,".deliver-greeting-modal__btn":[...stays,other],
    button:[...stays,other]
  })});
  const modalVisible = ()=>applied && !options.noModal && now < hideAt;
  const open = el("继续沟通",{click(){
    actions.push(modalVisible() ? "open-behind-modal" : "open");
    location = new URL(imUrl+"?sessionId="+sid);
  }});
  const currentSession = {jobNumber:"DEMO001",jobTitle:job.job_title,companyId:56,companyName:"虚构星河",
    userId:12,sessionId:sid,createTime:start,...options.session};
  const im = {user,selfUserId:12,activeSessionId:sid,currentSession,timelineFirstLoaded:true,
    sessions:[{...currentSession,jobNumber:"DEMO002",sessionId:"b".repeat(32)},currentSession]};
  const rows = [];
  function append(data) {
    const msg = {time:now,fromMe:true,sendState:"success",idServer:"id"+rows.length,...data};
    rows.push(el("",{__vue__:{msg},matches:s=>s===".im-message",querySelector:s=>
      s===".im-message__bubble--me" && msg.fromMe ? el() :
      s===".im-msg-text" && msg.type==="text" ? el(msg.content) : null}));
  }
  (options.history ?? [text(),card()]).forEach(append);
  const timeline = el("",{children:rows,querySelector:s=>s.includes("is-ending") ? el() : null});
  const editor = el("",{value:options.draft || ""});
  const send = el("发送",{click(){
    actions.push("send");
    append(text(editor.value,options.receipt));
  }});
  const panel = el("",{__vue__:{$store:{state:{im}}},querySelectorAll:s=>select(s,{
    ".im-chat-header__detail":[Object.assign(new URL(targetUrl),{offsetHeight:20})],
    ".im-chat-header__job-title":[el(job.job_title)],".im-chat-header__meta-text":[el(currentSession.companyName)],
    ".im-main-panel__timeline-inner":[timeline],"textarea.im-sender__input":[editor],
    "button.im-sender__send-btn":[send]
  })});
  const doc = {body:{innerText:""},querySelector:()=>null,querySelectorAll(s){
    const common = {".c-login__top__name":[el(user.Name)]};
    if (location.pathname==="/im") return select(s,{...common,".im-main-panel":[panel]});
    const loading = now>=hideAt && now<hideAt+(options.loadDelay || 0);
    const buttons = !applied ? [apply] : options.list ? [el("已投递")] :
      options.duplicateOpen ? [open,{...open}] : [open];
    return select(s,{...common,".summary-planes":loading ? [] : [summary],".company-info__name":[el(job.company_name)],
      ".summary-planes__action button":options.modalOnly && modalVisible() ? [] : buttons,
      ".a-dialog":confirming ? [confirm] : [],".deliver-greeting-modal":modalVisible() ? [modal] : [],
      ".deliver-greeting-modal__btn":modalVisible() ? [...stays,other] : []});
  }};
  const page = {
    async goto(url){
      if (url!==targetUrl) {
        actions.push(modalVisible() ? "navigate-behind-modal" : url===imUrl ? "list" : "select");
      }
      location = new URL(url);
    },
    async waitForSelector(){},
    async evaluate(fn,arg){
      if (switching && arg.step==="open") {
        switching = false;
        throw new Error("页面正在切换");
      }
      return Function("document","location","getComputedStyle","Date","arg","return ("+fn+")(arg)")(
        doc,location,()=>({}),clock,structuredClone(arg));
    },
    async fill(selector,value){
      actions.push("fill");
      editor.value = value;
      if (options.incoming) append(text("这是新回复",{fromMe:false}));
    }
  };
  const task = {spaceId:"demo",pages:async()=>[page],handOff:async()=>{handed=true},
    finish:async()=>{finished=true}};
  await run(args,async()=>task,{log:s=>{result=JSON.parse(s.slice("RESULT_JSON:".length))}},
    (fn,ms)=>{now+=ms;fn()},clock);
  assert.notEqual(handed,finished);
  return {...result,actions,handed};
}

test("投递后先关闭默认招呼弹窗，等待岗位页恢复，再打开会话核实自定义首招呼",async()=>{
  const r = await simulate({closeDelay:500,loadDelay:500});
  assert.deepEqual(r.actions,["apply","stay","open","fill","send"]);
  assert.deepEqual([r.status,r.submitted,r.applied,r.textSent,r.handed],["SENT",true,true,true,false]);
  assert.equal(r.platformDefaultGreetingSent,true);
  assert.equal(r.platformDefaultGreeting,defaultText);
});

test("纯投递只记录平台默认招呼，批量自动投递与单次投递均不进入会话",async()=>{
  for (const batch of [false,true]) {
    const r = await simulate({batch,greeting:"  ",contentOnly:true,modalOnly:true});
    assert.deepEqual([r.status,r.submitted,r.applied,r.textSent],["SENT",true,true,false]);
    assert.deepEqual(r.actions,["apply","stay"]);
    assert.equal(r.platformDefaultGreetingSent,true);
    assert.equal(r.platformDefaultGreeting,defaultText);
  }
});

test("已核实同文案不重发，已有投递不重投，单独招呼也先关闭弹窗",async()=>{
  for (const only of [false,true]) {
    const r = await simulate({only,history:[text(greeting)]});
    assert.deepEqual([r.status,r.textSent,r.submitted],["SENT",true,!only]);
    assert.deepEqual(r.actions,only ? ["stay","open"] : ["apply","stay","open"]);
  }
  const prior = await simulate({prior:true,noModal:true});
  assert.deepEqual([prior.status,prior.submitted,prior.actions],["ALREADY_CONTACTED",false,[]]);
});

test("平台默认文案恰好等于自定义招呼时，只认会话回执，缺少同文气泡也不重复发送",async()=>{
  for (const verified of [true,false]) {
    const r = await simulate({content:greeting,history:verified ? [text(greeting),card()] : [card()]});
    assert.deepEqual(r.actions,["apply","stay","open"]);
    assert.deepEqual([r.status,r.applied,r.textSent,r.handed],
      [verified ? "SENT" : "CHECK_HISTORY",true,verified,!verified]);
    assert.equal(r.platformDefaultGreetingSent,true);
  }
});

test("出现人工历史或对方回复即交接，填写后也要复查",async()=>{
  for (const options of [
    {history:[text("我已经手动联系过")]},
    {history:[text("与弹窗不符"),card()]},
    {history:[text(),card(),text("回复",{fromMe:false})]},
    {history:[text(greeting),text("回复",{fromMe:false})]},
    {history:[text("旧记录"),text(),card()]},
    {history:[text({}),card()]},
    {history:[text(defaultText,{time:start-60000})]},
    {session:{createTime:start-60000}},
    {history:[card({content:{jobNumber:"DEMO002",operationScene:"CREATE_SESSION"}})]},
    {history:[card({content:{jobNumber:"DEMO001",operationScene:"OTHER"}})]},
    {history:[text(defaultText,{idServer:null})]},
    {history:[card({sendState:"failed"})]},
    {only:true},
    {incoming:true}
  ]) {
    const r = await simulate(options);
    assert.deepEqual([r.status,r.applied,r.textSent,r.handed],["CHECK_HISTORY",!options.only,false,true]);
    assert.equal(r.actions.includes("send"),false);
    assert.match(r.message,/勿重复发送/);
  }
});

test("兼容单条默认招呼、正文暂缺但时间吻合的回执，以及仅有简历卡片的会话",async()=>{
  const dynamic = "您好，期待交流。";
  for (const options of [
    {content:dynamic,history:[text("您好，\n期待交流。",{time:start+3500})]},
    {content:"",history:[text(dynamic,{time:start/1000})]},
    {header:"投递成功",content:"",history:[card()]},
    {header:"已发送简历",content:"",history:[card({cardType:undefined,type:"177"})]},
    {modalOnly:true,transition:true}
  ]) {
    const r = await simulate(options);
    assert.deepEqual([r.status,r.applied,r.textSent],["SENT",true,true]);
    assert.deepEqual(r.actions,["apply","stay","open","fill","send"]);
    if (options.header) assert.ok(!r.platformDefaultGreetingSent);
  }
});

test("确认投递后收到弹窗，待关闭后才从列表定位唯一匹配的会话",async()=>{
  const r = await simulate({confirm:true,list:true,closeDelay:500});
  assert.deepEqual(r.actions,["apply","confirm","stay","list","select","fill","send"]);
  assert.deepEqual([r.status,r.applied,r.textSent],["SENT",true,true]);
});

test("弹窗、岗位按钮或会话不明确时不发送，保留投递凭证并给出中文提示",async()=>{
  for (const [options,status,actions] of [
    [{duplicateStay:true},"CHECK_DIALOG",["apply"]],
    [{closeDelay:60000},"CHECK_DIALOG",["apply","stay"]],
    [{duplicateOpen:true},"CHECK_ACTION",["apply","stay"]],
    [{session:{userId:99}},"CHECK_TARGET",["apply","stay","open"]],
    [{draft:"手动输入的草稿"},"CHECK_DRAFT",["apply","stay","open"]]
  ]) {
    const r = await simulate(options);
    assert.deepEqual([r.status,r.applied,r.textSent,r.handed,r.actions],[status,true,false,true,actions]);
    assert.match(r.message,/简历已投递.*勿重复投递.*勿重复发送/);
    assert.ok(!r.message.includes(status));
  }
  const invalid = await simulate({url:"https://www.zhaopin.com/other"});
  assert.deepEqual([invalid.status,invalid.actions],["CHECK_TARGET",[]]);
  assert.match(invalid.message,/勿重复投递/);
  const unknown = await simulate({header:"请选择投递简历"});
  assert.deepEqual([unknown.status,unknown.applied,unknown.actions],["CHECK_DIALOG",false,["apply"]]);
});

test("自定义文本缺少成功状态、服务端编号或我方气泡时不认定已发，不重试发送",async()=>{
  for (const receipt of [{sendState:"sending"},{idServer:""},{fromMe:false},{content:"其他文本"}]) {
    const r = await simulate({receipt});
    assert.deepEqual([r.status,r.applied,r.textSent,r.handed],["UNKNOWN_TEXT",true,false,true]);
    assert.deepEqual(r.actions,["apply","stay","open","fill","send"]);
    assert.equal(r.platformDefaultGreeting,defaultText);
    assert.match(r.message,/勿重复发送/);
  }
});
