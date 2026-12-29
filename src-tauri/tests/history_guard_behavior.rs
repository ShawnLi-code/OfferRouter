use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::auto_candidate::qualify_candidate_for_test;
use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::history_guard::{
    classify_log, HistoryConflictKind, HistoryLogClass,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

// Isolated behavior tests for the unified history guard. Every test uses a
// temporary SQLite database with fictional data; no production DB, network,
// browser, credential, or installed binary is touched.

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-history-guard-{tag}-{}-{}",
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
    db.set_settings_map(
        json!({
            "job_profile_preset": "qa_ai",
            "expected_cities": ["广州", "深圳"],
            "target_salary_min_k": 9,
            "target_salary_max_k": 12
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink)))
}

fn seed_job(db: &Database, ext: &str, company: &str, overrides: Value) -> i64 {
    let mut base = json!({
        "external_id": ext,
        "platform": "boss",
        "job_title": format!("测试开发工程师-{ext}"),
        "company_name": company,
        "city": "深圳",
        "salary_range": "10-12K",
        "experience_req": "1-3年",
        "jd_text": "负责软件产品的功能测试、接口自动化测试与测试用例设计，使用 Python 和 Playwright。",
        "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
        "source_profile_id": "Profile 1",
        "match_score": 88,
        "filter_status": "PASS",
        "apply_advice": "REVISE_FIRST",
        "risk_score": 10,
        "zone": "GREEN",
        "status": "NEW"
    });
    if let Some(obj) = overrides.as_object() {
        for (k, v) in obj {
            base[k.as_str()] = v.clone();
        }
    }
    let (id, _) = db.upsert_job(&base).expect("seed fictional job");
    id
}

fn seed_log(
    db: &Database,
    job_id: i64,
    company: &str,
    status: &str,
    action: &str,
    detail: &str,
    text_sent: bool,
    image_sent: bool,
    proof: Value,
    hr_key: &str,
) -> i64 {
    db.insert_delivery_log(&json!({
        "job_id": job_id,
        "company_name": company,
        "job_title": "测试开发工程师",
        "track_key": "A",
        "profile_id": "Profile 1",
        "platform": "boss",
        "action": action,
        "greeting_text": "",
        "text_sent": text_sent,
        "image_sent": image_sent,
        "image_status": if image_sent { "SENT" } else { "NONE" },
        "status": status,
        "detail": detail,
        "hr_key": hr_key,
        "proof": proof
    }))
    .expect("seed fictional delivery log")
}

#[test]
fn collected_only_job_without_logs_is_allowed() {
    let tmp = TempDir::new("collected");
    let state = open_state(tmp.path());
    let company = "虚构收藏科技公司";
    let job = seed_job(&state.db, "collected-1", company, json!({"is_favorite": true}));
    assert!(state.db.check_history_conflict(job, company, "").is_none());
    let out = qualify_candidate_for_test(&state, job).expect("collected-only job must be allowed");
    assert_eq!(out["jobId"], json!(job.to_string()));
}

#[test]
fn draft_logs_never_block_same_job_or_same_company() {
    let tmp = TempDir::new("draft");
    let state = open_state(tmp.path());
    let company = "虚构草稿科技公司";
    let job_a = seed_job(&state.db, "draft-a", company, json!({}));
    seed_log(&state.db, job_a, company, "DRAFT", "AUTO_SEND", "", false, false, json!({}), "");
    assert!(state.db.check_history_conflict(job_a, company, "").is_none());
    qualify_candidate_for_test(&state, job_a).expect("same-job DRAFT must not block");

    let job_b = seed_job(&state.db, "draft-b", company, json!({}));
    seed_log(&state.db, job_b, company, "DRAFT", "BOSS_HISTORY_SYNC", "", false, false, json!({}), "");
    assert!(state.db.check_history_conflict(job_b, company, "").is_none());
    let job_c = seed_job(&state.db, "draft-c", company, json!({"status": "DRAFT"}));
    seed_log(&state.db, job_c, company, "DRAFT", "AUTO_SEND", "", false, false, json!({}), "");
    qualify_candidate_for_test(&state, job_c).expect("DRAFT status job must be allowed");
    qualify_candidate_for_test(&state, job_b).expect("same-company DRAFT must not block");
}

