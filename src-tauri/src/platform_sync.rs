use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

use crate::db::{normalize_company_name, now_iso, Database, DEFAULT_PROFILE_ID, PLATFORM_DEFS};
use crate::ego::{
    make_short_sha1_id, parse_marked_json, run_ego_script_in_slot, SlotManager, SYNC_BOSS_CHATS_JS,
    SYNC_EMAIL163_JS, SYNC_JOB51_JS, SYNC_NOWCODER_JS, SYNC_ZHAOPIN_JS,
};

pub fn normalize_platform(raw: &str) -> String {
    match raw.trim().to_lowercase().as_str() {
        "zhaopin" | "智联" | "智联招聘" => "zhaopin".to_string(),
        "job51" | "51job" | "前程无忧" => "job51".to_string(),
        "nowcoder" | "牛客" | "牛客网" => "nowcoder".to_string(),
        "liepin" | "猎聘" | "猎聘网" => "liepin".to_string(),
        "email163" | "email_163" | "163" | "163邮箱" => "email163".to_string(),
        "official" | "官网" | "ats" | "网申" | "内推" => "official".to_string(),
        _ => "boss".to_string(),
    }
}

pub fn platform_label(plat: &str) -> &'static str {
    let norm = normalize_platform(plat);
    if norm == "official" {
        return "官网 / ATS";
    }
    if norm == "liepin" {
        return "猎聘";
    }
    for d in PLATFORM_DEFS {
        if d.platform == norm {
            return d.label;
        }
    }
    "Boss直聘"
}

/// What a sync script's `status` means for the daily breaker.
/// Only a real auth/verification failure may trip it; a page that is merely not ready is a skip.
pub fn classify_sync_status(status: &str) -> &'static str {
    match status {
        "AUTH_EXPIRED" | "VERIFICATION_REQUIRED" => "BREAKER",
        "NOT_READY" => "SKIP",
        "OK" => "OK",
        _ => "ERROR",
    }
}

fn status_rank(st: &str) -> i32 {
    match st {
        "NEW" | "SKIPPED" => 0,
        "DRAFT" => 1,
        "DELIVERED" | "CONTACTED" => 2,
        "REPLIED" => 3,
        "REJECTED" => 4,
        "INTERVIEW" => 5,
        _ => 0,
    }
}

pub fn should_advance_status(prev_status: &str, next_status: &str) -> bool {
    status_rank(next_status) > status_rank(prev_status)
}

pub fn make_dedup_key(parts: &[&str]) -> String {
    let raw = parts.join("|");
    make_short_sha1_id("evt", &raw)
}

pub fn normalize_boss_chat_item(ch: &Value) -> Value {
    let stage = ch.get("boss_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = ch.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
    let hr_replied = ch.get("hr_replied").and_then(|v| v.as_bool()).unwrap_or(false);

    let mapped_status = if stage == "INTERVIEW" {
        "INTERVIEW"
    } else if stage == "NOT_INTERESTED" {
        "REJECTED"
    } else if hr_replied || unread > 0 {
        "REPLIED"
    } else {
        "DELIVERED"
    };

    let stage_label = match stage {
        "INTERVIEW" => "有面试",
        "EXCHANGED" => "有交换",
        "NOT_INTERESTED" => "不感兴趣",
        "NEW_GREET" => "新招呼",
        "CHATTING" => "沟通中",
        "" => "沟通中",
        other => other,
    };

    let cname = ch.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let rname = ch.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("HR").trim();
    let ext_raw = ch.get("external_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ext_id = if ext_raw.is_empty() {
        format!("boss-chat::{}::{}", if cname.is_empty() { "unknown" } else { cname }, rname)
    } else {
        ext_raw.to_string()
    };

    let job_url = if !ext_raw.is_empty() {
        format!("https://www.zhipin.com/job_detail/{ext_raw}.html")
    } else {
        "https://www.zhipin.com/web/geek/chat".to_string()
    };

    json!({
        "platform": "boss",
        "thread": ch["thread"],
        "external_id": ext_id,
        "company_name": cname,
        "job_title": ch.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "salary_range": ch.get("salary_range").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "city": ch.get("city").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "recruiter_name": rname,
        "job_url": job_url,
        "boss_stage": stage,
        "platform_stage": stage_label,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": hr_replied,
        "last_msg": ch.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "last_msg_at": "最新",
        "last_sender": if hr_replied { "HR" } else { "ME" },
        "raw_text": ch.get("raw_text").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "external_meta": { "relation_type": ch.get("relation_type").and_then(|v| v.as_i64()).unwrap_or(0) }
    })
}

pub fn normalize_zhaopin_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let job_num = it.get("job_number").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
    // The script reports who wrote the last message; never assume HR when it is unknown.
    let last_sender = it.get("last_sender").and_then(|v| v.as_str()).unwrap_or("UNKNOWN");

    let hay = if last_sender == "HR" {
        format!("{stage_text} {last_msg}")
    } else {
        stage_text.to_string()
    };
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"面试邀约|邀请面试|安排面试|约面|视频面试|现场面试").unwrap().is_match(&hay) {
        ("INTERVIEW", if stage_text.is_empty() { "面试邀约" } else { stage_text }, "INTERVIEW")
    } else if Regex::new(r"不合适|已结束|停止招聘|暂不匹配|已招满").unwrap().is_match(&hay) {
        ("REJECTED", if stage_text.is_empty() { "不合适" } else { stage_text }, "NOT_INTERESTED")
    } else if last_sender == "HR" || Regex::new(r"HR回复|有意向|沟通中|发来消息").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR已回复" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"被查看|已查看").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历被查看" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已投递" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !job_num.is_empty() {
        format!("zhaopin:{job_num}")
    } else {
        make_short_sha1_id("zhaopin", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    json!({
        "platform": "zhaopin",
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "智联沟通岗位" } else { jtitle },
        "recruiter_name": it.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://i.zhaopin.com/im?refcode=4019"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": last_sender == "HR",
        "last_msg": last_msg,
        "last_msg_at": it.get("last_msg_at").and_then(|v| v.as_str()).unwrap_or("最新"),
        "last_sender": last_sender,
        "external_meta": { "source": it.get("source").and_then(|v| v.as_str()).unwrap_or("im") }
    })
}

