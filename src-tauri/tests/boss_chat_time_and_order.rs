use boss_ai_router_lib::api::{dispatch, AppState, NoopEventSink};
use boss_ai_router_lib::chat_time::{
    combine_date_hhmm_ms, epoch_ms_to_local_date, normalize_message_time, parse_chat_time,
    sanitize_chat_messages, TimePrecision,
};
use boss_ai_router_lib::db::{today_date_str, Database};
use boss_ai_router_lib::email_summary::notifier::{read_state_status, tick_with_sender};
use boss_ai_router_lib::platform_sync::{
    merge_chat_messages_at, normalize_boss_chat_item, reconcile_platform_items,
    reconcile_platform_items_with_mode,
};
use chrono::{DateTime, Datelike, Duration, Local, TimeZone};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "offerrouter-boss-chat-time-{tag}-{}-{}",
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

fn local_at(y: i32, m: u32, d: u32, h: u32, min: u32, sec: u32) -> DateTime<Local> {
    Local
        .with_ymd_and_hms(y, m, d, h, min, sec)
        .single()
        .expect("valid local datetime")
}

fn open_state(dir: &Path) -> Arc<AppState> {
    let db = Database::open_in_dir(dir).expect("open isolated db");
    Arc::new(AppState::new(Arc::new(db), Arc::new(NoopEventSink)))
}

fn seed_boss_job(db: &Database, ext: &str, company: &str, chat: Value) -> i64 {
    let (id, _) = db
        .upsert_job(&json!({
            "external_id": ext,
            "platform": "boss",
            "job_title": "虚构测试工程师",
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
            "status": "DELIVERED"
        }))
        .expect("seed fictional boss job");
    let mut patch = Map::new();
    patch.insert("chat_messages".into(), chat);
    db.update_job_fields(id, &patch).expect("seed chat messages");
    id
}

// The production runner invokes "<binary> nodejs" with the wrapped script on
// stdin. Point ego_browser_path at this test executable so no browser/network
// is ever touched.
#[test]
fn fixture_nodejs() {
    use boss_ai_router_lib::ego::*;
    use std::io::{Read, Write};
    if std::env::args().nth(1).as_deref() != Some("nodejs") {
        return;
    }
    let mut script = String::new();
    std::io::stdin().read_to_string(&mut script).unwrap();
    let args: Value = serde_json::from_str(
        script
            .lines()
            .next()
            .unwrap()
            .strip_prefix("const __ARGS__ = ")
            .unwrap()
            .strip_suffix(';')
            .unwrap(),
    )
    .unwrap();
    if script == wrap_ego_script(SYNC_BOSS_CHATS_JS, &args) {
        let yesterday = (Local::now().date_naive() - Duration::days(1))
            .format("%Y-%m-%d")
            .to_string();
        let result = json!({
            "status": "OK",
            "mode": args["mode"],
            "chats": [{
                "external_id": "api-thread-1",
                "company_name": "虚构API公司",
                "job_title": "虚构测试工程师",
                "boss_stage": "CHATTING",
                "unread_count": 1,
                "hr_replied": true,
                "last_msg": "您好，方便发一份简历吗？",
                "last_msg_at": "昨天",
                "list_order": 0,
                "thread": {
                    "contextComplete": true,
                    "messages": [
                        {"id": "hist-api-1", "sender": "HR", "time": format!("{yesterday} 18:30"), "text": "您好，方便发一份简历吗？"}
                    ]
                }
            }]
        });
        writeln!(std::io::stdout(), "\nRESULT_JSON:{result}").unwrap();
        return;
    }
    if script == wrap_ego_script(FETCH_CHAT_MSGS_JS, &args) {
        // A duplicate "昨天" preview must merge into the stored exact message.
        let result = json!({
            "status": "OK",
            "contextComplete": true,
            "messages": [
                {"sender": "HR", "time": "昨天", "text": "您好，方便发一份简历吗？", "preview": true}
            ]
        });
        writeln!(std::io::stdout(), "\nRESULT_JSON:{result}").unwrap();
        return;
    }
    writeln!(
        std::io::stdout(),
        "\nRESULT_JSON:{}",
        json!({"status":"ERROR","message":"unexpected fixture script"})
    )
    .unwrap();
}

