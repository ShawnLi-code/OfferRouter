import {readFileSync} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
const script=name=>readFileSync(new URL("../src-tauri/ego_scripts/"+name+".js",import.meta.url),"utf8");
const batch = Function(script("native_batch")+";return nativeBatch")();
for (const platform of ["liepin","job51","zhaopin","nowcoder"]) {
  test(platform+" strict path",()=>{
    const code=script("deliver_"+platform);
    assert.ok(code.includes("await nativeBatch("));
    new (Object.getPrototypeOf(async()=>{}).constructor)(script("native_batch")+"\n"+code);
  });
}
for (const [scenario,expected,clicks] of [["ok","SENT",1],["popup","CHECK_DIALOG",0],["limit","LIMIT",0],["wrong","CHECK_ACCOUNT",0],["missing","CHECK_RESUME",0],["unknown","UNKNOWN",1],["verify","VERIFICATION_REQUIRED",0]]) {
  test("native "+scenario,async()=>{
    let count=0;
    const target="https://www.liepin.com/job/123.shtml";
    const doc={body:{innerText:scenario==="limit"?"达到上限":scenario==="verify"?"安全验证":""},
      querySelectorAll(s){
        const el={offsetHeight:1,dataset:{userId:scenario==="wrong"?"bad":"u",resumeId:"r"}};
        if(s.startsWith("[role"))return scenario==="popup"?[el]:[];
        if(s.startsWith("[data"))return scenario==="missing"?[]:[el];
        if(s.startsWith("header"))return [el];
        return [{...el,innerText:count&&scenario!=="unknown"?"已投递":"立即投递",click(){count++}}];
      }};
    const page={waitForTimeout:async()=>{},evaluate:(fn,args)=>Function("document","location","getComputedStyle","args","return ("+fn+")(args)")(doc,new URL(target),()=>({}),args)};
    assert.equal(await batch(page,target,{accountId:"u",resumeId:"r",until:Date.now()/1000+60}),expected);
    assert.equal(count,clicks);
  });
}
