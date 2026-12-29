import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exe = fileURLToPath(new URL("../src-tauri/target/debug/examples/offerrouter.exe", import.meta.url));
test("chat_batch CLI and MCP shared tools, preview and explicit allowlist", {skip:!existsSync(exe)}, t => {
  const dir = mkdtempSync(join(tmpdir(), "chat-cli-"));
  t.after(() => rmSync(dir,{recursive:true}));
  const db = new DatabaseSync(join(dir,"router.db"));
  db.exec("CREATE TABLE jobs(id,platform,company_name,job_title,job_url,normalized_company,status,account_profile_id); CREATE TABLE delivery_logs(job_id,company_name,normalized_company,status,profile_id,action); INSERT INTO jobs VALUES(1,'boss','虚构公司','测试','https://www.zhipin.com/job_detail/demo.html?sample=hidden','虚构','NEW','Profile 1');");
  db.exec("INSERT INTO jobs VALUES(2,'liepin','示例二','开发','https://www.liepin.com/job/123.shtml','第二','NEW','Profile 1'),(3,'zhaopin','示例三','设计','https://www.zhaopin.com/jobdetail/abc.htm','第三','NEW','Profile 1'),(4,'job51','示例四','研发','https://jobs.51job.com/all/123.html','第四','NEW','Profile 1'),(5,'nowcoder','示例五','运维','https://www.nowcoder.com/jobs/detail/135','第五','NEW','Profile 1')");
  for(let id=6;id<=17;id++)db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?)").run(id,"boss","虚构"+id,"测试","https://www.zhipin.com/job_detail/"+id+".html","虚构"+id,"NEW","Profile 1");
  db.close();
  mkdirSync(join(dir,"resume-assets"));
  writeFileSync(join(dir,"resume-assets/resume-image.png"),Buffer.from("89504e470d0a1a0a","hex"));
  const plan={profileId:"Profile 1",accountId:"demo",jobs:[{id:1,platform:"boss",greetingText:"您好"}]};
  function invoke(args, body, tools="*"){
    const r=spawnSync(exe,args,{input:JSON.stringify(body)+"\n",encoding:"utf8",
      env:{...process.env,OFFERROUTER_DATA_DIR:dir,OFFERROUTER_TOOLS:tools}});
    return JSON.parse(r.stdout);
  }
  const cli=body=>invoke(["chat_batch","-"],body);
  const big={...plan,jobs:Array.from({length:12},(_,i)=>({...plan.jobs[0],id:i+6}))};
  assert.equal(cli({plan:big}).scope.jobs.length,12);
  const preview=cli({plan});
  assert.equal(preview.status,"PREVIEW");
  assert.deepEqual(invoke(["batch","-"],{plan}),preview);
  assert.equal(invoke(["settings","-"],{llm_api_key:"fiction"}).ok,false);
  assert.equal(invoke(["settings","-"],{llm_base_url:"https://example.invalid"}).ok,false);
  assert.equal(invoke(["chat_batch","-"],{plan},"health").ok,false);
  assert.ok(!/回复|确认投递|可以投递/.test(preview.confirmationRequest));
  assert.equal(cli({plan,execute:"true"}).status,"STOPPED");
  assert.equal(preview.sent,false);
  assert.ok(!JSON.stringify(preview).includes("hidden"));
  assert.equal(cli({plan,authorized:true}).status,"STOPPED");
  assert.equal(cli({plan,approvalSeq:1}).status,"STOPPED");
  const rpc=(method,tools,args={plan})=>invoke(["mcp"],{id:1,jsonrpc:"2.0",method,params:{name:"chat_batch",arguments:args}},tools).result;
  assert.deepEqual(rpc("tools/list","").tools.map(t=>t.name),["health"]);
  assert.equal(rpc("tools/call","").isError,true);
  const enabled="chat_batch,deliver,send,purge";
  assert.deepEqual(rpc("tools/list",enabled).tools.map(t=>t.name).sort(),["chat_batch","deliver","health","purge","send"]);
  assert.deepEqual(rpc("tools/list","*").tools,invoke(["list"],{}));
  assert.ok(rpc("tools/list","*").tools.some(t=>t.name==="conversation"));
  assert.deepEqual(rpc("tools/call",enabled).structuredContent,preview);
  assert.deepEqual(JSON.parse(rpc("tools/call",enabled).content[0].text),preview);
  const mixed={profileId:"Profile 1",jobs:[
    {...plan.jobs[0],accountId:"demo"},
    {id:2,platform:"liepin",accountId:"a",greetingOnly:true,greetingText:"你好"},
    {id:3,platform:"zhaopin",accountId:"b",resumeId:"r3",greetingText:"你好"},
    {id:4,platform:"job51",accountId:"c",resumeId:"r4"},
    {id:5,platform:"nowcoder",accountId:"d",resumeId:"r5"}
  ]};
  const out=cli({plan:mixed});
  assert.equal(out.sent,false);
  assert.deepEqual(out.scope.jobs.map(j=>j.order),[["resumeImage","greetingText"],["greetingText"],["apply","greetingText"],["apply"],["apply"]]);
  assert.deepEqual(rpc("tools/call",enabled,{plan:mixed}).structuredContent,out);
  for (const patch of [{resumeId:"r2"},{greetingText:""},{accountId:""},{greetingOnly:false}]) {
    const bad=structuredClone(mixed);
    Object.assign(bad.jobs[1],patch);
    assert.equal(cli({plan:bad}).status,"STOPPED");
  }
});