pub fn normalize_job51_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jid = it.get("job_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);

    let hay = format!("{stage_text} {last_msg}");
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"面试邀请|邀请面试|安排面试|已约面").unwrap().is_match(&hay) {
        ("INTERVIEW", if stage_text.is_empty() { "面试邀请" } else { stage_text }, "INTERVIEW")
    } else if Regex::new(r"不合适|已结束|停止招聘|未通过").unwrap().is_match(&hay) {
        ("REJECTED", if stage_text.is_empty() { "不合适" } else { stage_text }, "NOT_INTERESTED")
    } else if unread > 0 || Regex::new(r"有意向|HR回复|沟通中|发来消息|感兴趣").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR有意向/回复" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"被查看|已查看|谁看过我").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历已被查看" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已申请" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !jid.is_empty() {
        format!("job51:{jid}")
    } else {
        make_short_sha1_id("job51", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    json!({
        "platform": "job51",
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "51job投递岗位" } else { jtitle },
        "recruiter_name": it.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim(),
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://i.51job.com/userset/my_apply.php"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": mapped_status == "REPLIED" || mapped_status == "INTERVIEW",
        "last_msg": last_msg,
        "last_msg_at": "最新",
        "last_sender": if unread > 0 { "HR" } else { "SYSTEM" },
        "external_meta": { "source": it.get("source").and_then(|v| v.as_str()).unwrap_or("my_apply"), "raw_job_id": jid }
    })
}

pub fn normalize_nowcoder_item(it: &Value) -> Value {
    let cname = it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jtitle = it.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let jid = it.get("job_id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stage_text = it.get("stage_text").and_then(|v| v.as_str()).unwrap_or("").trim();
    let last_msg = it.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
    let unread = it.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);

    let hay = format!("{stage_text} {last_msg}");
    let (mapped_status, plat_stage, boss_stage) = if Regex::new(r"面试|约面|笔试|测评|Offer|录用").unwrap().is_match(&hay) {
        ("INTERVIEW", if stage_text.is_empty() { "笔试/面试进展" } else { stage_text }, "INTERVIEW")
    } else if Regex::new(r"不合适|流程结束|已淘汰|未通过|已终止").unwrap().is_match(&hay) {
        ("REJECTED", if stage_text.is_empty() { "流程结束" } else { stage_text }, "NOT_INTERESTED")
    } else if unread > 0 || Regex::new(r"HR回复|私信|已通过初筛|简历通过|进入下一轮").unwrap().is_match(&hay) {
        ("REPLIED", if stage_text.is_empty() { "HR已回复/初筛通过" } else { stage_text }, "CHATTING")
    } else if Regex::new(r"已查看|处理中|筛选中|简历待处理|待处理").unwrap().is_match(&hay) {
        ("DELIVERED", if stage_text.is_empty() { "简历筛选中" } else { stage_text }, "CHATTING")
    } else {
        ("DELIVERED", if stage_text.is_empty() { "已投递" } else { stage_text }, "CHATTING")
    };

    let ext_id = if !jid.is_empty() {
        format!("nowcoder:{jid}")
    } else {
        make_short_sha1_id("nowcoder", &format!("{}|{}", cname.to_lowercase(), jtitle.to_lowercase()))
    };

    json!({
        "platform": "nowcoder",
        "external_id": ext_id,
        "company_name": cname,
        "job_title": if jtitle.is_empty() { "牛客投递岗位" } else { jtitle },
        "job_url": it.get("job_url").and_then(|v| v.as_str()).unwrap_or("https://www.nowcoder.com/jobs/mine/deliver"),
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": unread,
        "hr_replied": mapped_status == "REPLIED" || mapped_status == "INTERVIEW",
        "last_msg": last_msg,
        "last_msg_at": "最新",
        "last_sender": if unread > 0 { "HR" } else { "SYSTEM" },
        "external_meta": { "source": "deliver", "raw_job_id": jid }
    })
}

