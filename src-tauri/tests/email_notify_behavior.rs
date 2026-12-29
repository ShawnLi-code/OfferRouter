use boss_ai_router_lib::db::Database;
use boss_ai_router_lib::email_summary::notifier::{
    read_state_status, tick_with_sender, TOKEN_CONTACT, TOKEN_DAILY, TOKEN_INVITE, TOKEN_REPLY,
};
use chrono::{DateTime, FixedOffset, TimeZone};
use rusqlite::params;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-email-notify-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).expect("create isolated temp dir");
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

fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<FixedOffset> {
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .with_ymd_and_hms(y, m, d, h, min, 0)
        .single()
        .unwrap()
}

fn init_engine(db: &Database) {
    let mut sender = |_subject: &str, _body: &str| -> Result<(), String> { Ok(()) };
    tick_with_sender(db, at(2026, 12, 24, 8, 0), &[], &mut sender).unwrap();
}

fn seed_job(
    db: &Database,
    ext: &str,
    company: &str,
    title: &str,
    recruiter: &str,
    status: &str,
    chat: Value,
) -> i64 {
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": "boss",
            "job_title": title,
            "company_name": company,
            "normalized_company": company,
            "city": "深圳",
            "salary_range": "10-12K",
            "job_url": format!("https://www.zhipin.com/job_detail/{ext}.html"),
            "source_profile_id": "Profile 1",
            "assigned_profile_id": "Profile 1",
            "filter_status": "PASS",
            "risk_score": 10,
            "zone": "GREEN",
            "match_score": 80,
            "apply_advice": "DIRECT_APPLY",
            "status": status,
            "recruiter_name": recruiter
        }))
        .expect("seed fictional job");
    let mut patch = Map::new();
    patch.insert("status".into(), json!(status));
    patch.insert("recruiter_name".into(), json!(recruiter));
    patch.insert("platform".into(), json!("boss"));
    patch.insert("chat_messages".into(), chat);
    db.update_job_fields(id, &patch).expect("update job fixture");
    id
}

fn add_event(
    db: &Database,
    event_type: &str,
    summary: &str,
    dedup: &str,
    job_id: Option<i64>,
    platform: &str,
) -> (i64, Value) {
    let mut payload = json!({
        "platform": platform,
        "platform_label": "BOSS",
        "status": "REPLIED",
        "unread_count": 1,
        "reason": "",
        "truncated": false
    });
    if platform.is_empty() {
        payload = json!({});
    }
    let evt = json!({
        "platform": platform,
        "job_id": job_id,
        "event_type": event_type,
        "dedup_key": dedup,
        "company_name": "",
        "job_title": "",
        "summary": summary,
        "payload": payload
    });
    let id = db
        .insert_sync_event_with_id(&evt)
        .expect("insert event")
        .expect("new event id");
    let mut stored = evt.clone();
    stored["id"] = json!(id);
    (id, stored)
}

fn insert_delivery_log_fixture(
    db: &Database,
    job_id: i64,
    company: &str,
    action: &str,
    status: &str,
    platform: &str,
    text_sent: bool,
    created_at: &str,
) {
    let conn = rusqlite::Connection::open(&db.db_path).expect("open router db fixture conn");
    conn.execute(
        "INSERT INTO delivery_logs
         (job_id, company_name, normalized_company, track_key, profile_id, action, greeting_text, status, detail, job_title, text_sent, image_sent, image_status, platform, proof_json, created_at)
         VALUES (?1, ?2, '', 'A', 'Profile 1', ?3, '', ?4, '', '虚构岗位', ?5, 0, 'NONE', ?6, '{}', ?7)",
        params![
            job_id,
            company,
            action,
            status,
            if text_sent { 1 } else { 0 },
            platform,
            created_at
        ],
    )
    .expect("insert delivery log fixture");
}

