use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::ego::{
    is_reclaimable_offerrouter_space_name, parse_marked_json, reap_idle_offerrouter_spaces,
    resolve_ego_browser_binary, run_ego_script_in_slot, SlotManager, DELIVER_ZHAOPIN_JS,
    REAP_LIST_SPACES_JS,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

fn temp_data_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "offerrouter-ego-reclaim-{}-{}-{}",
        tag,
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn allowlist_covers_temp_prefixes_and_excludes_user_interactive_spaces() {
    for ok_name in [
        "zhaopin-deliver-1798450000000",
        "boss-deliver-1798450000000",
        "job51-deliver-1798450000000",
        "liepin-deliver-1798450000000",
        "nowcoder-deliver-1798450000000",
        "boss-sync-chats-1798450000000",
        "zhaopin-sync-1798450000000",
        "probe-platforms-1798450000000",
        "auto-greet-run1-1",
    ] {
        assert!(
            is_reclaimable_offerrouter_space_name(ok_name),
            "expected reclaimable: {ok_name}"
        );
    }
    for skip_name in [
        "",
        "boss-open-1798450000000",
        "boss-chat-workbench",
        "boss-chat-workbench-1798450000000",
        "ZQ 工作台复核",
        "ZenithQA 本机体验 1228",
        "user-custom-space",
    ] {
        assert!(
            !is_reclaimable_offerrouter_space_name(skip_name),
            "expected protected/excluded: {skip_name}"
        );
    }
}

#[test]
fn reclaim_api_route_handles_missing_ego_cleanly_in_isolated_dir() {
    let dir = temp_data_dir("api");
    let db = Arc::new(Database::open_in_dir(&dir).unwrap());
    db.set_setting("ego_browser_path", "Z:\\nonexistent-ego-bin-for-test.exe")
        .unwrap();
    let state = Arc::new(AppState::new(db, Arc::new(NoopEventSink)));
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let res = dispatch(
            state.clone(),
            "POST",
            "/api/ego/spaces/reclaim",
            r#"{"dryRun":true,"includeDelegated":false}"#,
        )
        .await;
        assert_eq!(res.status, 200);
        assert_eq!(res.body["ok"], false);
        assert_eq!(res.body["reason"], "LIST_FAILED");

        let fin = dispatch(state.clone(), "POST", "/api/ego/spaces/999999/finish", "").await;
        assert_eq!(fin.status, 200);
        assert_eq!(fin.body["ok"], false);
        assert_eq!(fin.body["closed"], false);
    });
    let _ = std::fs::remove_dir_all(&dir);
}

async fn list_live_spaces(slots: &SlotManager, bin: &str) -> Vec<Value> {
    let (raw, timed_out, aborted) = run_ego_script_in_slot(
        slots,
        "__test_list",
        "list spaces",
        "INTERACTIVE",
        bin,
        REAP_LIST_SPACES_JS,
        json!({ "__orInternalReaper": true }),
        15,
        |_| {},
    )
    .await
    .expect("listTaskSpaces failed");
    assert!(!timed_out && !aborted);
    parse_marked_json(&raw)
        .expect("parse listTaskSpaces JSON")
        .as_array()
        .cloned()
        .unwrap_or_default()
}

async fn settle_space_count(slots: &SlotManager, bin: &str, expected: usize) -> Vec<Value> {
    let mut last = Vec::new();
    for _ in 0..24 {
        last = list_live_spaces(slots, bin).await;
        if last.len() == expected {
            return last;
        }
        // If the live desktop Boss monitor temporarily opened a boss-sync-chats-* space,
        // wait patiently without touching it rather than failing with a false positive.
        let only_transient_monitor = last.len() > expected
            && last.iter().any(|s| {
                s.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| n.starts_with("boss-sync-chats-"))
            });
        tokio::time::sleep(Duration::from_millis(if only_transient_monitor { 800 } else { 250 })).await;
    }
    last
}

