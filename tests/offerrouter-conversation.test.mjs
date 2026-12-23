import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {webcrypto,createHash} from "node:crypto";

const code=readFileSync(new URL("../src-tauri/ego_scripts/conversation.js",import.meta.url),"utf8");
function fixture(host="www.zhipin.com"){
  const boss=host==="www.zhipin.com";
  const visible={offsetHeight:10};
  const hash=s=>createHash("sha256").update(s).digest("hex");
  const avatar="a".repeat(32);
  const nav={...visible,querySelector:s=>s==="img"?{src:"/avatar/0/"+avatar}:{innerText:"demo"}};
  const row={...visible,__vue__:{_props:{source:{encryptJobId:"job",brandName:"虚构",uid:"peer"}}},closest:()=>null,querySelector:()=>null};
  const input={accept:"application/pdf,image/png",files:[],setAttribute(){},removeAttribute(){}};
  const editor={...visible,value:"",setAttribute(){},removeAttribute(){}};
  const messages=[];
  function add(id,mine,text,file="",image=false){
    messages.push({innerText:text,matches:s=>s.includes("item-myself")?mine:!mine,querySelector:s=>image&&s.includes("message-image")?{}:null,
    dataset:{messageId:id,fileName:file},__vue__:{_props:{message:{isSelf:mine,text,mid:id,fileName:file}}}});
  }
  add("1",false,"您好");
  let actions=0;
  const button={...visible,getAttribute:()=>null,innerText:"发送",click(){actions++;add("2",true,editor.value)}};
  const panel={...visible,dataset:{historyComplete:"true",jobId:"job",conversationId:"peer",companyName:"虚构",jobTitle:"测试"},
    querySelector:()=>null,querySelectorAll:s=>s.includes(".position-name")?[{...visible,innerText:"测试"}]:
      s.includes(".im-list")?[{...visible,dataset:panel.dataset,children:messages}]:s.startsWith("textarea")?[editor]:
      s.startsWith("button")?[button]:s.startsWith("input")?[input]:[]};
  const document={body:{innerText:""},querySelector:()=>null,
    querySelectorAll:s=>s.includes(".chat-conversation")?[panel]:s.includes("nav-figure")?[nav]:s.includes("li.active")?[row]:s.includes("data-user-id")?[{...visible,dataset:{userId:"demo"}}]:[]};
  const context=vm.createContext({document,location:{host,protocol:"https:"},crypto:webcrypto,TextEncoder,window:{_PAGE:{userId:12}},getComputedStyle:()=>({visibility:"visible"})});
  const conversation=vm.runInContext(code.split("const task=await")[0]+";conversation",context);
  const page={evaluate:(f,arg)=>f(arg),fill:(_,t)=>{editor.value=t},waitForTimeout:async()=>{},setInputFiles:(_,paths)=>{actions++;add("2",true,"送达",paths[0],paths[0]==="demo.png")}};
  const meta={hosts:[host],company:"虚构",title:"测试",accountId:boss?hash("demo|"+avatar):"demo",conversationId:"peer",jobId:"job",kind:"read"};
  return {input,panel,page,messages,call:patch=>conversation(page,{...meta,...patch}),actions:()=>actions,document,add};
}
for(const host of ["www.zhipin.com","i.zhaopin.com","www.liepin.com","i.51job.com","we.51job.com","www.nowcoder.com"]){
 for(const kind of ["text","image","pdf"])test(host+" "+kind+" verifies one outgoing item",async()=>{
   const f=fixture(host);
   const {messages,status}=await f.call({});
   const expected=messages.map(row=>Object.fromEntries(Object.entries(row).sort()));
   assert.equal(status,"READ");
   const filename=kind==="image"?"demo.png":"demo.pdf";
   const r=await f.call({expected,kind,filename,path:filename,text:"您好，附件已发。"});
   assert.equal(r.status,"SENT");
   assert.equal(f.actions(),1);
   assert.equal((await f.call({expected,kind})).status,"HISTORY_CHANGED");
   assert.equal(f.actions(),1);
 });
}
test("wrong account, changed recipient, new HR message, platform challenge stop before action",async()=>{
 const f=fixture();
 const {messages:expected}=await f.call({});
 for(const patch of [{accountId:"other"},{conversationId:"wrong"},{company:"其他"},{jobId:"unknown"},{title:"其他"}]){
  assert.match((await f.call({...patch,kind:"text",expected})).status,/CHECK_/);
 }
 f.add("3",false,"等一下");
 assert.equal((await f.call({kind:"pdf",expected})).status,"HISTORY_CHANGED");
 f.document.body.innerText="安全验证";
 assert.equal((await f.call({kind:"text",expected})).status,"VERIFICATION_REQUIRED");
 assert.equal(f.actions(),0);
});