#[test]
fn immediate_invite_and_contact_merge_same_hr_burst() {
    let tmp = TempDir::new("immediate");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);

    let job_a = seed_job(
        &db,
        "ext-a",
        "虚构公司甲",
        "测试工程师",
        "王HR",
        "REPLIED",
        json!([
            {"id":"me1","peer":"p1","sender":"ME","text":"您好，我对岗位很感兴趣"},
            {"id":"m1","peer":"p1","sender":"HR","text":"邀请你明天下午三点参加视频面试"}
        ]),
    );
    let job_b = seed_job(
        &db,
        "ext-b",
        "虚构公司乙",
        "后端工程师",
        "李HR",
        "REPLIED",
        json!([
            {"id":"me2","peer":"p2","sender":"ME","text":"您好，想了解岗位"},
            {"id":"m2","peer":"p2","sender":"HR","text":"请问您目前有意向考虑这个岗位吗？方便聊聊吗"}
        ]),
    );

    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司甲 · 测试工程师 收到新回复：邀请你明天下午三点参加视频面试",
        "immediate-a-invite",
        Some(job_a),
        "boss",
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司甲 · 测试工程师 收到新回复：好的，收到",
        "immediate-a-followup",
        Some(job_a),
        "boss",
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司乙 · 后端工程师 收到新回复：请问您目前有意向考虑这个岗位吗？方便聊聊吗",
        "immediate-b-contact",
        Some(job_b),
        "boss",
    );

    let mut sent: Vec<(String, String)> = Vec::new();
    let report = {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap()
    };
    assert_eq!(report.immediate_batches, 2);
    assert_eq!(sent.len(), 2);
    let invite = sent.iter().find(|(s, _)| s.contains(TOKEN_INVITE)).expect("invite email");
    assert!(invite.0.contains("ORJobInvite7Q92"));
    assert!(invite.1.contains("虚构公司甲"));
    assert!(invite.1.contains("合并 2 条消息"));
    let contact = sent.iter().find(|(s, _)| s.contains(TOKEN_CONTACT)).expect("contact email");
    assert!(contact.0.contains("ORJobContact7Q92"));
    assert!(contact.1.contains("虚构公司乙"));

    // Same HR sends an ordinary follow-up 5 minutes after the immediate burst:
    // it is absorbed by the burst window and not re-sent as a separate mail.
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司甲 · 测试工程师 收到新回复：请提前十分钟上线",
        "immediate-a-burst-followup",
        Some(job_a),
        "boss",
    );
    let mut later_sent: Vec<(String, String)> = Vec::new();
    let later = {
        let mut sender = |subject: &str, body: &str| {
            later_sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 5), &[], &mut sender).unwrap()
    };
    assert_eq!(later.absorbed_ordinary, 1);
    assert!(later_sent.is_empty());
}

#[test]
fn ordinary_reply_merges_within_30min_across_restart_and_dedupes() {
    let tmp = TempDir::new("ordinary");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job = seed_job(
        &db,
        "ext-c",
        "虚构公司丙",
        "测试开发工程师",
        "赵HR",
        "REPLIED",
        json!([
            {"id":"me3","peer":"p3","sender":"ME","text":"您好，期待沟通"},
            {"id":"m3","peer":"p3","sender":"HR","text":"好的，稍后同步进度"}
        ]),
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司丙 · 测试开发工程师 收到新回复：好的，稍后同步进度",
        "ordinary-1",
        Some(job),
        "boss",
    );

    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        assert_eq!(r.queued_ordinary, 1);
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty(), "ordinary reply must wait for the 30-minute window");

    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司丙 · 测试开发工程师 收到新回复：这边稍后安排",
        "ordinary-2",
        Some(job),
        "boss",
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 10), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty());

    // Simulate an application restart: state and pending queue persist.
    drop(db);
    let db2 = Database::open_in_dir(tmp.path()).unwrap();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db2, at(2026, 12, 24, 10, 29), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty(), "not due before 10:30");
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db2, at(2026, 12, 24, 10, 30), &[], &mut sender).unwrap();
        assert_eq!(r.ordinary_batches, 1);
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_REPLY));
    assert!(sent[0].0.contains("ORJobReply7Q92"));
    assert!(sent[0].1.contains("虚构公司丙"));
    assert!(sent[0].1.contains("合并 2 条消息"));

    // Repeated ticks and restart do not resend.
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db2, at(2026, 12, 24, 11, 0), &[], &mut sender).unwrap();
    }
    drop(db2);
    let db3 = Database::open_in_dir(tmp.path()).unwrap();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db3, at(2026, 12, 24, 11, 30), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1, "persistent dedupe prevents duplicate ordinary mail");
}

#[test]
fn queued_ordinary_is_absorbed_by_later_invite_for_same_hr() {
    let tmp = TempDir::new("burst-cross-tick");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job = seed_job(
        &db,
        "ext-burst",
        "虚构公司壬",
        "测试岗位",
        "冯HR",
        "REPLIED",
        json!([
            {"id":"me4","peer":"p4","sender":"ME","text":"您好"},
            {"id":"m4","peer":"p4","sender":"HR","text":"稍后同步安排"}
        ]),
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司壬 · 测试岗位 收到新回复：稍后同步安排",
        "burst-cross-ordinary",
        Some(job),
        "boss",
    );
    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        assert_eq!(r.queued_ordinary, 1);
    }
    assert!(sent.is_empty());

    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司壬 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "burst-cross-invite",
        Some(job),
        "boss",
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 10), &[], &mut sender).unwrap();
        assert_eq!(r.immediate_batches, 1);
        assert_eq!(r.absorbed_ordinary, 1);
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_INVITE));
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 40), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1, "absorbed ordinary reply must not be sent later");
    let status = read_state_status(&db);
    assert_eq!(status["pending_ordinary"].as_i64(), Some(0));
}

