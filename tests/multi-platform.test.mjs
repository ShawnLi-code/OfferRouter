import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

// 用虚构记录构造缺少 platform 列的旧库，重新初始化时验证迁移。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "boss-router-mp-test-"));
const tmpDbPath = path.join(tmpDir, "router.db");
process.env.OFFERROUTER_DATA_DIR = tmpDir;
process.env.BOSS_ROUTER_DATA_DIR = tmpDir;
process.env.ROUTER_DB_PATH = tmpDbPath;

const legacy = await import("../src/db.mjs?legacy-fixture");
try {
  legacy.upsertJob({ external_id: "fixture-legacy", job_title: "虚构岗位", company_name: "虚构迁移公司" });
  legacy.db.exec("DROP INDEX idx_jobs_platform_status; ALTER TABLE jobs DROP COLUMN platform");
} finally {
  legacy.db.close();
}
const dbMod = await import("../src/db.mjs");
const { selectTopBatchJobIds } = await import("../src/matcher.mjs");
const { syncPlatforms, reconcilePlatformItems } = await import("../src/platform-sync.mjs");
const { classifyRecruitEmail } = await import("../src/adapters/email163-adapter.mjs");
const { classifyZhaopinStage } = await import("../src/adapters/zhaopin-adapter.mjs");
const { classifyJob51Stage } = await import("../src/adapters/job51-adapter.mjs");
const { classifyNowcoderStage } = await import("../src/adapters/nowcoder-adapter.mjs");

test("1. DB 向下兼容迁移：扩展列、5 平台预置状态与历史 Boss 数据完整保留", () => {
  const jobCols = dbMod.db.prepare("PRAGMA table_info(jobs)").all().map((c) => c.name);
  for (const col of ["platform", "platform_stage", "external_meta_json", "last_synced_at"]) {
    assert.ok(jobCols.includes(col), `jobs missing column ${col}`);
  }
  const logCols = dbMod.db.prepare("PRAGMA table_info(delivery_logs)").all().map((c) => c.name);
  for (const col of ["platform", "proof_json"]) {
    assert.ok(logCols.includes(col), `delivery_logs missing column ${col}`);
  }

  const states = dbMod.listPlatformSyncStates();
  assert.equal(states.length, 5);
  assert.deepEqual(
    states.map((s) => s.platform),
    ["boss", "zhaopin", "job51", "nowcoder", "email163"]
  );

  // 所有既有历史记录自动归为 boss
  assert.equal(dbMod.db.prepare("SELECT platform FROM jobs WHERE external_id = 'fixture-legacy'").get()?.platform, "boss");
  const badPlatform = dbMod.db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE platform = '' OR platform IS NULL").get().c;
  assert.equal(badPlatform, 0);
});

test("2. Boss 每日 180 额度零污染 + Profile 1/2 隔离：非 Boss 投递不占用 Boss 额度", () => {
  const beforeBossToday = dbMod.countTodayDeliveries("Profile 1");

  const zlJob = dbMod.upsertJob({
    external_id: "zhaopin:unit-quota-01",
    platform: "zhaopin",
    platform_stage: "已投递",
    job_title: "AI测试工程师",
    company_name: "测试智联额度隔离科技",
    source_profile_id: "Profile 1",
    assigned_profile_id: "Profile 1",
    filter_status: "CHAT_ONLY",
    status: "DELIVERED",
  });
  dbMod.addDeliveryLog({
    job_id: zlJob.id,
    company_name: zlJob.company_name,
    job_title: zlJob.job_title,
    track_key: "A",
    profile_id: "Profile 1",
    platform: "zhaopin",
    action: "AUTO_SEND",
    status: "DELIVERED",
    detail: "非Boss平台投递",
  });

  // 即使 action 为 AUTO_SEND，因 platform='zhaopin'，绝不计入 Boss 今日额度
  assert.equal(dbMod.countTodayDeliveries("Profile 1"), beforeBossToday);

  // Boss 真实 AUTO_SEND 才计入 Boss 今日额度
  const bossJob = dbMod.upsertJob({
    external_id: "boss-unit-quota-02",
    platform: "boss",
    job_title: "AI应用测试",
    company_name: "测试Boss额度计数科技",
    source_profile_id: "Profile 1",
    assigned_profile_id: "Profile 1",
    status: "DELIVERED",
  });
  dbMod.addDeliveryLog({
    job_id: bossJob.id,
    company_name: bossJob.company_name,
    job_title: bossJob.job_title,
    track_key: "A",
    profile_id: "Profile 1",
    platform: "boss",
    action: "AUTO_SEND",
    status: "DELIVERED",
    detail: "Boss真实打招呼",
  });
  assert.equal(dbMod.countTodayDeliveries("Profile 1"), beforeBossToday + 1);
});

