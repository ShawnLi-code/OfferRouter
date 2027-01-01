use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
static STOP_GENERATION: AtomicU64 = AtomicU64::new(0);
const IMAGE_ANOMALY_STOP_THRESHOLD: usize = 3;
const BATCH_MIN_DISPATCH_GAP: Duration = Duration::from_secs(25);
pub fn cancel() {
    STOP_GENERATION.fetch_add(1, Ordering::SeqCst);
}
mod approval;
mod campaign;
pub(crate) use campaign::recovery::{recover, recover_incoming};
use approval::*;
use rusqlite::{Connection, OpenFlags};
use std::{fs, path::Path, time::{Duration, Instant}};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    #[serde(skip)]
    expected: Option<String>,
    #[serde(rename = "profileId")]
    profile: String,
    jobs: Vec<Item>,
    #[serde(rename = "accountId")]
    account: Option<String>,
    #[serde(rename = "resumeId")]
    resume: Option<String>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    #[serde(default, rename = "accountId")]
    account: Option<String>,
    #[serde(default, rename = "resumeId")]
    resume: Option<String>,
    #[serde(default, rename = "greetingOnly")]
    greeting_only: bool,
    #[serde(default)]
    continuation: Option<Continuation>,
    id: i64,
    platform: String,
    #[serde(default, rename = "greetingText")]
    greeting: String,
}
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Continuation {
    log_id: i64,
    space: String,
    user_hash: String,
}
pub(crate) fn history_block_sql(a: &str) -> String {
    format!(
        "(
          UPPER(COALESCE({a}.status,'')) IN ('DELIVERED','SENT','ALREADY_CONTACTED','PENDING','UNKNOWN','VERIFICATION')
          OR (
            UPPER(COALESCE({a}.status,''))='PREPARED'
            AND (
              COALESCE({a}.text_sent,0)!=0 OR COALESCE({a}.image_sent,0)!=0
              OR COALESCE({a}.detail,'')=''
              OR instr(lower(COALESCE({a}.detail,'')), '未确证完成')>0
              OR instr(lower(COALESCE({a}.detail,'')), 'check_target')>0
              OR instr(lower(COALESCE({a}.detail,'')), 'check_incoming')>0
              OR instr(lower(COALESCE({a}.detail,'')), 'check_')>0
              OR instr(lower(COALESCE({a}.detail,'')), '已触发')>0
              OR instr(lower(COALESCE({a}.detail,'')), '已发出')>0
              OR instr(lower(COALESCE({a}.proof_json,'')), '\"outcome\":\"unknown\"')>0
              OR instr(lower(COALESCE({a}.proof_json,'')), '\"outcome\":\"pending\"')>0
              OR NOT (
                instr(lower(COALESCE({a}.detail,'')), '预填')>0
                OR instr(lower(COALESCE({a}.detail,'')), '请确认后发送')>0
                OR instr(lower(COALESCE({a}.detail,'')), '暂不可直接发图')>0
                OR instr(lower(COALESCE({a}.detail,'')), '与目标不符')>0
                OR instr(lower(COALESCE({a}.detail,'')), '页面未加载')>0
                OR instr(lower(COALESCE({a}.detail,'')), '风险')>0
                OR instr(lower(COALESCE({a}.detail,'')), '预检')>0
                OR instr(lower(COALESCE({a}.detail,'')), '未发送')>0
                OR instr(lower(COALESCE({a}.detail,'')), '未提交')>0
                OR instr(lower(COALESCE({a}.detail,'')), 'auth_expired')>0
                OR instr(lower(COALESCE({a}.detail,'')), 'verification_required')>0
                OR instr(lower(COALESCE({a}.detail,'')), 'limit')>0
                OR instr(lower(COALESCE({a}.detail,'')), 'prefill')>0
              )
            )
          )
          OR (
            UPPER(COALESCE({a}.status,''))='FAILED'
            AND (COALESCE({a}.text_sent,0)!=0 OR COALESCE({a}.image_sent,0)!=0)
          )
          OR (
            UPPER(COALESCE({a}.action,'')) IN ('BOSS_ALREADY_CONTACTED','ALREADY_CONTACTED','FOLLOWUP_REPLY')
            AND NOT (UPPER(COALESCE({a}.status,''))='FAILED' AND COALESCE({a}.text_sent,0)=0 AND COALESCE({a}.image_sent,0)=0)
          )
          OR (COALESCE({a}.text_sent,0)!=0 OR COALESCE({a}.image_sent,0)!=0)
        )
        AND NOT (
          UPPER(COALESCE({a}.status,''))='DRAFT'
          OR UPPER(COALESCE({a}.status,''))='OFFLINE'
          OR (UPPER(COALESCE({a}.action,''))='EMAIL_DRAFT_IMPORT' AND COALESCE({a}.text_sent,0)=0 AND COALESCE({a}.image_sent,0)=0)
          OR (
            UPPER(COALESCE({a}.status,'')) IN ('PREPARED','FAILED','PREPARED_HANDOFF')
            AND COALESCE({a}.text_sent,0)=0 AND COALESCE({a}.image_sent,0)=0
            AND (
              instr(lower(COALESCE({a}.detail,'')), '已下线')>0
              OR instr(lower(COALESCE({a}.detail,'')), '停止招聘')>0
              OR instr(lower(COALESCE({a}.detail,'')), '职位关闭')>0
              OR instr(lower(COALESCE({a}.detail,'')), '已关闭')>0
              OR instr(lower(COALESCE({a}.detail,'')), 'job_unavailable')>0
              OR instr(lower(COALESCE({a}.detail,'')), 'closed')>0
            )
          )
        )",
        a = a
    )
}

fn clean(s: &str, n: usize) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= n
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}
#[cfg(test)]
#[test]
fn greeting_questions_are_blocked_before_approval() {
    let plan = |text: &str| {
        parse(&json!({"profileId":"Profile 1","jobs":[{"id":1,"platform":"boss","accountId":"example1","greetingText":text}]}).to_string())
    };
    for text in [
        "技术栈是什么？",
        "请 问业务方向",
        "需要我发简历吗。",
        "能否聊聊",
        "方便沟通?",
    ] {
        assert!(plan(text).is_err());
    }
    assert!(plan("您好，我做过业务接口测试，期待交流。").is_ok());
}