#[test]
fn parse_chat_time_covers_relative_absolute_and_unknown_without_fabrication() {
    let ref_local = local_at(2026, 12, 29, 9, 13, 0);

    // 13/10 digit epoch.
    let p = parse_chat_time("1798450045833", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_ts_ms, Some(1798450045833));
    assert_eq!(p.msg_date, epoch_ms_to_local_date(1798450045833));
    let p = parse_chat_time("1798450045", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_ts_ms, Some(1798450045000));

    // RFC3339 and absolute date-time forms.
    let p = parse_chat_time("2026-12-28T19:22:00+08:00", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_ts_ms, Some(1798456920000));
    let p = parse_chat_time("2026-12-28 19:22", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-28"));
    assert_eq!(p.msg_ts_ms, combine_date_hhmm_ms("2026-12-28", "19:22"));
    let p = parse_chat_time("2026/12/28 19:22:05", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_ts_ms, combine_date_hhmm_ms("2026-12-28", "19:22:05"));

    // Relative days + optional period.
    let p = parse_chat_time("昨天 19:22", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-28"));
    assert_eq!(p.msg_ts_ms, combine_date_hhmm_ms("2026-12-28", "19:22"));
    let p = parse_chat_time("前天 下午 3:05", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-27"));
    assert_eq!(p.msg_ts_ms, combine_date_hhmm_ms("2026-12-27", "15:05"));

    // Weekday + time resolves to the most recent weekday not later than ref.
    let ref_date = ref_local.date_naive();
    let target_idx = 0u32; // Monday
    let ref_idx = ref_date.weekday().num_days_from_monday();
    let diff = (ref_idx + 7 - target_idx) % 7;
    let expected_date = ref_date - Duration::days(diff as i64);
    let p = parse_chat_time("星期一 10:30", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(
        p.msg_date.as_deref(),
        Some(expected_date.format("%Y-%m-%d").to_string().as_str())
    );
    let expected_ts = if expected_date == ref_date
        && combine_date_hhmm_ms(&expected_date.format("%Y-%m-%d").to_string(), "10:30")
            .unwrap()
        > ref_local.timestamp_millis()
    {
        combine_date_hhmm_ms(
            &(expected_date - Duration::days(7))
                .format("%Y-%m-%d")
                .to_string(),
            "10:30",
        )
    } else {
        combine_date_hhmm_ms(&expected_date.format("%Y-%m-%d").to_string(), "10:30")
    };
    assert_eq!(p.msg_ts_ms, expected_ts);

    // Month-day + time uses current year, rolls back one year if > ref + 24h.
    let p = parse_chat_time("12月27日 18:00", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-27"));
    let p = parse_chat_time("12月31日 10:00", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2025-12-31"));
    let p = parse_chat_time("12-31 10:00", ref_local);
    assert_eq!(p.msg_date.as_deref(), Some("2025-12-31"));
    let p = parse_chat_time("12/27 08:00", ref_local);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-27"));

    // Date-only never fabricates a clock time.
    for (raw, date) in [
        ("2026-12-28", "2026-12-28"),
        ("2026/12/28", "2026-12-28"),
        ("2026年12月28日", "2026-12-28"),
        ("昨天", "2026-12-28"),
        ("前天", "2026-12-27"),
        ("今天", "2026-12-29"),
        ("星期一", expected_date.format("%Y-%m-%d").to_string().as_str()),
        ("12-28", "2026-12-28"),
        ("12月28日", "2026-12-28"),
        ("12/28", "2026-12-28"),
        ("3天前", "2026-12-26"),
    ] {
        let p = parse_chat_time(raw, ref_local);
        assert_eq!(p.precision, TimePrecision::DateOnly, "raw={raw}");
        assert_eq!(p.msg_ts_ms, None, "raw={raw}");
        assert_eq!(p.msg_date.as_deref(), Some(date), "raw={raw}");
    }

    // Relative "刚刚/N分钟前/N小时前".
    let p = parse_chat_time("刚刚", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_ts_ms, Some(ref_local.timestamp_millis()));
    let p = parse_chat_time("5分钟前", ref_local);
    assert_eq!(p.msg_ts_ms, Some((ref_local - Duration::minutes(5)).timestamp_millis()));
    let p = parse_chat_time("2小时前", ref_local);
    assert_eq!(p.msg_ts_ms, Some((ref_local - Duration::hours(2)).timestamp_millis()));

    // Bare HH:mm resolves against ref date, rolls back one day if > ref + 2min.
    let p = parse_chat_time("19:22", ref_local);
    assert_eq!(p.precision, TimePrecision::Exact);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-28"));
    assert_eq!(p.msg_ts_ms, combine_date_hhmm_ms("2026-12-28", "19:22"));
    let p = parse_chat_time("09:14", ref_local);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-29"));
    let p = parse_chat_time("09:16", ref_local);
    assert_eq!(p.msg_date.as_deref(), Some("2026-12-28"));

    // Unknown values never fabricate timestamps.
    for raw in ["", "最新", "not-a-time", "99月99日"] {
        let p = parse_chat_time(raw, ref_local);
        assert_eq!(p.precision, TimePrecision::Unknown, "raw={raw}");
        assert_eq!(p.msg_ts_ms, None, "raw={raw}");
        assert_eq!(p.msg_date, None, "raw={raw}");
    }

    // normalize_message_time writes structured fields and clears "最新".
    let mut msg = json!({"sender":"HR","time":"最新","text":"在吗"});
    normalize_message_time(&mut msg, ref_local, "2026-12-29T09:13:00+08:00");
    assert_eq!(msg["time"], "");
    assert_eq!(msg["time_precision"], "unknown");
    assert!(msg["msg_ts_ms"].is_null());
    assert!(msg["msg_date"].is_null());
    assert_eq!(msg["time_raw"], "最新");
    assert_eq!(msg["fetched_at"], "2026-12-29T09:13:00+08:00");

    let mut date_msg = json!({"sender":"HR","time":"2026-12-28","text":"仅日期"});
    normalize_message_time(&mut date_msg, ref_local, "2026-12-29T09:13:00+08:00");
    assert_eq!(date_msg["time"], "2026-12-28");
    assert_eq!(date_msg["time_precision"], "date_only");
    assert!(date_msg["msg_ts_ms"].is_null());
    assert_eq!(date_msg["msg_date"], "2026-12-28");
}

#[test]
fn sanitize_merges_duplicate_preview_and_clears_latest_without_fabrication() {
    let ref_local = local_at(2026, 12, 29, 9, 13, 0);
    let ref_iso = ref_local.to_rfc3339();
    let yesterday_ts = combine_date_hhmm_ms("2026-12-28", "19:22").unwrap();
    let msgs = vec![
        json!({"sender":"HR","time":"1798450045833","text":"您好，方便发一份简历吗？","preview":false}),
        json!({"sender":"HR","time":"昨天","text":"您好，方便发一份简历吗...","preview":true}),
        json!({"sender":"ME","time":"19:22","text":"好的，稍后发您"}),
        json!({"sender":"ME","time":"昨天","text":"好的，稍后发您","preview":true}),
        json!({"sender":"HR","time":"最新","text":"在吗"}),
    ];
    let (cleaned, changed) = sanitize_chat_messages(&msgs, &ref_iso);
    assert!(changed);
    assert_eq!(cleaned.len(), 3, "{cleaned:?}");
    assert_eq!(cleaned[0]["time"], "1798450045833");
    assert_eq!(cleaned[0]["msg_ts_ms"], 1798450045833i64);
    assert_eq!(cleaned[0]["time_precision"], "exact");
    assert_eq!(cleaned[0]["text"], "您好，方便发一份简历吗？");

    // Bare HH:mm + duplicate "昨天" preview merges to yesterday 19:22.
    assert_eq!(cleaned[1]["time_precision"], "exact");
    assert_eq!(cleaned[1]["msg_date"], "2026-12-28");
    assert_eq!(cleaned[1]["msg_ts_ms"], yesterday_ts);
    assert_eq!(cleaned[1]["time"], yesterday_ts.to_string());

    // "最新" becomes unknown without fabricating a timestamp.
    assert_eq!(cleaned[2]["time"], "");
    assert_eq!(cleaned[2]["time_precision"], "unknown");
    assert!(cleaned[2]["msg_ts_ms"].is_null());
    assert!(cleaned[2]["msg_date"].is_null());

    // Idempotent second pass reports no change.
    let (again, changed_again) = sanitize_chat_messages(&cleaned, &ref_iso);
    assert!(!changed_again, "{again:?}");
    assert_eq!(again, cleaned);
}

#[test]
fn reconcile_existing_epoch_message_not_duplicated_by_yesterday_preview() {
    let tmp = TempDir::new("epoch-preview");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let today = Local::now().date_naive();
    let yesterday = today - Duration::days(1);
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
    let existing_ms = combine_date_hhmm_ms(&yesterday_str, "19:22").unwrap();
    let job_id = seed_boss_job(
        &db,
        "boss-thread-epoch",
        "虚构中科软件",
        json!([{
            "sender": "HR",
            "time": existing_ms.to_string(),
            "text": "您好，方便发一份简历吗？",
            "preview": false
        }]),
    );
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-epoch",
        "company_name": "虚构中科软件",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "您好，方便发一份简历吗？",
        "last_msg_at": "昨天",
        "list_order": 3,
        "thread": {"contextComplete": false, "messages": []}
    }));
    let rec = reconcile_platform_items(&db, "boss", &[item], "Profile 1");
    let events = rec["newEvents"].as_array().unwrap();
    assert!(
        !events.iter().any(|e| e["event_type"] == "NEW_REPLY"),
        "historical preview must not emit NEW_REPLY: {events:?}"
    );
    let job = db.get_job_by_id(job_id).unwrap();
    let msgs = job["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 1, "duplicate preview must not append: {msgs:?}");
    assert_eq!(msgs[0]["time"], existing_ms.to_string());
    assert_eq!(msgs[0]["msg_ts_ms"], existing_ms);
    assert_eq!(msgs[0]["msg_date"], yesterday_str);
    assert_eq!(msgs[0]["time_precision"], "exact");

    // Native ordering + conversation-level metadata persisted in external_meta
    // and exposed as top-level convenience fields.
    let meta = &job["external_meta"];
    assert_eq!(meta["list_order"], 3);
    assert!(meta["list_order_synced_at"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(meta["last_message_at_ms"], existing_ms);
    assert_eq!(meta["last_message_date"], yesterday_str);
    assert_eq!(meta["last_message_precision"], "exact");
    assert_eq!(job["list_order"], 3);
    assert_eq!(job["last_message_at_ms"], existing_ms);
    assert_eq!(job["last_message_date"], yesterday_str);
    assert_eq!(job["last_message_precision"], "exact");
}

#[test]
fn reconcile_bare_hhmm_merges_with_yesterday_preview() {
    let tmp = TempDir::new("bare-hhmm");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let today = Local::now().date_naive();
    let yesterday = today - Duration::days(1);
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
    let expected_ms = combine_date_hhmm_ms(&yesterday_str, "19:22").unwrap();
    let job_id = seed_boss_job(
        &db,
        "boss-thread-bare",
        "虚构泰科智能机器人",
        json!([{
            "sender": "HR",
            "time": "19:22",
            "text": "请明天上午来面试",
            "preview": false
        }]),
    );
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-bare",
        "company_name": "虚构泰科智能机器人",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "请明天上午来面试",
        "last_msg_at": "昨天",
        "list_order": 1,
        "thread": {"contextComplete": true, "messages": []}
    }));
    reconcile_platform_items(&db, "boss", &[item], "Profile 1");
    let job = db.get_job_by_id(job_id).unwrap();
    let msgs = job["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 1, "{msgs:?}");
    assert_eq!(msgs[0]["time_precision"], "exact");
    assert_eq!(msgs[0]["msg_date"], yesterday_str);
    assert_eq!(msgs[0]["msg_ts_ms"], expected_ms);
    assert_eq!(msgs[0]["time"], expected_ms.to_string());
}

#[test]
fn thread_unknown_last_message_takes_list_date_only_precision() {
    let tmp = TempDir::new("list-hint");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let today = Local::now().date_naive();
    let yesterday = today - Duration::days(1);
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-hint",
        "company_name": "虚构列表补齐公司",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 0,
        "hr_replied": true,
        "last_msg": "请确认面试时间",
        "last_msg_at": "昨天",
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "hint-1", "sender": "HR", "time": "最新", "text": "请确认面试时间"}
            ]
        }
    }));
    reconcile_platform_items_with_mode(&db, "boss", &[item], "Profile 1", "incremental");
    let job = db
        .match_platform_chat("boss", "boss-thread-hint", "", "")
        .unwrap();
    let msgs = job["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["time_precision"], "date_only");
    assert_eq!(msgs[0]["msg_date"], yesterday_str);
    assert_eq!(msgs[0]["time"], yesterday_str);
    assert!(msgs[0]["msg_ts_ms"].is_null(), "must not fabricate HH:mm");
}