test("3. 跨平台去重与 DRAFT 草稿不阻塞策略", () => {
  // 公司 A：仅在 163 存有 DRAFT 草稿 -> 不阻塞 selectTopBatchJobIds
  const draftJob = dbMod.upsertJob({
    external_id: "email163:unit-draft-alpha",
    platform: "email163",
    platform_stage: "草稿待发",
    job_title: "测试开发工程师",
    company_name: "阿尔法草稿科技",
    source_profile_id: "Profile 1",
    assigned_profile_id: "Profile 1",
    filter_status: "CHAT_ONLY",
    status: "DRAFT",
  });
  dbMod.addDeliveryLog({
    job_id: draftJob.id,
    company_name: draftJob.company_name,
    job_title: draftJob.job_title,
    profile_id: "Profile 1",
    platform: "email163",
    action: "EMAIL_DRAFT_IMPORT",
    status: "DRAFT",
    detail: "草稿待发",
  });

  // 公司 B：已在 51job 真实投递 -> 阻塞 selectTopBatchJobIds
  const applied51 = dbMod.upsertJob({
    external_id: "job51:unit-applied-beta",
    platform: "job51",
    platform_stage: "已申请",
    job_title: "软件测试工程师",
    company_name: "贝塔智联科技",
    source_profile_id: "Profile 1",
    assigned_profile_id: "Profile 1",
    filter_status: "CHAT_ONLY",
    status: "DELIVERED",
  });
  dbMod.addDeliveryLog({
    job_id: applied51.id,
    company_name: applied51.company_name,
    job_title: applied51.job_title,
    profile_id: "Profile 1",
    platform: "job51",
    action: "PLATFORM_IMPORT",
    status: "DELIVERED",
    detail: "51job已投",
  });

  const lookup = dbMod.createCompanyHistoryLookup();
  const alphaHist = lookup("阿尔法草稿科技有限公司");
  assert.ok(alphaHist.some((h) => h.platform === "email163" && h.status === "DRAFT"));
  const betaHist = lookup("贝塔智联科技有限公司");
  assert.ok(betaHist.some((h) => h.platform === "job51" && h.status === "DELIVERED"));

  const picked = selectTopBatchJobIds(
    [
      { id: 9001, filter_status: "PASS", status: "NEW", company_history: alphaHist },
      { id: 9002, filter_status: "PASS", status: "NEW", company_history: betaHist },
    ],
    10,
    "Profile 1"
  );
  assert.deepEqual(picked, [9001], "DRAFT 草稿不应阻止选岗，已投跨平台公司应被跳过");
});

