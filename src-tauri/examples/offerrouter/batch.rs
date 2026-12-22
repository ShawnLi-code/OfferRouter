use super::*;
mod approval;
use approval::*;
use rusqlite::{Connection, OpenFlags};
use std::{fs, path::Path, time::Instant};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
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
pub fn description() -> Value {
    json!({"name":"batch","mode":"manual","usage":"offerrouter batch PLAN.json [--confirm]","example":{"profileId":"Profile 1","jobs":[{"id":1,"platform":"boss","greetingText":"您好，希望交流。"},{"id":2,"platform":"liepin"},{"id":3,"platform":"zhaopin"}]},"description":"默认只读预览，最多9岗。Windows 本人弹窗确认一次，10分钟有效。BOSS 先图后文，猎聘/智联仅原生申请。遇异常停批，不重试。"})
}
fn clean(s: &str, n: usize) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= n
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}
fn parse(raw: &str) -> Result<Plan, String> {
    let p: Plan = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|_| "清单格式错误，见 describe batch")?;
    let mut ids = std::collections::HashSet::new();
    if p.profile != "Profile 1"
        || !(1..=9).contains(&p.jobs.len())
        || p.jobs.iter().any(|j| {
            j.id <= 0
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
                    "boss" => {
                        !clean(&j.greeting, 160)
                            || j.greeting.trim() != j.greeting
                            || j.greeting.to_lowercase().contains("github")
                    }
                    "liepin" | "zhaopin" | "job51" | "nowcoder" => !j.greeting.is_empty(),
                    _ => true,
                }
        })
    {
        return Err(
            "仅 Profile 1、1–9 个不重复岗位，BOSS 必须提供招呼语，其他渠道仅原生申请".into(),
        );
    }
    Ok(p)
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
        db.query_row("SELECT j.company_name,j.job_title,j.job_url,j.normalized_company FROM jobs j JOIN delivery_logs d ON d.job_id=j.id
          WHERE j.id=?1 AND j.status='PREPARED' AND j.platform='boss' AND j.chat_messages_json='[]'
          AND d.id=?2 AND d.status='PREPARED' AND d.platform='boss' AND d.action='AUTO_SEND' AND d.profile_id='Profile 1'
          AND d.greeting_text=?3 AND d.company_name=j.company_name AND d.job_title=j.job_title AND d.text_sent=0 AND d.image_sent=0
          AND NOT EXISTS (SELECT 1 FROM delivery_logs l WHERE l.id!=d.id AND l.status!='DRAFT' AND (l.job_id=j.id OR l.company_name=j.company_name OR (j.normalized_company!='' AND l.normalized_company=j.normalized_company)))",
          rusqlite::params![j.id,c.log_id,j.greeting],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(|_|"原会话记录不符或已有消息")?
    } else {
        db.query_row(
        "SELECT company_name,job_title,job_url,normalized_company FROM jobs j WHERE id=?1 AND platform=?2 AND status='NEW' AND NOT EXISTS (SELECT 1 FROM delivery_logs l WHERE l.status!='DRAFT' AND (l.job_id=j.id OR l.company_name=j.company_name OR (j.normalized_company!='' AND l.normalized_company=j.normalized_company)))",
        rusqlite::params![j.id,j.platform],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(|_|format!("{} 目标不符、已有历史或无法核验",j.id))?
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
    if let Some(c) = &j.continuation {
        target["continuation"] = json!(c)
    }
    Ok(target)
}
#[cfg(windows)]
fn approve(text: &str) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, title: *const u16, flags: u32) -> i32;
    }
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let body = wide(text);
    let title = wide("OfferRouter · 真实投递 · 请本人核对整批");
    // Both buffers are NUL terminated and live until the synchronous dialog closes. Default No.
    unsafe { MessageBoxW(0, body.as_ptr(), title.as_ptr(), 0x124) == 6 }
}
#[cfg(not(windows))]
fn approve(_: &str) -> bool {
    false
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
        d["status"] == "SENT_WITH_IMAGE" && d["imageSent"] == true && d["textSent"] == true
    } else {
        d["status"] == "SENT"
    }
}
pub async fn run(args: Vec<String>) -> Result<Value, String> {
    if !(args.len() == 1 || args.len() == 2 && args[1] == "--confirm") {
        return Err("用法见 describe batch".into());
    }
    let plan = parse(&fs::read_to_string(&args[0]).map_err(|_| "无法读取清单")?)?;
    execute(plan, args.len() == 2, None).await
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    plan: Value,
    #[serde(rename = "approvalSeq")]
    seq: Option<u64>,
}
pub async fn chat(args: Value) -> Result<Value, String> {
    let req: Request =
        serde_json::from_value(args).map_err(|_| "仅接受 plan 和可选 approvalSeq")?;
    let plan = parse(&req.plan.to_string())?;
    if plan
        .jobs
        .iter()
        .any(|j| j.platform != plan.jobs[0].platform)
        || (plan.jobs[0].platform != "boss" && !plan.resume.as_ref().is_some_and(|s| clean(s, 100)))
        || (plan.jobs[0].platform == "boss" && plan.resume.is_some())
        || !plan.account.as_ref().is_some_and(|s| {
            clean(s, 80)
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    {
        return Err("每批限同一平台和账号，原生申请须提供 resumeId，BOSS 使用本地图片".into());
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
    manual: bool,
    chat: Option<Option<u64>>,
    dir: PathBuf,
) -> Result<Value, String> {
    if plan.jobs.iter().any(|j| j.continuation.is_some())
        && (chat.is_none() || plan.jobs.len() != 1)
    {
        return Err("接续仅允许单个已重新授权的原会话".into());
    }
    let mut preview = String::from("Profile 1 · 真实投递 · 10 分钟内有效，异常即停\n");
    let mut seen = std::collections::HashSet::new();
    let mut urls = std::collections::HashSet::new();
    let mut targets = vec![];
    for j in &plan.jobs {
        let t = snapshot(&dir, j)?;
        if !seen.insert(t["companyKey"].clone()) || !urls.insert(job_key(&t)) {
            return Err("批内公司或岗位重复".into());
        }
        preview += &format!(
            "\n{} #{} {} · {}\n{}\n",
            j.platform,
            j.id,
            t["company_name"].as_str().unwrap(),
            t["job_title"].as_str().unwrap(),
            t["action"].as_str().unwrap()
        );
        targets.push(t);
    }
    let image_path = dir.join("resume-assets/resume-image.png");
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
        preview += &format!(
            "\n图片简历 {} ({} 字节)\n",
            image_path.display(),
            bytes.len()
        );
        Some(bytes)
    } else {
        None
    };
    let start = Instant::now();
    let mut grant = None;
    if let Some(seq) = chat {
        let mut public_targets = targets.clone();
        for t in &mut public_targets {
            let url = t["job_url"].as_str().unwrap().to_owned();
            t["urlSha256"] = json!(digest(url.as_bytes()));
            t["job_url"] = json!(url.split(['?', '#']).next());
            t.as_object_mut().unwrap().remove("action");
        }
        let scope = json!({"version":1,"accountId":plan.account,"profileId":plan.profile,"resumeId":plan.resume,"resumeSha256":image.as_ref().map(|bytes|digest(bytes)),"jobs":public_targets});
        let prompt = prompt_for(&scope);
        let pending = |reason: &str| json!({"ok":true,"status":"CONFIRMATION_REQUIRED","sent":false,"scope":scope,"confirmationRequest":prompt,"reason":reason,"next":"请在绑定私聊原样发送确认请求，等待本人明确回复"});
        let Some(seq) = seq else {
            return Ok(pending("预览"));
        };
        #[cfg(not(test))]
        let policy = Policy::load(&dir)?;
        #[cfg(test)]
        let policy = Policy::fixture(&dir);
        match policy.verify(seq, &prompt) {
            Ok(until) => {
                reserve(&dir, &format!("approval-{seq}"))?;
                grant = Some((policy, seq, prompt, until));
            }
            Err(e) => return Ok(pending(&e)),
        }
    } else if !manual {
        return Ok(json!({"ok":true,"preview":preview,"targets":targets,"sent":false}));
    } else if !approve(&(preview + "\n确认按以上顺序执行？")) || start.elapsed().as_secs() >= 600
    {
        return Err("已取消或超时".into());
    }
    let db = Arc::new(Database::open_in_dir(&dir)?);
    let state = Arc::new(AppState::new(db.clone(), Arc::new(NoopEventSink)));
    let mut done = vec![];
    for (j, t) in plan.jobs.iter().zip(targets) {
        let boss = j.platform == "boss";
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
        if start.elapsed().as_secs() >= 600 {
            return Err("授权已过期".into());
        }
        if let Some((policy, seq, prompt, until)) = &grant {
            if policy.verify(*seq, prompt)? != *until {
                return Err("授权已变化".into());
            }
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
        let body = json!({"profileId":plan.profile,"chatGuard":grant.as_ref().map(|g|json!({"accountId":plan.account,"resumeId":plan.resume,"until":g.3})),"batchTarget":t,"autoSend":true,"sendImageResume":boss,"greetingText":j.greeting});
        #[cfg(test)]
        if grant.is_some() {
            assert_eq!(body["chatGuard"]["accountId"], "demo");
            assert_eq!(
                body["batchTarget"]["order"],
                json!(["resumeImage", "greetingText"])
            );
            return Ok(json!({"status":"MOCK_DISPATCH","body":body}));
        }
        let res = dispatch(
            state.clone(),
            "POST",
            &format!("/api/jobs/{}/deliver", j.id),
            &body.to_string(),
        )
        .await;
        let d = &res.body["delivery"];
        let status = d
            .get("status")
            .or_else(|| res.body.get("status"))
            .or_else(|| res.body.get("code"));
        eprintln!(
            "{}",
            json!({"id":j.id,"status":status,"http":res.status,"imageSent":d["imageSent"],"textSent":d["textSent"]})
        );
        if res.status != 200 || !complete(&j.platform, d) {
            if chat.is_some() {
                return Ok(
                    json!({"ok":false,"status":"STOPPED","reason":status,"http":res.status,"id":j.id,"completed":done,"imageSent":d["imageSent"],"textSent":d["textSent"],"taskSpaceId":d["taskSpaceId"],"next":"暂停并通过聊天核对当前会话，勿重试"}),
                );
            }
            return Err(format!("{} 未确证完成，已停批，请核对会话，勿重试", j.id));
        }
        done.push(j.id);
    }
    Ok(json!({"ok":true,"status":"COMPLETED","completed":done}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits() {
        let p = r#"{"profileId":"Profile 1","jobs":[{"id":1,"platform":"boss","greetingText":"您好"}]}"#;
        assert!(parse(p).is_ok());
        for bad in [
            p.replace("Profile 1", "Profile 2"),
            p.replace("您好", ""),
            p.replace("boss", "liepin"),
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
            CREATE TABLE delivery_logs(job_id,company_name,normalized_company,status);
            INSERT INTO jobs VALUES(1,'liepin','示例公司','测试','https://www.liepin.com/job/123.shtml','示例','NEW');").unwrap();
        let item = Item {
            continuation: None,
            id: 1,
            platform: "liepin".into(),
            greeting: String::new(),
        };
        let first = snapshot(&dir, &item).unwrap();
        c.execute_batch("UPDATE jobs SET job_title='新岗位'")
            .unwrap();
        assert_ne!(first, snapshot(&dir, &item).unwrap());
        c.execute_batch("INSERT INTO delivery_logs VALUES(2,'示例企业','示例','DELIVERED');")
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
            CREATE TABLE delivery_logs(id,job_id,status,platform,action,profile_id,greeting_text,company_name,job_title,text_sent,image_sent,normalized_company);
            INSERT INTO jobs VALUES(1,'boss','公司','测试','https://www.zhipin.com/job_detail/example.html','公司','PREPARED','[]');
            INSERT INTO delivery_logs VALUES(7,1,'PREPARED','boss','AUTO_SEND','Profile 1','您好','公司','测试',0,0,'公司');").unwrap();
        let j = Item {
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
        for update in ["UPDATE delivery_logs SET text_sent=1","UPDATE delivery_logs SET image_sent=1","UPDATE delivery_logs SET profile_id='Profile 2'","UPDATE delivery_logs SET greeting_text='不同'","UPDATE jobs SET chat_messages_json='[1]'","INSERT INTO delivery_logs SELECT 8,1,'DELIVERED','boss','AUTO_SEND','Profile 1','您好','公司','测试',1,1,'公司'"]{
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
    }
}
