use serde_json::{json, Value};

const STAGES: &[(&str, &[(&str, &str)])] = &[
    (
        "all",
        &[
            ("PENDING_REPLY", "待回复"),
            ("UNREAD", "未读"),
            ("CHATTING", "沟通中"),
            ("INTERVIEW", "面试/笔试"),
            ("EXCHANGED", "已交换"),
            ("REJECTED", "不合适"),
            ("DRAFT", "草稿待发"),
        ],
    ),
    (
        "boss",
        &[
            ("NEW_GREET", "新招呼"),
            ("CHATTING", "仅沟通"),
            ("EXCHANGED", "有交换"),
            ("INTERVIEW", "有面试"),
            ("NOT_INTERESTED", "不合适"),
            ("UNREAD", "未读"),
        ],
    ),
    (
        "zhaopin",
        &[
            ("APPLIED", "已投递"),
            ("VIEWED", "被查看"),
            ("INTERESTED", "有意向"),
            ("CHATTING", "沟通中"),
            ("INTERVIEW", "面试邀约"),
            ("REJECTED", "不合适"),
        ],
    ),
    (
        "job51",
        &[
            ("APPLIED", "已申请"),
            ("VIEWED", "被查看"),
            ("INTERESTED", "HR有意向"),
            ("CHATTING", "沟通中"),
            ("INTERVIEW", "面试邀请"),
            ("REJECTED", "暂不匹配"),
        ],
    ),
    (
        "nowcoder",
        &[
            ("APPLIED", "已投递"),
            ("SCREENING", "筛选中"),
            ("PASSED_SCREEN", "初筛通过"),
            ("WRITTEN_TEST", "笔试/测评"),
            ("INTERVIEW", "面试进展"),
            ("OFFER", "Offer"),
            ("REJECTED", "流程结束"),
        ],
    ),
    (
        "liepin",
        &[
            ("APPLIED", "已投递"),
            ("CHATTING", "沟通中"),
            ("REPLIED", "猎头/HR回复"),
            ("INTERVIEW", "面试推荐"),
            ("REJECTED", "暂不匹配"),
        ],
    ),
    (
        "email163",
        &[
            ("REPLIED", "邮件回复"),
            ("WRITTEN_TEST", "笔试/测评"),
            ("INTERVIEW", "面试邀约"),
            ("REJECTED", "拒信归档"),
        ],
    ),
    (
        "official",
        &[
            ("NEW", "待投递"),
            ("APPLIED", "已网申"),
            ("INTERVIEW", "笔试/面试"),
            ("REJECTED", "已结束"),
        ],
    ),
];

pub fn platform_native_meta() -> Value {
    let entries: Vec<_> = STAGES.iter().map(|&(platform, items)| {
        let (mode, login, chat) = match platform {
            "boss" => ("greeting", "https://www.zhipin.com/web/user/", "https://www.zhipin.com/web/geek/chat"),
            "zhaopin" => ("apply_chat", "https://www.zhaopin.com/", "https://i.zhaopin.com/im?refcode=4019"),
            "job51" => ("apply", "https://www.51job.com/", "https://i.51job.com/userset/my_apply.php"),
            "nowcoder" => ("apply", "https://www.nowcoder.com/login", "https://www.nowcoder.com/jobs/mine/deliver"),
            "liepin" => ("apply_chat", "https://www.liepin.com/", "https://c.liepin.com/job/record/apply"),
            "email163" => ("inbox", "https://mail.163.com/", "https://mail.163.com/"),
            "official" => ("manual","",""),
            _ => ("aggregate","",""),
        };
        let (label, short) = crate::db::PLATFORM_DEFS.iter().find(|d| d.platform == platform)
            .map(|d| (d.label,d.short_label)).unwrap_or(if platform=="all" {("全部平台","全部")} else {("官网 / ATS","官网")});
        let stages: Vec<_> = std::iter::once(("ALL","全部")).chain(items.iter().copied()).map(|(key,name)| {
            let tone = match key {
                "REJECTED" | "NOT_INTERESTED" => "danger",
                "INTERVIEW" | "OFFER" | "PASSED_SCREEN" | "EXCHANGED" => "success",
                "DRAFT" | "PENDING_REPLY" | "UNREAD" | "WRITTEN_TEST" => "warning",
                "ALL" | "NEW" | "APPLIED" => "neutral",
                _ => "info",
            };
            json!({"key":key,"label":name,"tone":tone,"desc":format!("查看{label}中{name}的记录")})
        }).collect();
        json!({"platform":platform,"label":label,"short_label":short,"delivery_mode":mode,
            "supports_image_resume":platform=="boss","supports_chat_sync":!matches!(platform,"official"|"all"),
            "login_url":login,"chat_url":chat,"stages":stages})
    }).collect();
    Value::Array(entries)
}

