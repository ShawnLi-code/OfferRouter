import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

test("Node DB isolates V2 profiles on startup, writes, switches and purge", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-h6-"));
  process.env.OFFERROUTER_DATA_DIR = dir;
  process.env.ROUTER_DB_PATH = path.join(dir, "router.db");
  const fixture = new DatabaseSync(process.env.ROUTER_DB_PATH);
  let api;
  t.after(() => {
    api?.db.close();
    if (fixture.isOpen) fixture.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Execute the native V2 table definitions against a disposable database.
  const rust = fs.readFileSync(new URL("../src-tauri/src/db.rs", import.meta.url), "utf8");
  const schema = rust.slice(rust.indexOf("CREATE TABLE IF NOT EXISTS settings ("), rust.indexOf(");", rust.indexOf("CREATE TABLE IF NOT EXISTS sync_events (")) + 2);
  fixture.exec(schema);
  fixture.exec(`
    INSERT INTO settings VALUES ('active_profile_id','B',''), ('search_query','stale','');
    INSERT INTO account_tracks VALUES ('A','main','Profile 1','main','auto',150,'','',''),
                                      ('B','other','B','other','auto',150,'','','');
    INSERT INTO platform_sync_state(platform,label,profile_id,status,updated_at)
      VALUES ('boss','boss','Profile 1','MAIN',''), ('boss','boss','__legacy_unknown__','UNKNOWN','');
  `);
  for (const owner of ["Profile 1", "__legacy_unknown__"]) {
    fixture.prepare(`INSERT INTO jobs(external_id,account_profile_id,company_name,job_title,filter_status,created_at,updated_at)
      VALUES ('same',?,'Example','Role','FILTERED','','')`).run(owner);
  }
  fixture.close();
  api = await import("../src/db.mjs?v2");
  const { db } = api;
  assert.equal(db.prepare("SELECT count(*) n FROM account_tracks").get().n, 2);
  assert.deepEqual(api.listJobs(), []);
  assert.equal(api.hasJobExternalId("same"), false);
  assert.equal(api.getJob(1), null);
  assert.equal(api.updateJobRouting(1, { status: "DRAFT" }), null);
  assert.throws(() => api.upsertJob({ id: 1, external_id: "same" }));
  const job = api.upsertJob({ external_id: "same", filter_status: "FILTERED" });
  assert.equal(job.account_profile_id, "B");
  assert.equal(api.upsertJob({ external_id: "same", filter_status: "FILTERED" }).id, job.id);
  assert.deepEqual(api.listKnownExternalIds(), ["same"]);
  assert.equal(api.setJobsFavoriteBatch([1, 2, job.id]), 1);
  assert.ok(api.listPlatformSyncStates().every(r => r.profile_id === "B"));
  api.updatePlatformSyncState("boss", { profile_id: "Profile 1", last_cursor: { page: 2 } });
  assert.equal(api.getPlatformSyncState("boss").profile_id, "B");
  api.tripPlatformBreaker("boss");
  assert.ok(api.isPlatformBreakerActive("boss"));
  assert.notEqual(api.getSettings().search_query, "stale");
  api.saveSettings({ search_query: "B only" });
  api.saveResume("A", { candidate_name: "B" });
  api.addBlacklistCompanies(["Example"]);
  api.recordSyncEvent({ dedup_key: "sync", job_id: job.id });
  api.recordPatrolRun({ scanned_count: 3 });
  const log = { profile_id: "B", company_name: "Example", action: "TEST", status: "DELIVERED" };
  assert.throws(() => api.addDeliveryLog({ ...log, job_id: 1 }));
  api.addDeliveryLog({ ...log, job_id: job.id });
  assert.equal(api.listDeliveryLogs().length, 1);
  assert.equal(api.getCompanyDeliveryHistory("Example").length, 1);
  const history = api.createCompanyHistoryLookup();
  assert.equal(history("Example").length, 1);
  assert.equal(api.getScrapeTelemetry().by_keyword[0].total, 1);
  assert.equal(api.purgeFilteredJobs(), 1);
  db.exec("DELETE FROM settings WHERE key='active_profile_id'");
  assert.deepEqual(history("Example"), []);
  assert.equal(api.getScrapeTelemetry([job]).total_jobs, 0);
  assert.equal(api.pickBestMatchedJobForChat([job], [], { external_id: "same" }), null);
  assert.equal(api.getPlatformSyncState("boss").status, "MAIN");
  assert.deepEqual(api.getPlatformSyncState("boss").last_cursor, {});
  assert.equal(api.isPlatformBreakerActive("boss"), null);
  assert.equal(api.listJobs().length, 1);
  assert.equal(api.getResumeByTrack("A"), null);
  assert.deepEqual(api.listBlacklist(), []);
  assert.deepEqual(api.listPatrolRuns(), []);
  assert.deepEqual(api.listSyncEvents(), []);
  assert.ok(api.recordSyncEvent({ dedup_key: "sync" }).inserted);
  api.saveSettings({ search_query: "main" });
  assert.equal(api.saveSettings({ active_profile_id: "B" }).search_query, "B only");
  assert.equal(api.getResumeByTrack("A").candidate_name, "B");
  db.exec("UPDATE settings SET value='__legacy_unknown__' WHERE key='active_profile_id'");
  assert.ok(api.listJobs().every(j => j.account_profile_id !== "__legacy_unknown__"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE normalized_company='' AND assigned_profile_id IS NULL AND is_favorite=0 AND status='NEW'").get().n, 2);
  assert.equal(db.prepare("SELECT status FROM platform_sync_state WHERE profile_id='__legacy_unknown__'").get().status, "UNKNOWN");
});
