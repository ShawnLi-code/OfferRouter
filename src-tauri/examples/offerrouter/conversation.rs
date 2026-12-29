use super::*;
use boss_ai_router_lib::ego::{parse_marked_json, run_ego_script_in_slot};
use sha2::{Digest, Sha256};
use std::fs;
pub(super) fn tool() -> Tool {
    Tool {
        name: "conversation",
        method: "LOCAL",
        route: "",
        mode: "act",
        info: json!({
        "name":"conversation","description":"inbox 传 platform、space、accountId 只读当前可见会话列表。其他操作另需 id 和 conversationId。读取已选会话或按原快照回复、发送已保存的 PNG/PDF。须唯一核实账号、公司、岗位、会话、消息与发送结果。仅限已接管的 Ego 空间。",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["space","accountId","kind"],"properties":{"platform":{"type":"string","enum":["liepin","job51","nowcoder","zhaopin"]},
        "id":{"type":"integer","minimum":1},"space":{"type":"string"},"accountId":{"type":"string"},"conversationId":{"type":"string"},"kind":{"type":"string","enum":["inbox","read","text","image","pdf"]},"text":{"type":"string"},"snapshot":{"type":"string"},"assetSha256":{"type":"string"}
        }}}),
    }
}
fn page_job_id<'a>(platform: &str, external: &'a str) -> Option<&'a str> {
    let id = external
        .strip_prefix(&format!("{platform}:"))
        .unwrap_or(external);
    (!id.is_empty() && !id.contains(':') && !id.contains('/') && !id.contains(char::is_whitespace))
        .then_some(id)
}
#[test]
fn native_job_keys() {
    for p in ["liepin", "job51", "nowcoder", "zhaopin"] {
        assert_eq!(page_job_id(p, &format!("{p}:001")), Some("001"));
        assert_eq!(page_job_id(p, "boss:001"), None);
        assert_eq!(page_job_id(p, &format!("{p}:company::title")), None);
    }
    assert_eq!(page_job_id("boss", "abc"), Some("abc"));
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(super) async fn call(state: &AppState, a: &Value) -> Result<Value, String> {
    let profile_id = state.db.active_profile_id();
    let state = state.for_profile(&profile_id)?;
    let inbox = a["kind"] == "inbox";
    let id = a["id"].as_i64().unwrap_or(0);
    if !inbox && id <= 0 {
        return Err("岗位编号缺失".into());
    }
    let j = if inbox {
        if a["platform"] == "boss" {
            return Err("BOSS 请用 sync".into());
        }
        json!({"platform":a["platform"]})
    } else {
        state.db.get_job_by_id(id).ok_or("岗位不存在")?
    };
    for field in ["accountId", "conversationId"] {
        if !(inbox && field == "conversationId")
            && !a[field].as_str().is_some_and(|s| !s.trim().is_empty())
        {
            return Err(format!("缺少 {field}"));
        }
    }
    let platform = j["platform"].as_str().ok_or("无平台")?;
    if a.get("platform").is_some_and(|p| p != platform) {
        return Err("平台不匹配".into());
    }
    let hosts = match platform {
        "boss" => vec!["www.zhipin.com"],
        "zhaopin" => vec!["i.zhaopin.com", "www.zhaopin.com"],
        "liepin" => vec!["www.liepin.com", "c.liepin.com"],
        "job51" => vec!["we.51job.com", "i.51job.com", "jobs.51job.com"],
        "nowcoder" => vec!["www.nowcoder.com"],
        _ => return Err("非招聘平台".into()),
    };
    let profile = profile_id.as_str();
    if state
        .db
        .get_platform_sync_states()
        .iter()
        .any(|s| s["platform"] == platform && s["breaker_active"] == true)
        || state
            .db
            .get_tracks()
            .iter()
            .any(|s| s["profile_id"] == profile && s["breaker_active"] == true)
    {
        return Err("熔断中".into());
    }
    let external = j["external_id"].as_str().unwrap_or("");
    let job_id = if inbox {
        ""
    } else {
        page_job_id(platform, external).ok_or("无平台岗位编号")?
    };
    let space = a["space"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("缺少空间")?;
    if !space
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err("空间名无效".into());
    }
    let cfg = state.db.get_settings();
    let bin = cfg
        .get("ego_browser_path")
        .map(String::as_str)
        .unwrap_or("");
    let mut meta = json!({"space":space,"hosts":hosts,"company":j["company_name"],"title":j["job_title"],"jobId":job_id,"accountId":a["accountId"],"conversationId":a["conversationId"],"kind":"read"});
    if inbox {
        meta["kind"] = json!("inbox");
    }
    let dir = state.db.resume_dir(false)?;
    let script = include_str!("../../ego_scripts/conversation.js");
    let scope = if platform == "boss" {
        profile.into()
    } else {
        format!("{platform}:{profile}")
    };
    let run = |args| {
        run_ego_script_in_slot(
            &state.slots,
            &scope,
            "核对已选会话",
            "INTERACTIVE",
            bin,
            script,
            args,
            60,
            |_| {},
        )
    };
    let (log, _, _) = run(meta.clone()).await?;
    let r = parse_marked_json(&log).map_err(|_| "无法核实原会话")?;
    if inbox {
        return Ok(
            json!({"ok":r["status"]=="INBOX" && r["items"].is_array(),"status":r["status"],"platform":platform,"coverage":"visible","items":r["items"]}),
        );
    }
    if r["status"] != "READ" || !r["messages"].is_array() {
        return Ok(json!({"ok":false,"status":r["status"]}));
    }
    let key = hash(
        json!([id, platform, meta, r["messages"]])
            .to_string()
            .as_bytes(),
    );
    let kind = a["kind"].as_str().ok_or("无操作")?;
    let asset = |file: &str| fs::read(dir.join(file)).ok().map(|b| hash(&b));
    if kind == "read" {
        return Ok(
            json!({"ok":true,"status":"READ","snapshot":key,"needsReceipt":r["needsReceipt"],"contextComplete":r["contextComplete"],"truncated":r["truncated"],"reason":r["reason"],"attachmentControls":r["attachmentControls"],"messages":r["messages"],"pdf":asset("resume-source.pdf"),"image":asset("resume-image.png")}),
        );
    }
    if platform == "boss" && kind == "text" && r["contextComplete"] != true {
        return Err("未核实完整历史，禁止发送文字".into());
    }
    if platform == "boss" && kind == "text" && r["needsReceipt"] != false {
        return Err("尚未核实唯一的简历送达回执，禁止发送文字".into());
    }
    if a["snapshot"] != key {
        return Err("会话有变化，需重新读取".into());
    }
    let last = r["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|m| m["sender"] == "HR" && m["automatic"] != true)
        .ok_or("无已核实来信")?;
    let lock = hash(
        json!([
            platform,
            external,
            a["accountId"],
            a["conversationId"],
            last["id"],
            kind
        ])
        .to_string()
        .as_bytes(),
    );
    meta["expected"] = r["messages"].clone();
    meta["kind"] = a["kind"].clone();
    let mut guard = None;
    if kind == "text" {
        let text = a["text"]
            .as_str()
            .filter(|t| !t.trim().is_empty() && t.trim() == *t)
            .ok_or("缺少回复")?;
        meta["text"] = json!(text);
    } else {
        let filename = match kind {
            "image" => "resume-image.png",
            "pdf" => "resume-source.pdf",
            _ => return Err("操作无效".into()),
        };
        if r["attachmentControls"][kind] != true {
            return Ok(json!({"ok":false,"status":"CHECK_ATTACHMENT","id":id,"kind":kind}));
        }
        let path = dir.join(filename);
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.share_mode(1);
        }
        guard = Some(opts.open(&path).map_err(|_| "附件不可用")?);
        let bytes = fs::read(&path).map_err(|_| "附件读取失败")?;
        if a["assetSha256"] != hash(&bytes)
            || !(if kind == "image" {
                bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            } else {
                bytes.starts_with(b"%PDF-")
            })
        {
            return Err("附件版本不符".into());
        }
        meta["path"] = json!(path);
        meta["filename"] = json!(filename);
    }
    let mut record = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(
            state.db.data_dir
                .join(format!("conversation-{lock}.attempt")),
        )
        .map_err(|_| "本条来信已有同类尝试或无法登记，勿重试")?;
    use std::io::Write;
    writeln!(record, "{id} {kind} {key}").map_err(|_| "登记失败")?;
    let (log, _, _) = run(meta).await?;
    drop(guard);
    let out = parse_marked_json(&log).map_err(|_| "结果不明，勿重试")?;
    writeln!(record, "{}", out["status"]).map_err(|_| "请核对发送状态")?;
    Ok(json!({"ok":out["status"]=="SENT","status":out["status"],"id":id,"kind":kind}))
}
