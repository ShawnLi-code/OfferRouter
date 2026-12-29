import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

async function simulate(mode, verifyAt = 0) {
  const source = readFileSync(new URL("../src-tauri/ego_scripts/" + mode + "_job51.js", import.meta.url), "utf8");
  const urls = [], waits = [], finishes = [];
  let result, reloads = 0, handoffs = 0;
  const noop = async () => {};
  const page = {
    goto: async url => urls.push(url), url: async () => urls.at(-1),
    waitForSelector: noop, waitForLoadState: noop, mouse: { wheel: noop },
    waitForTimeout: async ms => waits.push(ms), reload: async () => reloads++,
    evaluate: async (fn,arg) => {
      if (mode === "sync") {
        const empty = arg.chat ? "暂无会话" : "暂无申请记录";
        const body = urls.length === verifyAt ? "滑动验证" : "阿里云 WAF 测试工程师\n" + empty;
        return Function("document","location","arg","return (" + fn + ")(arg)")(
          {body:{innerText:body},title:"招聘",querySelectorAll:()=>[]}, new URL(urls.at(-1)),arg);
      }
      if (String(fn).includes("isVerify")) {
        const body = urls.length === verifyAt ? "滑动验证" : "阿里云 WAF 测试工程师";
        return Function("document","location","return (" + fn + ")()")(
          {body:{innerText:body},title:"招聘",querySelector:()=>null}, {href:urls.at(-1)});
      }
      if (String(fn).includes("sensorsdata")) return ["old","new","new"].map(id => ({
        external_id:id,job_url:id,job_title:"测试",company_name:"示例"
      }));
      return [];
    }
  };
  const task = {pages:async()=>[page],finish:async opts=>finishes.push(opts),handOff:async()=>handoffs++};
  const args = {existingIds:["old"],safeMinDelay:9999,safeMaxDelay:9999,handOffOnVerify:true,
    searches:["a","a","b"].map(searchUrl=>({searchUrl}))};
  const log = line => { if(line.startsWith("RESULT_JSON:")) result=JSON.parse(line.slice(12)); };
  await Function("__ARGS__","taskSpace","console","__orDisableResourceBlock",
    "return (async()=>{"+source+"})()")(args,async()=>task,{log,error:noop},noop);
  assert.equal(reloads,0);
  assert.equal(handoffs,mode === "scrape" && verifyAt ? 1 : 0);
  assert.equal(result.status,verifyAt ? "VERIFICATION_REQUIRED" : "OK");
  if (mode === "sync" && verifyAt) {
    assert.deepEqual(finishes,[{keep:[]}]);
    assert.equal(result.taskSpaceId,null);
  }
  return {urls,waits};
}

test("51job 已入库和重复岗位不再打开，列表去重，两种导航均使用设置",async()=>{
  const {urls,waits}=await simulate("scrape");
  assert.deepEqual(urls,["a","new","b"]);
  assert.equal(waits.filter(n=>n===9999).length,2);
});
for(const mode of ["scrape","sync"]) {
  for(const step of [1,2]) test(mode+" 第 "+step+" 页验证后无刷新、无后续导航",async()=>{
    assert.equal((await simulate(mode,step)).urls.length,step);
  });
}
test("同步普通页面",async()=>assert.equal((await simulate("sync")).urls.length,2));
