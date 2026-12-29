use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::unread_followup::{
    beijing_yesterday_date, evaluate_yesterday_unread, ClaimFollowupRequest,
};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-r004-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open_state(dir: &Path) -> Arc<AppState> {
    let db = Database::open_in_dir(dir).expect("open isolated router db");
    Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink)))
}

fn seed_boss_chat_job(
    db: &Database,
    ext: &str,
    platform: &str,
    company: &str,
    recruiter: &str,
    status: &str,
    boss_stage: &str,
    unread_count: i64,
    messages: Value,
) -> i64 {
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": platform,
            "job_title": "测试开发工程师",
            "company_name": company,
            "city": "广州",
            "salary_range": "20-30K",
            "recruiter_name": recruiter,
            "recruiter_title": "招聘经理",
            "job_url": format!("https://example.invalid/jobs/{ext}"),
            "source_profile_id": "Profile 1",
            "assigned_profile_id": "Profile 1",
            "filter_status": "PASS",
            "risk_score": 10,
            "zone": "GREEN",
            "match_score": 88,
            "apply_advice": "DIRECT_APPLY",
            "status": status,
            "boss_stage": boss_stage,
            "boss_unread_count": unread_count,
            "jd_text": "负责接口自动化测试与持续集成质量保障。"
        }))
        .expect("seed fictional job");
    let _ = db.update_job_chat_snapshot(id, &messages, unread_count, boss_stage, None);
    id
}

fn seed_resume(db: &Database) {
    let _ = db.upsert_resume(
        "A",
        &json!({
            "name": "测试候选人",
            "years_label": "3年",
            "skills": ["Python", "接口自动化", "Playwright"],
            "summary": "专注接口自动化测试与持续集成质量保障。",
            "experiences": [
                { "summary": "搭建 Python 接口自动化回归框架，覆盖核心支付链路。" }
            ]
        }),
    );
}