// Legacy rows can have a free-form Chinese stage and no native key. Never borrow
// another site's boss_stage, even when the two sites use the same status code.
pub fn with_native_stage(mut row: Value) -> Value {
    let p = row["platform"].as_str().unwrap_or("");
    let Some((_, stages)) = STAGES.iter().find(|(k, _)| *k == p) else {
        return row;
    };
    let raw = row["platform_stage"].as_str().unwrap_or("").to_owned();
    let status = row["mapped_status"]
        .as_str()
        .or(row["status"].as_str())
        .unwrap_or("");
    let prev = row["external_meta"]["native_stage"].as_str().unwrap_or("");
    let has = |parts: &[&str]| parts.iter().any(|s| raw.contains(s));
    let key = if p == "boss" && !row["boss_stage"].as_str().unwrap_or("").is_empty() {
        row["boss_stage"].as_str().unwrap()
    } else if let Some((k, _)) = stages.iter().find(|(k, l)| *k == raw || *l == raw) {
        k
    } else if has(&[
        "拒信",
        "不合适",
        "未通过",
        "已结束",
        "暂不匹配",
        "淘汰",
        "终止",
        "流程结束",
        "不感兴趣",
        "停止招聘",
    ]) || status == "REJECTED"
    {
        if p == "boss" {
            "NOT_INTERESTED"
        } else {
            "REJECTED"
        }
    } else if p == "nowcoder" && (raw.to_lowercase().contains("offer") || has(&["录用"])) {
        "OFFER"
    } else if matches!(p, "nowcoder" | "email163") && has(&["笔试", "测评"]) {
        "WRITTEN_TEST"
    } else if has(&["面试", "约面"]) || status == "INTERVIEW" {
        "INTERVIEW"
    } else if has(&["初筛通过", "通过初筛", "简历通过", "下一轮"]) {
        "PASSED_SCREEN"
    } else if p == "nowcoder" && has(&["筛选", "初选", "查看", "处理"]) {
        "SCREENING"
    } else if has(&["查看", "查阅", "看过我"]) {
        "VIEWED"
    } else if has(&["有意向", "感兴趣"]) {
        "INTERESTED"
    } else if p == "email163" || (p == "liepin" && (status == "REPLIED" || has(&["回复"]))) {
        "REPLIED"
    } else if has(&["沟通", "回复", "招呼", "聊一聊"])
        || matches!(status, "REPLIED" | "CONTACTED")
        || (p == "boss" && row["mapped_status"].is_string())
    {
        "CHATTING"
    } else if !prev.is_empty() {
        prev
    } else if p == "official" && status == "NEW" {
        "NEW"
    } else if matches!(status, "DELIVERED" | "SENT" | "APPLIED") || has(&["申请", "投递", "网申"]) {
        "APPLIED"
    } else {
        ""
    };
    let stage = stages
        .iter()
        .find(|(k, _)| *k == key)
        .or_else(|| {
            if p == "nowcoder" && !key.is_empty() {
                stages.first()
            } else {
                None
            }
        })
        .copied();
    let official = p == "official";
    if let Some((k, label)) = stage {
        row["platform_stage_key"] = json!(k);
        if !row["external_meta"].is_object() {
            row["external_meta"] = json!({});
        }
        row["external_meta"]["native_stage"] = json!(k);
        if row["mapped_status"].is_string() || !raw.is_empty() || official {
            row["platform_stage"] = json!(label);
        }
    } else {
        row["platform_stage_key"] = json!("");
    }
    row
}

/// The aggregate tabs describe cross-platform intent. A site's own tabs only
/// match rows from that site. Unread is independent of the conversation stage.
pub fn matches_native_stage(job: &Value, platform: &str, key: &str) -> bool {
    let all = matches!(platform, "" | "all" | "ALL");
    if !all && job["platform"] != platform {
        return false;
    }
    if matches!(key, "" | "ALL") {
        return true;
    }
    if key == "UNREAD" && (all || platform == "boss") {
        return job["boss_unread_count"].as_i64().unwrap_or(0) > 0 || job["platform_stage_key"] == "UNREAD";
    }
    if !all {
        return job["platform_stage_key"] == key;
    }
    match key {
        "PENDING_REPLY" => {
            job["chat_messages"]
                .as_array()
                .and_then(|a| a.last())
                .is_some_and(|m| m["sender"] == "HR")
                && job["status"] != "REJECTED"
        }
        "DRAFT" => job["status"] == "DRAFT",
        "REJECTED" => {
            job["status"] == "REJECTED"
                || matches!(
                    job["platform_stage_key"].as_str(),
                    Some("REJECTED" | "NOT_INTERESTED")
                )
        }
        "INTERVIEW" => {
            job["status"] == "INTERVIEW"
                || matches!(
                    job["platform_stage_key"].as_str(),
                    Some("INTERVIEW" | "WRITTEN_TEST")
                )
        }
        "CHATTING" => matches!(
            job["platform_stage_key"].as_str(),
            Some("CHATTING" | "REPLIED" | "NEW_GREET")
        ),
        _ => job["platform_stage_key"] == key,
    }
}

pub fn stage_counts(jobs: &[Value]) -> Value {
    let mut counts = json!({});
    for &(platform, items) in STAGES {
        for (key, _) in std::iter::once(("ALL", "全部")).chain(items.iter().copied()) {
            counts[platform][key] = json!(jobs
                .iter()
                .filter(|job| matches_native_stage(job, platform, key))
                .count());
        }
    }
    counts
}
