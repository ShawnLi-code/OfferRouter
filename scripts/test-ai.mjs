import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const exe = process.argv[2];
assert(exe, "Pass the compiled offerrouter executable");
const dir = mkdtempSync(join(tmpdir(), "offerrouter-e2e-"));
function run(args, input = "", status = 0, tools = "*") {
  const result = spawnSync(exe, args, {
    env: { ...process.env, OFFERROUTER_DATA_DIR: dir, OFFERROUTER_TOOLS: tools },
    encoding: "utf8", input, timeout: 30000
  });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
}
function cli(name, args = {}, status = 0) {
  return run([name, "-"], JSON.stringify(args), status)[0];
}
try {
  const [catalog] = run(["list"]);
  assert.equal(catalog.length, 69);
  for (const name of ["chat_batch", "platform_meta", "onboarding_status", "auto_greet_status", "auto_greet_stop", "monitor_status", "monitor_toggle", "email_status", "email_test"]) {
    assert(catalog.some(t => t.name === name), `missing tool ${name}`);
  }
  const [caps] = run(["capabilities"]);
  assert(Array.isArray(caps.groups) && caps.groups.length === 7, "expected 7 capability groups");
  assert.equal(cli("platform_meta").data.platforms.length, 8);
  assert(cli("onboarding_status").data.readiness);
  assert.equal(cli("monitor_status").ok, true);
  assert.equal(cli("email_status").ok, true);
  assert.equal(cli("health").data.db_path, join(dir, "router.db"));
  const jobs = [1, 2].map(i => ({company_name: "虚构公司" + i, job_title: "测试工程师", job_url: "https://example.invalid/" + i, external_id: "test-" + i}));
  assert(cli("import_jobs", {jobs}).ok);
  const page = cli("jobs", {page: 1, limit: 1}).data;
  assert.equal(page.total, 2);
  const id = page.jobs[0].id;
  assert.notEqual(cli("jobs", {page: 2, limit: 1}).data.jobs[0].id, id);
  assert(cli("favorite", {jobIds:[id]}).ok);
  assert(cli("job", {id}).data.is_favorite);
  assert(cli("edit", {id, notes:"local QA"}).ok);
  assert(cli("evaluate", {id, useLlm:false}).ok);
  assert(cli("block", {text:"虚构黑名单"}).ok);
  assert.equal(cli("blacklist").data.blacklist.length, 1);
  for (const [name,args] of [["deliver",{id:0}],["send",{id:0,replyText:"test"}],["purge",{unknown:true}],["job",{id:9999}],["settings",{api_key:"dummy"}],["scrape",{query:"QA",maxJobs:51}],["unknown",{}]]) {
    assert.equal(cli(name,args,1).ok,false);
  }
  const calls = [
    ["initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"qa",version:"1"}}],
    ["notifications/initialized",{}], ["tools/list",{}],
    ["tools/call",{name:"job",arguments:{id}}],
    ["tools/call",{name:"deliver",arguments:{id:0}}],
    ["tools/call",{name:"search",arguments:{keywords:["QA"],city:"101280600",platforms:["boss"],maxPerKeyword:26}}],
    ["unknown",{}], ["ping",{}]
  ].map(([method,params],id) => JSON.stringify({jsonrpc:"2.0",method,params,id:id===1?undefined:id}));
  const replies = run(["mcp"], "\uFEFF"+calls.join("\n")+"\n{\n", 0, "job,search,deliver,send,purge");
  assert.equal(replies.length,8);
  replies.sort((a,b)=>(a.id ?? Infinity)-(b.id ?? Infinity));
  assert.equal(replies[0].result.protocolVersion,"2025-06-18");
  assert.deepEqual(replies[1].result.tools.map(t=>t.name).sort(),["deliver","health","job","purge","search","send"]);
  assert.equal(JSON.parse(replies[2].result.content[0].text).data.notes,"local QA");
  assert(replies[3].result.isError && replies[4].result.isError);
  assert.equal(replies.find(x=>x.id===6).error.code,-32601);
  assert.deepEqual(replies.find(x=>x.id===7).result,{});
  assert(replies.some(x=>x.error?.code===-32700));
  console.log("CLI + MCP E2E PASS");
} finally {
  rmSync(dir, {recursive:true,force:true});
}