#[test]
fn r004_api_state_and_suggest_mock_ai_single_call_and_guardrails() {
    let tmp = TempDir::new("suggest");
    let state = open_state(tmp.path());
    seed_resume(&state.db);

    // Fixed Beijing now = 2026-12-29 09:24:00+08:00, yesterday = 2026-12-28 21:36:00+08:00
    let now_ms = chrono::DateTime::parse_from_rfc3339("2026-12-29T09:24:00+08:00")
        .unwrap()
        .timestamp_millis();
    let yday_ms = chrono::DateTime::parse_from_rfc3339("2026-12-28T21:36:00+08:00")
        .unwrap()
        .timestamp_millis();
    assert_eq!(beijing_yesterday_date(now_ms), "2026-12-28");

    // 1. Eligible yesterday explicit unread
    let eligible_id = seed_boss_chat_job(
        &state.db,
        "yu-elig-1",
        "boss",
        "星屿科技",
        "林女士",
        "DELIVERED",
        "NEW_GREET",
        0,
        json!([
            {
                "id": "m-1",
                "peer": "peer-lin-01",
                "sender": "ME",
                "text": "您好，想了解贵司的测试开发工程师岗位，期待交流！",
                "kind": "text",
                "receipt": "未读",
                "time": "2026-12-28 21:36",
                "msg_ts_ms": yday_ms,
                "msg_date": "2026-12-28",
                "time_precision": "exact",
                "fetched_at": "2026-12-29T09:13:00+08:00"
            }
        ]),
    );

    // 2. Delivered only (MUST NOT be eligible)
    let delivered_id = seed_boss_chat_job(
        &state.db,
        "yu-deliv-2",
        "boss",
        "松林数科",
        "周先生",
        "DELIVERED",
        "NEW_GREET",
        0,
        json!([
            {
                "id": "m-2",
                "peer": "peer-zhou-02",
                "sender": "ME",
                "text": "您好，想了解贵司的测试开发工程师岗位。",
                "kind": "text",
                "receipt": "送达",
                "time": "2026-12-28 21:36",
                "msg_ts_ms": yday_ms,
                "msg_date": "2026-12-28",
                "time_precision": "exact"
            }
        ]),
    );

    let locks = state.db.load_unread_followup_locks("Profile 1", "boss");
    let elig_job = state.db.get_job_by_id(eligible_id).unwrap();
    let deliv_job = state.db.get_job_by_id(delivered_id).unwrap();
    let e1 = evaluate_yesterday_unread(&elig_job, &locks, now_ms);
    let e2 = evaluate_yesterday_unread(&deliv_job, &locks, now_ms);
    assert_eq!(e1["eligible"], true, "{e1}");
    assert_eq!(e2["eligible"], false, "{e2}");
    assert_eq!(e2["reason"], "DELIVERED_ONLY", "{e2}");

    let rt = tokio::runtime::Runtime::new().unwrap();

    // AC-05: Unconfigured AI returns used_llm=false and empty templates (never fakes AI with fallback template)
    let uncfg = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{eligible_id}/chat/suggest"),
        &json!({ "scenario": "yesterday_unread" }).to_string(),
    ));
    assert_eq!(uncfg.status, 200);
    assert_eq!(uncfg.body["advice"]["used_llm"], false, "{}", uncfg.body);
    assert_eq!(uncfg.body["advice"]["requires_llm"], true, "{}", uncfg.body);
    assert_eq!(
        uncfg.body["advice"]["templates"].as_array().unwrap().len(),
        0,
        "unconfigured AI must not return fake fallback templates"
    );

    // AC-04: Mock AI server called EXACTLY ONCE for yesterday_unread
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let call_count = Arc::new(AtomicUsize::new(0));
    let calls_bg = call_count.clone();
    let server = std::thread::spawn(move || {
        // Handle 2 requests: 1) valid yesterday_unread draft; 2) HTTP 502 error
        for idx in 0..2 {
            let mut stream = listener.accept().unwrap().0;
            calls_bg.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(&stream);
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    len = n.trim().parse().unwrap_or(0);
                }
            }
            let mut body_bytes = vec![0u8; len];
            reader.read_exact(&mut body_bytes).unwrap();
            let req_json: Value = serde_json::from_slice(&body_bytes).unwrap();
            let prompt = req_json["messages"][1]["content"].as_str().unwrap_or("");
            assert!(prompt.contains("测试开发工程师"), "prompt missing job title");
            if idx == 0 {
                let content = json!({
                    "intent_label": "补充接口自动化方向问题",
                    "strategy_tip": "补充具体岗位问题，礼貌推进",
                    "text": "您好，想再请教一下，贵司测试开发工程师岗位目前更侧重接口自动化还是持续集成质量检查？方便时回复即可，谢谢！"
                });
                let resp = json!({
                    "model": "mock-deepseek-flash",
                    "choices": [{ "message": { "content": content.to_string() } }]
                })
                .to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp.len(),
                    resp
                )
                .unwrap();
            } else {
                let err_body = "upstream 502";
                write!(
                    stream,
                    "HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    err_body.len(),
                    err_body
                )
                .unwrap();
            }
        }
    });

    let _ = state.db.set_settings_map(
        json!({
            "llm_base_url": base_url,
            "llm_api_key": "mock-test-key",
            "llm_model": "mock-deepseek-flash"
        })
        .as_object()
        .unwrap(),
    );

    let ok_resp = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{eligible_id}/chat/suggest"),
        &json!({ "scenario": "yesterday_unread" }).to_string(),
    ));
    assert_eq!(ok_resp.status, 200);
    assert_eq!(ok_resp.body["advice"]["used_llm"], true, "{}", ok_resp.body);
    assert_eq!(call_count.load(Ordering::SeqCst), 1, "AI must be called exactly once");
    assert_eq!(
        ok_resp.body["advice"]["templates"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        state.db.count_today_deliveries("Profile 1"),
        0,
        "generating draft must never send or increment deliveries"
    );

    // AC-05: 502 fails cleanly with empty templates (never fakes AI with fallback template)
    let err_resp = rt.block_on(dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{eligible_id}/chat/suggest"),
        &json!({ "scenario": "yesterday_unread" }).to_string(),
    ));
    assert_eq!(err_resp.status, 200);
    assert_eq!(err_resp.body["advice"]["used_llm"], false, "{}", err_resp.body);
    assert_eq!(
        err_resp.body["advice"]["templates"].as_array().unwrap().len(),
        0,
        "HTTP error must return empty templates"
    );
    assert_eq!(call_count.load(Ordering::SeqCst), 2);
    server.join().unwrap();
}