test("4. 单平台熔断隔离 + sync_events 幂等去重 + ack + 163 草稿转正", async () => {
  dbMod.clearPlatformBreaker("zhaopin");
  dbMod.clearPlatformBreaker("job51");
  dbMod.clearPlatformBreaker("email163");
  const mockAdapters = {
    zhaopin: {
      platform: "zhaopin",
      label: "智联招聘",
      async syncReadOnly() {
        return { status: "AUTH_EXPIRED", message: "智联登录态失效", items: [], nextCursor: {} };
      },
    },
    job51: {
      platform: "job51",
      label: "前程无忧 51job",
      async syncReadOnly() {
        return {
          status: "OK",
          items: [
            {
              platform: "job51",
              external_id: "job51:unit-applied-beta",
              company_name: "贝塔智联科技",
              job_title: "软件测试工程师",
              platform_stage: "面试邀请",
              boss_stage: "INTERVIEW",
              mapped_status: "INTERVIEW",
              unread_count: 1,
              hr_replied: true,
              last_msg: "您好，邀请您参加本周四视频面试",
              last_sender: "HR",
            },
          ],
          nextCursor: { ok: true },
        };
      },
    },
    email163: {
      platform: "email163",
      label: "163邮箱 / ATS",
      async syncReadOnly() {
        return {
          status: "OK",
          items: [
            {
              platform: "email163",
              external_id: "email163:unit-draft-alpha",
              company_name: "阿尔法草稿科技",
              job_title: "测试开发工程师",
              platform_stage: "冷邮件已发送",
              boss_stage: "CHATTING",
              mapped_status: "DELIVERED",
              unread_count: 0,
              hr_replied: false,
              last_msg: "[已发送冷邮件] 应聘测试开发",
              last_sender: "ME",
            },
          ],
          nextCursor: { ok: true },
        };
      },
    },
  };

  // 第 1 次同步：智联熔断、51job 收到面试邀约、163 草稿转正为 DELIVERED
  const r1 = await syncPlatforms({
    platforms: ["zhaopin", "job51", "email163"],
    mode: "scheduled",
    adaptersOverride: mockAdapters,
  });
  assert.equal(r1.changed, true);
  assert.equal(r1.platform_results.zhaopin.status, "AUTH_EXPIRED");
  assert.equal(r1.platform_results.job51.status, "OK");
  assert.equal(r1.platform_results.email163.status, "OK");

  // 确认仅智联熔断，Boss 账号轨与 51job/163 未受影响
  assert.ok(dbMod.isPlatformBreakerActive("zhaopin"));
  assert.equal(dbMod.isPlatformBreakerActive("job51"), null);
  assert.equal(dbMod.isPlatformBreakerActive("boss"), null);
  assert.equal(dbMod.isProfileBreakerActive("Profile 1"), null);

  // 确认产生 3 类事件（BREAKER_TRIPPED + INTERVIEW_INVITE + EMAIL_SENT）
  const types = new Set(r1.new_events.map((e) => e.event_type));
  assert.ok(types.has("BREAKER_TRIPPED"));
  assert.ok(types.has("INTERVIEW_INVITE"));
  assert.ok(types.has("EMAIL_SENT"));

  // 第 2 次同步（完全相同上游状态）：智联自动跳过，其余零新增事件 -> changed === false！
  const r2 = await syncPlatforms({
    platforms: ["zhaopin", "job51", "email163"],
    mode: "scheduled",
    skipBroken: true,
    adaptersOverride: mockAdapters,
  });
  assert.equal(r2.platform_results.zhaopin.status, "SKIPPED_BROKEN");
  assert.equal(r2.changed, false);
  assert.equal(r2.new_events.length, 0);

  // ack 后未通知事件清零
  const unnotifiedBefore = dbMod.listSyncEvents({ unnotifiedOnly: true });
  assert.ok(unnotifiedBefore.length >= 3);
  const acked = dbMod.ackSyncEvents(unnotifiedBefore.map((e) => e.id));
  assert.equal(acked, unnotifiedBefore.length);
  assert.equal(dbMod.listSyncEvents({ unnotifiedOnly: true }).length, 0);

  // 手动解除单平台熔断生效
  dbMod.clearPlatformBreaker("zhaopin");
  assert.equal(dbMod.isPlatformBreakerActive("zhaopin"), null);
});

test("5. 各平台分类器与 163 招聘邮件识别准确性", () => {
  assert.equal(classifyZhaopinStage("面试邀约", "", 0, false).mapped_status, "INTERVIEW");
  assert.equal(classifyJob51Stage("简历已被查看", "", 0).mapped_status, "DELIVERED");
  assert.equal(classifyNowcoderStage("笔试", "", 0).mapped_status, "INTERVIEW");

  const tracked = [{ job_id: 77, external_id: "email163:abc", company_name: "示例科技 ExampleTech", job_title: "测试开发", to_email: "jobs@example-tech.test", subject: "应聘测试开发" }];
  const hit = classifyRecruitEmail({ sender: "hr@example-tech.test", subject: "Re: 应聘测试开发 - 面试邀请", snippet: "约周三下午线上视频面试", unread: true }, tracked);
  assert.equal(hit?.mapped_status, "INTERVIEW");
  assert.equal(hit?.matched_job_id, 77);

  const noise = classifyRecruitEmail({ sender: "promo@shop.com", subject: "双十二会员促销活动", snippet: "限时五折" }, tracked);
  assert.equal(noise, null);
});