#[test]
fn repeated_sync_is_idempotent_for_messages_and_events() {
    let tmp = TempDir::new("idempotent");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let now_ms = chrono::Utc::now().timestamp_millis() - 60_000;
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-idem",
        "company_name": "虚构幂等公司",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "今天的回复",
        "last_msg_at": now_ms.to_string(),
        "list_order": 0,
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "idem-1", "sender": "HR", "time": now_ms.to_string(), "text": "今天的回复"}
            ]
        }
    }));
    let first = reconcile_platform_items(&db, "boss", &[item.clone()], "Profile 1");
    let first_events = first["newEvents"].as_array().unwrap();
    assert!(
        first_events.iter().any(|e| e["event_type"] == "NEW_REPLY"),
        "{first_events:?}"
    );
    let job_id = first["matchedJobIds"][0].as_i64().unwrap();
    let msg_count_1 = db.get_job_by_id(job_id).unwrap()["chat_messages"]
        .as_array()
        .unwrap()
        .len();
    let event_count_1 = db.list_sync_events(200).len();
    assert_eq!(msg_count_1, 1);
    assert!(event_count_1 >= 1);

    for _ in 0..2 {
        let rec = reconcile_platform_items(&db, "boss", &[item.clone()], "Profile 1");
        assert_eq!(rec["newEvents"].as_array().unwrap().len(), 0);
        let job = db.get_job_by_id(job_id).unwrap();
        assert_eq!(job["chat_messages"].as_array().unwrap().len(), msg_count_1);
        assert_eq!(db.list_sync_events(200).len(), event_count_1);
    }
}

