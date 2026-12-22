import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exe = fileURLToPath(new URL("../src-tauri/target/debug/examples/offerrouter.exe", import.meta.url));
test("chat_batch CLI and MCP preview and default deny", {skip:!existsSync(exe)}, t => {
  const dir = mkdtempSync(join(tmpdir(), "chat-cli-"));
  t.after(() => rmSync(dir,{recursive:true}));
  const db = new DatabaseSync(join(dir,"router.db"));
  db.exec("CREATE TABLE jobs(id,platform,company_name,job_title,job_url,normalized_company,status); CREATE TABLE delivery_logs(job_id,company_name,normalized_company,status); INSERT INTO jobs VALUES(1,'boss','虚构公司','测试','https://www.zhipin.com/job_detail/demo.html?sample=hidden','虚构','NEW');");
  db.close();
  mkdirSync(join(dir,"resume-assets"));
  writeFileSync(join(dir,"resume-assets/resume-image.png"),Buffer.from("89504e470d0a1a0a","hex"));
  const plan={profileId:"Profile 1",accountId:"demo",jobs:[{id:1,platform:"boss",greetingText:"您好"}]};
  function invoke(args, body, tools=""){
    const r=spawnSync(exe,args,{input:JSON.stringify(body)+"\n",encoding:"utf8",
      env:{...process.env,OFFERROUTER_DATA_DIR:dir,OFFERROUTER_TOOLS:tools}});
    return JSON.parse(r.stdout);
  }
  const cli=body=>invoke(["chat_batch","-"],body);
  const preview=cli({plan});
  assert.equal(preview.status,"CONFIRMATION_REQUIRED");
  assert.equal(preview.sent,false);
  assert.ok(!JSON.stringify(preview).includes("hidden"));
  assert.equal(cli({plan,authorized:true}).status,"STOPPED");
  assert.equal(cli({plan,approvalSeq:1}).status,"STOPPED");
  const rpc=(method,tools)=>invoke(["mcp"],{id:1,jsonrpc:"2.0",method,params:{name:"chat_batch",arguments:{plan}}},tools).result;
  assert.deepEqual(rpc("tools/list","").tools.map(t=>t.name),["health"]);
  assert.equal(rpc("tools/call","").isError,true);
  const enabled="chat_batch,deliver,send,purge";
  assert.deepEqual(rpc("tools/list",enabled).tools.map(t=>t.name),["health","chat_batch"]);
  assert.deepEqual(rpc("tools/call",enabled).structuredContent,preview);
  assert.deepEqual(JSON.parse(rpc("tools/call",enabled).content[0].text),preview);
});
