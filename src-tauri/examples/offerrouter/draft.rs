mod free;
use super::{json, Database, Tool, Value};
use boss_ai_router_lib::{llm, reply_advisor};
use std::{env, path::PathBuf, time::Instant};

pub(super) fn tool() -> Tool {
    Tool {
        name: "draft_preview",
        method: "LOCAL",
        route: "",
        mode: "act",
        info: json!({
            "name":"draft_preview",
            "description":"只读 router.db 模型和风格设置。启用本地 WorkBuddy 备用时单独保存冷却状态和 Windows 加密草稿。将传入的脱敏素材交给配置模型，不读取真实简历、不写岗位、不发HR消息。greeting/reply 必传 resume 和 job，tune 必传 target 和 reference。返回 used_llm、configured_model、response_model（未披露为 null）、elapsed_ms 和 greeting/templates/stylePrompt。",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["mode"],"properties":{
                "mode":{"type":"string","enum":["greeting","reply","tune"]},
                "route":{"type":"string","enum":["group/free"],"description":"仅本次拟稿，使用本机 Magpie 免费组，不叠加本地回退"},
                "target":{"type":"string","enum":["greeting","reply"]},
                "reference":{"type":"string","description":"脱敏参考稿，可用换行分隔多条"},
                "stylePrompt":{"type":"string","description":"本次覆盖已保存风格，或作为调优要求"},
                "customHint":{"type":"string","description":"HR 最新补充"},
                "resume":{"type":"object","description":"模拟简历，summary、skills、years_label、experiences"},
                "job":{"type":"object","description":"模拟岗位，job_title、company_name、jd_text"},
                "messages":{"type":"array","minItems":0,"items":{"type":"object","description":"sender 为 HR 或 ME，text 为消息正文"}}
            }}
        }),
    }
}

pub(super) async fn preview(input: Value) -> Result<Value, String> {
    let mode = input["mode"].as_str().ok_or("缺少 mode")?;
    if mode == "tune" {
        if input["target"].is_null() || input["reference"].is_null() {
            return Err("tune 需要 target 和 reference".into());
        }
    } else if !input["resume"].is_object() || !input["job"].is_object() {
        return Err("请提供模拟 resume 和 job".into());
    }
    let dir = env::var_os("OFFERROUTER_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("请显式设置绝对路径 OFFERROUTER_DATA_DIR")?;
    let mut settings = Database::draft_settings(&dir)?;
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
        (settings.get("llm_model").map(String::as_str) == Some("group/free"))
            .then(|| json!("group/free"))
    }) {
        if route != "group/free" {
            return Err("仅支持 group/free".into());
        }
        group_settings(&mut settings)?;
        if mode != "greeting" {
            let mut result = generate(&settings, &input).await;
            result["model_identity"] = json!(identity(&result));
            result["configured_model"] = json!("group/free");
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
            Some(pin) => free::run(&dir, &settings, &input, pin.to_str().unwrap_or("")).await?,
            None => generate(&settings, &input).await,
        }
    };
    out["elapsed_ms"] = json!(start.elapsed().as_millis());
    out["configured_model"] = json!(settings.get("llm_model"));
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
        assert!(!llm::allows_draft("请看我的 Git Hub"));
    }
}

fn group_settings(opts: &mut std::collections::HashMap<String, String>) -> Result<(), String> {
    let base = opts.get("llm_base_url").ok_or("缺少已配置的 Magpie 地址")?;
    if base.trim_end_matches('/') != "http://127.0.0.1:3425/v1" || !llm::is_llm_configured(opts) {
        return Err("未核实本机 Magpie 入口".into());
    }
    opts.insert("llm_model".into(), "group/free".into());
    opts.insert("_preview_free".into(), String::new());
    Ok(())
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