/// Live isolated Ego 5-scenario acceptance test (normal, exception, timeout, cancel, concurrent reuse + protection).
/// Never visits any real recruitment website, never sends messages/deliveries, never touches user spaces.
#[test]
#[ignore]
fn live_isolated_ego_five_scenarios_and_protection() {
    let resolved = resolve_ego_browser_binary("");
    assert!(resolved.exists, "ego-browser must be installed for live test");
    let dir = temp_data_dir("live-5-scenarios");
    std::env::set_var("OFFERROUTER_DATA_DIR", &dir);

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let slots = Arc::new(SlotManager::with_concurrency(2));
        let bin = "";

        let baseline = list_live_spaces(&slots, bin).await;
        let baseline_count = baseline.len();
        let baseline_ids: HashSet<i64> = baseline
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_i64))
            .collect();
        println!(
            "[LIVE-EGO] Baseline spaces count={} ids={:?}",
            baseline_count, baseline_ids
        );

        // Scenario 1: Normal completion of DELIVER_ZHAOPIN_JS with invalid/empty URL (zero network to zhaopin.com)
        let (out1, to1, ab1) = run_ego_script_in_slot(
            &slots,
            "zhaopin:test-normal",
            "live test normal zhaopin-deliver",
            "INTERACTIVE",
            bin,
            DELIVER_ZHAOPIN_JS,
            json!({ "profileId": "Profile 1", "targetUrl": "" }),
            20,
            |_| {},
        )
        .await
        .expect("scenario 1 normal run failed");
        assert!(!to1 && !ab1);
        let r1 = parse_marked_json(&out1).expect("parse scenario 1 result");
        assert_eq!(r1["status"], "CHECK_TARGET");
        assert!(r1["taskSpaceId"].is_null());
        let after1 = settle_space_count(&slots, bin, baseline_count).await;
        println!(
            "[PASS S1-NORMAL] zhaopin-deliver before={} after={} status={}",
            baseline_count,
            after1.len(),
            r1["status"]
        );
        assert_eq!(after1.len(), baseline_count, "S1 leaked space");

        // Scenario 2: Script throws uncaught exception AFTER creating zhaopin-deliver-* (no finally in script!)
        let crash_script = r#"
const task = await taskSpace("zhaopin-deliver-" + Date.now(), { profileId: "Profile 1" });
throw new Error("SIMULATED_UNCAUGHT_EXCEPTION");
"#;
        let res2 = run_ego_script_in_slot(
            &slots,
            "zhaopin:test-exception",
            "live test exception",
            "INTERACTIVE",
            bin,
            crash_script,
            json!({}),
            20,
            |_| {},
        )
        .await;
        assert!(res2.is_err(), "S2 must return Err on uncaught exception");
        let after2 = settle_space_count(&slots, bin, baseline_count).await;
        println!(
            "[PASS S2-EXCEPTION] zhaopin-deliver before={} after={}",
            baseline_count,
            after2.len()
        );
        assert_eq!(after2.len(), baseline_count, "S2 leaked space after exception");

        // Scenario 3: Timeout hard-kill (timeout_secs = 4 while script creates zhaopin-deliver-* and sleeps 40s)
        let timeout_script = r#"