#[test]
fn full_history_backfill_emits_no_active_events_and_no_email_outbox() {
    let tmp = TempDir::new("full-history");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let today = Local::now().date_naive();
    let yesterday = today - Duration::days(1);
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-history",
        "company_name": "虚构历史公司",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "历史HR消息",
        "last_msg_at": "昨天",
        "list_order": 0,
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "hist-1", "sender": "HR", "time": format!("{yesterday_str} 18:30"), "text": "历史HR消息"}
            ]
        }
    }));
    let rec = reconcile_platform_items_with_mode(
        &db,
        "boss",
        &[item],
        "Profile 1",
        "full_history",
    );
    assert_eq!(rec["newEvents"], json!([]));
    let events = db.list_sync_events(200);
    assert!(
        !events.iter().any(|e| e["event_type"] == "NEW_REPLY"),
        "full_history must not create NEW_REPLY events: {events:?}"
    );
    let job = db
        .match_platform_chat("boss", "boss-thread-history", "", "")
        .unwrap();
    let msgs = job["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["time_precision"], "exact");
    assert_eq!(msgs[0]["msg_date"], yesterday_str);

    // Notifier outbox stays empty for full_history events.
    let now = Local::now().fixed_offset();
    let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let sent_c = sent.clone();
    let mut sender = move |_s: &str, _b: &str| -> Result<(), String> {
        sent_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    };
    let report = tick_with_sender(&db, now, &[], &mut sender).unwrap();
    assert_eq!(report.new_candidates, 0);
    assert_eq!(report.outbox_created, 0);
    assert_eq!(report.sent, 0);
    assert_eq!(sent.load(std::sync::atomic::Ordering::SeqCst), 0);
    let status = read_state_status(&db);
    assert!(status["recent"].as_array().unwrap().is_empty());

    // Double defense: manually inserted historical/full_history events are
    // ignored by classify_event as well.
    for (idx, payload) in [
        json!({"historical": true, "platform": "boss", "platform_label": "BOSS"}),
        json!({"sync_mode": "full_history", "platform": "boss", "platform_label": "BOSS"}),
    ]
    .into_iter()
    .enumerate()
    {
        db.insert_sync_event_with_id(&json!({
            "platform": "boss",
            "job_id": job["id"],
            "event_type": "NEW_REPLY",
            "dedup_key": format!("historical-notify-test-{idx}"),
            "company_name": "虚构历史公司",
            "job_title": "虚构测试工程师",
            "summary": "【BOSS】虚构历史公司 · 虚构测试工程师 收到新回复：历史HR消息",
            "payload": payload,
        }))
        .unwrap();
    }
    let report = tick_with_sender(&db, now, &[], &mut sender).unwrap();
    assert_eq!(report.new_candidates, 0);
    assert_eq!(report.outbox_created, 0);
    assert_eq!(sent.load(std::sync::atomic::Ordering::SeqCst), 0);
    let status = read_state_status(&db);
    assert!(status["recent"].as_array().unwrap().is_empty());
}