fn parse(raw: &str) -> Result<Plan, String> {
    let p: Plan = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|_| "清单格式错误，见 describe batch")?;
    let mut ids = std::collections::HashSet::new();
    if !clean(&p.profile, 80)
        || !p
            .profile
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" _-".contains(&b))
        || p.jobs.is_empty()
        || p.jobs.iter().any(|j| {
            j.id <= 0
                || (j.greeting_only && (j.platform == "boss" || j.greeting.is_empty()))
                || (!j.greeting.is_empty()
                    && (!clean(&j.greeting, 160)
                        || j.greeting.trim() != j.greeting
                        || !boss_ai_router_lib::llm::allows_draft(&j.greeting)))
                || j.continuation.as_ref().is_some_and(|c| {
                    j.platform != "boss"
                        || c.log_id <= 0
                        || !c
                            .space
                            .strip_prefix("boss-deliver-")
                            .is_some_and(|n| n.len() == 13 && n.bytes().all(|b| b.is_ascii_digit()))
                        || c.user_hash.len() != 64
                        || !c.user_hash.bytes().all(|b| b.is_ascii_hexdigit())
                })
                || !ids.insert(j.id)
                || match j.platform.as_str() {
                    "boss" => j.greeting.is_empty(),
                    "liepin" | "zhaopin" | "job51" | "nowcoder" => false,
                    _ => true,
                }
        })
    {
        return Err(
            "需指定浏览器配置、非空且不重复岗位，BOSS 必须提供招呼语，其他渠道可选首招呼".into(),
        );
    }
    Ok(p)
}
fn delivery_logs_has_full_history_cols(db: &Connection) -> bool {
    let Ok(mut stmt) = db.prepare("PRAGMA table_info(delivery_logs)") else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    let cols: std::collections::HashSet<String> = rows.flatten().collect();
    ["action", "text_sent", "image_sent", "detail", "proof_json"]
        .iter()
        .all(|c| cols.contains(*c))
}

fn history_block_sql_for_conn(db: &Connection, a: &str) -> String {
    if delivery_logs_has_full_history_cols(db) {
        return history_block_sql(a);
    }
    let has_action = db
        .prepare("PRAGMA table_info(delivery_logs)")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| r.get::<_, String>(1))
                .ok()
                .map(|rows| rows.flatten().any(|c| c == "action"))
        })
        .unwrap_or(false);
    if has_action {
        format!(
            "(UPPER(COALESCE({a}.status,''))!='DRAFT' AND COALESCE({a}.action,'') NOT IN ('BOSS_HISTORY_SYNC','PLATFORM_SYNC','PLATFORM_IMPORT','EMAIL_DRAFT_IMPORT','MANUAL_SYNC'))"
        )
    } else {
        format!("(UPPER(COALESCE({a}.status,''))!='DRAFT')")
    }
}