pub fn classify_recruit_email(mail: &Value) -> Option<Value> {
    let subject = mail.get("subject").and_then(|v| v.as_str()).unwrap_or("").trim();
    let sender = mail.get("sender").and_then(|v| v.as_str()).unwrap_or("").trim();
    let snippet = mail.get("snippet").and_then(|v| v.as_str()).unwrap_or("").trim();
    let hay = format!("{sender} {subject} {snippet}");

    let re_signal = Regex::new(r"(?i)面试|笔试|测评|初筛|复试|终面|一面|二面|HR面|\boffer\b|录用|简历|应聘|招聘|职位|岗位|测试|开发|北森|beisen|moka|mokahr|飞书招聘|feishu|牛客|nowcoder|智联|zhaopin|前程无忧|51job|拉勾|boss直聘|猎聘").unwrap();
    let re_noise = Regex::new(r"验证码|登录提醒|账单|信用卡|快递|外卖|促销|会员到期|活动推荐|广告").unwrap();
    let re_dev_ci_noise = Regex::new(r"(?i)notifications@github\.com|github actions|workflow run|run failed:|run succeeded:|\[[^\]]+/[^\]]+\]\s*(?:run |release |pr |issue )|offerrouter").unwrap();

    if re_dev_ci_noise.is_match(&hay) {
        return None;
    }
    if re_noise.is_match(subject) && !re_signal.is_match(subject) {
        return None;
    }
    if !re_signal.is_match(&hay) {
        return None;
    }

    let re_int = Regex::new(r"(?i)面试邀请|邀请面试|面试邀约|邀约面试|约面|安排面试|视频面试|现场面试|面试通知|一面|二面|终面|笔试邀请|在线笔试|在线测评|\boffer\b|录用通知").unwrap();
    let re_rej = Regex::new(r"感谢您的投递|暂不匹配|未能通过|遗憾通知|暂不合适|停止招聘|不予录用|人才库").unwrap();

    let (mapped_status, plat_stage, boss_stage) = if re_int.is_match(&hay) {
        ("INTERVIEW", if hay.contains("笔试") || hay.contains("测评") { "笔试/测评通知" } else { "面试邀约邮件" }, "INTERVIEW")
    } else if re_rej.is_match(&hay) {
        ("REJECTED", "邮件拒信/暂不匹配", "NOT_INTERESTED")
    } else {
        ("REPLIED", "邮件回复", "CHATTING")
    };

    let re_angle = Regex::new(r"<[^>]+>").unwrap();
    let clean_sender = re_angle.replace_all(sender, "").trim().to_string();
    let ext_id = make_short_sha1_id("email163", &format!("{}|{}", sender.to_lowercase(), subject.to_lowercase()));

    let title_short: String = subject.chars().take(60).collect();
    Some(json!({
        "platform": "email163",
        "external_id": ext_id,
        "company_name": if clean_sender.is_empty() { "163招聘来信" } else { &clean_sender },
        "job_title": if subject.is_empty() { "官网/ATS 邮件通知" } else { &title_short },
        "recruiter_name": sender.chars().take(50).collect::<String>(),
        "job_url": "https://mail.163.com/",
        "platform_stage": plat_stage,
        "boss_stage": boss_stage,
        "mapped_status": mapped_status,
        "unread_count": if mail.get("unread").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 },
        "hr_replied": true,
        "last_msg": format!("[邮件] {}{}", subject, if snippet.is_empty() { String::new() } else { format!(" — {}", snippet.chars().take(100).collect::<String>()) }),
        "last_msg_at": mail.get("date").and_then(|v| v.as_str()).unwrap_or("最新"),
        "last_sender": "HR",
        "external_meta": { "source": "inbox", "sender": sender, "subject": subject },
    }))
}