#[test]
fn today_new_hr_reply_in_incremental_mode_emits_new_reply_and_classifies_for_notification() {
    let tmp = TempDir::new("today-reply");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let now = Local::now().fixed_offset();
    let mut sent = 0usize;
    let mut sender = |_s: &str, _b: &str| -> Result<(), String> {
        sent += 1;
        Ok(())
    };
    // Initialize notifier baseline before inserting new events.
    tick_with_sender(&db, now, &[], &mut sender).unwrap();

    let now_ms = chrono::Utc::now().timestamp_millis() - 30_000;
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-thread-today",
        "company_name": "虚构今日公司",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "您好，今天方便聊聊吗？",
        "last_msg_at": now_ms.to_string(),
        "list_order": 0,
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "today-hr-1", "sender": "HR", "time": now_ms.to_string(), "text": "您好，今天方便聊聊吗？"}
            ]
        }
    }));
    let rec = reconcile_platform_items(&db, "boss", &[item], "Profile 1");
    let events = rec["newEvents"].as_array().unwrap();
    let new_reply = events
        .iter()
        .find(|e| e["event_type"] == "NEW_REPLY")
        .expect("today's new HR reply must emit NEW_REPLY");
    let dkey = new_reply["dedup_key"].as_str().unwrap();
    assert!(!dkey.contains("昨天"));

    let report = tick_with_sender(&db, now, events, &mut sender).unwrap();
    assert!(report.new_candidates >= 1, "{report:?}");
    assert!(
        report.accepted_items >= 1 || report.queued_ordinary >= 1,
        "{report:?}"
    );
    let status = read_state_status(&db);
    assert!(
        status["pending_ordinary"].as_i64().unwrap_or(0) >= 1
            || !status["recent"].as_array().unwrap().is_empty(),
        "{status}"
    );
}