for(const [host,selector] of [["i.zhaopin.com",".im-session-item"],["www.liepin.com",".chat-session-item"],["www.nowcoder.com",".message-session"],["we.51job.com",".chat-item"]]){
  test(host+" visible inbox is read only and account bound",async()=>{
    const f=fixture(host),query=f.document.querySelectorAll;
    assert.equal((await f.call({kind:"inbox"})).status,"NOT_READY");
    f.document.querySelectorAll=s=>s.includes(selector)?[{offsetHeight:1,dataset:{sessionId:"session",jobId:"job",companyName:"demo",autoGreeting:"true"},
      querySelector:q=>q.includes(".badge")?{innerText:"2"}:q.includes(".preview")?{innerText:"已发送附件简历"}:null}]:query(s);
    const r=await f.call({kind:"inbox"});
    assert.equal(r.status,"INBOX");
    assert.equal(r.items[0].conversationId,"session");
    assert.equal(r.items[0].automatic,true);
    assert.equal(r.items[0].unread,2);
    if(host==="i.zhaopin.com")assert.equal(r.items[0].last_sender,"SYSTEM");
    assert.equal((await f.call({kind:"inbox",accountId:"other"})).status,"CHECK_ACCOUNT");
    assert.equal(f.actions(),0);
  });
}
test("BOSS detects missing and ambiguous attachment controls before upload",async()=>{
  const f=fixture();
  f.input.accept=".png";
  const {messages:expected,attachmentControls}=await f.call({});
  assert.equal(attachmentControls.pdf,false);
  assert.equal(attachmentControls.image,true);
  assert.equal((await f.call({kind:"pdf",expected})).status,"CHECK_ATTACHMENT");
  const query=f.panel.querySelectorAll;
  f.panel.querySelectorAll=s=>s.startsWith("input")?[f.input,f.input]:query(s);
  assert.equal((await f.call({kind:"image",expected})).status,"CHECK_ATTACHMENT");
  assert.equal(f.actions(),0);
});
for(const kind of ["image","pdf"])test("BOSS wrong receipt "+kind,async()=>{
  const f=fixture();
  const {messages:expected}=await f.call({});
  f.page.setInputFiles=()=>f.add("2",true,"","wrong",kind==="image");
  assert.equal((await f.call({kind,expected,filename:"demo"})).status,"UNKNOWN");
});

test("BOSS blocks incomplete history and pending receipts",async()=>{
  const f=fixture();
  f.messages[0].innerText="请发简历";
  f.add("2",false,"主要做业务系统测试");
  f.add("3",true,"等待对方确认","demo.pdf");
  f.panel.dataset.historyComplete="false";
  const r=await f.call({});
  assert.equal(r.messages[0].kind,"resume_request");
  assert.equal(r.contextComplete,false);
  assert.equal((await f.call({kind:"text",expected:r.messages})).status,"CHECK_HISTORY");
  f.panel.dataset.historyComplete="true";
  assert.equal((await f.call({kind:"text",expected:r.messages})).status,"CHECK_RECEIPT");
  assert.equal(f.actions(),0);
});
test("BOSS requires PDF delivery before a single follow-up",async()=>{
  const f=fixture();
  f.messages[0].innerText="请发简历";
  f.add("2",false,"主要做业务系统测试");
  const before=await f.call({});
  assert.equal(before.needsReceipt,true);
  assert.equal((await f.call({kind:"text",expected:before.messages})).status,"CHECK_RECEIPT");
  f.add("3",true,"已送达","demo.pdf");
  const ready=await f.call({});
  assert.equal(ready.needsReceipt,false);
  f.page.fill=async()=>{};
  f.add("4",true,"简历已发，请查收。");
  const after=await f.call({});
  assert.equal((await f.call({kind:"text",expected:after.messages})).status,"CHECK_RECEIPT");
  assert.equal(f.actions(),0);
});
