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
pub fn prompt_for(scope: &Value) -> String {
    let encoded = scope.to_string().replace("`", "\\u0060");
    format!("确认真实投递以下整批？按清单顺序，BOSS 先图后文，其他平台仅申请指定站内简历。10 分钟内直接引用回复「确认投递」。\n```json\n{encoded}\n```")
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    owner: String,
    #[serde(default)]
    assignment: Option<Assignment>,
    agent: String,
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
impl Policy {
    #[cfg(test)]
    pub fn fixture(dir: &Path) -> Self {
        Self {
            assignment: None,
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
        let mut files = fs::read_dir(&self.log)
            .map_err(|_| "无法核对原会话")?
            .map(|e| e.map(|x| x.path()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "无法枚举会话")?;
        files.sort();
        let mut prev = 0;
        let mut request = None;
        let mut approved = None;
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
                if n < seq
                    && v["kind"] == "message"
                    && v["by"] == self.agent
                    && v["via"] == self.owner
                    && v["text"] == prompt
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
                            || digest(v["text"].as_str().unwrap_or("").as_bytes())
                                != a.message_sha256
                            || digest(prompt.as_bytes()) != a.request_sha256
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
                        || v["reply"] != q["seq"]
                        || v["text"] != "确认投递"
                    {
                        return Err("需要本人直接引用清单确认".into());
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
        }
        approved.ok_or("未找到本人确认".into())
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
            "CONFIRMATION_REQUIRED"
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
        "CONFIRMATION_REQUIRED"
    );
    let mut changed = plan();
    changed.account = Some("other".into());
    assert_eq!(
        call(changed, Some(2)).await.unwrap()["status"],
        "CONFIRMATION_REQUIRED"
    );
    fs::write(&img, [png.as_slice(), b"x"].concat()).unwrap();
    assert_eq!(
        call(plan(), Some(2)).await.unwrap()["status"],
        "CONFIRMATION_REQUIRED"
    );
    fs::write(&img, png).unwrap();
    assert_eq!(
        call(plan(), Some(2)).await.unwrap()["status"],
        "MOCK_DISPATCH"
    );
    assert!(call(plan(), Some(2)).await.is_err());
    fs::remove_dir_all(dir).unwrap();
}