test("5b. 页面未就绪（NOT_READY）只跳过本轮，绝不触发单平台熔断", async () => {
  dbMod.clearPlatformBreaker("email163");
  const r = await syncPlatforms({
    platforms: ["email163"],
    mode: "scheduled",
    adaptersOverride: {
      email163: {
        platform: "email163",
        label: "163邮箱 / ATS",
        async syncReadOnly() {
          return { status: "NOT_READY", message: "163 邮箱页面未就绪，本轮跳过，不熔断", items: [], nextCursor: {} };
        },
      },
    },
  });
  assert.equal(r.platform_results.email163.status, "NOT_READY");
  assert.equal(dbMod.isPlatformBreakerActive("email163"), null, "NOT_READY 不得熔断");
  assert.equal(r.new_events.length, 0, "NOT_READY 不得产生 BREAKER_TRIPPED 事件");
  // 下一轮仍可正常同步
  const r2 = await syncPlatforms({
    platforms: ["email163"],
    mode: "scheduled",
    adaptersOverride: {
      email163: {
        platform: "email163",
        label: "163邮箱 / ATS",
        async syncReadOnly() {
          return { status: "OK", items: [], nextCursor: {} };
        },
      },
    },
  });
  assert.equal(r2.platform_results.email163.status, "OK");
});

test("5c. 只有真实 HR 消息才产生 NEW_REPLY，且持久化保留真实 sender", () => {
  // SYSTEM / UNKNOWN / ME 都不得报 NEW_REPLY，且写入 chat_messages 的 sender 不得被折算成 HR
  for (const sender of ["SYSTEM", "UNKNOWN", "ME"]) {
    const company = `发送方校验${sender}`;
    const rec = reconcilePlatformItems("zhaopin", [
      {
        platform: "zhaopin",
        external_id: `zhaopin:sender-${sender}`,
        company_name: company,
        job_title: "测试工程师",
        last_msg: "已发送附件简历",
        unread_count: 0,
        last_sender: sender,
        mapped_status: "DELIVERED",
      },
    ]);
    assert.ok(
      !rec.newEvents.some((e) => e.event_type === "NEW_REPLY"),
      `sender=${sender} 不得产生 NEW_REPLY`
    );
    const job = dbMod.listJobs().find((j) => j.company_name === company);
    assert.ok(job, `sender=${sender} 的岗位应已写入`);
    const last = job.chat_messages[job.chat_messages.length - 1];
    assert.equal(last.sender, sender, `sender=${sender} 必须原样保留，不得折算为 HR`);
  }

  const hrCompany = "发送方校验HR";
  const hrRec = reconcilePlatformItems("zhaopin", [
    {
      platform: "zhaopin",
      external_id: "zhaopin:sender-HR",
      company_name: hrCompany,
      job_title: "测试工程师",
      last_msg: "方便发个附件简历吗？",
      unread_count: 0,
      last_sender: "HR",
      mapped_status: "REPLIED",
    },
  ]);
  assert.ok(hrRec.newEvents.some((e) => e.event_type === "NEW_REPLY"), "真实 HR 消息必须产生 NEW_REPLY");
});

