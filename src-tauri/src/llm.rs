use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;

pub fn is_llm_configured(settings: &HashMap<String, String>) -> bool {
    let key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");
    let base = settings.get("llm_base_url").map(|s| s.trim()).unwrap_or("");
    !key.is_empty() && !model.is_empty() && !base.is_empty()
}

pub fn build_chat_completions_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else if clean.ends_with("/v1") || clean.ends_with("/v4") {
        format!("{clean}/chat/completions")
    } else {
        format!("{clean}/chat/completions")
    }
}

pub async fn test_llm_connection(settings: &HashMap<String, String>) -> Result<Value, String> {
    if !is_llm_configured(settings) {
        return Err("请先填写 API Key、Base URL 和 Model".to_string());
    }
    let url = build_chat_completions_url(settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""));
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&json!({
            "model": model,
            "temperature": 0.2,
            "max_tokens": 32,
            "messages": [
                { "role": "user", "content": "Reply with OK" }
            ]
        }))
        .send()
        .await
        .map_err(|e| format!("请求 LLM 失败: {e}"))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = text.chars().take(160).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), preview));
    }

    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析响应 JSON 失败: {e}"))?;
    let reply = parsed
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("OK")
        .trim()
        .to_string();

    Ok(json!({
        "ok": true,
        "model": model,
        "endpoint": url,
        "reply": reply,
        "message": format!("模型 {model} 连接成功！"),
    }))
}

pub async fn refine_match_with_llm(
    job: &Value,
    resume: &Value,
    rule_match: &Value,
    settings: &HashMap<String, String>,
) -> Value {
    if !is_llm_configured(settings) {
        return json!({
            "used_llm": false,
            "reason": "未配置大模型 API Key（当前使用纯本地规则引擎）",
            "score": rule_match.get("score").and_then(|v| v.as_i64()).unwrap_or(0),
            "tailored_resume": rule_match.get("tailored_resume").cloned().unwrap_or(json!({})),
        });
    }

    let url = build_chat_completions_url(settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""));
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    let jd_text: String = job
        .get("jd_text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(1500)
        .collect();
    let base_score = rule_match.get("score").and_then(|v| v.as_i64()).unwrap_or(0);
    let summary: String = resume
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(400)
        .collect();
    let skills = resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .collect::<Vec<_>>()
                .join("、")
        })
        .unwrap_or_default();
    let raw_text: String = resume
        .get("raw_text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(1200)
        .collect();

    let prompt = format!(
        "你是严谨的招聘与求职顾问，必须 100% 尊重候选人真实简历，绝不虚构任何未出现过的公司、年限或技术栈。\n\n\
         【岗位】{} · {}\n【JD】\n{}\n\n\
         【本地规则基准分】{}\n\n\
         【候选人真实简历】\n简介：{}\n技能：{}\n原文节选：{}\n\n\
         请只返回 JSON 对象（无 markdown 代码块）：\
         {{\"refined_score\":0-100整数,\"verdict\":\"推荐沟通|谨慎改简历后投|不建议\",\"gap_analysis\":[\"...\"],\"greeting\":\"100字内中文首轮打招呼语\"}}",
        job_title, company_name, jd_text, base_score, summary, skills, raw_text
    );

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "used_llm": false,
                "reason": format!("HTTP 客户端异常: {e}"),
                "score": base_score,
            });
        }
    };

    let res = client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&json!({
            "model": model,
            "temperature": 0.3,
            "messages": [
                { "role": "system", "content": "你是求职匹配复核助手，只输出合法 JSON。" },
                { "role": "user", "content": prompt }
            ]
        }))
        .send()
        .await;

    let Ok(resp) = res else {
        return json!({
            "used_llm": false,
            "reason": format!("LLM 请求超时或网络异常: {}", res.unwrap_err()),
            "score": base_score,
        });
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        let preview: String = body.chars().take(120).collect();
        return json!({
            "used_llm": false,
            "reason": format!("HTTP {}: {}", code, preview),
            "score": base_score,
        });
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "used_llm": false,
                "reason": format!("解析 JSON 失败: {e}"),
                "score": base_score,
            });
        }
    };

    let raw = body
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let re = Regex::new(r"\{[\s\S]*\}").unwrap();
    if let Some(m) = re.find(raw) {
        if let Ok(parsed) = serde_json::from_str::<Value>(m.as_str()) {
            let refined_score = parsed
                .get("refined_score")
                .and_then(|v| v.as_i64())
                .unwrap_or(base_score)
                .clamp(0, 100);
            return json!({
                "used_llm": true,
                "model": model,
                "score": refined_score,
                "verdict": parsed.get("verdict").and_then(|v| v.as_str()).unwrap_or(""),
                "gap_analysis": parsed.get("gap_analysis").cloned().unwrap_or(json!([])),
                "greeting": parsed.get("greeting").and_then(|v| v.as_str()).unwrap_or(""),
            });
        }
    }

    json!({
        "used_llm": false,
        "reason": "模型返回未包含有效 JSON",
        "score": base_score,
    })
}
