import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const source=readFileSync(new URL("../src-tauri/ego_scripts/boss_thread.js",import.meta.url),"utf8");
function fixture(){
  const row={offsetHeight:1,closest:()=>row,click(){},querySelector:()=>null,
    __vue__:{_props:{source:{encryptJobId:"job",uid:"peer"}}}};
  const children=Array.from({length:32},(_,i)=>{
    const mine=i<30;
    const text=mine?"我的消息"+i:i===30?"我想要一份你的简历，你是否同意？":"主要做业务系统测试";
    return {dataset:{},innerText:text,querySelector:()=>null,matches:q=>mine&&q===".item-myself",
      __vue__:{_props:{message:{mid:String(i+1),text:i===30?"":text,isSelf:mine}}}};
  });
  const list={dataset:{historyComplete:"true"},children,closest:()=>null};
  const panel={offsetHeight:1,querySelector:q=>q.includes(".im-list")?list:q===".position-name"?{innerText:"测试"}:null};
  const document={querySelectorAll:q=>q.includes(".im-main-panel")?[panel]:[row]};
  const read=vm.runInNewContext(source+";readBossThread",{document});
  const page={evaluate:(f,arg)=>f(arg),waitForTimeout:async()=>{}};
  return {list,run:peer=>read(page,{external_id:"job",job_title:"测试",peer},Date.now()+10000)};
}
test("BOSS retains both sides and the penultimate request card beyond 25 rows",async()=>{
  const f=fixture();
  const r=await f.run("peer");
  assert.equal(r.contextComplete,true);
  assert.equal(r.messages.length,32);
  assert.equal(r.messages[0].sender,"ME");
  assert.equal(r.messages[30].kind,"resume_request");
  assert.equal(r.messages[31].text,"主要做业务系统测试");
  assert.equal((await f.run("other")).messages.length,0);
  f.list.dataset.historyComplete="false";
  assert.equal((await f.run("peer")).truncated,true);
  f.list.dataset.historyComplete="true";
  f.list.children[1].__vue__._props.message.mid="1";
  assert.equal((await f.run("peer")).contextComplete,false);
});
