use super::{generate, json, Value};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

#[path = "../../../src/protected_settings.rs"]
mod protection;

const FREE: &str = "hy4flash-free";
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
fn err(e: rusqlite::Error) -> String {
    format!("拟稿状态不可用或已有生成任务，请稍后再试 ({e})")
}

pub(super) async fn run(
    dir: &Path,
    settings: &HashMap<String, String>,
    input: &Value,
    pin: &str,
) -> Result<Value, String> {
    let base = settings.get("llm_base_url").ok_or("缺少模型地址")?.trim();
    let primary = settings.get("llm_model").ok_or("缺少模型")?.trim();
    let url = url::Url::parse(base).map_err(|_| "模型地址无效")?;
    if base != pin
        || !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || !primary.to_ascii_lowercase().starts_with("deepseek")
        || !super::llm::is_llm_configured(settings)
    {
        return Err("仅允许指定的本地 WorkBuddy DeepSeek 通道".into());
    }
    let db = Connection::open(dir.join("draft-preview.sqlite")).map_err(err)?;
    // Serialize CLI processes. Closing the connection rolls back an interrupted generation.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS drafts(k TEXT PRIMARY KEY, until INTEGER, data TEXT);
        BEGIN IMMEDIATE;",
    )
    .map_err(err)?;
    db.execute("DELETE FROM drafts WHERE until<=?1", [now()])
        .map_err(err)?;
    let route = format!(
        "{:x}",
        Sha256::digest(json!([base, settings["llm_api_key"]]).to_string())
    );
    let key = format!(
        "{:x}",
        Sha256::digest(
            json!([
                route,
                primary,
                input,
                settings.get("greeting_prompt"),
                settings.get("followup_reply_prompt")
            ])
            .to_string()
        )
    );
    let cached: Option<String> = db
        .query_row("SELECT data FROM drafts WHERE k=?1", [&key], |r| r.get(0))
        .optional()
        .map_err(err)?;
    if let Some(data) = cached {
        let mut out: Value = serde_json::from_str(&protection::decode("preview_cache", data))
            .map_err(|_| "无法读取已保护草稿")?;
        out["cache_hit"] = json!(true);
        db.execute_batch("COMMIT").map_err(err)?;
        return Ok(out);
    }
    let mut opts = settings.clone();
    opts.insert("_preview_free".into(), String::new());
    let mut reset = None;
    for model in [primary, FREE] {
        let slot = format!("{route}/{model}");
        let until: Option<i64> = db
            .query_row("SELECT until FROM drafts WHERE k=?1", [&slot], |r| r.get(0))
            .optional()
            .map_err(err)?;
        if let Some(t) = until {
            if model == primary {
                reset = Some(t);
            }
            continue;
        }
        opts.insert("llm_model".into(), model.into());
        let mut out = generate(&opts, input).await;
        if let Some(seconds) = out["error"]
            .as_str()
            .or_else(|| out["llm_error"].as_str())
            .and_then(|s| s.strip_prefix("preview_quota:"))
            .and_then(|s| s.parse::<u32>().ok())
        {
            let t = now() + i64::from(seconds);
            db.execute(
                "INSERT OR REPLACE INTO drafts VALUES (?1,?2,'')",
                rusqlite::params![slot, t],
            )
            .map_err(err)?;
            if model == primary {
                reset = Some(t);
            }
            continue;
        }
        out["requested_model"] = json!(model);
        out["fallback_used"] = json!(model == FREE);
        out["cache_hit"] = json!(false);
        out["primary_retry_at"] = json!(reset);
        if model == FREE && out["ok"] == true && out["response_model"] != FREE {
            db.execute_batch("COMMIT").map_err(err)?;
            return Err("无法核实免费模型返回身份，已停止".into());
        }
        #[cfg(windows)]
        if out["ok"] == true {
            let data = protection::encode("preview_cache", &out.to_string())?;
            db.execute(
                "INSERT OR REPLACE INTO drafts VALUES (?1,?2,?3)",
                rusqlite::params![key, now() + 3600, data],
            )
            .map_err(err)?;
        }
        db.execute_batch("COMMIT").map_err(err)?;
        return Ok(out);
    }
    db.execute_batch("COMMIT").map_err(err)?;
    Ok(
        json!({"ok":false,"used_llm":false,"error":"主模型和免费备用均限额，暂停拟稿","primary_retry_at":reset}),
    )
}
#[cfg(all(test, windows))]
#[tokio::test]
async fn isolated_quota_and_cache() {
    use std::io::{BufRead, BufReader, Read, Write};
    let dir = std::env::temp_dir().join(format!("offer-preview-{}", rand::random::<u64>()));
    std::fs::create_dir(&dir).unwrap();
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let pin = format!("http://{}/v1", server.local_addr().unwrap());
    let primary = "deepseek-mock";
    let opts = HashMap::from([
        ("llm_base_url".into(), pin.clone()),
        ("llm_api_key".into(), "fiction".into()),
        ("llm_model".into(), primary.into()),
    ]);
    let worker = std::thread::spawn(move || {
        for (index, (expected, status)) in [
            (primary, 429),
            (FREE, 200),
            (FREE, 200),
            (primary, 200),
            (primary, 401),
            (primary, 429),
            (FREE, 429),
        ].into_iter().enumerate() {
            let mut stream = server.accept().unwrap().0;
            let mut reader = BufReader::new(&stream);
            let mut len = 0;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    len = n.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap()["model"],
                expected
            );
            if index == 2 {
                let payload: Value = serde_json::from_slice(&bytes).unwrap();
                let prompt = payload["messages"][1]["content"].as_str().unwrap();
                assert!(prompt.contains("resume_request") && prompt.contains("请发简历"));
                for i in 0..30 {
                    assert!(prompt.contains(&format!("模拟消息<{i}>")));
                }
                assert!(prompt.contains("业务系统测试") && prompt.contains("demo.pdf 已送达"));
            }
            let content = json!({"greeting":"您好，我想应聘测试岗位。","templates":[{"text":"好的，谢谢您。"}],"stylePrompt":"简短自然。"});
            let body =
                json!({"model":expected,"choices":[{"message":{"content":content.to_string()}}]})
                    .to_string();
            write!(stream,"HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nRetry-After: 600\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        }
    });
    let a = json!({"mode":"greeting","job":{"job_title":"测试"},"resume":{}});
    let mut rows = vec![json!({"sender":"HR","kind":"resume_request","text":"请发简历"})];
    rows.extend((0..30).map(|i| json!({"sender":"ME","text":format!("模拟消息<{i}>")})));
    rows.push(json!({"sender":"HR","text":"业务系统测试"}));
    rows.push(json!({"sender":"ME","file":"demo.pdf","receipt":"已送达"}));
    let b = json!({"mode":"reply","job":{},"resume":{},"messages":rows});
    let c = json!({"mode":"tune","target":"reply","reference":"虚构参考"});
    assert!(run(&dir, &opts, &a, "other").await.is_err());
    let first = run(&dir, &opts, &a, &pin).await.unwrap();
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(first["fallback_used"], true);
    assert_eq!(run(&dir, &opts, &a, &pin).await.unwrap()["cache_hit"], true);
    assert_eq!(
        run(&dir, &opts, &b, &pin).await.unwrap()["response_model"],
        FREE
    );
    let db = Connection::open(dir.join("draft-preview.sqlite")).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE drafts SET until=0 WHERE data='' AND until BETWEEN ?1 AND ?2",
            [now() + 570, now() + 600]
        )
        .unwrap(),
        1
    );
    assert_eq!(
        run(&dir, &opts, &c, &pin).await.unwrap()["response_model"],
        primary
    );
    let d = json!({"mode":"reply","job":{},"resume":{}});
    assert_eq!(
        run(&dir, &opts, &d, &pin).await.unwrap()["llm_error"],
        "HTTP 401"
    );
    for _ in 0..2 {
        assert_eq!(run(&dir, &opts, &d, &pin).await.unwrap()["ok"], false);
    }
    worker.join().unwrap();
}