#[test]
fn baseline_skips_history_and_old_channel_events() {
    let tmp = TempDir::new("baseline");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let old_job = seed_job(
        &db,
        "ext-old",
        "虚构历史公司",
        "历史岗位",
        "历史HR",
        "REPLIED",
        json!([{"sender":"ME","text":"您好"},{"sender":"HR","text":"历史回复"}]),
    );
    let rejected = seed_job(
        &db,
        "ext-rej",
        "虚构旧拒绝公司",
        "拒绝岗位",
        "拒绝HR",
        "REJECTED",
        json!([]),
    );
    assert!(rejected > 0);
    let (old_id, old_evt) = add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构历史公司 · 历史岗位 收到面试/笔试进展（历史邀约）",
        "history-invite",
        Some(old_job),
        "boss",
    );
    // Mark the event as already consumed by the legacy email channel.
    assert!(db.claim_event_email(old_id, "INTERVIEW_INVITE", Some(old_job)).unwrap());
    assert_eq!(db.mark_event_emails(&[old_id], "SENT", ""), 1);

    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[old_evt], &mut sender).unwrap();
    }
    assert!(sent.is_empty(), "legacy/history events must not be emailed again");
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 21, 31), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty(), "pre-existing rejected jobs are history only");

    let new_job = seed_job(
        &db,
        "ext-new",
        "虚构新公司",
        "新岗位",
        "新HR",
        "REPLIED",
        json!([{"sender":"ME","text":"您好"},{"sender":"HR","text":"邀请面试"}]),
    );
    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构新公司 · 新岗位 收到面试/笔试进展（面试邀约）",
        "new-invite",
        Some(new_job),
        "boss",
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 25, 9, 0), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_INVITE));
    assert!(sent[0].1.contains("虚构新公司"));
    assert!(!sent[0].1.contains("虚构历史公司"));
}

#[test]
fn read_greet_success_and_me_messages_are_silent() {
    let tmp = TempDir::new("silent");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job = seed_job(
        &db,
        "ext-d",
        "虚构公司丁",
        "测试岗位",
        "周HR",
        "REPLIED",
        json!([{"sender":"ME","text":"您好"},{"sender":"HR","text":"已读"}]),
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司丁 · 测试岗位 收到新回复：已读",
        "silent-read",
        Some(job),
        "boss",
    );
    add_event(
        &db,
        "GREET_SUCCESS",
        "自动首招呼已确认发送",
        "silent-greet-event",
        Some(job),
        "boss",
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司丁 · 测试岗位 收到新回复：自动首招呼已确认发送",
        "silent-greet-text",
        Some(job),
        "boss",
    );
    add_event(
        &db,
        "UNREAD_INCREASED",
        "【BOSS】虚构公司丁 未读消息增加到 2 条",
        "silent-unread",
        Some(job),
        "boss",
    );
    let me_evt = json!({
        "platform": "boss",
        "job_id": job,
        "event_type": "NEW_REPLY",
        "dedup_key": "silent-me-sender",
        "company_name": "虚构公司丁",
        "job_title": "测试岗位",
        "summary": "【BOSS】虚构公司丁 · 测试岗位 收到新回复：邀请明天面试",
        "payload": {"sender": "ME"}
    });
    db.insert_sync_event_with_id(&me_evt).unwrap();

    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
    }
    assert!(sent.is_empty());
    let status = read_state_status(&db);
    assert_eq!(status["pending_ordinary"].as_i64(), Some(0));
    assert_eq!(status["pending_rejections"].as_i64(), Some(0));
}