pub fn reconcile_platform_items(
    db: &Database,
    platform: &str,
    items: &[Value],
    profile_id: &str,
) -> Value {
    let plat = normalize_platform(platform);
    let sync_ts = now_iso();
    let mut synced_count = 0usize;
    let mut updated_count = 0usize;
    let mut matched_companies: HashSet<String> = HashSet::new();
    let mut matched_job_ids: Vec<i64> = Vec::new();
    let mut updated_job_ids: Vec<i64> = Vec::new();
    let mut new_events: Vec<Value> = Vec::new();
    let existing_logs = db.list_delivery_logs(300);

    for item in items {
        let cname = item.get("company_name").and_then(|v| v.as_str()).unwrap_or("").trim();
        let jtitle = item.get("job_title").and_then(|v| v.as_str()).unwrap_or("").trim();
        if cname.is_empty() && jtitle.is_empty() {
            continue;
        }
        let ext_id = item.get("external_id").and_then(|v| v.as_str()).unwrap_or("").trim();
        let mapped_status = item.get("mapped_status").and_then(|v| v.as_str()).unwrap_or("DELIVERED");
        let last_msg = item.get("last_msg").and_then(|v| v.as_str()).unwrap_or("").trim();
        let last_msg_at = item.get("last_msg_at").and_then(|v| v.as_str()).unwrap_or("最新");
        let last_sender = item.get("last_sender").and_then(|v| v.as_str()).unwrap_or(if plat == "zhaopin" { "UNKNOWN" } else { "HR" });
        let unread_count = item.get("unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
        let hr_replied = item.get("hr_replied").and_then(|v| v.as_bool()).unwrap_or(false);
        let next_plat_stage = item.get("platform_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
        let next_boss_stage = item.get("boss_stage").and_then(|v| v.as_str()).unwrap_or("").trim();
        let recruiter_name = item.get("recruiter_name").and_then(|v| v.as_str()).unwrap_or("").trim();

        let existing = if plat == "boss" && item["thread"].is_object() && !ext_id.is_empty() {
            db.get_jobs(&Default::default()).into_iter()
                .find(|j| j["platform"] == "boss" && j["external_id"] == ext_id)
        } else {
            db.pick_best_matched_job_for_chat(cname, jtitle)
        };
        let is_new_record = existing.is_none();

        let mj = if let Some(j) = existing {
            j
        } else {
            let new_job = json!({
                "external_id": if ext_id.is_empty() { Value::Null } else { json!(ext_id) },
                "platform": plat,
                "job_title": if jtitle.is_empty() { format!("{}岗位", platform_label(&plat)) } else { jtitle.to_string() },
                "company_name": if cname.is_empty() { platform_label(&plat).to_string() } else { cname.to_string() },
                "normalized_company": normalize_company_name(cname),
                "salary_range": item.get("salary_range").and_then(|v| v.as_str()).unwrap_or(""),
                "city": item.get("city").and_then(|v| v.as_str()).unwrap_or(""),
                "recruiter_name": recruiter_name,
                "job_url": item.get("job_url").and_then(|v| v.as_str()).unwrap_or(""),
                "source_profile_id": profile_id,
                "assigned_profile_id": profile_id,
                "zone": "GREEN",
                "risk_score": 15,
                "recommended_track": "主账号投递",
                "filter_status": "CHAT_ONLY",
                "filter_reason": format!("从 {} 历史记录同步", platform_label(&plat)),
                "status": mapped_status,
                "boss_stage": next_boss_stage,
                "platform_stage": next_plat_stage,
                "boss_unread_count": unread_count,
                "external_meta": item.get("external_meta").cloned().unwrap_or(json!({})),
                "last_synced_at": sync_ts,
            });
            let Ok((new_id, _)) = db.upsert_job(&new_job) else {
                continue;
            };
            let Some(inserted) = db.get_job_by_id(new_id) else {
                continue;
            };
            inserted
        };

        let job_id = mj.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let prev_status = mj.get("status").and_then(|v| v.as_str()).unwrap_or("NEW");
        let prev_stage = mj.get("platform_stage").and_then(|v| v.as_str()).unwrap_or("");
        let prev_unread = mj.get("boss_unread_count").and_then(|v| v.as_i64()).unwrap_or(0);
        let prev_msgs = mj
            .get("chat_messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut next_msgs = prev_msgs.clone();
        let thread = &item["thread"];
        let detailed = plat == "boss" && thread.is_object();
        let mut incoming = Vec::new();
        if detailed {
            let rows = thread["messages"].as_array().cloned().unwrap_or_default();
            let same = |a: &Value, b: &Value| a["id"].as_str().is_some_and(|id| !id.is_empty())
                && a["id"] == b["id"] && a["peer"] == b["peer"];
            let cursor = prev_msgs.iter().rev().find_map(|old| rows.iter().position(|m| same(old, m)));
            let start = cursor.map(|i| i + 1).unwrap_or_else(|| {
                // First snapshot: include the whole latest exchange for review only.
                rows.iter().rposition(|m| m["sender"] == "ME").map_or(0, |i| i + 1)
            });
            let start = if cursor.is_none() && unread_count == 0 {
                if hr_replied && !prev_msgs.is_empty() && prev_msgs.last().is_some_and(|m| m["text"] != last_msg) {
                    start
                } else {
                    rows.len()
                }
            } else { start };
            for m in &rows[start..] {
                if (m["sender"] == "HR" || m["kind"] == "resume_request")
                    && !prev_msgs.iter().any(|old| same(old, m)) {
                    incoming.push(m.clone());
                }
            }
            if thread["contextComplete"] == true && !rows.is_empty() {
                next_msgs = rows;
            } else {
                for m in rows {
                    if let Some(old) = next_msgs.iter_mut().find(|old| same(old, &m)) {
                        *old = m;
                    } else if m["id"].as_str().is_some_and(|id| !id.is_empty()) {
                        next_msgs.push(m);
                    }
                }
            }
        } else if !last_msg.is_empty() {
            let last_saved_text = next_msgs
                .last()
                .and_then(|m| m.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            // A preview can later be verified as an HR bubble with identical text.
            let verified_hr = plat == "zhaopin" && last_sender == "HR"
                && next_msgs.last().is_some_and(|m| m["sender"] != "HR");
            if last_saved_text != last_msg || verified_hr {
                next_msgs.push(json!({
                    "sender": last_sender,
                    "text": last_msg,
                    "time": last_msg_at,
                }));
            }
        }

        let status_advance = should_advance_status(prev_status, mapped_status);
        let next_status = if status_advance { mapped_status } else { prev_status };

        let mut patch = Map::new();
        patch.insert("assigned_profile_id".to_string(), json!(profile_id));
        patch.insert("boss_unread_count".to_string(), json!(unread_count));
        patch.insert("last_synced_at".to_string(), json!(sync_ts));
        if status_advance {
            patch.insert("status".to_string(), json!(next_status));
        }
        if next_msgs != prev_msgs {
            patch.insert("chat_messages".to_string(), json!(next_msgs));
        }
        if !next_boss_stage.is_empty() {
            patch.insert("boss_stage".to_string(), json!(next_boss_stage));
        }
        if !next_plat_stage.is_empty() {
            patch.insert("platform_stage".to_string(), json!(next_plat_stage));
        }
        let _ = db.update_job_fields(job_id, &patch);

        let mj_cname = mj.get("company_name").and_then(|v| v.as_str()).unwrap_or(cname);
        let mj_jtitle = mj.get("job_title").and_then(|v| v.as_str()).unwrap_or(jtitle);
        matched_companies.insert(format!("{mj_cname}·{mj_jtitle}"));
        if job_id > 0 && !matched_job_ids.contains(&job_id) {
            matched_job_ids.push(job_id);
        }
        let changed_this_round = is_new_record
            || next_msgs != prev_msgs
            || status_advance
            || unread_count != prev_unread
            || (!next_plat_stage.is_empty() && next_plat_stage != prev_stage);

        let existing_log = existing_logs
            .iter()
            .find(|l| l.get("job_id").and_then(|v| v.as_i64()) == Some(job_id));
        let detail_text = format!(
            "从{}同步：{}{}{}",
            platform_label(&plat),
            if !recruiter_name.is_empty() { recruiter_name } else if !next_plat_stage.is_empty() { next_plat_stage } else { "动态更新" },
            if hr_replied { "（HR已回复）" } else { "" },
            if last_msg.is_empty() { String::new() } else { format!(" · 「{}」", last_msg.chars().take(48).collect::<String>()) }
        );
        if existing_log.is_none() {
            let _ = db.insert_delivery_log(&json!({
                "job_id": job_id,
                "company_name": mj_cname,
                "job_title": mj_jtitle,
                "track_key": "primary",
                "profile_id": profile_id,
                "platform": plat,
                "action": if plat == "boss" { "BOSS_HISTORY_SYNC" } else { "PLATFORM_SYNC" },
                "greeting_text": last_msg,
                "text_sent": next_status != "DRAFT",
                "image_sent": false,
                "image_status": "NONE",
                "status": if next_status == "DRAFT" { "DRAFT" } else { "SENT" },
                "detail": detail_text,
            }));
            synced_count += 1;
            if job_id > 0 && !updated_job_ids.contains(&job_id) {
                updated_job_ids.push(job_id);
            }
        } else {
            updated_count += 1;
            if changed_this_round && job_id > 0 && !updated_job_ids.contains(&job_id) {
                updated_job_ids.push(job_id);
            }
        }

        let mut emit_evt = |event_type: &str, sig: &str, summary: String| {
            let dkey = make_dedup_key(&[&plat, &job_id.to_string(), event_type, sig]);
            let mut evt = json!({
                "platform": plat,
                "job_id": job_id,
                "event_type": event_type,
                "dedup_key": dkey,
                "company_name": mj_cname,
                "job_title": mj_jtitle,
                "summary": summary,
                "payload": {
                    "platform": plat,
                    "platform_label": platform_label(&plat),
                    "status": next_status,
                    "platform_stage": next_plat_stage,
                    "unread_count": unread_count,
                    "contextComplete": thread["contextComplete"] == true,
                    "truncated": thread["contextComplete"] != true,
                    "reason": thread["reason"],
                    "autoReplyAllowed": false,
                }
            });
            if let Some(id) = db.insert_sync_event_with_id(&evt).unwrap_or(None) {
                evt["id"] = json!(id);
                new_events.push(evt);
            }
        };

        if detailed {
            for msg in &incoming {
                let text = msg["text"].as_str().unwrap_or("");
                let sig = format!("{}:{}:{}:{}", profile_id, ext_id, msg["peer"], msg["id"]);
                emit_evt("NEW_REPLY", &sig, format!("【BOSS】{mj_cname} · {mj_jtitle} {}：{}",
                    if msg["kind"] == "resume_request" { "索要简历" } else { "收到新回复" }, text));
            }
            if thread["contextComplete"] != true && (unread_count > 0 || !incoming.is_empty() || is_new_record) {
                emit_evt("CHECK_HISTORY", &format!("{ext_id}:{last_msg}:{unread_count}:{}",thread["reason"]),
                    format!("【BOSS】{mj_cname} · {mj_jtitle} 会话未核全，需人工查看。列表预览：{last_msg}"));
            }
        }
        if next_status == "INTERVIEW" && prev_status != "INTERVIEW" {
            emit_evt(
                "INTERVIEW_INVITE",
                &format!("{next_plat_stage}:{}", last_msg.chars().take(40).collect::<String>()),
                format!("【{}】{} · {} 收到面试/笔试进展（{}）", platform_label(&plat), mj_cname, mj_jtitle, next_plat_stage),
            );
        } else if !detailed && next_msgs.len() > prev_msgs.len() && last_sender == "HR" {
            emit_evt(
                "NEW_REPLY",
                &last_msg.chars().take(80).collect::<String>(),
                format!("【{}】{} · {} 收到新回复：{}", platform_label(&plat), mj_cname, mj_jtitle, last_msg.chars().take(70).collect::<String>()),
            );
        } else if unread_count > prev_unread || (plat == "zhaopin" && is_new_record && unread_count > 0) {
            emit_evt(
                "UNREAD_INCREASED",
                &format!("{prev_unread}->{unread_count}"),
                format!("【{}】{} 未读消息增加至 {} 条", platform_label(&plat), mj_cname, unread_count),
            );
        } else if !next_plat_stage.is_empty() && next_plat_stage != prev_stage && !is_new_record {
            emit_evt(
                "STAGE_CHANGE",
                &format!("{prev_stage}->{next_plat_stage}"),
                format!("【{}】{} · {} 进度变更为「{}」", platform_label(&plat), mj_cname, mj_jtitle, next_plat_stage),
            );
        }
    }

    json!({
        "syncedCount": synced_count,
        "updatedCount": updated_count,
        "matchedCompanies": matched_companies.into_iter().collect::<Vec<_>>(),
        "matchedJobIds": matched_job_ids,
        "updatedJobIds": updated_job_ids,
        "newEvents": new_events,
    })
}

pub async fn sync_platforms<F>(
    db: &Database,
    slots: &SlotManager,
    platforms: &[String],
    mode: &str,
    profile_id_opt: Option<&str>,
    skip_broken: bool,
    mut on_log: F,
) -> Value
where
    F: FnMut(&str),
{
    let settings = db.get_settings();
    let custom_bin = settings.get("ego_browser_path").map(|s| s.as_str()).unwrap_or("");
    let active_profile = profile_id_opt
        .map(String::from)
        .or_else(|| settings.get("active_profile_id").cloned())
        .unwrap_or_else(|| DEFAULT_PROFILE_ID.to_string());
    let hand_off_on_verify = mode != "scheduled";
    let kind = if mode == "scheduled" { "PATROL" } else { "INTERACTIVE" };
    let today = crate::db::today_date_str();

    let target_list: Vec<String> = if platforms.is_empty() {
        PLATFORM_DEFS.iter().map(|d| d.platform.to_string()).collect()
    } else {
        platforms.iter().map(|p| normalize_platform(p)).collect()
    };

    let states = db.get_platform_sync_states();
    let mut platform_results = Map::new();
    let mut skipped_broken: Vec<Value> = Vec::new();
    let mut all_new_events: Vec<Value> = Vec::new();
    let mut all_updated_job_ids: Vec<i64> = Vec::new();

    struct PlatformSyncJob {
        plat: String,
        prof: String,
        scope: String,
        label: String,
        script: &'static str,
        args: Value,
    }

    let mut pending_jobs: Vec<PlatformSyncJob> = Vec::new();
    for plat in target_list {
        let state_row = states
            .iter()
            .find(|s| s.get("platform").and_then(|v| v.as_str()) == Some(&plat));
        let breaker_active = state_row
            .and_then(|s| s.get("breaker_active"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        if skip_broken && breaker_active {
            let reason = state_row
                .and_then(|s| s.get("breaker_reason"))
                .and_then(|v| v.as_str())
                .unwrap_or("今日已触发安全验证");
            skipped_broken.push(json!({ "platform": plat, "reason": reason }));
            platform_results.insert(
                plat.clone(),
                json!({ "status": "SKIPPED_BROKEN", "message": reason }),
            );
            continue;
        }

        let prof = state_row
            .and_then(|s| s.get("profile_id"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&active_profile)
            .to_string();

        let (script, args) = match plat.as_str() {
            "boss" => (
                SYNC_BOSS_CHATS_JS,
                json!({ "profileId": prof, "maxItems": 60, "handOffOnVerify": hand_off_on_verify }),
            ),
            "zhaopin" => (
                SYNC_ZHAOPIN_JS,
                json!({ "profileId": prof, "handOffOnVerify": hand_off_on_verify }),
            ),
            "job51" => (
                SYNC_JOB51_JS,
                json!({ "profileId": prof, "handOffOnVerify": hand_off_on_verify }),
            ),
            "nowcoder" => (
                SYNC_NOWCODER_JS,
                json!({
                    "profileId": prof,
                    "handOffOnVerify": hand_off_on_verify,
                    "deliverUrl": settings.get("nowcoder_deliver_url").map(|s| s.as_str()).unwrap_or("https://www.nowcoder.com/jobs/mine/deliver")
                }),
            ),
            "email163" => (
                SYNC_EMAIL163_JS,
                json!({ "profileId": prof, "handOffOnVerify": hand_off_on_verify }),
            ),
            _ => continue,
        };

        // Keep Boss bound to the account scope (serial with Boss patrol/deliver), while allowing
        // independent platforms to run concurrently under SlotManager's global Semaphore(2).
        let scope = if plat == "boss" {
            prof.clone()
        } else {
            format!("{plat}:{prof}")
        };
        let label = format!("只读同步 {}", platform_label(&plat));
        pending_jobs.push(PlatformSyncJob {
            plat,
            prof,
            scope,
            label,
            script,
            args,
        });
    }

    let (log_tx, mut log_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let work_fut = async {
        let futs = pending_jobs.into_iter().map(|job| {
            let tx = log_tx.clone();
            async move {
                let _ = tx.send(format!("正在同步【{}】...", platform_label(&job.plat)));
                let sync_start = now_iso();
                let run_res = run_ego_script_in_slot(
                    slots,
                    &job.scope,
                    &job.label,
                    kind,
                    custom_bin,
                    job.script,
                    job.args,
                    75,
                    |l| {
                        let _ = tx.send(l.to_string());
                    },
                )
                .await;

                let (parsed, aborted) = match run_res {
                    Ok((_combined, _, true)) => (Err("任务已取消".to_string()), true),
                    Ok((combined, _, false)) => (parse_marked_json(&combined), false),
                    Err(e) => (Err(e), false),
                };
                (job.plat, job.prof, sync_start, parsed, aborted)
            }
        });
        let outcomes = futures_util::future::join_all(futs).await;
        drop(log_tx);
        outcomes
    };
    let drain_fut = async {
        while let Some(line) = log_rx.recv().await {
            on_log(&line);
        }
    };
    let (outcomes, ()) = futures_util::join!(work_fut, drain_fut);

    for (plat, prof, sync_start, parsed, aborted) in outcomes {
        if aborted {
            platform_results.insert(
                plat.clone(),
                json!({ "status": "ABORTED", "message": "同步已取消" }),
            );
            continue;
        }
        match parsed {
            Ok(res) => {
                let status = res.get("status").and_then(|v| v.as_str()).unwrap_or("ERROR");
                // A page that is merely not ready (still loading, or the browser was busy) is not
                // an auth failure: skip this round without tripping the daily breaker.
                if classify_sync_status(status) == "SKIP" {
                    let msg = res
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("页面未就绪，本轮跳过");
                    let _ = db.update_platform_sync_state(
                        &plat,
                        &json!({ "status": status, "last_sync_at": sync_start, "last_summary": { "skipped": msg } }),
                    );
                    platform_results.insert(plat.clone(), json!({ "status": status, "message": msg }));
                    continue;
                }
                if classify_sync_status(status) == "BREAKER" {
                    let msg = res
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("需要登录或安全验证");
                    let _ = db.update_platform_sync_state(
                        &plat,
                        &json!({
                            "status": status,
                            "breaker_date": today,
                            "breaker_reason": msg,
                            "last_sync_at": sync_start,
                        }),
                    );
                    // Record the trip once per platform/day/status, matching the Node engine.
                    let brk_evt = json!({
                        "platform": plat,
                        "job_id": Value::Null,
                        "event_type": "BREAKER_TRIPPED",
                        "dedup_key": format!("breaker:{plat}:{today}:{status}"),
                        "company_name": platform_label(&plat),
                        "job_title": if status == "AUTH_EXPIRED" { "登录态失效" } else { "安全验证触发" },
                        "summary": format!("【{}】{}（已单平台熔断，不影响其他平台）", platform_label(&plat), msg),
                        "payload": {
                            "platform": plat,
                            "status": status,
                            "url": res.get("url").cloned().unwrap_or(json!("")),
                            "taskSpaceId": res.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                        }
                    });
                    if db.insert_sync_event(&brk_evt).unwrap_or(false) {
                        all_new_events.push(brk_evt);
                    }
                    platform_results.insert(
                        plat.clone(),
                        json!({
                            "status": status,
                            "message": msg,
                            "taskSpaceId": res.get("taskSpaceId").cloned().unwrap_or(Value::Null),
                            "url": res.get("url").cloned().unwrap_or(json!("")),
                        }),
                    );
                    continue;
                }
                if status != "OK" {
                    let msg = res.get("message").and_then(|v| v.as_str()).unwrap_or("同步失败");
                    let _ = db.update_platform_sync_state(
                        &plat,
                        &json!({ "status": "ERROR", "last_sync_at": sync_start, "last_summary": { "error": msg } }),
                    );
                    platform_results.insert(plat.clone(), json!({ "status": "ERROR", "message": msg }));
                    continue;
                }

                let normalized_items: Vec<Value> = match plat.as_str() {
                    "boss" => res
                        .get("chats")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(normalize_boss_chat_item).collect())
                        .unwrap_or_default(),
                    "zhaopin" => res
                        .get("items")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(normalize_zhaopin_item).collect())
                        .unwrap_or_default(),
                    "job51" => res
                        .get("items")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(normalize_job51_item).collect())
                        .unwrap_or_default(),
                    "nowcoder" => res
                        .get("items")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(normalize_nowcoder_item).collect())
                        .unwrap_or_default(),
                    "email163" => res
                        .get("inbox")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(classify_recruit_email).collect())
                        .unwrap_or_default(),
                    _ => Vec::new(),
                };

                let rec = reconcile_platform_items(db, &plat, &normalized_items, &prof);
                if let Some(evts) = rec.get("newEvents").and_then(|v| v.as_array()) {
                    all_new_events.extend(evts.clone());
                }
                if let Some(ids) = rec.get("updatedJobIds").and_then(|v| v.as_array()) {
                    for idv in ids {
                        if let Some(jid) = idv.as_i64() {
                            if !all_updated_job_ids.contains(&jid) {
                                all_updated_job_ids.push(jid);
                            }
                        }
                    }
                }

                let fetched = normalized_items.len();
                let synced = rec.get("syncedCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let updated = rec.get("updatedCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let new_ev_cnt = rec
                    .get("newEvents")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);

                let _ = db.update_platform_sync_state(
                    &plat,
                    &json!({
                        "status": "OK",
                        "breaker_date": "",
                        "breaker_reason": "",
                        "last_sync_at": sync_start,
                        "last_ok_at": now_iso(),
                        "last_summary": { "fetched": fetched, "syncedCount": synced, "updatedCount": updated, "newEventsCount": new_ev_cnt }
                    }),
                );

                platform_results.insert(
                    plat.clone(),
                    json!({
                        "status": "OK",
                        "fetched": fetched,
                        "syncedCount": synced,
                        "updatedCount": updated,
                        "new_events": new_ev_cnt,
                    }),
                );
            }
            Err(e) => {
                let _ = db.update_platform_sync_state(
                    &plat,
                    &json!({ "status": "ERROR", "last_sync_at": sync_start, "last_summary": { "error": e.clone() } }),
                );
                platform_results.insert(plat.clone(), json!({ "status": "ERROR", "message": e }));
            }
        }
    }

    json!({
        "ok": true,
        "mode": mode,
        "changed": !all_new_events.is_empty(),
        "new_events": all_new_events,
        "updated_job_ids": all_updated_job_ids,
        "skipped_broken": skipped_broken,
        "platform_results": platform_results,
        "platforms_status": db.get_platform_sync_states(),
    })
}
