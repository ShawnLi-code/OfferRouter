mod free;
use super::{json, Database, Tool, Value};
use boss_ai_router_lib::{llm, reply_advisor};
use std::{env, path::{Path, PathBuf}, time::Instant};

pub(super) const PINNED_ROUTE: &str = "opendesign/deepseek-v4.1-flash-1214";

pub(super) fn tool() -> Tool {
    Tool {
        name: "draft_preview",
        method: "LOCAL",
        route: "",
        mode: "act",
        info: json!({
            "name":"draft_preview",
            "description":"只读 router.db 模型和风格设置。启用本地 WorkBuddy 备用时单独保存冷却状态和 Windows 加密草稿。将传入的脱敏素材交给配置模型，不读取真实简历、不写岗位、不发HR消息。greeting/reply 必传 resume 和 job，tune 必传 target 和 reference。route=group/free 仅本次使用本机 Magpie 免费组；route=opendesign/deepseek-v4.1-flash-1214 仅用于 mode=reply，复用本机 Magpie 入口强制仅该模型，不缓存、不重试、无任何回退（含空响应返回错误）。返回 used_llm、configured_model、requested_model、response_model（未披露为 null）、model_identity、local_fallback、elapsed_ms 和 greeting/templates/stylePrompt。",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["mode"],"properties":{
                "mode":{"type":"string","enum":["greeting","reply","tune"]},
                "route":{"type":"string","enum":["group/free","opendesign/deepseek-v4.1-flash-1214"],"description":"仅本次拟稿：group/free 使用本机 Magpie 免费组；opendesign/deepseek-v4.1-flash-1214 仅 mode=reply，复用本机 Magpie 连接强制仅该模型，无任何回退"},
                "target":{"type":"string","enum":["greeting","reply"]},
                "reference":{"type":"string","description":"脱敏参考稿，可用换行分隔多条"},
                "stylePrompt":{"type":"string","description":"本次覆盖已保存风格，或作为调优要求"},
                "customHint":{"type":"string","description":"HR 最新补充"},
                "resume":{"type":"object","description":"模拟简历，summary、skills、years_label、experiences"},
                "job":{"type":"object","description":"模拟岗位，job_title、company_name、jd_text"},
                "messages":{"type":"array","minItems":0,"items":{"type":"object","description":"sender 为 HR、ME 或 SYSTEM，text 为正文，kind、file、receipt 为卡片类型、文件及回执。仅预览，无法验证历史完整性"}}
            }}
        }),
    }
}