#[test]
fn retryable_non_sent_history_allows_recheck_without_company_block() {
    let tmp = TempDir::new("retryable");
    let state = open_state(tmp.path());
    let company = "虚构可重检科技公司";

    // Zero-send FAILED same job + same company.
    let failed_job = seed_job(&state.db, "retry-failed", company, json!({}));
    seed_log(&state.db, failed_job, company, "FAILED", "AUTO_SEND", "网络错误", false, false, json!({}), "");
    assert!(state.db.check_history_conflict(failed_job, company, "").is_none());
    qualify_candidate_for_test(&state, failed_job).expect("zero-send FAILED must not block");
    let failed_other = seed_job(&state.db, "retry-failed-other", company, json!({}));
    qualify_candidate_for_test(&state, failed_other)
        .expect("same-company zero-send FAILED must not block another job");

    // Explicit prefill PREPARED.
    let prefill_job = seed_job(
        &state.db,
        "retry-prefill",
        company,
        json!({"status": "PREPARED"}),
    );
    seed_log(
        &state.db,
        prefill_job,
        company,
        "PREPARED",
        "PREFILL_HANDOFF",
        "已在对应账号窗口预填好招呼语，请确认后发送",
        false,
        false,
        json!({}),
        "",
    );
    assert!(state.db.can_recheck_prepared_job(prefill_job));
    assert!(state.db.check_history_conflict(prefill_job, company, "").is_none());
    qualify_candidate_for_test(&state, prefill_job)
        .expect("explicit prefill PREPARED must be recheckable");

    // Precheck blocked PREPARED.
    let precheck_job = seed_job(
        &state.db,
        "retry-precheck",
        company,
        json!({"status": "PREPARED"}),
    );
    seed_log(
        &state.db,
        precheck_job,
        company,
        "PREPARED",
        "AUTO_SEND",
        "岗位与目标不符，预检拦截",
        false,
        false,
        json!({}),
        "",
    );
    assert!(state.db.can_recheck_prepared_job(precheck_job));
    qualify_candidate_for_test(&state, precheck_job)
        .expect("precheck-blocked PREPARED must be recheckable");

    // PREPARED_HANDOFF / AUTH_EXPIRED / LIMIT zero-send statuses.
    for (idx, status) in ["PREPARED_HANDOFF", "AUTH_EXPIRED", "LIMIT"].iter().enumerate() {
        let job = seed_job(
            &state.db,
            &format!("retry-{idx}"),
            company,
            json!({"status": "PREPARED"}),
        );
        seed_log(&state.db, job, company, status, "AUTO_SEND", "未发送", false, false, json!({}), "");
        assert!(state.db.can_recheck_prepared_job(job), "{status}");
        assert!(state.db.check_history_conflict(job, company, "").is_none(), "{status}");
        qualify_candidate_for_test(&state, job).unwrap_or_else(|e| panic!("{status}: {e}"));
    }
    let normal = seed_job(&state.db, "retry-normal", company, json!({}));
    qualify_candidate_for_test(&state, normal)
        .expect("retryable logs on other jobs must not block same company");
}