#[test]
fn repair_helper_is_idempotent_and_open_does_not_mutate_dirty_messages() {
    let tmp = TempDir::new("repair");
    let today = Local::now().date_naive();
    let yesterday = (today - Duration::days(1)).format("%Y-%m-%d").to_string();
    let existing_ms = combine_date_hhmm_ms(&yesterday, "19:22").unwrap();
    let dirty = json!([
        {"sender": "HR", "time": existing_ms.to_string(), "text": "您好，方便发一份简历吗？"},
        {"sender": "HR", "time": "昨天", "text": "您好，方便发一份简历吗...", "preview": true},
        {"sender": "ME", "time": "19:22", "text": "好的，稍后发您"},
        {"sender": "ME", "time": "昨天", "text": "好的，稍后发您", "preview": true},
        {"sender": "HR", "time": "18:57", "text": "有在SMT后段测试PCBA单板测试工作经验吗？", "preview": true},
        {"sender": "HR", "time": "昨天", "text": "有在SMT后段测试PCBA单板测试工作经验吗？", "preview": true},
        {"sender": "HR", "time": "最新", "text": "在吗"}
    ]);
    let job_id;
    {
        let db = Database::open_in_dir(tmp.path()).unwrap();
        job_id = seed_boss_job(&db, "boss-thread-repair", "虚构修复公司", dirty.clone());
    }
    // Re-opening for read-only queries must not auto-repair production-like data.
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let before = db.get_job_by_id(job_id).unwrap();
    assert_eq!(before["chat_messages"].as_array().unwrap().len(), 7);
    assert!(before["external_meta"].get("list_order").is_none());

    let summary = db.repair_chat_message_times().unwrap();
    assert_eq!(summary["scanned"], 1);
    assert_eq!(summary["changed"], 1);
    let after = db.get_job_by_id(job_id).unwrap();
    let msgs = after["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 4, "{msgs:?}");
    assert_eq!(msgs[0]["time"], existing_ms.to_string());
    assert_eq!(msgs[1]["time_precision"], "exact");
    assert_eq!(msgs[1]["msg_date"], yesterday);
    assert_eq!(msgs[1]["msg_ts_ms"], existing_ms);
    let expected_smt_ms = combine_date_hhmm_ms(&yesterday, "18:57").unwrap();
    assert_eq!(msgs[2]["time_precision"], "exact");
    assert_eq!(msgs[2]["msg_date"], yesterday);
    assert_eq!(msgs[2]["msg_ts_ms"], expected_smt_ms);
    assert_eq!(msgs[3]["time_precision"], "unknown");
    assert!(msgs[3]["msg_ts_ms"].is_null());

    let again = db.repair_chat_message_times().unwrap();
    assert_eq!(again["changed"], 0);
    assert_eq!(db.get_job_by_id(job_id).unwrap(), after);
}

#[tokio::test]
async fn api_sync_and_single_chat_sync_use_normalized_times_and_return_job() {
    struct EnvGuard {
        prev: Option<String>,
    }
    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("OFFERROUTER_DATA_DIR", v),
                None => std::env::remove_var("OFFERROUTER_DATA_DIR"),
            }
        }
    }
    let tmp = TempDir::new("api");
    let _env_guard = EnvGuard {
        prev: std::env::var("OFFERROUTER_DATA_DIR").ok(),
    };
    std::env::set_var("OFFERROUTER_DATA_DIR", tmp.path());
    let state = open_state(tmp.path());
    state
        .db
        .set_setting("ego_browser_path", std::env::current_exe().unwrap().to_str().unwrap())
        .unwrap();
    state.mark_desktop_mode();

    // full_history sync: no active events / no email outbox.
    let res = dispatch(
        state.clone(),
        "POST",
        "/api/deliveries/sync-boss",
        &json!({"profileId": "Profile 1", "mode": "full"}).to_string(),
    )
    .await;
    assert_eq!(res.status, 200, "{:?}", res.body);
    assert_eq!(res.body["newEventsCount"], 0, "{:?}", res.body);
    assert_eq!(res.body["newEvents"], json!([]));
    let events = state.db.list_sync_events(200);
    assert!(
        !events.iter().any(|e| e["event_type"] == "NEW_REPLY"),
        "{events:?}"
    );
    let status = read_state_status(&state.db);
    assert!(status["recent"].as_array().unwrap().is_empty(), "{status}");

    let job = state
        .db
        .match_platform_chat("boss", "api-thread-1", "", "")
        .unwrap();
    let id = job["id"].as_i64().unwrap();
    let msgs = job["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["time_precision"], "exact");
    let yesterday = (Local::now().date_naive() - Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();
    assert_eq!(msgs[0]["msg_date"], yesterday);
    assert_eq!(job["last_message_date"], yesterday);
    assert_eq!(job["last_message_precision"], "exact");

    // /api/jobs/:id/chat/sync returns the updated job and dedups "昨天" preview.
    let chat_sync = dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{id}/chat/sync"),
        &json!({"profileId": "Profile 1", "skipAdvice": true}).to_string(),
    )
    .await;
    assert_eq!(chat_sync.status, 200, "{:?}", chat_sync.body);
    assert_eq!(chat_sync.body["ok"], true);
    assert_eq!(chat_sync.body["job"]["id"], id);
    assert_eq!(chat_sync.body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        chat_sync.body["job"]["chat_messages"],
        state.db.get_job_by_id(id).unwrap()["chat_messages"]
    );

    // /api/jobs/:id/sync-chat also returns job for immediate re-ordering.
    let single_sync = dispatch(
        state.clone(),
        "POST",
        &format!("/api/jobs/{id}/sync-chat"),
        &json!({"profileId": "Profile 1"}).to_string(),
    )
    .await;
    assert_eq!(single_sync.status, 200, "{:?}", single_sync.body);
    assert_eq!(single_sync.body["ok"], true);
    assert_eq!(single_sync.body["job"]["id"], id);
    assert_eq!(single_sync.body["messages"].as_array().unwrap().len(), 1);

    // Pure merge helper with explicit ref time keeps the exact epoch timestamp
    // when a "昨天" preview arrives on the next day.
    let ref_local = local_at(2026, 12, 29, 9, 13, 0);
    let existing = vec![json!({
        "sender": "HR",
        "time": combine_date_hhmm_ms("2026-12-28", "19:22").unwrap().to_string(),
        "text": "您好，方便发一份简历吗？"
    })];
    let merged = merge_chat_messages_at(
        &existing,
        &[json!({"sender":"HR","time":"昨天","text":"您好，方便发一份简历吗？","preview":true})],
        ref_local,
    );
    assert_eq!(merged.len(), 1);
    assert_eq!(
        merged[0]["time"],
        combine_date_hhmm_ms("2026-12-28", "19:22").unwrap().to_string()
    );

    let _ = today_date_str();
}