#[test]
fn rejection_and_delivery_stats_merge_into_one_nightly_email() {
    let tmp = TempDir::new("daily");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job_e = seed_job(
        &db,
        "ext-e",
        "虚构公司戊",
        "测试岗位",
        "吴HR",
        "REPLIED",
        json!([{"sender":"ME","text":"您好"},{"sender":"HR","text":"很遗憾，暂不合适"}]),
    );
    add_event(
        &db,
        "NEW_REPLY",
        "【BOSS】虚构公司戊 · 测试岗位 收到新回复：很遗憾，暂不合适，感谢您的投递",
        "daily-reject-e",
        Some(job_e),
        "boss",
    );
    insert_delivery_log_fixture(
        &db,
        job_e,
        "虚构公司戊",
        "FIRST_GREETING",
        "SENT",
        "boss",
        true,
        "2026-12-24T03:00:00.000Z",
    );
    insert_delivery_log_fixture(
        &db,
        job_e,
        "虚构公司戊",
        "BOSS_HISTORY_SYNC",
        "SENT",
        "boss",
        true,
        "2026-12-24T03:05:00.000Z",
    );
    insert_delivery_log_fixture(
        &db,
        job_e,
        "虚构公司戊",
        "FIRST_GREETING",
        "PENDING",
        "boss",
        false,
        "2026-12-24T03:10:00.000Z",
    );

    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        assert_eq!(r.queued_rejections, 1);
    }
    assert!(sent.is_empty(), "rejections must not be sent immediately");

    // A job status flip without a NEW_REPLY event is also queued for the daily mail.
    seed_job(
        &db,
        "ext-f",
        "虚构公司己",
        "流程结束岗位",
        "郑HR",
        "REJECTED",
        json!([]),
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 20, 0), &[], &mut sender).unwrap();
        assert_eq!(r.queued_rejections, 1);
    }
    assert!(sent.is_empty(), "before nightly time");

    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 21, 31), &[], &mut sender).unwrap();
        assert_eq!(r.daily_batches, 1);
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_DAILY));
    assert!(sent[0].0.contains("ORJobDaily7Q92"));
    let body = &sent[0].1;
    assert!(body.contains("虚构公司戊"));
    assert!(body.contains("虚构公司己"));
    assert!(body.contains("实际发送：1 条（首招呼/投递 1 条，跟进回复 0 条）"));
    assert!(!body.contains("实际发送：2 条"));
    assert!(body.contains("当前累计："));

    // Same night and next night without new activity: no second daily mail.
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 21, 45), &[], &mut sender).unwrap();
        tick_with_sender(&db, at(2026, 12, 25, 21, 31), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    let status = read_state_status(&db);
    assert_eq!(status["last_status"].as_str(), Some("SENT"));
    assert_eq!(status["pending_rejections"].as_i64(), Some(0));
}

#[test]
fn repeated_anomalies_dedupe_per_day_across_restart() {
    let tmp = TempDir::new("anomaly");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    add_event(
        &db,
        "BREAKER_TRIPPED",
        "【BOSS】平台触发安全风控，已暂停该平台",
        "anomaly-1",
        None,
        "boss",
    );
    add_event(
        &db,
        "BREAKER_TRIPPED",
        "【BOSS】平台触发安全风控，已暂停该平台",
        "anomaly-2",
        None,
        "boss",
    );
    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains(TOKEN_REPLY));
    assert!(sent[0].0.contains("ORJobReply7Q92"));
    assert!(sent[0].1.contains("1. [BREAKER_TRIPPED]"));
    assert!(!sent[0].1.contains("2. ["));

    add_event(
        &db,
        "BREAKER_TRIPPED",
        "【BOSS】平台触发安全风控，已暂停该平台",
        "anomaly-3",
        None,
        "boss",
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 11, 0), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    drop(db);
    let db2 = Database::open_in_dir(tmp.path()).unwrap();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db2, at(2026, 12, 24, 12, 0), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1, "restart must not repeat same-day anomaly");

    add_event(
        &db2,
        "BREAKER_TRIPPED",
        "【BOSS】平台触发安全风控，已暂停该平台",
        "anomaly-next-day",
        None,
        "boss",
    );
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db2, at(2026, 12, 25, 10, 0), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 2, "next day can alert again for a new occurrence");
}