#[test]
fn closed_job_log_does_not_block_same_company_but_reports_closed_for_itself() {
    let tmp = TempDir::new("closed");
    let state = open_state(tmp.path());
    let company = "数说故事人工智能有限公司";

    // Reproduces the production shape: another job at the same company was
    // recorded as PREPARED/FAILED because the Boss job went offline.
    let closed_job = seed_job(
        &state.db,
        "closed-4215",
        company,
        json!({"status": "PREPARED"}),
    );
    seed_log(
        &state.db,
        closed_job,
        company,
        "PREPARED",
        "AUTO_SEND",
        "Boss 上该职位已下线或停止招聘，无法发起沟通",
        false,
        false,
        json!({}),
        "",
    );
    assert!(state.db.has_job_closed_log(closed_job));
    assert_eq!(
        classify_log(
            "PREPARED",
            "AUTO_SEND",
            "Boss 上该职位已下线或停止招聘，无法发起沟通",
            "{}",
            false,
            false
        ),
        HistoryLogClass::ClosedJob
    );
    let err = qualify_candidate_for_test(&state, closed_job)
        .expect_err("closed job itself should report closed");
    assert!(err.contains("已下线") || err.contains("停止招聘"), "{err}");
    assert!(!err.contains("已有真实投递"), "{err}");

    let normal_job = seed_job(&state.db, "closed-normal", company, json!({}));
    assert!(state.db.check_history_conflict(normal_job, company, "").is_none());
    qualify_candidate_for_test(&state, normal_job)
        .expect("another normal job at the same company must not be blocked");

    // FAILED zero-send closed log on a NEW job also reports closed, not applied.
    let closed_new = seed_job(&state.db, "closed-new", company, json!({}));
    seed_log(
        &state.db,
        closed_new,
        company,
        "FAILED",
        "AUTO_SEND",
        "职位已关闭 JOB_UNAVAILABLE",
        false,
        false,
        json!({}),
        "",
    );
    assert!(state.db.has_job_closed_log(closed_new));
    let err = qualify_candidate_for_test(&state, closed_new)
        .expect_err("NEW job with closed history should report closed");
    assert!(err.contains("已下线") || err.contains("停止招聘"), "{err}");

    // OFFLINE log is ClosedJob as well.
    let offline_job = seed_job(&state.db, "closed-offline", company, json!({}));
    seed_log(&state.db, offline_job, company, "OFFLINE", "AUTO_APPLY", "", false, false, json!({}), "");
    assert!(state.db.has_job_closed_log(offline_job));
    assert!(qualify_candidate_for_test(&state, offline_job)
        .expect_err("OFFLINE history should report closed")
        .contains("已下线"));
}

#[test]
fn real_applied_or_contacted_blocks_same_job_and_same_company() {
    let tmp = TempDir::new("real");
    let state = open_state(tmp.path());
    let company = "虚构实投科技公司";
    for (idx, status) in ["DELIVERED", "SENT", "ALREADY_CONTACTED"].iter().enumerate() {
        let job = seed_job(&state.db, &format!("real-{idx}"), company, json!({}));
        seed_log(&state.db, job, company, status, "AUTO_SEND", "已发送", false, false, json!({}), "");
        let conflict = state
            .db
            .check_history_conflict(job, company, "")
            .expect("real status must conflict");
        assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted, "{status}");
        assert_eq!(conflict.scope, "job", "{status}");
        let err = qualify_candidate_for_test(&state, job).expect_err("real status must block");
        assert!(err.contains("已有真实投递/沟通记录"), "{status}: {err}");

        let other = seed_job(&state.db, &format!("real-other-{idx}"), company, json!({}));
        let conflict = state
            .db
            .check_history_conflict(other, company, "")
            .expect("same company real status must conflict");
        assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
        assert_eq!(conflict.scope, "company");
        let err = qualify_candidate_for_test(&state, other)
            .expect_err("same company real status must block");
        assert!(err.contains("同公司已有真实历史投递/沟通记录"), "{err}");
    }

    // Special real actions, including the PREPARED + BOSS_ALREADY_CONTACTED shape.
    let action_job = seed_job(&state.db, "real-action", "虚构已沟通公司", json!({}));
    seed_log(
        &state.db,
        action_job,
        "虚构已沟通公司",
        "PREPARED",
        "BOSS_ALREADY_CONTACTED",
        "已发出",
        false,
        false,
        json!({}),
        "",
    );
    assert_eq!(
        classify_log("PREPARED", "BOSS_ALREADY_CONTACTED", "已发出", "{}", false, false),
        HistoryLogClass::RealAppliedOrContacted
    );
    let conflict = state
        .db
        .check_history_conflict(action_job, "虚构已沟通公司", "")
        .expect("BOSS_ALREADY_CONTACTED must conflict");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert!(qualify_candidate_for_test(&state, action_job).is_err());
}