pub(super) async fn preview(input: Value) -> Result<Value, String> {
    let dir = env::var_os("OFFERROUTER_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("请显式设置绝对路径 OFFERROUTER_DATA_DIR")?;
    preview_at(&dir, input).await
}

async fn preview_at(dir: &Path, input: Value) -> Result<Value, String> {
    let mode = input["mode"].as_str().ok_or("缺少 mode")?;
    if mode == "tune" {
        if input["target"].is_null() || input["reference"].is_null() {
            return Err("tune 需要 target 和 reference".into());
        }
    } else if !input["resume"].is_object() || !input["job"].is_object() {
        return Err("请提供模拟 resume 和 job".into());
    }
    let mut settings = Database::draft_settings(dir)?;
    let configured_model = settings.get("llm_model").cloned();
    if let Some(style) = input["stylePrompt"].as_str() {
        let key = if mode == "reply" {
            "followup_reply_prompt"
        } else {
            "greeting_prompt"
        };
        settings.insert(key.into(), style.into());
    }
    let start = Instant::now();
    let mut out = if let Some(route) = input.get("route").cloned().or_else(|| {
        (settings.get("llm_model").map(|s| s.trim()) == Some("group/free"))
            .then(|| json!("group/free"))
    }) {
        if route == PINNED_ROUTE {
            if mode != "reply" {
                return Err(format!("route={PINNED_ROUTE} 仅支持 mode=reply"));
            }
            pinned_settings(&mut settings)?;
            #[cfg(test)]
            if let Some(port) = input["_mock_port"].as_u64() {
                settings.insert("llm_base_url".into(), format!("http://127.0.0.1:{port}/v1"));
            }
            let mut result = generate(&settings, &input).await;
            if result["ok"] == true && result["response_model"] != PINNED_ROUTE {
                result["ok"] = json!(false);
                result["llm_error"] = json!("无法核实指定模型，已丢弃草稿");
                result.as_object_mut().unwrap().remove("templates");
            }
            result["model_identity"] = json!(identity(&result));
            result["configured_model"] = json!(configured_model);
            result["requested_model"] = json!(PINNED_ROUTE);
            result["verified_free_model"] = json!(false);
            result["local_fallback"] = json!(false);
            result["fallback_used"] = json!(false);
            result["elapsed_ms"] = json!(start.elapsed().as_millis());
            return Ok(result);
        }
        if route != "group/free" {
            return Err("仅支持 group/free 或 opendesign/deepseek-v4.1-flash-1214".into());
        }
        group_settings(&mut settings)?;
        if mode != "greeting" {
            #[cfg(test)]
            if let Some(port) = input["_mock_port"].as_u64() {
                settings.insert("llm_base_url".into(), format!("http://127.0.0.1:{port}/v1"));
            }
            let mut result = generate(&settings, &input).await;
            result["model_identity"] = json!(identity(&result));
            result["configured_model"] = json!(configured_model);
            result["requested_model"] = json!("group/free");
            result["verified_free_model"] =
                json!(result["ok"] == true && free_model(result["response_model"].as_str()));
            result["local_fallback"] = json!(false);
            result["elapsed_ms"] = json!(start.elapsed().as_millis());
            return Ok(result);
        }
        let db = rusqlite::Connection::open(dir.join("group-draft.sqlite"))
            .map_err(|_| "拟稿验证库不可用")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY,started INTEGER,model TEXT,greeting_hash TEXT)").map_err(|_|"拟稿验证库不可用")?;
        db.execute(
            "INSERT INTO attempts(started) VALUES(?1)",
            [chrono::Utc::now().timestamp()],
        )
        .map_err(|_| "无法登记拟稿")?;
        let attempt = db.last_insert_rowid();
        let mut result = generate(&settings, &input).await;
        result["model_identity"] = json!(identity(&result));
        result["configured_model"] = json!(configured_model);
        result["requested_model"] = json!("group/free");
        result["local_fallback"] = json!(false);
        result["cache_hit"] = json!(false);
        result["verified_free_model"] = json!(verified(&result));
        if verified(&result) {
            use sha2::{Digest, Sha256};
            let hash = format!(
                "{:x}",
                Sha256::digest(result["greeting"].as_str().unwrap().as_bytes())
            );
            db.execute(
                "UPDATE attempts SET model=?1,greeting_hash=?2 WHERE id=?3",
                rusqlite::params![result["response_model"].as_str(), hash, attempt],
            )
            .map_err(|_| "无法记录拟稿结果")?;
        }
        result
    } else {
        match env::var_os("OFFERROUTER_WORKBUDDY_BASE") {
            Some(pin) => free::run(dir, &settings, &input, pin.to_str().unwrap_or("")).await?,
            None => generate(&settings, &input).await,
        }
    };
    out["elapsed_ms"] = json!(start.elapsed().as_millis());
    out["configured_model"] = json!(configured_model);
    Ok(out)
}