test("6. 基线导入脚本（如提供本地 fixture）：dry-run + 首次导入 + 二次幂等 + 分平台漏斗统计", () => {
  const sourceFile = (process.env.OFFERROUTER_BASELINE_FIXTURE || "").trim();
  const scriptPath = path.join(PROJECT_ROOT, "scripts", "import-baseline-fixture.mjs");
  if (!sourceFile || !fs.existsSync(sourceFile) || !fs.existsSync(scriptPath)) return;

  const importDbPath = path.join(tmpDir, "import-test.db");

  const dryOut = JSON.parse(execFileSync(process.execPath, [scriptPath, "--dry-run", `--db=${importDbPath}`], { encoding: "utf8" }));
  assert.equal(dryOut.dry_run, true);
  assert.equal(dryOut.total_records, 34);
  assert.equal(dryOut.by_platform.job51, 14);
  assert.equal(dryOut.by_platform.nowcoder, 4);
  assert.equal(dryOut.by_platform.zhaopin, 10);
  assert.equal(dryOut.by_platform.email163, 6);

  const run1 = JSON.parse(execFileSync(process.execPath, [scriptPath, `--db=${importDbPath}`], { encoding: "utf8" }));
  // 正式库可能已含基线（上线后已导入），首次运行数与 dry-run 预测一致即可，并保证总量守恒
  assert.equal(run1.inserted_jobs, dryOut.would_insert);
  assert.equal(run1.inserted_jobs + run1.skipped_existing_jobs, 34);
  assert.equal(run1.inserted_logs + run1.skipped_existing_logs, 34);

  // 二次运行 100% 幂等
  const run2 = JSON.parse(execFileSync(process.execPath, [scriptPath, `--db=${importDbPath}`], { encoding: "utf8" }));
  assert.equal(run2.inserted_jobs, 0);
  assert.equal(run2.inserted_logs, 0);
  assert.equal(run2.skipped_existing_jobs, 34);
  assert.equal(run2.skipped_existing_logs, 34);

  // 检查 funnel by_platform
  const funnel = dbMod.getFunnelStats();
  assert.ok(Array.isArray(funnel.by_platform) && funnel.by_platform.length === 5);
});

function runNodeAsync(args = []) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

test("7. sync-precheck.mjs 退出码契约：SERVER_DOWN=0、无变化=10、有变化=0", async () => {
  const precheckScript = path.join(PROJECT_ROOT, "scripts", "sync-precheck.mjs");

  // (a) SERVER_DOWN -> exit 0
  const downRes = await runNodeAsync([precheckScript, "--base-url=http://127.0.0.1:19999", "--mode=precheck", "--json"]);
  assert.equal(downRes.code, 0);
  const downOut = JSON.parse(downRes.stdout);
  assert.equal(downOut.reason, "SERVER_DOWN");
  assert.equal(downOut.changed, true);

  // 起一个临时 mock HTTP 服务器测试无变化 (exit 10) 与有变化 (exit 0)
  let mockChanged = false;
  const mockSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/health") {
      return res.end(JSON.stringify({ ok: true, app: "boss-ai-router" }));
    }
    if (req.url === "/api/deliveries/sync-platforms") {
      return res.end(
        JSON.stringify({
          ok: true,
          changed: mockChanged,
          new_events: mockChanged ? [{ id: 1, platform: "zhaopin", event_type: "NEW_REPLY", company_name: "品高", job_title: "测试", summary: "HR回复" }] : [],
          skipped_broken: [],
          platform_results: { zhaopin: { status: "OK" } },
        })
      );
    }
    res.end("{}");
  });
  await new Promise((resolve) => mockSrv.listen(0, "127.0.0.1", resolve));
  const { port } = mockSrv.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // (b) 无变化 -> exit 10
    const noChangeRes = await runNodeAsync([precheckScript, `--base-url=${baseUrl}`, "--mode=precheck", "--json"]);
    assert.equal(noChangeRes.code, 10);
    assert.equal(JSON.parse(noChangeRes.stdout).changed, false);

    // (c) 有变化 -> exit 0
    mockChanged = true;
    const changedRes = await runNodeAsync([precheckScript, `--base-url=${baseUrl}`, "--mode=precheck", "--json"]);
    assert.equal(changedRes.code, 0);
    const outChanged = JSON.parse(changedRes.stdout);
    assert.equal(outChanged.changed, true);
    assert.equal(outChanged.new_events_count, 1);
  } finally {
    mockSrv.close();
    try { dbMod.db.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