#[test]
fn real_contacted_sync_and_job_records_block_same_company() {
    let tmp = TempDir::new("contacted");
    let state = open_state(tmp.path());

    // Boss history sync with real SENT/DELIVERED status is a real contact record.
    let company_sync = "虚构历史同步公司";
    let synced = seed_job(&state.db, "sync-1", company_sync, json!({}));
    seed_log(
        &state.db,
        synced,
        company_sync,
        "SENT",
        "BOSS_HISTORY_SYNC",
        "Boss历史同步：HR已回复",
        false,
        false,
        json!({}),
        "",
    );
    let target = seed_job(&state.db, "sync-target", company_sync, json!({}));
    let conflict = state
        .db
        .check_history_conflict(target, company_sync, "")
        .expect("BOSS_HISTORY_SYNC SENT must block same company");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.scope, "company");
    assert!(qualify_candidate_for_test(&state, target).is_err());

    // jobs table status REPLIED without delivery logs still blocks same company.
    let company_replied = "虚构已回复公司";
    let replied_job = seed_job(
        &state.db,
        "replied-1",
        company_replied,
        json!({"status": "REPLIED"}),
    );
    let target2 = seed_job(&state.db, "replied-target", company_replied, json!({}));
    let conflict = state
        .db
        .check_history_conflict(target2, company_replied, "")
        .expect("REPLIED job record must block same company");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.source, "job_record");
    assert_eq!(conflict.job_id, replied_job);
    assert!(qualify_candidate_for_test(&state, target2).is_err());

    // jobs table real ME/HR chat_messages_json blocks same company even when status is NEW.
    let company_chat = "虚构有聊天公司";
    let chat_job = seed_job(&state.db, "chat-1", company_chat, json!({}));
    let mut patch = serde_json::Map::new();
    patch.insert(
        "chat_messages".into(),
        json!([{"sender": "ME", "text": "您好"}, {"sender": "HR", "text": "方便聊聊"}]),
    );
    state.db.update_job_fields(chat_job, &patch).unwrap();
    let target3 = seed_job(&state.db, "chat-target", company_chat, json!({}));
    let conflict = state
        .db
        .check_history_conflict(target3, company_chat, "")
        .expect("real chat messages must block same company");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.source, "job_record");
    assert!(qualify_candidate_for_test(&state, target3).is_err());
}

#[test]
fn unknown_receipts_require_verification_and_never_pass_as_applied() {
    let tmp = TempDir::new("unknown");
    let state = open_state(tmp.path());
    let cases = [
        ("UNKNOWN", "AUTO_SEND", "", false, false, "{}"),
        ("PENDING", "FIRST_GREETING", "", false, false, "{\"outcome\":\"PENDING\"}"),
        ("VERIFICATION", "AUTO_SEND", "", false, false, "{}"),
        (
            "PREPARED",
            "AUTO_SEND",
            "投递暂停，未确证完成：CHECK_TARGET",
            false,
            false,
            "{}",
        ),
        ("FAILED", "AUTO_SEND", "部分发送后中断", true, false, "{}"),
    ];
    for (idx, (status, action, detail, text_sent, image_sent, proof)) in cases.iter().enumerate() {
        let company = format!("虚构未知回执{idx}有限公司");
        let job = seed_job(&state.db, &format!("unknown-{idx}"), &company, json!({}));
        seed_log(
            &state.db,
            job,
            &company,
            status,
            action,
            detail,
            *text_sent,
            *image_sent,
            serde_json::from_str(proof).unwrap(),
            "",
        );
        let conflict = state
            .db
            .check_history_conflict(job, &company, "")
            .unwrap_or_else(|| panic!("{status} must conflict"));
        assert_eq!(conflict.kind, HistoryConflictKind::UnknownNeedsVerify, "{status}");
        assert_eq!(conflict.scope, "job", "{status}");
        let err = qualify_candidate_for_test(&state, job)
            .unwrap_err_or_else(|| panic!("{status} must block"));
        assert!(err.contains("须先核实") || err.contains("须核实"), "{status}: {err}");
        assert!(!err.contains("已有真实投递"), "{status}: {err}");

        let other = seed_job(&state.db, &format!("unknown-other-{idx}"), &company, json!({}));
        let conflict = state
            .db
            .check_history_conflict(other, &company, "")
            .expect("same-company unknown must conflict");
        assert_eq!(conflict.kind, HistoryConflictKind::UnknownNeedsVerify);
        assert_eq!(conflict.scope, "company");
        let err = qualify_candidate_for_test(&state, other).unwrap_err();
        assert!(err.contains("同公司上次发送结果未知，须先核实"), "{status}: {err}");
    }
}