async fn generate(settings: &std::collections::HashMap<String, String>, input: &Value) -> Value {
    let mut out = match input["mode"].as_str().unwrap_or("") {
        "tune" => llm::tune_draft(settings, input).await,
        "greeting" => {
            llm::generate_greeting_with_llm(&input["job"], &input["resume"], None, settings).await
        }
        "reply" => {
            reply_advisor::generate_contextual_replies(
                &input["job"],
                &input["resume"],
                input["messages"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
                settings,
                input["customHint"].as_str().unwrap_or(""),
            )
            .await
        }
        _ => return json!({"ok":false,"error":"未知 mode"}),
    };
    if input["mode"] == "reply" {
        out["contextComplete"] = Value::Null;
        out["autoReplyAllowed"] = json!(false);
    }
    out["response_model"] = json!(out["response_model"].as_str());
    out["model"] = out["response_model"].clone();
    out["ok"] = json!(out["used_llm"] == true);
    if out["ok"] == false {
        out.as_object_mut().unwrap().remove("templates");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draft_schema_rejects_writes_and_unknown_modes() {
        let t = tool();
        for input in [
            json!({"mode":"send"}),
            json!({"mode":"reply","id":1}),
            json!({"mode":"greeting","autoSend":true}),
            json!({"mode":"tune","llm_base_url":"invalid"}),
        ] {
            assert!(t.prepare(input).is_err());
        }
        assert!(t
            .prepare(json!({"mode":"reply","job":{},"resume":{},"messages":[]}))
            .is_ok());
        assert!(t
            .prepare(json!({"mode":"reply","route":PINNED_ROUTE,"job":{},"resume":{},"messages":[]}))
            .is_ok());
        assert!(!llm::allows_draft("请看我的 Git Hub"));
    }
}

fn magpie_settings(
    opts: &mut std::collections::HashMap<String, String>,
    model: &str,
) -> Result<(), String> {
    let base = opts.get("llm_base_url").map(|s| s.trim()).ok_or("缺少已配置的 Magpie 地址")?;
    let key = opts.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    if base.trim_end_matches('/') != "http://127.0.0.1:3425/v1" || key.is_empty() {
        return Err("未核实本机 Magpie 入口".into());
    }
    opts.insert("llm_model".into(), model.into());
    opts.insert("_preview_free".into(), String::new());
    Ok(())
}
fn group_settings(opts: &mut std::collections::HashMap<String, String>) -> Result<(), String> {
    magpie_settings(opts, "group/free")
}
fn pinned_settings(opts: &mut std::collections::HashMap<String, String>) -> Result<(), String> {
    magpie_settings(opts, PINNED_ROUTE)
}
fn identity(v: &Value) -> &'static str {
    match v["response_model"].as_str().map(str::trim) {
        None | Some("") => "undisclosed",
        Some(m) if m.starts_with("group/") => "route_only",
        Some(_) => "reported_model",
    }
}
fn verified(v: &Value) -> bool {
    v["ok"] == true
        && v["used_llm"] == true
        && v["greeting"]
            .as_str()
            .is_some_and(|g| !g.trim().is_empty() && llm::allows_draft(g))
        && free_model(v["response_model"].as_str())
}
pub(super) fn free_model(model: Option<&str>) -> bool {
    matches!(
        model,
        Some(
            "hy4flash-free"
                | "workbuddy-ai/hy4flash-free"
                | "deepseek-v4.1-flash"
                | "workbuddy-ai/deepseek-v4.1-flash"
        )
    )
}
#[cfg(test)]
#[test]
fn group_is_scoped() {
    let mut opts = std::collections::HashMap::from([
        ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ("llm_model".into(), "demo".into()),
        ("llm_api_key".into(), "demo".into()),
    ]);
    let mut local = opts.clone();
    group_settings(&mut local).unwrap();
    assert_eq!(local["llm_model"], "group/free");
    assert!(local.contains_key("_preview_free"));
    assert_eq!(opts["llm_model"], "demo");
    opts.insert("llm_base_url".into(), "https://example.invalid".into());
    assert!(group_settings(&mut opts).is_err());
    let mut no_key = std::collections::HashMap::from([
        ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ("llm_model".into(), "group/free".into()),
    ]);
    assert!(group_settings(&mut no_key).is_err());
    let mut route_only = std::collections::HashMap::from([
        ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ("llm_api_key".into(), "fiction".into()),
    ]);
    group_settings(&mut route_only).unwrap();
    assert_eq!(route_only["llm_model"], "group/free");
    assert!(route_only.contains_key("_preview_free"));
    for base in [
        "http://localhost:3425/v1",
        "http://127.0.0.1:3425/v1/chat/completions",
        "https://example.invalid/v1",
    ] {
        let mut bad = std::collections::HashMap::from([
            ("llm_base_url".into(), base.into()),
            ("llm_api_key".into(), "fiction".into()),
            ("llm_model".into(), "group/free".into()),
        ]);
        assert!(group_settings(&mut bad).is_err(), "应拒绝: {base}");
    }
    let mut v = json!({"ok":true,"used_llm":true,"greeting":"您好，期待交流。","response_model":"hy4flash-free"});
    assert!(verified(&v));
    v["response_model"] = json!("group/free");
    assert!(!verified(&v));
    assert_eq!(identity(&v), "route_only");
    v["response_model"] = Value::Null;
    assert_eq!(identity(&v), "undisclosed");
    assert!(tool()
        .prepare(json!({"mode":"greeting","route":"other"}))
        .is_err());
}

#[cfg(test)]
#[tokio::test]
async fn preview_rejects_non_magpie_group_without_network() {
    let dir = std::env::temp_dir().join(format!("offer-draft-guard-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    db.set_setting("llm_base_url", "http://127.0.0.1:3426/v1").unwrap();
    db.set_setting("llm_api_key", "fiction-key").unwrap();
    db.set_setting("llm_model", "group/free").unwrap();
    let input = json!({
        "mode":"reply",
        "job":{"job_title":"虚构测试岗位"},
        "resume":{"summary":"做过订单接口测试"},
        "messages":[{"sender":"HR","text":"请介绍一下测试经验"}]
    });
    let err = preview_at(&dir, input.clone()).await.unwrap_err();
    assert!(err.contains("Magpie"), "{err}");
    let mut other = input.clone();
    other["route"] = json!("other");
    assert_eq!(
        preview_at(&dir, other).await.unwrap_err(),
        "仅支持 group/free 或 opendesign/deepseek-v4.1-flash-1214"
    );
    let mut pinned = input.clone();
    pinned["route"] = json!(PINNED_ROUTE);
    let err = preview_at(&dir, pinned.clone()).await.unwrap_err();
    assert!(err.contains("Magpie"), "{err}");
    for mode in ["greeting", "tune"] {
        let mut wrong_mode = pinned.clone();
        wrong_mode["mode"] = json!(mode);
        if mode == "tune" {
            wrong_mode["target"] = json!("reply");
            wrong_mode["reference"] = json!("虚构参考稿");
        }
        assert!(preview_at(&dir, wrong_mode)
            .await
            .unwrap_err()
            .contains("仅支持 mode=reply"));
    }
}

#[cfg(test)]
#[test]
fn pinned_route_is_scoped_to_magpie_model() {
    let mut opts = std::collections::HashMap::from([
        ("llm_base_url".into(), "http://127.0.0.1:3425/v1".into()),
        ("llm_model".into(), "group/free".into()),
        ("llm_api_key".into(), "fiction".into()),
    ]);
    let mut local = opts.clone();
    pinned_settings(&mut local).unwrap();
    assert_eq!(local["llm_model"], PINNED_ROUTE);
    assert!(local.contains_key("_preview_free"));
    assert_eq!(opts["llm_model"], "group/free");
    opts.remove("llm_api_key");
    assert!(pinned_settings(&mut opts).is_err());
    for base in [
        "http://localhost:3425/v1",
        "http://127.0.0.1:3425/v1/chat/completions",
        "https://example.invalid/v1",
    ] {
        let mut bad = std::collections::HashMap::from([
            ("llm_base_url".into(), base.into()),
            ("llm_api_key".into(), "fiction".into()),
            ("llm_model".into(), "group/free".into()),
        ]);
        assert!(pinned_settings(&mut bad).is_err(), "应拒绝: {base}");
    }
}

#[cfg(test)]
#[tokio::test]
async fn pinned_reply_forces_single_model_without_fallback() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = std::env::temp_dir().join(format!("offer-draft-pinned-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    db.set_setting("llm_base_url", "http://127.0.0.1:3425/v1").unwrap();
    db.set_setting("llm_api_key", "fiction-key").unwrap();
    db.set_setting("llm_model", "group/free").unwrap();
    let worker = std::thread::spawn(move || {
        for index in 0..3 {
            let mut stream = listener.accept().unwrap().0;
            let mut reader = BufReader::new(&stream);
            let mut len = 0;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" { break; }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    len = n.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload["model"], PINNED_ROUTE);
            let prompt = payload["messages"][1]["content"].as_str().unwrap();
            assert!(prompt.contains("只能使用本次输入明确给出的事实"));
            assert!(prompt.contains("只用短句自然回复"));
            assert!(prompt.contains("虚构测试岗位") && prompt.contains("订单接口测试"));
            assert!(!prompt.contains("PK") && !prompt.contains("竞争者"));
            if index == 0 {
                let body = "upstream failed";
                write!(stream, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            } else if index == 1 {
                let body = json!({"model":PINNED_ROUTE,"choices":[{"message":{"content":""}}]}).to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            } else {
                let content = json!({
                    "intent_label":"回应测试经验",
                    "strategy_tip":"只陈述本次简历事实",
                    "templates":[
                        {"label":"事实回复","tag":"推荐","text":"您好，我做过订单接口测试，熟悉 Python。"},
                        {"label":"虚构雇主","tag":"稳健","text":"我之前在虚构蓝海公司做过测试。"},
                        {"label":"误报附件","tag":"简洁","text":"简历已发您，请查收！"}
                    ]
                });
                let body = json!({"model":PINNED_ROUTE,"choices":[{"message":{"content":content.to_string()}}]}).to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        }
    });
    let input = json!({
        "_mock_port":port,
        "mode":"reply",
        "route":PINNED_ROUTE,
        "stylePrompt":"只用短句自然回复",
        "job":{"job_title":"虚构测试岗位","company_name":"虚构公司"},
        "resume":{"years_label":"2年","skills":["Python"],"summary":"做过订单接口测试","experiences":[]},
        "messages":[
            {"sender":"HR","text":"请介绍一下测试经验"},
            {"sender":"SYSTEM","kind":"card","text":"你与该职位竞争者PK情况"}
        ]
    });
    let failed = preview_at(&dir, input.clone()).await.unwrap();
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(failed["used_llm"], false);
    assert_eq!(failed["llm_error"], "HTTP 502");
    assert!(failed.get("templates").is_none(), "{failed}");
    assert!(failed["response_model"].is_null() && failed["model"].is_null());
    assert_eq!(failed["model_identity"], "undisclosed");
    assert_eq!(failed["verified_free_model"], false);
    assert_eq!(failed["local_fallback"], false);
    assert_eq!(failed["fallback_used"], false);
    assert_eq!(failed["configured_model"], "group/free");
    assert_eq!(failed["requested_model"], PINNED_ROUTE);

    let empty = preview_at(&dir, input.clone()).await.unwrap();
    assert_eq!(empty["ok"], false, "{empty}");
    assert_eq!(empty["used_llm"], false);
    assert_eq!(empty["llm_error"], "模型返回为空内容");
    assert!(empty.get("templates").is_none(), "{empty}");
    assert_eq!(empty["local_fallback"], false);
    assert_eq!(empty["fallback_used"], false);
    assert_eq!(empty["requested_model"], PINNED_ROUTE);

    let ok = preview_at(&dir, input).await.unwrap();
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["used_llm"], true);
    assert_eq!(ok["response_model"], PINNED_ROUTE);
    assert_eq!(ok["model"], PINNED_ROUTE);
    assert_eq!(ok["model_identity"], "reported_model");
    assert_eq!(ok["verified_free_model"], false);
    assert_eq!(ok["local_fallback"], false);
    assert_eq!(ok["fallback_used"], false);
    assert_eq!(ok["configured_model"], "group/free");
    assert_eq!(ok["requested_model"], PINNED_ROUTE);
    let templates = ok["templates"].as_array().unwrap();
    assert_eq!(templates.len(), 1, "{ok}");
    assert_eq!(templates[0]["text"], "您好，我做过订单接口测试，熟悉 Python。");
    assert!(!dir.join("draft-preview.sqlite").exists());
    assert!(!dir.join("group-draft.sqlite").exists());
    worker.join().unwrap();
}

#[cfg(test)]
#[tokio::test]
async fn group_reply_502_single_attempt_and_model_identity() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = std::env::temp_dir().join(format!("offer-draft-group-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = Database::open_in_dir(&dir).unwrap();
    db.set_setting("llm_base_url", "http://127.0.0.1:3425/v1").unwrap();
    db.set_setting("llm_api_key", "fiction-key").unwrap();
    db.set_setting("llm_model", "group/free").unwrap();
    let worker = std::thread::spawn(move || {
        for index in 0..2 {
            let mut stream = listener.accept().unwrap().0;
            let mut reader = BufReader::new(&stream);
            let mut len = 0;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" { break; }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    len = n.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload["model"], "group/free");
            let prompt = payload["messages"][1]["content"].as_str().unwrap();
            assert!(prompt.contains("只能使用本次输入明确给出的事实"));
            assert!(prompt.contains("虚构测试岗位") && prompt.contains("订单接口测试"));
            assert!(!prompt.contains("PK") && !prompt.contains("竞争者"));
            if index == 0 {
                let body = "upstream failed";
                write!(stream, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            } else {
                let content = json!({
                    "intent_label":"回应测试经验",
                    "strategy_tip":"只陈述本次简历事实",
                    "templates":[
                        {"label":"事实回复","tag":"推荐","text":"您好，我做过订单接口测试，熟悉 Python。"},
                        {"label":"虚构雇主","tag":"稳健","text":"我之前在虚构蓝海公司做过测试。"},
                        {"label":"误报附件","tag":"简洁","text":"简历已发您，请查收！"}
                    ]
                });
                let body = json!({"model":"deepseek-v4.1-flash","choices":[{"message":{"content":content.to_string()}}]}).to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        }
    });
    let input = json!({
        "_mock_port":port,
        "mode":"reply",
        "route":"group/free",
        "job":{"job_title":"虚构测试岗位","company_name":"虚构公司"},
        "resume":{"years_label":"2年","skills":["Python"],"summary":"做过订单接口测试","experiences":[]},
        "messages":[
            {"sender":"HR","text":"请介绍一下测试经验"},
            {"sender":"SYSTEM","kind":"card","text":"你与该职位竞争者PK情况"}
        ]
    });
    let failed = preview_at(&dir, input.clone()).await.unwrap();
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(failed["used_llm"], false);
    assert_eq!(failed["llm_error"], "HTTP 502");
    assert!(failed.get("templates").is_none(), "{failed}");
    assert!(failed["response_model"].is_null() && failed["model"].is_null());
    assert_eq!(failed["verified_free_model"], false);
    assert_eq!(failed["local_fallback"], false);
    assert_eq!(failed["configured_model"], "group/free");
    assert_eq!(failed["requested_model"], "group/free");

    let ok = preview_at(&dir, input).await.unwrap();
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["response_model"], "deepseek-v4.1-flash");
    assert_eq!(ok["model"], "deepseek-v4.1-flash");
    assert_eq!(ok["model_identity"], "reported_model");
    assert_eq!(ok["verified_free_model"], true);
    assert_eq!(ok["local_fallback"], false);
    assert_eq!(ok["configured_model"], "group/free");
    assert_eq!(ok["requested_model"], "group/free");
    let templates = ok["templates"].as_array().unwrap();
    assert_eq!(templates.len(), 1, "{ok}");
    assert_eq!(templates[0]["text"], "您好，我做过订单接口测试，熟悉 Python。");
    worker.join().unwrap();
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}