#[test]
fn full_chat_stays_local_and_dynamic_text_is_sanitized() {
    let tmp = TempDir::new("local-only");
    let local_tail_marker = "完整聊天机密_TAIL_SHOULD_NOT_LEAVE_LOCAL_9F3A";
    let long_chat = format!("{}{}", "这是仅保存在本地的完整聊天内容。".repeat(20), local_tail_marker);
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job = seed_job(
        &db,
        "ext-g",
        "虚构公司庚",
        "安全岗位",
        "钱HR",
        "REPLIED",
        json!([
            {"sender":"ME","text":"您好"},
            {"sender":"HR","text": long_chat}
        ]),
    );
    let long_event_tail = "事件摘要尾部不应进入邮件_TAIL_EVENT_4444";
    let summary = format!(
        "【BOSS】虚构公司庚 · 安全岗位 收到新回复：好的\r\nBcc: evil@example.invalid 稍后同步进度 {} {}",
        "很长的摘要".repeat(30),
        long_event_tail
    );
    add_event(&db, "NEW_REPLY", &summary, "local-secret", Some(job), "boss");

    let mut sent: Vec<(String, String)> = Vec::new();
    {
        let mut sender = |subject: &str, body: &str| {
            sent.push((subject.to_string(), body.to_string()));
            Ok(())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        tick_with_sender(&db, at(2026, 12, 24, 10, 30), &[], &mut sender).unwrap();
    }
    assert_eq!(sent.len(), 1);
    let (subject, body) = &sent[0];
    assert!(!subject.contains('\r') && !subject.contains('\n'));
    assert!(!body.contains('\r'));
    assert!(!body.contains("\nBcc:"));
    assert!(!body.contains(local_tail_marker), "full chat must stay local");
    assert!(!body.contains(long_event_tail), "snippet must be length-limited");
    let stored = db.get_job_by_id(job).unwrap();
    let stored_text = stored["chat_messages"][1]["text"].as_str().unwrap_or("");
    assert!(stored_text.contains(local_tail_marker), "full chat remains in local router db unchanged");
}

#[test]
fn failed_send_retries_with_exponential_backoff_then_dead_letters() {
    let tmp = TempDir::new("failure");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    init_engine(&db);
    let job = seed_job(
        &db,
        "ext-h",
        "虚构公司辛",
        "测试岗位",
        "孙HR",
        "REPLIED",
        json!([{"sender":"ME","text":"您好"},{"sender":"HR","text":"邀请面试"}]),
    );
    add_event(
        &db,
        "INTERVIEW_INVITE",
        "【BOSS】虚构公司辛 · 测试岗位 收到面试/笔试进展（面试邀约）",
        "failure-invite",
        Some(job),
        "boss",
    );
    let attempts = std::sync::atomic::AtomicUsize::new(0usize);
    {
        let mut sender = |_subject: &str, _body: &str| -> Result<(), String> {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err("AUTH_FAILED".to_string())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 0), &[], &mut sender).unwrap();
        assert_eq!(r.failed, 1);
    }
    assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
    let status = read_state_status(&db);
    assert_eq!(status["last_error"].as_str(), Some("AUTH_FAILED"));
    assert_eq!(status["recent"][0]["retry_count"].as_i64(), Some(1));
    assert_eq!(status["recent"][0]["max_retries"].as_i64(), Some(3));
    assert!(!status["recent"][0]["next_retry_at"]
        .as_str()
        .unwrap_or("")
        .is_empty());

    {
        let mut sender = |_subject: &str, _body: &str| -> Result<(), String> {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        };
        // 1 minute later: still inside 2-minute backoff, must not retry.
        let r = tick_with_sender(&db, at(2026, 12, 24, 10, 1), &[], &mut sender).unwrap();
        assert_eq!(r.sent, 0);
        assert_eq!(r.failed, 0);
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1, "backoff must suppress early retry");
    }
    // 2-minute retry -> fail -> next retry 10 minutes later (10:12).
    {
        let mut sender = |_subject: &str, _body: &str| -> Result<(), String> {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err("AUTH_FAILED".to_string())
        };
        tick_with_sender(&db, at(2026, 12, 24, 10, 2), &[], &mut sender).unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(read_state_status(&db)["recent"][0]["retry_count"].as_i64(), Some(2));
        tick_with_sender(&db, at(2026, 12, 24, 10, 11), &[], &mut sender).unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2, "10-minute backoff must suppress early retry");
        // 10-minute retry -> fail -> next retry 30 minutes later (10:42).
        tick_with_sender(&db, at(2026, 12, 24, 10, 12), &[], &mut sender).unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert_eq!(read_state_status(&db)["recent"][0]["retry_count"].as_i64(), Some(3));
        tick_with_sender(&db, at(2026, 12, 24, 10, 41), &[], &mut sender).unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 3, "30-minute backoff must suppress early retry");
        // 30-minute retry -> still failing -> DEAD_LETTER (max_retries=3 retries used).
        tick_with_sender(&db, at(2026, 12, 24, 10, 42), &[], &mut sender).unwrap();
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 4);
        let status = read_state_status(&db);
        assert_eq!(status["recent"][0]["status"].as_str(), Some("DEAD_LETTER"));
    }
    {
        let mut sender = |_subject: &str, _body: &str| -> Result<(), String> {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        };
        let r = tick_with_sender(&db, at(2026, 12, 24, 11, 30), &[], &mut sender).unwrap();
        assert_eq!(r.sent, 0);
        assert_eq!(r.failed, 0);
    }
    assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 4, "dead-lettered batch is never retried again");
}