#[test]
fn later_real_delivery_overrides_earlier_prepared_contradiction() {
    let tmp = TempDir::new("override");
    let state = open_state(tmp.path());
    let company = "虚构覆盖科技公司";
    let job = seed_job(&state.db, "override-1", company, json!({}));
    seed_log(
        &state.db,
        job,
        company,
        "PREPARED",
        "AUTO_SEND",
        "投递暂停，未确证完成：CHECK_TARGET",
        false,
        false,
        json!({}),
        "",
    );
    let delivered_id = seed_log(
        &state.db,
        job,
        company,
        "DELIVERED",
        "AUTO_SEND",
        "后续已确认送达",
        true,
        false,
        json!({}),
        "",
    );
    let conflict = state
        .db
        .check_history_conflict(job, company, "")
        .expect("later real delivery must win");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.log_id, delivered_id);
    let err = qualify_candidate_for_test(&state, job).unwrap_err();
    assert!(err.contains("已有真实投递/沟通记录"), "{err}");
}

#[test]
fn normalized_company_drift_is_rechecked_without_global_limit() {
    let tmp = TempDir::new("drift");
    let state = open_state(tmp.path());
    let company = "虚构漂移科技有限公司";
    let source_job = seed_job(&state.db, "drift-source", company, json!({}));
    state
        .db
        .insert_delivery_log(&json!({
            "job_id": source_job,
            "company_name": company,
            "normalized_company": "旧版本公司名",
            "job_title": "测试开发工程师",
            "track_key": "A",
            "profile_id": "Profile 1",
            "platform": "boss",
            "action": "AUTO_SEND",
            "greeting_text": "",
            "text_sent": false,
            "image_sent": false,
            "image_status": "NONE",
            "status": "DELIVERED",
            "detail": "历史归一化字段漂移",
            "proof": {}
        }))
        .unwrap();
    let target = seed_job(&state.db, "drift-target", company, json!({}));
    let conflict = state
        .db
        .check_history_conflict(target, company, "")
        .expect("normalized_company drift must still match by company_name");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.scope, "company");
}

trait UnwrapErrOrElse<T, E> {
    fn unwrap_err_or_else(self, f: impl FnOnce() -> E) -> E;
}

impl<T, E> UnwrapErrOrElse<T, E> for Result<T, E> {
    fn unwrap_err_or_else(self, f: impl FnOnce() -> E) -> E {
        match self {
            Ok(_) => f(),
            Err(e) => e,
        }
    }
}

#[test]
fn more_than_5000_logs_do_not_truncate_old_real_history_or_draft_history() {
    let tmp = TempDir::new("over-5000");
    let state = open_state(tmp.path());
    let company = "虚构五千目标科技公司";
    let real_job = seed_job(&state.db, "over-real", company, json!({}));
    seed_log(
        &state.db,
        real_job,
        company,
        "DELIVERED",
        "AUTO_SEND",
        "最早期真实投递",
        false,
        false,
        json!({}),
        "",
    );
    let other_job = seed_job(&state.db, "over-other", "虚构填充公司", json!({}));
    for i in 0..5049 {
        let filler = format!("虚构其他填充{}有限公司", i % 97);
        seed_log(
            &state.db,
            other_job,
            &filler,
            "DRAFT",
            "AUTO_SEND",
            "",
            false,
            false,
            json!({}),
            "",
        );
    }
    let target = seed_job(&state.db, "over-target", company, json!({}));
    let conflict = state
        .db
        .check_history_conflict(target, company, "")
        .expect("old real DELIVERED log beyond 5000 rows must still be found");
    assert_eq!(conflict.kind, HistoryConflictKind::RealAppliedOrContacted);
    assert_eq!(conflict.log_id, 1);
    assert!(qualify_candidate_for_test(&state, target).is_err());
    assert_eq!(state.db.get_company_delivery_history(company).len(), 1);

    // Reverse: 5050 DRAFT / zero-send FAILED rows must not create a false conflict.
    let tmp2 = TempDir::new("over-5000-draft");
    let state2 = open_state(tmp2.path());
    let company2 = "虚构五千草稿科技公司";
    let draft_job = seed_job(&state2.db, "over-draft", company2, json!({}));
    for i in 0..5050 {
        let (status, action) = if i % 2 == 0 {
            ("DRAFT", "AUTO_SEND")
        } else {
            ("FAILED", "AUTO_SEND")
        };
        seed_log(
            &state2.db,
            draft_job,
            company2,
            status,
            action,
            "未发送",
            false,
            false,
            json!({}),
            "",
        );
    }
    assert!(state2.db.check_history_conflict(draft_job, company2, "").is_none());
    qualify_candidate_for_test(&state2, draft_job)
        .expect("5050 retryable logs must not block the job");
    let normal = seed_job(&state2.db, "over-normal", company2, json!({}));
    qualify_candidate_for_test(&state2, normal)
        .expect("5050 retryable logs must not block same company");
}

