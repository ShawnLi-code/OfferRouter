use super::*;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn reserve(dir: &Path, key: &str) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(format!("chat-{key}.attempt")))
        .map(|_| ())
        .map_err(|_| "已消费或登记失败，禁止重试".into())
}
// Accept outstanding plans created before neutral previews were introduced.
fn legacy_prompt(scope: &Value) -> String {
    let encoded = scope.to_string().replace("`", "\\u0060");
    if scope["version"] == 2 {
        return format!("按清单顺序执行以下整批？apply 为申请站内简历，greetingText 为发送定稿首招呼，resumeImage 为发图片。10 分钟内可直接回复「可以投递」。\n```json\n{encoded}\n```");
    }
    format!("确认真实投递以下整批？按清单顺序，BOSS 先图后文，其他平台仅申请指定站内简历。10 分钟内直接引用回复「确认投递」。\n```json\n{encoded}\n```")
}
const PREVIEW: &str =
    "本批投递范围（按顺序执行，apply 为申请简历，greetingText 为首招呼，resumeImage 为图片简历）";
pub fn prompt_for(scope: &Value) -> String {
    let encoded = scope.to_string().replace("`", "\\u0060");
    format!("{PREVIEW}\n```json\n{encoded}\n```")
}
fn previous_format(prompt: &str) -> Option<String> {
    let raw = prompt
        .strip_prefix(PREVIEW)?
        .strip_prefix("\n```json\n")?
        .strip_suffix("\n```")?;
    let scope: Value = serde_json::from_str(raw).ok()?;
    Some(legacy_prompt(&scope))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub(super) owner: String,
    pub(super) campaign: Option<campaign::Campaign>,
    #[serde(default)]
    assignment: Option<Assignment>,
    pub(super) agent: String,
    #[serde(skip)]
    log: PathBuf,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Assignment {
    seq: u64,
    message_sha256: String,
    request_sha256: String,
}
// Accept affirmative instructions only. A question about platform support may follow
// an explicit command, but a qualification, exception or second command may not.
fn affirmative(raw: &str) -> bool {
    let text = raw.trim().trim_end_matches(['。', '！', '!']);
    let (cmd, tail) = text.split_once("然后").unwrap_or((text, ""));
    if !matches!(
        cmd.trim_end_matches([' ', '，', ',']),
        "确认投递"
            | "可以投递"
            | "开始投递"
            | "直接投递"
            | "按清单投递"
            | "这批可以投递"
            | "可以直接投递"
            | "整批投递"
    ) {
        return false;
    }
    if !text.contains("然后") {
        return true;
    }
    // Accept only a separate diagnostic question with a closed vocabulary.
    static QUESTION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    QUESTION.get_or_init(||regex::Regex::new(
        r"^(?:研究下|研究一下|看看)(?:猎聘|智联|前程无忧|牛客|BOSS)(?:[和、](?:猎聘|智联|前程无忧|牛客|BOSS))*(?:是不是(?:打招呼|投递)有问题(?:[ ，,]+现在)?|现在)?(?:能正常(?:打招呼和投递|投递|打招呼)吗)[?？]?$"
    ).unwrap()).is_match(tail.trim())
}
impl Policy {
    #[cfg(test)]
    pub fn fixture(dir: &Path) -> Self {
        Self {
            assignment: None,
            campaign: fs::read(dir.join("campaign.json"))
                .ok()
                .map(|raw| serde_json::from_slice(&raw).unwrap()),
            owner: "usr_demo".into(),
            agent: "ai-demo".into(),
            log: dir.into(),
        }
    }
    #[cfg(not(test))]
    pub fn load(dir: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        let home = dirs::home_dir().ok_or("无法定位当前用户目录")?;
        #[cfg(not(windows))]
        let home = PathBuf::from("/nonexistent/disabled");
        let root = home.join("AppData/Local/OfferRouter");
        if dir
            .canonicalize()
            .ok()
            .filter(|p| Some(p) == root.join("data").canonicalize().ok().as_ref())
            .is_none()
        {
            return Err("数据目录未绑定".into());
        }
        let raw = fs::read_to_string(root.join("chat-policy.json"))
            .map_err(|_| "尚未配置本机聊天信任策略")?;
        let mut p: Self =
            serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| "策略格式错误")?;
        if !p.owner.starts_with("usr_")
            || !p.agent.starts_with("ai-")
            || [&p.owner, &p.agent].iter().any(|s| {
                !s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            })
        {
            return Err("身份配置错误".into());
        }
        p.log = home
            .join(".mirasim/chat/rooms")
            .join(format!("dm-{}+{}", p.agent, p.owner))
            .join("log");
        Ok(p)
    }
    pub fn verify(&self, seq: u64, prompt: &str) -> Result<i64, String> {
        self.check(Some(seq), prompt).map(|(_, until)| until)
    }
    pub fn discover(&self, prompt: &str) -> Result<(u64, i64), String> {
        self.check(None, prompt)
    }
    fn check(&self, selected: Option<u64>, prompt: &str) -> Result<(u64, i64), String> {
        let mut request = None;
        let mut approved = None;
        let records = self.records()?;
        let seq = selected
            .or_else(|| {
                records
                    .iter()
                    .rev()
                    .find(|v| v["by"] == self.owner)
                    .and_then(|v| v["seq"].as_u64())
            })
            .ok_or("没有本人消息")?;
        let legacy = previous_format(prompt);
        let matches_plan = |v: &Value| v == prompt || legacy.as_ref().is_some_and(|old| v == old);
        let mut ambiguous = false;
        for v in records {
            let n = v["seq"].as_u64().unwrap();
            if n < seq && v["kind"] == "message" && v["by"] == self.owner {
                request = None;
                ambiguous = false;
            }
            if n < seq
                && v["kind"] == "message"
                && v["by"] == self.agent
                && v["via"] == self.owner
                && v["text"].as_str().is_some_and(|s| {
                    s.starts_with(PREVIEW)
                        || s.starts_with("确认真实投递以下整批？")
                        || s.starts_with("按清单顺序执行以下整批？")
                })
                && !matches_plan(&v["text"])
            {
                ambiguous = true;
            }
            if n < seq
                && v["kind"] == "message"
                && v["by"] == self.agent
                && v["via"] == self.owner
                && matches_plan(&v["text"])
            {
                request = Some(v);
                continue;
            }
            if request.is_some()
                && matches!(v["kind"].as_str(), Some("edit" | "retract"))
                && (v["target"].as_u64().is_none()
                    || v["target"] == seq
                    || request.as_ref().is_some_and(|q| q["seq"] == v["target"])
                    || v["by"] == self.owner)
            {
                return Err("会话有编辑或撤回".into());
            }
            if n == seq {
                // Local operator pins one reviewed task to the exact original owner message.
                if let Some(a) = self.assignment.as_ref().filter(|a| a.seq == seq) {
                    if v["kind"] != "message"
                        || v["by"] != self.owner
                        || !v["via"].is_null()
                        || digest(v["text"].as_str().unwrap_or("").as_bytes()) != a.message_sha256
                        || (digest(prompt.as_bytes()) != a.request_sha256
                            && !legacy
                                .as_ref()
                                .is_some_and(|old| digest(old.as_bytes()) == a.request_sha256))
                    {
                        return Err("超出本次任务授权".into());
                    }
                    let issued = DateTime::parse_from_rfc3339(v["ts"].as_str().unwrap_or(""))
                        .map_err(|_| "时间无效")?
                        .timestamp();
                    if !(0..3600).contains(&(Utc::now().timestamp() - issued)) {
                        return Err("任务授权超时".into());
                    }
                    approved = Some(issued + 3600);
                    request = Some(v);
                    continue;
                }
                let Some(q) = request.as_ref() else {
                    return Err("没有匹配的清单".into());
                };
                if v["kind"] != "message"
                    || v["by"] != self.owner
                    || !v["via"].is_null()
                    || (if v["reply"].is_null() {
                        ambiguous || v["thread"] != q["thread"] || !q["reply"].is_null()
                    } else {
                        v["reply"] != q["seq"]
                    })
                    || !v["text"].as_str().is_some_and(affirmative)
                {
                    return Err("本人授权不明确或清单有歧义".into());
                }
                let timestamp = |m: &Value| {
                    DateTime::parse_from_rfc3339(m["ts"].as_str().unwrap_or(""))
                        .map(|t| t.timestamp())
                        .map_err(|_| "时间无效")
                };
                let issued = timestamp(q)?;
                let at = timestamp(&v)?;
                let now = Utc::now().timestamp();
                if at < issued || at > now || now - issued >= 600 {
                    return Err("授权时间无效或过期".into());
                }
                approved = Some(issued + 600);
            } else if n > seq && v["by"] == self.owner {
                return Err("本人有后续消息，请重新核对".into());
            }
        }
        approved
            .map(|until| (seq, until))
            .ok_or("未找到本人确认".into())
    }
}