fn snapshot(dir: &Path, j: &Item) -> Result<Value, String> {
    let db = Connection::open_with_flags(dir.join("router.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "无法只读打开数据库")?;
    let (company, title, url, normalized): (String, String, String, String) = if let Some(c) =
        &j.continuation
    {
        if !dir.join(format!("batch-{}.attempt", j.id)).is_file()
            || dir.join(format!("chat-continue-{}.attempt", j.id)).exists()
        {
            return Err("缺少原尝试记录或已接续".into());
        }
        let block_sql = history_block_sql_for_conn(&db, "l");
        let cont_sql = format!(
            "SELECT j.company_name,j.job_title,j.job_url,j.normalized_company FROM jobs j JOIN delivery_logs d ON d.job_id=j.id
          WHERE j.id=?1 AND j.status='PREPARED' AND j.platform='boss' AND j.chat_messages_json='[]'
          AND d.id=?2 AND d.status='PREPARED' AND d.platform='boss' AND d.action='AUTO_SEND' AND d.profile_id='Profile 1'
          AND d.greeting_text=?3 AND d.company_name=j.company_name AND d.job_title=j.job_title AND d.text_sent=0 AND d.image_sent=0
          AND NOT EXISTS (SELECT 1 FROM delivery_logs l WHERE l.id!=d.id AND {block_sql} AND (l.job_id=j.id OR l.company_name=j.company_name OR (j.normalized_company!='' AND l.normalized_company=j.normalized_company)))"
        );
        db.query_row(
            &cont_sql,
            rusqlite::params![j.id, c.log_id, j.greeting],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|_| "原会话记录不符或已有消息")?
    } else {
        let block_sql = history_block_sql_for_conn(&db, "l");
        let new_sql = format!(
            "SELECT company_name,job_title,job_url,normalized_company FROM jobs j WHERE id=?1 AND platform=?2 AND status='NEW' AND NOT EXISTS (SELECT 1 FROM delivery_logs l WHERE {block_sql} AND (l.job_id=j.id OR l.company_name=j.company_name OR (j.normalized_company!='' AND l.normalized_company=j.normalized_company)))"
        );
        db.query_row(
            &new_sql,
            rusqlite::params![j.id, j.platform],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|_| format!("{} 目标不符、已有历史或无法核验", j.id))?
    };
    let prefix = match j.platform.as_str() {
        "boss" => "https://www.zhipin.com/job_detail/",
        "job51" => "https://jobs.51job.com/",
        "nowcoder" => "https://www.nowcoder.com/jobs/detail/",
        "liepin" => "https://www.liepin.com/job/",
        "zhaopin" => "https://www.zhaopin.com/jobdetail/",
        _ => return Err("渠道无效".into()),
    };
    let key = url
        .strip_prefix(prefix)
        .unwrap_or("")
        .split(['?', '#'])
        .next()
        .unwrap_or("");
    let key = match j.platform.as_str() {
        "job51" => key
            .split_once('/')
            .filter(|(city, _)| {
                !city.is_empty() && city.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            .map(|(_, id)| id)
            .unwrap_or(""),
        _ => key,
    };
    let slug = key
        .strip_suffix(".html")
        .or_else(|| key.strip_suffix(".shtml"))
        .or_else(|| key.strip_suffix(".htm"))
        .or_else(|| {
            (j.platform == "nowcoder" && key.bytes().all(|b| b.is_ascii_digit())).then_some(key)
        })
        .unwrap_or("");
    if !clean(&company, 70)
        || !clean(&title, 90)
        || slug.is_empty()
        || !slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || !clean(&url, 2048)
    {
        return Err(format!("{} 无法确认岗位链接或名称", j.id));
    }
    let mut target = json!({"greetingText":j.greeting,"order":if j.platform=="boss"{json!(["resumeImage","greetingText"])}else{json!(["apply"])},"id":j.id,"company_name":company,"job_title":title,"platform":j.platform,"job_url":url,"companyKey":if normalized.is_empty(){company.clone()}else{normalized},"action":if j.platform=="boss"{format!("图片简历 → {}",j.greeting)}else{"平台原生申请（不附自定义图文）".to_string()}});
    if j.platform != "boss" && !j.greeting.is_empty() {
        target["order"] = if j.greeting_only {
            json!(["greetingText"])
        } else {
            json!(["apply", "greetingText"])
        };
        target["action"] = json!(format!(
            "{}{}",
            if j.greeting_only {
                "仅首招呼："
            } else {
                "站内申请后首招呼："
            },
            j.greeting
        ));
    }
    if let Some(id) = &j.account {
        target["accountId"] = json!(id)
    }
    if let Some(id) = &j.resume {
        target["resumeId"] = json!(id)
    }
    if let Some(c) = &j.continuation {
        target["continuation"] = json!(c)
    }
    Ok(target)
}
fn claim(dir: &Path, id: i64) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(format!("batch-{id}.attempt")))
        .map(|_| ())
        .map_err(|_| format!("{id} 已尝试或无法登记，停止并核实"))
}
fn job_key(t: &Value) -> String {
    digest(
        t["job_url"]
            .as_str()
            .unwrap()
            .split(['?', '#'])
            .next()
            .unwrap()
            .as_bytes(),
    )
}
fn complete(platform: &str, d: &Value) -> bool {
    if platform == "boss" {
        let both_receipts =
            d["status"] == "SENT_WITH_IMAGE" && d["imageSent"] == true && d["textSent"] == true;
        let text_only_fallback = d["status"] == "SENT_TEXT_IMAGE_FAILED"
            && d["imageSent"] == false
            && d["textSent"] == true
            && d["imageDegraded"] == true
            && matches!(
                d["imageFailureReason"].as_str(),
                Some("IMAGE_SEND_FAILED" | "IMAGE_RECEIPT_TIMEOUT")
            );
        both_receipts || text_only_fallback
    } else {
        d["status"] == "SENT"
    }
}
fn is_boss_skip_status(status: &str) -> bool {
    matches!(status, "SKIP_DISPATCH_JOB" | "SKIP_TARGET_MISMATCH")
}
fn is_zero_send_skip(d: &Value) -> bool {
    d["status"]
        .as_str()
        .is_some_and(is_boss_skip_status)
        && d["skipped"] == true
        && d["imageSent"] == false
        && d["textSent"] == false
        && d["uploadAttempted"] != true
        && (d["applied"].is_null() || d["applied"] == false)
}
fn valid_boss_deliver_space_name(name: &str) -> bool {
    name.strip_prefix("boss-deliver-")
        .is_some_and(|n| n.len() == 13 && n.bytes().all(|b| b.is_ascii_digit()))
}
fn platform_breaker_active(db: &Database, profile: &str, platform: &str) -> bool {
    db.get_platform_sync_states_for_profile(profile)
        .iter()
        .any(|s| s["platform"].as_str() == Some(platform) && s["breaker_active"] == true)
}
fn is_zero_send_failure(status: Option<&str>, d: &Value) -> bool {
    d["imageSent"] == false
        && d["textSent"] == false
        && matches!(
            status,
            Some(s) if matches!(
                s,
                "CHECK_TARGET_OR_RISK" | "CHECK_TARGET_OR_HISTORY" | "CHECK_TARGET"
                | "CHECK_ACCOUNT" | "CHECK_RESUME" | "IMAGE_BLOCKED" | "IMAGE_SEND_FAILED" | "ALREADY_CONTACTED"
                | "ALREADY_CONTACTED_ON_BOSS" | "OFFLINE" | "JOB_UNAVAILABLE"
                | "PREFILL_HANDOFF" | "AUTH_EXPIRED" | "VERIFICATION_REQUIRED"
                | "LIMIT" | "CHECK_DIALOG"
            )
        )
}
fn release_zero_send_flight(
    flight: Option<campaign::Flight>,
    id: i64,
    status: Option<&str>,
    d: &Value,
) -> Result<bool, String> {
    if !is_zero_send_failure(status, d) {
        return Ok(false);
    }
    if let Some(f) = flight {
        f.release_unsent(id)?;
    }
    Ok(true)
}
fn update_image_anomaly_streak(previous: usize, platform: &str, d: &Value) -> usize {
    if platform != "boss" {
        return previous;
    }
    if is_zero_send_skip(d) {
        return previous.saturating_add(1);
    }
    if !complete(platform, d) {
        return previous;
    }
    if d["status"] == "SENT_TEXT_IMAGE_FAILED" {
        previous.saturating_add(1)
    } else if d["status"] == "SENT_WITH_IMAGE" {
        0
    } else {
        previous
    }
}
fn image_anomaly_limit_reached(streak: usize) -> bool {
    streak >= IMAGE_ANOMALY_STOP_THRESHOLD
}
fn dispatch_cooldown_delay(elapsed: Duration, min_gap: Duration) -> Duration {
    min_gap.saturating_sub(elapsed)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    plan: Value,
    #[serde(default)]
    execute: bool,
    #[serde(rename = "requestSha256")]
    expected: Option<String>,
    #[serde(rename = "approvalSeq")]
    seq: Option<u64>,
}
pub async fn chat(args: Value) -> Result<Value, String> {
    let req: Request = serde_json::from_value(args)
        .map_err(|_| "仅接受 plan、execute、requestSha256 和兼容参数 approvalSeq")?;
    let mut plan = parse(&req.plan.to_string())?;
    let mixed = plan
        .jobs
        .iter()
        .any(|j| j.platform != plan.jobs[0].platform);
    for j in &plan.jobs {
        let account = j.account.as_ref().or(plan.account.as_ref());
        let resume = j.resume.as_ref().or(plan.resume.as_ref());
        let needs_resume = j.platform != "boss" && !j.greeting_only;
        if (mixed && (plan.account.is_some() || plan.resume.is_some()))
            || (plan.account.is_some() && j.account.is_some())
            || (plan.resume.is_some() && j.resume.is_some())
            || resume.is_some() != needs_resume
            || resume.is_some_and(|s| !clean(s, 100))
            || !account.is_some_and(|s| {
                clean(s, 80)
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
        {
            return Err(
                "需明确账号和站内申请的 resumeId，跨平台批次逐岗指定。纯招呼不附简历".into(),
            );
        }
    }
    if req.seq.is_some() && !req.execute {
        return Err("序号不能启动发送".into());
    }
    if req.seq.is_none() {
        plan.expected = req.expected;
        return execute(plan, req.execute, None).await;
    }
    if req.execute {
        // Resolve only through the trusted history. Rebuild and revalidate the
        // entire snapshot before consuming it, even if the plan changed in between.
        let preview = execute(parse(&req.plan.to_string())?, false, Some(None)).await?;
        if preview["status"] != "AUTHORIZED" {
            return Ok(preview);
        }
        let n = preview["approvalSeq"].as_u64().ok_or("授权序号缺失")?;
        if req.seq.is_some_and(|id| id != n) {
            return Err("授权序号不符".into());
        }
        plan.expected = Some(digest(prompt_for(&preview["scope"]).as_bytes()));
        return execute(plan, false, Some(Some(n))).await;
    }
    execute(plan, false, Some(req.seq)).await
}
async fn execute(plan: Plan, manual: bool, chat: Option<Option<u64>>) -> Result<Value, String> {
    let dir = env::var_os("OFFERROUTER_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("需设置绝对数据目录")?;
    execute_in(plan, manual, chat, dir).await
}
async fn execute_in(
    plan: Plan,
    run_now: bool,
    chat: Option<Option<u64>>,
    dir: PathBuf,
) -> Result<Value, String> {
    if plan.jobs.iter().any(|j| j.continuation.is_some())
        && (plan.jobs.len() != 1 || plan.profile != "Profile 1")
    {
        return Err("接续仅允许单个已重新授权的原会话".into());
    }
    let db = Database::open_in_dir(&dir)?;
    if db.active_profile_id() != plan.profile {
        return Err("批次账号与当前账号不一致".into());
    }
    let db = Arc::new(db.for_profile(&plan.profile)?);
    let generation = STOP_GENERATION.load(Ordering::SeqCst);
    let mut seen = std::collections::HashSet::new();
    let mut urls = std::collections::HashSet::new();
    let mut targets = vec![];
    for j in &plan.jobs {
        if !db.owns_job(j.id) {
            return Err("岗位不存在".into());
        }
        let t = snapshot(&dir, j)?;
        if !seen.insert(t["companyKey"].clone()) || !urls.insert(job_key(&t)) {
            return Err("批内公司或岗位重复".into());
        }
        targets.push(t);
    }
    let image_path = db.resume_dir(false)?.join("resume-image.png");
    #[cfg(windows)]
    let _image_guard = if plan.jobs.iter().any(|j| j.platform == "boss") {
        use std::os::windows::fs::OpenOptionsExt;
        Some(
            fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(&image_path)
                .map_err(|_| "无法锁定图片简历")?,
        )
    } else {
        None
    };
    let image = if plan.jobs.iter().any(|j| j.platform == "boss") {
        let bytes = fs::read(&image_path).map_err(|_| "无法读取图片简历")?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("图片格式错误".into());
        }
        Some(bytes)
    } else {
        None
    };
    let start = Instant::now();
    let mut grant = None;
    let mut campaign_scope = Value::Null;
    let local_hash;
    {
        let seq = chat.flatten();
        let mut public_targets = targets.clone();
        for t in &mut public_targets {
            let url = t["job_url"].as_str().unwrap().to_owned();
            t["urlSha256"] = json!(digest(url.as_bytes()));
            t["job_url"] = json!(url.split(['?', '#']).next());
            t.as_object_mut().unwrap().remove("action");
        }
        let version = if plan.jobs.iter().any(|j| {
            j.account.is_some()
                || j.resume.is_some()
                || (j.platform != "boss" && !j.greeting.is_empty())
        }) {
            2
        } else {
            1
        };
        let scope = json!({"version":version,"accountId":plan.account,"profileId":plan.profile,"resumeId":plan.resume,"resumeSha256":image.as_ref().map(|bytes|digest(bytes)),"jobs":public_targets});
        let prompt = prompt_for(&scope);
        if plan
            .expected
            .as_ref()
            .is_some_and(|hash| hash != &digest(prompt.as_bytes()))
        {
            return Err("预览后清单变化".into());
        }
        local_hash = digest(prompt.as_bytes());
        if chat.is_none() {
            if !run_now {
                return Ok(
                    json!({"ok":true,"status":"PREVIEW","sent":false,"scope":scope,"requestSha256":local_hash}),
                );
            }
        } else {
            let pending = |reason: &str| {
                let status = match reason {
                    "没有本人消息"
                    | "没有匹配的清单"
                    | "本人授权不明确或清单有歧义"
                    | "超出本次任务授权" => "SCOPE_REVIEW",
                    "任务授权超时" | "授权时间无效或过期" => "EXPIRED",
                    campaign::WAIT => "DRAFT_VERIFICATION_REQUIRED",
                    "前次结果待核实" | "会话有编辑或撤回" | "本人有后续消息，请重新核对" => {
                        "STOPPED"
                    }
                    _ => "POLICY_UNAVAILABLE",
                };
                json!({"ok":true,"status":status,"sent":false,"scope":scope,"confirmationRequest":prompt,"requestSha256":digest(prompt.as_bytes()),"reason":reason,"next":"暂停发送。由执行方核对原指令和授权绑定，不自动索要口令或续期；仅遇范围不明、超范围或风险时请本人决定。"})
            };
            #[cfg(not(test))]
            let policy = match Policy::load(&dir) {
                Ok(p) => p,
                Err(e) if seq.is_none() => return Ok(pending(&e)),
                Err(e) => return Err(e),
            };
            #[cfg(test)]
            let policy = Policy::fixture(&dir);
            if let Some(c) = &policy.campaign {
                let (until, progress) = match c.check(&policy, &dir, &plan, &scope, 0) {
                    Ok(v) => v,
                    Err(e) => return Ok(pending(&e)),
                };
                let Some(seq) = seq else {
                    return Ok(
                        json!({"ok":true,"sent":false,"status":"AUTHORIZED","scope":scope,"approvalSeq":c.approval,"originSeq":c.origin,"expiresAt":until,"remaining":progress,"requestSha256":digest(prompt.as_bytes()),"next":"按本次授权分批执行，遇变化暂停"}),
                    );
                };
                if seq != c.approval || plan.expected.is_none() {
                    return Ok(pending("超出本次任务授权"));
                }
                grant = Some((policy, seq, prompt, until));
                campaign_scope = scope;
            } else {
                let Some(seq) = seq else {
                    return match policy.discover(&prompt) {
                        Ok((n, until)) => {
                            if dir.join(format!("chat-approval-{n}.attempt")).exists() {
                                return Err("授权已消费，核对历史，勿重发".into());
                            }
                            Ok(
                                json!({"ok":true,"sent":false,"scope":scope,"status":"AUTHORIZED","approvalSeq":n,"expiresAt":until,"next":"原整批直接执行一次，无需询问本人"}),
                            )
                        }
                        Err(e) => Ok(pending(&e)),
                    };
                };
                match policy.verify(seq, &prompt) {
                    Ok(until) => {
                        reserve(&dir, &format!("approval-{seq}"))?;
                        grant = Some((policy, seq, prompt, until));
                    }
                    Err(e) => return Ok(pending(&e)),
                }
            }
        }
    }
    let state = Arc::new(AppState::new(db.clone(), Arc::new(NoopEventSink)));
    let mut done = vec![];
    let mut outcomes = vec![];
    let mut skipped = vec![];
    let mut image_anomaly_streak = 0usize;
    let mut last_dispatch_started: Option<Instant> = None;
    for (index, (j, t)) in plan.jobs.iter().zip(targets).enumerate() {
        if STOP_GENERATION.load(Ordering::SeqCst) != generation {
            return Ok(
                json!({"ok":false,"status":"STOPPED","reason":"CANCELLED","completed":done,"skipped":skipped,"outcomes":outcomes}),
            );
        }
        let mut flight = None;
        let boss = j.platform == "boss";
        if !boss && platform_breaker_active(&db, &plan.profile, &j.platform) {
            return Ok(json!({"ok":false,"status":"STOPPED","reason":"PLATFORM_BREAKER","platform":j.platform,"id":j.id,"completed":done,"skipped":skipped,"outcomes":outcomes,"next":"平台当日熔断生效中，已停止派发并等待人工核实解除"}));
        }
        if chat.is_none() {
            let live = db.get_job_by_id(j.id).ok_or("目标无法核对")?;
            if live["zone"] == "RED"
                || live["filter_status"] == "FILTERED"
                || live["boss_unread_count"].as_i64().unwrap_or(0) > 0
                || (j.continuation.is_none()
                    && live["chat_messages"]
                        .as_array()
                        .is_some_and(|v| !v.is_empty()))
            {
                return Err("风险、过滤或消息状态有变化，停止派发".into());
            }
        }
        if snapshot(&dir, j)? != t {
            return Err("目标已变化".into());
        }
        if boss {
            let meta = db.get_resume_image_meta();
            if meta["filePath"].as_str().map(PathBuf::from) != Some(image_path.clone())
                || fs::read(&image_path).ok() != image
            {
                return Err("图片已变更".into());
            }
        }
        if grant.is_some() && start.elapsed().as_secs() >= 600 {
            return Err("授权已过期".into());
        }
        if let Some((policy, seq, prompt, until)) = &grant {
            if let Some(c) = &policy.campaign {
                let f = c.acquire(&dir, j.id, &digest(prompt.as_bytes()))?;
                #[cfg(not(test))]
                let fresh = Policy::load(&dir)?;
                #[cfg(test)]
                let fresh = Policy::fixture(&dir);
                if fresh.owner != policy.owner
                    || fresh.campaign.as_ref() != Some(c)
                    || c.check(&fresh, &dir, &plan, &campaign_scope, index)?.0 != *until
                {
                    return Err("授权已变化".into());
                }
                flight = Some(f);
            } else if policy.verify(*seq, prompt)? != *until {
                return Err("授权已变化".into());
            }
        } else {
            flight = Some(campaign::acquire_local(&dir, j.id, &local_hash)?);
        }
        {
            if j.continuation.is_some() {
                reserve(&dir, &format!("continue-{}", j.id))?;
            } else {
                reserve(&dir, &format!("job-{}", job_key(&t)))?;
                reserve(
                    &dir,
                    &format!("company-{}", digest(t["companyKey"].to_string().as_bytes())),
                )?;
            }
        }
        if j.continuation.is_none() {
            claim(&dir, j.id)?;
        }
        let body = json!({"profileId":plan.profile,"chatGuard":json!({"accountId":j.account.as_ref().or(plan.account.as_ref()),"resumeId":j.resume.as_ref().or(plan.resume.as_ref()),"until":grant.as_ref().map(|g|g.3).unwrap_or_else(||chrono::Utc::now().timestamp()+600),"greetingOnly":j.greeting_only}),"batchTarget":t,"autoSend":true,"sendImageResume":boss,"greetingText":j.greeting});
        #[cfg(test)]
        if grant.is_some() {
            assert!(body["chatGuard"]["accountId"].is_string());
            outcomes.push(body);
            done.push(j.id);
            continue;
        }
        if STOP_GENERATION.load(Ordering::SeqCst) != generation {
            return Err("派发已中断".into());
        }
        if let Some(previous) = last_dispatch_started {
            let delay = dispatch_cooldown_delay(previous.elapsed(), BATCH_MIN_DISPATCH_GAP);
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if STOP_GENERATION.load(Ordering::SeqCst) != generation {
                return Ok(
                    json!({"ok":false,"status":"STOPPED","reason":"CANCELLED","completed":done,"skipped":skipped,"outcomes":outcomes}),
                );
            }
        }
        if let Some(f) = &flight {
            f.start()?;
        }
        last_dispatch_started = Some(Instant::now());
        let res = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{}/deliver", j.id),
            &body.to_string(),
        )
        .await;
        let d = res.body.get("delivery").unwrap_or(&res.body);
        let status = d
            .get("status")
            .or_else(|| res.body.get("status"))
            .or_else(|| res.body.get("code"));
        eprintln!(
            "{}",
            json!({"id":j.id,"status":status,"http":res.status,"imageSent":d["imageSent"],"textSent":d["textSent"],"imageDegraded":d["imageDegraded"],"imageFailureReason":d["imageFailureReason"],"timings":d["timings"],"failureReason":d["failureReason"],"quotaRemaining":d["quotaRemaining"],"quotaReminderHandled":d["quotaReminderHandled"],"diagnostics":d["diagnostics"]})
        );
        outcomes.push(json!({"id":j.id,"platform":j.platform,"status":status,"applied":d["applied"],"imageSent":d["imageSent"],"textSent":d["textSent"],"imageDegraded":d["imageDegraded"],"imageFailureReason":d["imageFailureReason"],"timings":d["timings"],"failureReason":d["failureReason"],"quotaRemaining":d["quotaRemaining"],"quotaReminderHandled":d["quotaReminderHandled"],"uploadAttempted":d["uploadAttempted"],"diagnostics":d["diagnostics"]}));
        if boss && res.status == 200
            && status.and_then(|v| v.as_str()).is_some_and(is_boss_skip_status)
        {
            if !is_zero_send_skip(d) {
                return Ok(json!({"ok":false,"status":"STOPPED","reason":"SKIP_ZERO_SEND_UNVERIFIED","http":res.status,"id":j.id,"completed":done,"skipped":skipped,"outcomes":outcomes,"imageSent":d["imageSent"],"textSent":d["textSent"],"uploadAttempted":d["uploadAttempted"],"taskSpaceId":d["taskSpaceId"],"failureReason":d["failureReason"],"diagnostics":d["diagnostics"],"next":"跳过结果未能证明零外发，已停机并核对当前会话"}));
            }
            let skip_reason = d["status"].as_str().unwrap_or("SKIP_TARGET_MISMATCH");
            let space_name = d["taskSpaceName"].as_str().unwrap_or("");
            let skip_diagnostics = d.get("diagnostics").cloned().unwrap_or(json!({}));
            let mut space_closed = d["spaceClosed"] == true;
            if !space_closed {
                if let Some(sid) = d["taskSpaceId"].as_i64().filter(|id| *id > 0) {
                    if valid_boss_deliver_space_name(space_name) {
                        let close = dispatch(
                            state.clone(),
                            "POST",
                            &format!("/api/ego/spaces/{sid}/finish"),
                            &json!({"taskSpaceId":sid,"taskSpaceName":space_name}).to_string(),
                        )
                        .await;
                        space_closed =
                            close.status == 200 && close.body["closed"] == true;
                    }
                }
            }
            if let Some(f) = flight.take() {
                f.release_skipped(j.id, skip_reason, space_name, &skip_diagnostics.to_string())?;
            }
            skipped.push(json!({
                "id": j.id,
                "platform": j.platform,
                "status": skip_reason,
                "spaceClosed": space_closed,
                "taskSpaceId": d["taskSpaceId"],
                "imageSent": false,
                "textSent": false,
                "uploadAttempted": false,
                "failureReason": d["failureReason"],
                "quotaRemaining": d["quotaRemaining"],
                "quotaReminderHandled": d["quotaReminderHandled"],
                "diagnostics": skip_diagnostics,
            }));
            image_anomaly_streak =
                update_image_anomaly_streak(image_anomaly_streak, &j.platform, d);
            if image_anomaly_limit_reached(image_anomaly_streak) {
                return Ok(json!({"ok":false,"status":"STOPPED","reason":"CONSECUTIVE_SKIPS","id":j.id,"completed":done,"skipped":skipped,"outcomes":outcomes,"imageSent":false,"textSent":false,"taskSpaceId":d["taskSpaceId"],"taskSpaceName":d["taskSpaceName"],"anomalyStreak":image_anomaly_streak,"failureReason":d["failureReason"],"diagnostics":d["diagnostics"],"next":"连续3家跳过/异常，已安全停机并保留现场；核对后再决定是否重试"}));
            }
            continue;
        }
        if boss && j.continuation.is_none() && res.status == 200
            && d["status"] == "JOB_UNAVAILABLE"
            && ["imageSent", "textSent", "applied"].iter().all(|k| d[*k].is_null() || d[*k] == false)
        {
            if flight.is_some() {
                let preview = campaign::recovery::resolve(&dir, j.id, None)?;
                let log = preview["log"].as_i64().ok_or("无法核实关闭记录")?;
                campaign::recovery::resolve(&dir, j.id, Some((log, &local_hash)))?;
                continue;
            }
        }
        let confirmed = if !boss {
            d["status"] == "SENT"
                && d["applied"] == (!j.greeting_only)
                && d["textSent"] == (!j.greeting.is_empty())
        } else {
            complete(&j.platform, d)
        };
        if res.status != 200 || !confirmed {
            let status_str = status.and_then(|v| v.as_str());
            let _ = release_zero_send_flight(flight.take(), j.id, status_str, d);
            return Ok(
                json!({"ok":false,"status":"STOPPED","reason":status,"http":res.status,"id":j.id,"completed":done,"skipped":skipped,"outcomes":outcomes,"imageSent":d["imageSent"],"textSent":d["textSent"],"taskSpaceId":d["taskSpaceId"],"next":"暂停并核对当前会话，勿重试"}),
            );
        }
        if let Some(f) = flight {
            f.finish(&dir, j)?;
        }
        done.push(j.id);
        if boss {
            image_anomaly_streak = update_image_anomaly_streak(image_anomaly_streak, &j.platform, d);
            if image_anomaly_limit_reached(image_anomaly_streak) {
                return Ok(json!({"ok":false,"status":"STOPPED","reason":"CONSECUTIVE_IMAGE_ANOMALY","id":j.id,"completed":done,"skipped":skipped,"outcomes":outcomes,"imageSent":d["imageSent"],"textSent":d["textSent"],"imageAnomalyStreak":image_anomaly_streak,"next":"连续3家发图异常，已安全停机；核对会话，勿自动重试"}));
            }
        }
    }
    Ok(json!({"ok":true,"status":"COMPLETED","completed":done,"skipped":skipped,"outcomes":outcomes}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits() {
        let p = r#"{"profileId":"Profile 1","jobs":[{"id":1,"platform":"boss","greetingText":"您好"}]}"#;
        assert!(parse(p).is_ok());
        for bad in [
            p.replace("Profile 1", "../invalid"),
            p.replace("您好", ""),
            p.replace("boss", "unknown"),
            p.replace("您好", "GitHub"),
            p.replace("\"id\"", "\"forceRepeat\":true,\"id\""),
            p.replace("}]", "},{\"id\":1,\"platform\":\"liepin\"}]"),
        ] {
            assert!(parse(&bad).is_err())
        }
    }
    #[test]
    fn one_use() {
        let dir = env::temp_dir().join(format!("or-batch-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        claim(&dir, 1).unwrap();
        assert!(claim(&dir, 1).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn targets_and_history() {
        let dir = env::temp_dir().join(format!("or-history-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let c = Connection::open(dir.join("router.db")).unwrap();
        c.execute_batch("CREATE TABLE jobs(id,platform,company_name,job_title,job_url,normalized_company,status);
            CREATE TABLE delivery_logs(job_id,company_name,normalized_company,status,action TEXT DEFAULT 'AUTO_SEND',detail TEXT DEFAULT '',text_sent INTEGER DEFAULT 0,image_sent INTEGER DEFAULT 0,proof_json TEXT DEFAULT '{}');
            INSERT INTO jobs VALUES(1,'liepin','示例公司','测试','https://www.liepin.com/job/123.shtml','示例','NEW');").unwrap();
        let item = Item {
            account: None,
            resume: None,
            greeting_only: false,
            continuation: None,
            id: 1,
            platform: "liepin".into(),
            greeting: String::new(),
        };
        let first = snapshot(&dir, &item).unwrap();
        c.execute_batch("UPDATE jobs SET job_title='新岗位'")
            .unwrap();
        assert_ne!(first, snapshot(&dir, &item).unwrap());
        c.execute_batch("INSERT INTO delivery_logs(job_id,company_name,normalized_company,status) VALUES(2,'示例企业','示例','DELIVERED');")
            .unwrap();
        assert!(snapshot(&dir, &item).is_err());
        drop(c);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn continuation_requires_exact_unsent_history() {
        let dir = env::temp_dir().join(format!("or-continue-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let c = Connection::open(dir.join("router.db")).unwrap();
        c.execute_batch("CREATE TABLE jobs(id,platform,company_name,job_title,job_url,normalized_company,status,chat_messages_json);
            CREATE TABLE delivery_logs(id,job_id,status,platform,action,profile_id,greeting_text,company_name,job_title,text_sent,image_sent,normalized_company,detail TEXT DEFAULT '',proof_json TEXT DEFAULT '{}');
            INSERT INTO jobs VALUES(1,'boss','公司','测试','https://www.zhipin.com/job_detail/example.html','公司','PREPARED','[]');
            INSERT INTO delivery_logs VALUES(7,1,'PREPARED','boss','AUTO_SEND','Profile 1','您好','公司','测试',0,0,'公司','','{}');").unwrap();
        let j = Item {
            account: None,
            resume: None,
            greeting_only: false,
            id: 1,
            platform: "boss".into(),
            greeting: "您好".into(),
            continuation: Some(Continuation {
                log_id: 7,
                space: "boss-deliver-1234567890123".into(),
                user_hash: "a".repeat(64),
            }),
        };
        assert!(snapshot(&dir, &j).is_err());
        claim(&dir, 1).unwrap();
        assert_eq!(snapshot(&dir, &j).unwrap()["continuation"]["logId"], 7);
        for update in ["UPDATE delivery_logs SET text_sent=1","UPDATE delivery_logs SET image_sent=1","UPDATE delivery_logs SET profile_id='Profile 2'","UPDATE delivery_logs SET greeting_text='不同'","UPDATE jobs SET chat_messages_json='[1]'","INSERT INTO delivery_logs SELECT 8,1,'DELIVERED','boss','AUTO_SEND','Profile 1','您好','公司','测试',1,1,'公司','','{}'"]{
            c.execute_batch(&format!("{update};")).unwrap();
            assert!(snapshot(&dir,&j).is_err(),"{update}");
            c.execute_batch("DELETE FROM delivery_logs WHERE id=8; UPDATE delivery_logs SET text_sent=0,image_sent=0,profile_id='Profile 1',greeting_text='您好'; UPDATE jobs SET chat_messages_json='[]';").unwrap();
        }
        reserve(&dir, "continue-1").unwrap();
        assert!(snapshot(&dir, &j).is_err());
        drop(c);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn stops() {
        for s in [
            "SENT",
            "VERIFICATION_REQUIRED",
            "ALREADY_CONTACTED_ON_BOSS",
            "CHECK_INCOMING",
            "SENT_WITH_IMAGE",
        ] {
            assert!(!complete("boss", &json!({"status":s,"imageSent":true})))
        }
        assert!(complete(
            "boss",
            &json!({"status":"SENT_WITH_IMAGE","imageSent":true,"textSent":true})
        ));
        for status in ["VERIFICATION_REQUIRED", "CHECK_HISTORY", "TEXT_SEND_FAILED"] {
            assert!(!complete("boss", &json!({"status":status,"imageSent":false,"textSent":false})));
            assert!(!complete("boss", &json!({"status":status,"imageSent":true,"textSent":true})));
        }
    }
    #[test]
    fn text_only_fallback_requires_declared_image_failure_and_matching_receipts() {
        let bad = json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true,"imageFailureReason":"IMAGE_SEND_FAILED"});
        let timeout = json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true,"imageFailureReason":"IMAGE_RECEIPT_TIMEOUT"});
        assert!(complete("boss", &bad));
        assert!(complete("boss", &timeout));
        for invalid in [
            json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":true,"textSent":true,"imageDegraded":true,"imageFailureReason":"IMAGE_SEND_FAILED"}),
            json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":false,"imageDegraded":true,"imageFailureReason":"IMAGE_RECEIPT_TIMEOUT"}),
            json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true}),
            json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true,"imageFailureReason":"CHECK_TARGET"}),
        ] {
            assert!(!complete("boss", &invalid), "{invalid}");
        }
    }
    #[test]
    fn three_consecutive_image_anomalies_reach_stop_threshold_and_success_resets() {
        let send_failed = json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true,"imageFailureReason":"IMAGE_SEND_FAILED"});
        let timed_out = json!({"status":"SENT_TEXT_IMAGE_FAILED","imageSent":false,"textSent":true,"imageDegraded":true,"imageFailureReason":"IMAGE_RECEIPT_TIMEOUT"});
        let both = json!({"status":"SENT_WITH_IMAGE","imageSent":true,"textSent":true});
        let mut streak = 0;
        streak = update_image_anomaly_streak(streak, "boss", &send_failed);
        assert_eq!(streak, 1);
        assert!(!image_anomaly_limit_reached(streak));
        streak = update_image_anomaly_streak(streak, "boss", &timed_out);
        assert_eq!(streak, 2);
        assert!(!image_anomaly_limit_reached(streak));
        streak = update_image_anomaly_streak(streak, "boss", &send_failed);
        assert_eq!(streak, 3);
        assert!(image_anomaly_limit_reached(streak));
        assert_eq!(update_image_anomaly_streak(streak, "boss", &both), 0);
        for unsafe_status in ["VERIFICATION_REQUIRED", "CHECK_HISTORY", "TEXT_SEND_FAILED"] {
            let d = json!({"status":unsafe_status,"imageSent":false,"textSent":false});
            assert_eq!(update_image_anomaly_streak(2, "boss", &d), 2);
        }
    }
    #[test]
    fn dispatch_cooldown_enforces_minimum_start_spacing() {
        let gap = Duration::from_secs(25);
        assert_eq!(dispatch_cooldown_delay(Duration::from_secs(0), gap), gap);
        assert_eq!(dispatch_cooldown_delay(Duration::from_secs(17), gap), Duration::from_secs(8));
        assert_eq!(dispatch_cooldown_delay(Duration::from_secs(25), gap), Duration::ZERO);
        assert_eq!(dispatch_cooldown_delay(Duration::from_secs(30), gap), Duration::ZERO);
    }
    #[test]
    fn skip_statuses_require_proven_zero_send_and_are_not_complete() {
        for status in ["SKIP_DISPATCH_JOB", "SKIP_TARGET_MISMATCH"] {
            let good = json!({"status":status,"skipped":true,"imageSent":false,"textSent":false,"applied":false});
            assert!(is_zero_send_skip(&good));
            assert!(!complete("boss", &good));
        }
        for invalid in [
            json!({"status":"SKIP_DISPATCH_JOB","skipped":true,"imageSent":true,"textSent":false,"applied":false}),
            json!({"status":"SKIP_DISPATCH_JOB","skipped":true,"imageSent":false,"textSent":true,"applied":false}),
            json!({"status":"SKIP_DISPATCH_JOB","skipped":true,"imageSent":false,"textSent":false,"applied":true}),
            json!({"status":"SKIP_DISPATCH_JOB","skipped":false,"imageSent":false,"textSent":false,"applied":false}),
            json!({"status":"SKIP_DISPATCH_JOB","skipped":true,"imageSent":false,"textSent":false,"uploadAttempted":true,"applied":false}),
            json!({"status":"VERIFICATION_REQUIRED","skipped":true,"imageSent":false,"textSent":false,"applied":false}),
            json!({"status":"LIMIT","skipped":true,"imageSent":false,"textSent":false,"applied":false}),
            json!({"status":"CHECK_TARGET","skipped":true,"imageSent":false,"textSent":false,"applied":false}),
        ] {
            assert!(!is_zero_send_skip(&invalid), "{invalid}");
        }
    }
    #[test]
    fn three_consecutive_skips_stop_then_normal_success_resets() {
        let skip = json!({"status":"SKIP_DISPATCH_JOB","skipped":true,"imageSent":false,"textSent":false,"applied":false});
        let mismatch = json!({"status":"SKIP_TARGET_MISMATCH","skipped":true,"imageSent":false,"textSent":false,"applied":false});
        let ok = json!({"status":"SENT_WITH_IMAGE","imageSent":true,"textSent":true});
        let risk = json!({"status":"VERIFICATION_REQUIRED","imageSent":false,"textSent":false});
        let mut streak = 0;
        streak = update_image_anomaly_streak(streak, "boss", &skip);
        assert_eq!(streak, 1);
        assert!(!image_anomaly_limit_reached(streak));
        streak = update_image_anomaly_streak(streak, "boss", &mismatch);
        assert_eq!(streak, 2);
        assert!(!image_anomaly_limit_reached(streak));
        assert_eq!(update_image_anomaly_streak(streak, "boss", &risk), 2);
        streak = update_image_anomaly_streak(streak, "boss", &skip);
        assert_eq!(streak, 3);
        assert!(image_anomaly_limit_reached(streak));
        assert_eq!(update_image_anomaly_streak(streak, "boss", &ok), 0);
    }
    #[test]
    fn skip_release_frees_pending_slot_but_keeps_claim_isolation() {
        let dir = env::temp_dir().join(format!("or-skip-ledger-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let hash = "a".repeat(64);
        let flight = campaign::acquire_local(&dir, 1, &hash).unwrap();
        claim(&dir, 1).unwrap();
        flight.start().unwrap();
        assert!(campaign::acquire_local(&dir, 2, &hash).is_err());
        let space = "boss-deliver-1234567890123";
        let diagnostics = json!({"actualUrl":"https://www.zhipin.com/web/geek/chat","actualTitle":"测试工程师","actualCompany":"虚构公司","activeChatCount":1,"dialogText":"","toastText":"","failureReason":"CHAT_TARGET_NOT_FOUND"}).to_string();
        flight.release_skipped(1, "SKIP_DISPATCH_JOB", space, &diagnostics).unwrap();
        let ledger = Connection::open(dir.join("chat-flight.sqlite")).unwrap();
        assert_eq!(
            ledger
                .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        let (reason, scope_len, stored_space, stored_diag): (String, i64, String, String) = ledger
            .query_row(
                "SELECT reason,length(scope),space,diagnostics FROM skipped_history WHERE job=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(reason, "SKIP_DISPATCH_JOB");
        assert_eq!(scope_len, 64);
        assert_eq!(stored_space, space);
        let parsed: Value = serde_json::from_str(&stored_diag).unwrap();
        assert_eq!(parsed["failureReason"], "CHAT_TARGET_NOT_FOUND");
        assert_eq!(parsed["activeChatCount"], 1);
        assert!(claim(&dir, 1).is_err(), "skipped job must stay isolated");
        let next = campaign::acquire_local(&dir, 2, &hash).unwrap();
        drop(next);
        drop(ledger);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn third_consecutive_skip_releases_pending_before_stop_decision() {
        let dir = env::temp_dir().join(format!("or-skip-third-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let hash = "a".repeat(64);
        let mut streak = 0usize;
        let mut stopped = false;
        for id in 1..=3i64 {
            let flight = campaign::acquire_local(&dir, id, &hash).unwrap();
            claim(&dir, id).unwrap();
            flight.start().unwrap();
            let d = json!({"status":"SKIP_TARGET_MISMATCH","skipped":true,"imageSent":false,"textSent":false,"uploadAttempted":false,"applied":false,"diagnostics":{"failureReason":"CHAT_TARGET_NOT_FOUND"}});
            assert!(is_zero_send_skip(&d));
            // Accounting must happen before the consecutive-stop decision.
            let diag = d["diagnostics"].to_string();
            flight.release_skipped(id, "SKIP_TARGET_MISMATCH", "boss-deliver-1234567890123", &diag).unwrap();
            streak = update_image_anomaly_streak(streak, "boss", &d);
            if image_anomaly_limit_reached(streak) {
                stopped = true;
                break;
            }
        }
        assert_eq!(streak, 3);
        assert!(stopped);
        let ledger = Connection::open(dir.join("chat-flight.sqlite")).unwrap();
        assert_eq!(
            ledger
                .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0,
            "third skip stop must not leak pending"
        );
        assert_eq!(
            ledger
                .query_row("SELECT count(*) FROM skipped_history", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            3
        );
        drop(ledger);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn skip_release_migrates_old_skipped_history_schema_with_diagnostics() {
        let dir = env::temp_dir().join(format!("or-skip-migrate-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let hash = "b".repeat(64);
        let ledger = Connection::open(dir.join("chat-flight.sqlite")).unwrap();
        ledger
            .execute_batch(
                "CREATE TABLE skipped_history(job INTEGER,reason TEXT,scope TEXT,space TEXT,at_utc TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(job));",
            )
            .unwrap();
        drop(ledger);
        let flight = campaign::acquire_local(&dir, 9, &hash).unwrap();
        flight.start().unwrap();
        let diag = json!({"actualUrl":"https://www.zhipin.com/web/geek/chat","failureReason":"CHAT_NOT_OPENED"}).to_string();
        flight.release_skipped(9, "SKIP_TARGET_MISMATCH", "boss-deliver-1234567890123", &diag).unwrap();
        let ledger = Connection::open(dir.join("chat-flight.sqlite")).unwrap();
        assert_eq!(ledger.query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        let stored: String = ledger
            .query_row("SELECT diagnostics FROM skipped_history WHERE job=9", [], |r| r.get(0))
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stored).unwrap()["failureReason"], "CHAT_NOT_OPENED");
        drop(ledger);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn zhaopin_verification_required_trips_breaker_and_releases_zero_send_pending() {
        let dir = env::temp_dir().join(format!("or-zhaopin-breaker-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let db = Database::open_in_dir(&dir).unwrap();
        let today = boss_ai_router_lib::db::today_date_str();
        db.update_platform_sync_state(
            "zhaopin",
            &json!({
                "breaker_date": today,
                "breaker_reason": "zhaopin VERIFICATION_REQUIRED，请在外部浏览器核实后解除熔断",
                "status": "VERIFICATION_REQUIRED",
            }),
        )
        .unwrap();
        let states = db.get_platform_sync_states_for_profile("Profile 1");
        let zhaopin = states
            .iter()
            .find(|s| s["platform"] == "zhaopin")
            .expect("zhaopin sync state");
        assert_eq!(zhaopin["status"], "VERIFICATION_REQUIRED");
        assert_eq!(zhaopin["breaker_active"], true);
        assert!(zhaopin["breaker_reason"]
            .as_str()
            .unwrap_or_default()
            .contains("VERIFICATION_REQUIRED"));
        assert!(platform_breaker_active(&db, "Profile 1", "zhaopin"));
        assert!(!platform_breaker_active(&db, "Profile 1", "boss"));
        drop(db);

        let hash = "c".repeat(64);
        let flight = campaign::acquire_local(&dir, 2368, &hash).unwrap();
        flight.start().unwrap();
        let d = json!({
            "status": "VERIFICATION_REQUIRED",
            "submitted": false,
            "applied": false,
            "textSent": false,
            "imageSent": false,
        });
        assert!(is_zero_send_failure(Some("VERIFICATION_REQUIRED"), &d));
        let released =
            release_zero_send_flight(Some(flight), 2368, Some("VERIFICATION_REQUIRED"), &d)
                .unwrap();
        assert!(released);
        let ledger = Connection::open(dir.join("chat-flight.sqlite")).unwrap();
        assert_eq!(
            ledger
                .query_row("SELECT count(*) FROM pending", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0,
            "zhaopin verification failure must release zero-send pending"
        );
        drop(ledger);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn skip_space_close_only_accepts_boss_deliver_space_names() {
        assert!(valid_boss_deliver_space_name("boss-deliver-1798450000001"));
        for bad in [
            "",
            "boss-deliver-123",
            "boss-deliver-12345678901234",
            "boss-deliver-179845000000a",
            "user-space-1798450000001",
            "auto-greet-1798450000001",
        ] {
            assert!(!valid_boss_deliver_space_name(bad), "{bad}");
        }
    }
}