const task = await taskSpace("zhaopin-deliver-" + Date.now(), { profileId: "Profile 1" });
await new Promise((r) => setTimeout(r, 40000));
"#;
        let (_out3, to3, ab3) = run_ego_script_in_slot(
            &slots,
            "zhaopin:test-timeout",
            "live test timeout",
            "INTERACTIVE",
            bin,
            timeout_script,
            json!({}),
            4,
            |_| {},
        )
        .await
        .expect("S3 should resolve with timed_out=true");
        assert!(to3 && !ab3, "S3 must report timed_out=true");
        let after3 = settle_space_count(&slots, bin, baseline_count).await;
        println!(
            "[PASS S3-TIMEOUT] zhaopin-deliver before={} after={} timed_out={}",
            baseline_count,
            after3.len(),
            to3
        );
        assert_eq!(after3.len(), baseline_count, "S3 leaked space after timeout");

        // Scenario 4: Cancellation via abort_all() mid-flight
        let s4_sig = dir.join("s4-ready.txt");
        let cancel_script = format!(
            r#"
const fs = await import("node:fs");
const task = await taskSpace("zhaopin-deliver-" + Date.now(), {{ profileId: "Profile 1" }});
fs.writeFileSync({}, String(task.spaceId), "utf8");
await new Promise((r) => setTimeout(r, 40000));
"#,
            serde_json::to_string(&s4_sig.to_string_lossy().to_string()).unwrap()
        );
        let slots_c = slots.clone();
        let handle = tokio::spawn(async move {
            run_ego_script_in_slot(
                &slots_c,
                "zhaopin:test-cancel",
                "live test cancel",
                "INTERACTIVE",
                "",
                &cancel_script,
                json!({}),
                30,
                |_| {},
            )
            .await
        });
        let s4_deadline = std::time::Instant::now() + Duration::from_secs(12);
        while !s4_sig.exists() {
            assert!(
                std::time::Instant::now() < s4_deadline,
                "S4 space did not open in time"
            );
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        let (aborted_cnt, _) = slots.abort_all();
        assert!(aborted_cnt >= 1, "S4 abort_all must abort running child");
        let (_out4, _to4, ab4) = handle.await.unwrap().expect("S4 should resolve");
        assert!(ab4, "S4 must report aborted=true");
        let after4 = settle_space_count(&slots, bin, baseline_count).await;
        println!(
            "[PASS S4-CANCEL] zhaopin-deliver before={} after={} aborted={}",
            baseline_count,
            after4.len(),
            ab4
        );
        assert_eq!(after4.len(), baseline_count, "S4 leaked space after cancel");

        // Scenario 5a: Concurrent active-space protection (Task B finishes & runs reaper while Task A holds an old-timestamp zhaopin-deliver space!)
        let old_ts = chrono::Utc::now().timestamp_millis() - 20 * 60 * 1000;
        let s5a_sig = dir.join("s5a-ready.txt");
        let long_script = format!(
            r#"
const fs = await import("node:fs");
const task = await taskSpace("zhaopin-deliver-{old_ts}", {{ profileId: "Profile 1" }});
fs.writeFileSync({}, String(task.spaceId), "utf8");
await new Promise((r) => setTimeout(r, 5000));
const tabs = await task.tabs();
await task.finish({{ keep: [] }});
console.log("RESULT_JSON:" + JSON.stringify({{ ok: true, survived: true, tabCount: tabs.length }}));
"#,
            serde_json::to_string(&s5a_sig.to_string_lossy().to_string()).unwrap()
        );
        let slots_a = slots.clone();
        let handle_a = tokio::spawn(async move {
            run_ego_script_in_slot(
                &slots_a,
                "zhaopin:concurrent-A",
                "concurrent active task A",
                "INTERACTIVE",
                "",
                &long_script,
                json!({}),
                25,
                |_| {},
            )
            .await
        });
        let s5a_deadline = std::time::Instant::now() + Duration::from_secs(12);
        while !s5a_sig.exists() {
            assert!(
                std::time::Instant::now() < s5a_deadline,
                "S5a task A did not open"
            );
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        // While A is actively running its old-timestamp zhaopin-deliver space, run B (triggers reaper)
        let short_script = r#"
const task = await taskSpace("boss-read-chat-" + Date.now(), { profileId: "Profile 1" });
await task.finish({ keep: [] });
console.log("RESULT_JSON:" + JSON.stringify({ ok: true }));
"#;
        let _ = run_ego_script_in_slot(
            &slots,
            "boss:concurrent-B",
            "concurrent short task B",
            "INTERACTIVE",
            bin,
            short_script,
            json!({}),
            20,
            |_| {},
        )
        .await
        .expect("S5a task B failed");
        let (out_a, to_a, ab_a) = handle_a.await.unwrap().expect("S5a task A must not be killed by B's reaper");
        assert!(!to_a && !ab_a);
        let ra = parse_marked_json(&out_a).expect("parse S5a result");
        assert_eq!(ra["survived"], true, "Task A active space must survive concurrent Task B reaper");

        // Scenario 5b: Concurrent/sequential space reuse (__orAcquireReusableSpace reuses idle zhaopin-deliver without creating duplicate)
        let seed_script = r#"
const task = await taskSpace("zhaopin-deliver-" + (Date.now() - 5000), { profileId: "Profile 1" });
console.log("RESULT_JSON:" + JSON.stringify({ seedId: task.spaceId }));
process.exit(0);
"#;
        // Bypass internal tracker by passing __orInternalReaper:true so the seed remains idle for reuse test
        let (seed_raw, _, _) = run_ego_script_in_slot(
            &slots,
            "__seed_reuse",
            "seed idle space",
            "INTERACTIVE",
            bin,
            seed_script,
            json!({ "__orInternalReaper": true }),
            15,
            |_| {},
        )
        .await
        .expect("seed reuse space failed");
        let seed_id = parse_marked_json(&seed_raw).unwrap()["seedId"]
            .as_i64()
            .expect("seedId");

        let reuse_script = r#"
const task = await __orAcquireReusableSpace("zhaopin-deliver-", "Profile 1");
const reusedId = task.spaceId;
await task.finish({ keep: [] });
console.log("RESULT_JSON:" + JSON.stringify({ reusedId }));
"#;
        let (reuse_raw, _, _) = run_ego_script_in_slot(
            &slots,
            "zhaopin:test-reuse",
            "live test reuse",
            "INTERACTIVE",
            bin,
            reuse_script,
            json!({}),
            20,
            |_| {},
        )
        .await
        .expect("S5b reuse run failed");
        let reused_id = parse_marked_json(&reuse_raw).unwrap()["reusedId"]
            .as_i64()
            .expect("reusedId");
        assert_eq!(
            reused_id, seed_id,
            "S5b must reuse existing idle zhaopin-deliver space instead of creating a new one"
        );
        let after5 = settle_space_count(&slots, bin, baseline_count).await;
        println!(
            "[PASS S5-CONCURRENT-REUSE] activeSurvived=true seedId={} reusedId={} before={} after={}",
            seed_id,
            reused_id,
            baseline_count,
            after5.len()
        );
        assert_eq!(after5.len(), baseline_count, "S5 leaked space");

        // Scenario 6: Protection boundary — seed 3 spaces directly via ego-browser (outside run_ego_script_in_slot),
        // then invoke reap_idle_offerrouter_spaces and verify ONLY idle orphan zhaopin-deliver is reaped while
        // other-agent-task, verification page, and all baseline user spaces remain untouched.
        let old_ts2 = chrono::Utc::now().timestamp_millis() - 20 * 60 * 1000;
        let setup_s6 = format!(
            r#"
const orphan = await taskSpace("zhaopin-deliver-{old_ts2}", {{ profileId: "Profile 1" }});
const other = await taskSpace("other-agent-task-{old_ts2}", {{ profileId: "Profile 1" }});
const verify = await taskSpace("zhaopin-deliver-{}", {{ profileId: "Profile 1" }});
const vp = (await verify.pages())[0];
await vp.goto("data:text/html;charset=utf-8," + encodeURIComponent("<html><head><title>智联安全验证</title></head><body>verify</body></html>"));
await new Promise((r) => setTimeout(r, 400));
await verify.handOff();
console.log("RESULT_JSON:" + JSON.stringify({{ orphanId: orphan.spaceId, otherId: other.spaceId, verifyId: verify.spaceId }}));
process.exit(0);
"#,
            old_ts2 + 1
        );
        let s6_file = dir.join("seed_s6.mjs");
        std::fs::write(&s6_file, &setup_s6).unwrap();
        let s6_url = format!("file:///{}", s6_file.to_string_lossy().replace('\\', "/"));
        let seed_out = std::process::Command::new(&resolved.bin)
            .args(["nodejs", "-e", &format!("await import('{s6_url}')")])
            .output()
            .expect("seed s6 direct spawn failed");
        let s6_combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&seed_out.stdout),
            String::from_utf8_lossy(&seed_out.stderr)
        );
        let s6 = parse_marked_json(&s6_combined).expect("parse S6 seed result");
        let orphan_id = s6["orphanId"].as_i64().unwrap();
        let other_id = s6["otherId"].as_i64().unwrap();
        let verify_id = s6["verifyId"].as_i64().unwrap();

        let reap_res = reap_idle_offerrouter_spaces(&slots, bin, true, false).await;
        println!("[S6-REAP] result={}", reap_res);
        assert_eq!(reap_res["ok"], true);
        assert_eq!(
            reap_res["beforeCount"].as_u64(),
            Some((baseline_count + 3) as u64),
            "S6 beforeCount must be baseline + 3"
        );
        assert_eq!(
            reap_res["closedCount"].as_u64(),
            Some(1),
            "S6 must close exactly the 1 idle orphan zhaopin-deliver space"
        );
        let mid6 = settle_space_count(&slots, bin, baseline_count + 2).await;
        let mid6_ids: HashSet<i64> = mid6
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_i64))
            .collect();
        assert!(!mid6_ids.contains(&orphan_id), "S6 orphan zhaopin-deliver must be reaped");
        assert!(mid6_ids.contains(&other_id), "S6 other-agent-task must be protected");
        assert!(mid6_ids.contains(&verify_id), "S6 verification page must be protected");
        for bid in &baseline_ids {
            assert!(mid6_ids.contains(bid), "S6 baseline user space {bid} must remain untouched");
        }

        // Clean up our own simulated other_id & verify_id so final count == baseline_count
        let cleanup_s6 = format!(
            r#"
for (const [id, del] of [[{other_id}, false], [{verify_id}, true]]) {{
  try {{
    const t = del ? await takeOverTaskSpace(id) : await useTaskSpace(id);
    await t.finish({{ keep: [] }});
  }} catch (_) {{}}
}}
process.exit(0);
"#
        );
        let c6_file = dir.join("cleanup_s6.mjs");
        std::fs::write(&c6_file, &cleanup_s6).unwrap();
        let c6_url = format!("file:///{}", c6_file.to_string_lossy().replace('\\', "/"));
        let _ = std::process::Command::new(&resolved.bin)
            .args(["nodejs", "-e", &format!("await import('{c6_url}')")])
            .output();

        let final_spaces = settle_space_count(&slots, bin, baseline_count).await;
        let final_ids: HashSet<i64> = final_spaces
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_i64))
            .collect();
        println!(
            "[PASS S6-PROTECTION] baseline={} final={} allBaselineIntact={}",
            baseline_count,
            final_spaces.len(),
            baseline_ids.is_subset(&final_ids)
        );
        assert_eq!(final_spaces.len(), baseline_count);
        assert_eq!(final_ids, baseline_ids);
    });

    let _ = std::fs::remove_dir_all(&dir);
}