#[cfg(test)]
#[tokio::test]
async fn chat_flow() {
    let dir = env::temp_dir().join(format!("or-chat-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    let (id,_)=db.upsert_job(&json!({"platform":"boss","external_id":"demo","job_title":"测试","company_name":"虚构公司","job_url":"https://www.zhipin.com/job_detail/demo.html","status":"NEW"})).unwrap();
    drop(db);
    let img = dir.join("resume-assets/resume-image.png");
    fs::create_dir_all(img.parent().unwrap()).unwrap();
    let png = b"\x89PNG\r\n\x1a\n";
    fs::write(&img, png).unwrap();
    let plan = || {
        parse(&json!({"accountId":"demo","profileId":"Profile 1","jobs":[{"id":id,"platform":"boss","greetingText":"你好"}]}).to_string()).unwrap()
    };
    let call = |p, seq| execute_in(p, false, Some(seq), dir.clone());
    let preview = call(plan(), None).await.unwrap();
    let now = Utc::now();
    let prompt = &preview["confirmationRequest"];
    let log = dir.join("fixture.jsonl");
    let write = |who: &str, reply: u64, age: i64, text: &str| {
        let ts = (now - chrono::Duration::seconds(age)).to_rfc3339();
        let q =
            json!({"kind":"message","seq":1,"ts":ts,"by":"ai-demo","via":"usr_demo","text":prompt});
        let a = json!({"kind":"message","seq":2,"reply":reply,"ts":ts,"by":who,"text":text});
        fs::write(&log, format!("{q}\n{a}\n")).unwrap();
    };
    for (who, reply, age, text) in [
        ("ai-demo", 1, 0, "确认投递"),
        ("usr_demo", 9, 0, "确认投递"),
        ("usr_demo", 1, 601, "确认投递"),
        ("usr_demo", 1, 0, "可以"),
        ("usr_other", 1, 0, "确认投递"),
    ] {
        write(who, reply, age, text);
        assert_eq!(
            call(plan(), Some(2)).await.unwrap()["status"],
            if age >= 600 {
                "EXPIRED"
            } else {
                "SCOPE_REVIEW"
            }
        )
    }
    write("usr_demo", 1, 0, "确认投递");
    let mut policy = Policy::fixture(&dir);
    policy.assignment = Some(Assignment {
        seq: 2,
        message_sha256: digest("确认投递".as_bytes()),
        request_sha256: digest(prompt.as_str().unwrap().as_bytes()),
    });
    assert!(policy.verify(2, prompt.as_str().unwrap()).is_ok());
    assert!(policy.verify(2, "other").is_err());
    let legacy = legacy_prompt(&preview["scope"]);
    policy.assignment.as_mut().unwrap().request_sha256 = digest(legacy.as_bytes());
    assert_eq!(policy.discover(prompt.as_str().unwrap()).unwrap().0, 2);
    assert!(!prompt.as_str().unwrap().contains("回复"));
    assert_eq!(call(plan(), None).await.unwrap()["status"], "AUTHORIZED");
    let original = fs::read_to_string(&log).unwrap();
    for (target, accepted) in [(3, true), (2, false)] {
        let edit = json!({"kind":"edit","seq":4,"target":target,"by":"ai-demo"});
        fs::write(&log, format!("{original}{edit}\n")).unwrap();
        assert_eq!(policy.verify(2, prompt.as_str().unwrap()).is_ok(), accepted);
    }
    write("usr_demo", 1, 0, "撤回");
    assert!(policy.verify(2, prompt.as_str().unwrap()).is_err());
    write("usr_demo", 1, 0, "确认投递");
    let mut changed = plan();
    changed.jobs[0].greeting = "变更".into();
    assert_eq!(
        call(changed, Some(2)).await.unwrap()["status"],
        "SCOPE_REVIEW"
    );
    let mut changed = plan();
    changed.account = Some("other".into());
    assert_eq!(
        call(changed, Some(2)).await.unwrap()["status"],
        "SCOPE_REVIEW"
    );
    fs::write(&img, [png.as_slice(), b"x"].concat()).unwrap();
    assert_eq!(
        call(plan(), Some(2)).await.unwrap()["status"],
        "SCOPE_REVIEW"
    );
    fs::write(&img, png).unwrap();
    assert_eq!(call(plan(), Some(2)).await.unwrap()["status"], "COMPLETED");
    assert!(call(plan(), Some(2)).await.is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[cfg(test)]
#[test]
fn clear_consent_only() {
    for text in [
        "可以投递",
        "直接投递！",
        "可以投递 然后看看牛客和猎聘能正常打招呼吗",
        "可以投递 然后研究下智联是不是投递有问题 现在能正常投递吗",
    ] {
        assert!(affirmative(text), "{text}")
    }
    for text in [
        "可以",
        "不要投递",
        "可以投递吗",
        "先投一个",
        "可以投递，除了甲",
        "可以投递 然后停止",
        "可以投递 然后看看智联，暂时不投",
        "引用：确认投递",
    ] {
        assert!(!affirmative(text), "{text}")
    }
}
#[cfg(test)]
#[tokio::test]
async fn single_owner_message_covers_entire_ordered_batch() {
    let dir = env::temp_dir().join(format!("or-mixed-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    let mut jobs = vec![];
    for (platform, url) in [
        ("liepin", "https://www.liepin.com/job/123.shtml"),
        ("zhaopin", "https://www.zhaopin.com/jobdetail/abc.htm"),
    ] {
        let (id,_)=db.upsert_job(&json!({"platform":platform,"external_id":platform,"job_title":"测试","company_name":format!("虚构{platform}"),"job_url":url,"status":"NEW"})).unwrap();
        let mut job = json!({"id":id,"platform":platform,"accountId":"demo","greetingText":"你好"});
        if platform == "liepin" {
            job["greetingOnly"] = json!(true)
        } else {
            job["resumeId"] = json!("r1")
        }
        jobs.push(job);
    }
    drop(db);
    let make = || parse(&json!({"profileId":"Profile 1","jobs":jobs}).to_string()).unwrap();
    let call = |plan, seq| execute_in(plan, false, Some(seq), dir.clone());
    let preview = call(make(), None).await.unwrap();
    let ts = Utc::now().to_rfc3339();
    let prompt = preview["confirmationRequest"].as_str().unwrap();
    let q = json!({"kind":"message","seq":1,"by":"ai-demo","via":"usr_demo","text":prompt,"ts":ts});
    let a = json!({"kind":"message","seq":3,"by":"usr_demo","text":"可以投递","ts":ts});
    let log = dir.join("fixture.jsonl");
    let policy = Policy::fixture(&dir);
    let other = json!({"kind":"message","seq":2,"by":"ai-demo","via":"usr_demo","text":prompt_for(&json!({"other":1})),"ts":ts});
    fs::write(&log, format!("{q}\n{other}\n{a}\n")).unwrap();
    assert!(policy.discover(prompt).is_err());
    let stop = json!({"kind":"message","seq":4,"by":"usr_demo","text":"停止","ts":ts});
    fs::write(&log, format!("{q}\n{a}\n{stop}\n")).unwrap();
    assert!(policy.verify(3, prompt).is_err());
    fs::write(&log, format!("{q}\n{a}\n")).unwrap();
    assert_eq!(policy.discover(prompt).unwrap().0, 3);
    let covered = call(make(), None).await.unwrap();
    assert_eq!(covered["status"], "AUTHORIZED");
    assert_eq!(covered["sent"], false);
    assert!(covered.get("confirmationRequest").is_none());
    let mut swapped = make();
    swapped.jobs.reverse();
    assert_eq!(
        call(swapped, Some(3)).await.unwrap()["status"],
        "SCOPE_REVIEW"
    );
    let result = call(make(), Some(3)).await.unwrap();
    assert_eq!(result["completed"], json!([jobs[0]["id"], jobs[1]["id"]]));
    assert_eq!(result["outcomes"][0]["chatGuard"]["greetingOnly"], true);
    assert_eq!(result["outcomes"][1]["chatGuard"]["resumeId"], "r1");
    assert!(call(make(), Some(3)).await.is_err());
    fs::remove_dir_all(dir).unwrap();
}

impl Policy {
    pub(super) fn records(&self) -> Result<Vec<Value>, String> {
        let mut files = fs::read_dir(&self.log)
            .map_err(|_| "无法核对原会话")?
            .map(|e| e.map(|x| x.path()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "无法枚举会话")?;
        files.sort();
        let mut records = Vec::new();
        let mut prev = 0;
        for f in files {
            if f.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            for line in io::BufReader::new(fs::File::open(f).map_err(|_| "无法打开会话")?).lines()
            {
                let v: Value = serde_json::from_str(&line.map_err(|_| "会话读取失败")?)
                    .map_err(|_| "会话记录损坏")?;
                let n = v["seq"].as_u64().ok_or("缺少序号")?;
                if n <= prev {
                    return Err("会话序号异常".into());
                }
                prev = n;
                records.push(v);
            }
        }
        Ok(records)
    }
}