fn batch_deliver_body(job: &Value) -> Value {
    json!({
        "profileId": "Profile 1",
        "batchTarget": {
            "company_name": job["company_name"],
            "job_title": job["job_title"],
            "job_url": job["job_url"],
            "platform": job["platform"]
        },
        "greetingText": "您好，我做过接口自动化测试，期待交流。",
        "autoSend": false
    })
}

#[test]
fn api_deliver_distinguishes_failed_unknown_and_real_history() {
    let rt = tokio::runtime::Runtime::new().unwrap();

    // FAILED zero-send must not trigger UNKNOWN_RECEIPT_PENDING.
    let tmp_failed = TempDir::new("api-failed");
    let state_failed = open_state(tmp_failed.path());
    let company = "虚构接口失败公司";
    let job = seed_job(&state_failed.db, "api-failed-job", company, json!({}));
    seed_log(
        &state_failed.db,
        job,
        company,
        "FAILED",
        "AUTO_SEND",
        "网络错误",
        false,
        false,
        json!({}),
        "",
    );
    let job_row = state_failed.db.get_job_by_id(job).unwrap();
    let resp = rt.block_on(dispatch(
        state_failed.clone(),
        "POST",
        &format!("/api/jobs/{job}/deliver"),
        &batch_deliver_body(&job_row).to_string(),
    ));
    assert_ne!(
        resp.body.get("code").and_then(Value::as_str),
        Some("UNKNOWN_RECEIPT_PENDING"),
        "FAILED zero-send must not be treated as unknown receipt: {:?}",
        resp.body
    );
    assert_eq!(resp.status, 409, "strict batch should stop before browser launch: {:?}", resp.body);

    // UNKNOWN and PENDING must return UNKNOWN_RECEIPT_PENDING.
    for (tag, status) in [("unknown", "UNKNOWN"), ("pending", "PENDING")] {
        let tmp = TempDir::new(&format!("api-{tag}"));
        let state = open_state(tmp.path());
        let company = format!("虚构接口未知{tag}公司");
        let job = seed_job(&state.db, &format!("api-{tag}-job"), &company, json!({}));
        seed_log(
            &state.db,
            job,
            &company,
            status,
            "FIRST_GREETING",
            "等待回执",
            false,
            false,
            json!({}),
            "",
        );
        let job_row = state.db.get_job_by_id(job).unwrap();
        let resp = rt.block_on(dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{job}/deliver"),
            &batch_deliver_body(&job_row).to_string(),
        ));
        assert_eq!(resp.status, 409, "{status}: {:?}", resp.body);
        assert_eq!(resp.body["code"], "UNKNOWN_RECEIPT_PENDING", "{status}: {:?}", resp.body);
    }

    // Real DELIVERED at the same company triggers DUPLICATE_GREETING.
    let tmp_real = TempDir::new("api-real");
    let state_real = open_state(tmp_real.path());
    let company = "虚构接口实投公司";
    let source_job = seed_job(&state_real.db, "api-real-source", company, json!({}));
    seed_log(
        &state_real.db,
        source_job,
        company,
        "DELIVERED",
        "AUTO_SEND",
        "已投递",
        true,
        false,
        json!({}),
        "",
    );
    let target_job = seed_job(&state_real.db, "api-real-target", company, json!({}));
    let job_row = state_real.db.get_job_by_id(target_job).unwrap();
    let resp = rt.block_on(dispatch(
        state_real.clone(),
        "POST",
        &format!("/api/jobs/{target_job}/deliver"),
        &batch_deliver_body(&job_row).to_string(),
    ));
    assert_eq!(resp.status, 409, "{:?}", resp.body);
    assert_eq!(resp.body["code"], "DUPLICATE_GREETING", "{:?}", resp.body);
}