#[test]
fn r004_send_gates_confirmation_dedupe_restart_and_count_isolation() {
    let tmp = TempDir::new("send-gates");
    let now_ms = chrono::DateTime::parse_from_rfc3339("2026-12-29T09:24:00+08:00")
        .unwrap()
        .timestamp_millis();
    let yday_ms = chrono::DateTime::parse_from_rfc3339("2026-12-28T21:36:00+08:00")
        .unwrap()
        .timestamp_millis();
    let rt = tokio::runtime::Runtime::new().unwrap();

    let job_a;
    let job_b_same_hr;
    let job_delivered_only;
    {
        let state = open_state(tmp.path());
        job_a = seed_boss_chat_job(
            &state.db,
            "yu-send-a",
            "boss",
            "青禾互联",
            "陈女士",
            "DELIVERED",
            "NEW_GREET",
            0,
            json!([
                {
                    "id": "ma-1",
                    "peer": "peer-chen-99",
                    "sender": "ME",
                    "text": "您好，想了解贵司测试开发岗位。",
                    "kind": "text",
                    "receipt": "未读",
                    "msg_ts_ms": yday_ms,
                    "msg_date": "2026-12-28",
                    "time_precision": "exact"
                }
            ]),
        );
        job_b_same_hr = seed_boss_chat_job(
            &state.db,
            "yu-send-b",
            "boss",
            "青禾互联",
            "陈女士",
            "DELIVERED",
            "NEW_GREET",
            0,
            json!([
                {
                    "id": "mb-1",
                    "peer": "peer-chen-99",
                    "sender": "ME",
                    "text": "您好，想了解贵司自动化测试岗位。",
                    "kind": "text",
                    "receipt": "未读",
                    "msg_ts_ms": yday_ms,
                    "msg_date": "2026-12-28",
                    "time_precision": "exact"
                }
            ]),
        );
        job_delivered_only = seed_boss_chat_job(
            &state.db,
            "yu-send-deliv",
            "boss",
            "云桥智能",
            "赵先生",
            "DELIVERED",
            "NEW_GREET",
            0,
            json!([
                {
                    "id": "mc-1",
                    "peer": "peer-zhao-88",
                    "sender": "ME",
                    "text": "您好，想了解贵司高级测试岗位。",
                    "kind": "text",
                    "receipt": "送达",
                    "msg_ts_ms": yday_ms,
                    "msg_date": "2026-12-28",
                    "time_precision": "exact"
                }
            ]),
        );

        // 1. Unconfirmed send rejected with 400
        let unconfirmed = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_a}/unread-followup/send"),
            &json!({ "confirmed": false, "replyText": "您好，请问岗位侧重接口自动化吗？", "nowUtcMs": now_ms }).to_string(),
        ));
        assert_eq!(unconfirmed.status, 400);
        assert_eq!(unconfirmed.body["code"], "CONFIRMATION_REQUIRED");

        // 2. Delivered-only rejected with 409 before touching browser
        let deliv_reject = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_delivered_only}/unread-followup/send"),
            &json!({ "confirmed": true, "replyText": "您好，请问岗位侧重接口自动化吗？", "nowUtcMs": now_ms }).to_string(),
        ));
        assert_eq!(deliv_reject.status, 409);
        assert_eq!(deliv_reject.body["reason"], "DELIVERED_ONLY");

        // 3. Claim and mark UNKNOWN on job_a (simulating timeout / unknown receipt)
        let mut req = ClaimFollowupRequest::new("Profile 1", "boss", "peer-chen-99", "peer-chen-99");
        req.job_id = Some(job_a);
        req.receipt_before = "未读".into();
        req.draft_text = "您好，请问岗位侧重接口自动化吗？".into();
        let lid = state.db.claim_unread_followup(&req).expect("claim first");
        state
            .db
            .mark_unread_followup_unknown(lid, "simulated_unknown_receipt")
            .expect("mark unknown");

        // 4. Same recruiter on another job is immediately blocked (409 LOCKED_UNKNOWN)
        let cross_job = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job_b_same_hr}/unread-followup/send"),
            &json!({ "confirmed": true, "replyText": "您好，请问岗位侧重接口自动化吗？", "nowUtcMs": now_ms }).to_string(),
        ));
        assert_eq!(cross_job.status, 409, "{}", cross_job.body);
        assert_eq!(cross_job.body["code"], "LOCKED_UNKNOWN", "{}", cross_job.body);

        // 5. Today delivery counts remain 0 even if UNREAD_FOLLOWUP log exists
        let _ = state.db.insert_delivery_log(&json!({
            "job_id": job_a,
            "company_name": "青禾互联",
            "job_title": "测试开发工程师",
            "track_key": "A",
            "profile_id": "Profile 1",
            "platform": "boss",
            "action": "UNREAD_FOLLOWUP",
            "greeting_text": "跟进测试",
            "text_sent": true,
            "image_sent": false,
            "status": "DELIVERED"
        }));
        assert_eq!(state.db.count_today_deliveries("Profile 1"), 0);
        assert_eq!(
            state
                .db
                .count_today_deliveries_by_platform("Profile 1")
                .get("boss")
                .copied()
                .unwrap_or(0),
            0
        );
    }

    // 6. Restart persistence: reopen SQLite on disk and verify job_a & job_b remain locked
    {
        let reopened = open_state(tmp.path());
        let after_restart = rt.block_on(dispatch(
            reopened.clone(),
            "POST",
            &format!("/api/jobs/{job_a}/unread-followup/send"),
            &json!({ "confirmed": true, "replyText": "重启后重试", "nowUtcMs": now_ms }).to_string(),
        ));
        assert_eq!(after_restart.status, 409, "{}", after_restart.body);
        assert_eq!(after_restart.body["code"], "LOCKED_UNKNOWN", "{}", after_restart.body);
    }
}