#[test]
fn existing_job_incremental_backfill_of_yesterday_hr_reply_emits_no_active_event() {
    let tmp = TempDir::new("existing-hist");
    let db = Database::open_in_dir(tmp.path()).unwrap();
    let yesterday = (Local::now().date_naive() - Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();
    let yest_ms = combine_date_hhmm_ms(&yesterday, "17:27").unwrap();
    // Pre-existing job created earlier when greeting was sent (so is_new_record == false).
    seed_boss_job(
        &db,
        "boss-existing-hist-1",
        "虚构既有岗位公司",
        json!([{"id": "m0", "sender": "ME", "time": (yest_ms - 600_000).to_string(), "text": "您好"}]),
    );
    let item = normalize_boss_chat_item(&json!({
        "external_id": "boss-existing-hist-1",
        "company_name": "虚构既有岗位公司",
        "job_title": "虚构测试工程师",
        "boss_stage": "CHATTING",
        "unread_count": 1,
        "hr_replied": true,
        "last_msg": "昨天已看过简历，暂不匹配",
        "last_msg_at": "昨天",
        "thread": {
            "contextComplete": true,
            "messages": [
                {"id": "m0", "sender": "ME", "time": (yest_ms - 600_000).to_string(), "text": "您好"},
                {"id": "m1", "sender": "HR", "time": yest_ms.to_string(), "text": "昨天已看过简历，暂不匹配"}
            ]
        }
    }));
    let res = reconcile_platform_items_with_mode(&db, "boss", &[item], "Profile 1", "incremental");
    assert_eq!(res["newEvents"], json!([]), "existing job yesterday reply must not emit active NEW_REPLY: {res}");
    let events = db.list_sync_events(50);
    for ev in &events {
        if ev["event_type"] == "NEW_REPLY" {
            assert_eq!(ev["payload"]["historical"], json!(true));
            assert_eq!(ev["notified"], json!(true));
        }
    }
}

#[tokio::test]
async fn repair_chat_times_api_supports_dry_run_non_adjacent_preview_and_dialogue_summary() {
    let tmp = TempDir::new("repair-api");
    let state = open_state(tmp.path());
    let today = Local::now().date_naive();
    let yesterday = (today - Duration::days(1)).format("%Y-%m-%d").to_string();
    let exact_ms = combine_date_hhmm_ms(&yesterday, "09:12").unwrap();
    let job_id = seed_boss_job(
        &state.db,
        "boss-repair-api-1",
        "虚构API修复公司",
        json!([
            {"sender": "HR", "time": "09:12", "text": "先推荐简历哈", "preview": true},
            {"sender": "ME", "time": (exact_ms - 60_000).to_string(), "text": "好的"},
            {"id": "real-hr-1", "sender": "HR", "time": exact_ms.to_string(), "text": "先推荐简历哈"},
            {"sender": "SYSTEM", "time": "", "text": "对方已查看您的附件简历"}
        ]),
    );
    // Dry run reports change without mutating DB.
    let dry = dispatch(
        state.clone(),
        "POST",
        "/api/deliveries/repair-chat-times",
        &json!({"dryRun": true}).to_string(),
    )
    .await;
    assert_eq!(dry.status, 200, "{:?}", dry.body);
    assert_eq!(dry.body["dryRun"], true);
    assert_eq!(dry.body["changed"], 1);
    assert_eq!(
        state.db.get_job_by_id(job_id).unwrap()["chat_messages"]
            .as_array()
            .unwrap()
            .len(),
        4
    );

    // Real repair removes non-adjacent superseded preview and summarizes last ME/HR dialogue (not trailing SYSTEM).
    let run = dispatch(
        state.clone(),
        "POST",
        "/api/deliveries/repair-chat-times",
        &json!({"dryRun": false}).to_string(),
    )
    .await;
    assert_eq!(run.status, 200, "{:?}", run.body);
    assert_eq!(run.body["dryRun"], false);
    assert_eq!(run.body["changed"], 1);
    let after = state.db.get_job_by_id(job_id).unwrap();
    let msgs = after["chat_messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 3, "non-adjacent preview should be removed: {msgs:?}");
    assert_eq!(after["last_message_precision"], "exact");
    assert_eq!(after["last_message_date"], yesterday);
    assert_eq!(after["last_message_at_ms"], exact_ms);

    // Second run is idempotent.
    let again = dispatch(
        state.clone(),
        "POST",
        "/api/deliveries/repair-chat-times",
        &json!({"dryRun": false}).to_string(),
    )
    .await;
    assert_eq!(again.status, 200);
    assert_eq!(again.body["changed"], 0);
}
