//! Native apply-only branch. The shared delivery claim and async guard are held
//! by process_one until the DB transaction and gate receipt have both completed.
use super::*;
use crate::ego::{DELIVER_JOB51_JS, DELIVER_LIEPIN_JS, DELIVER_NOWCODER_JS, DELIVER_ZHAOPIN_JS};

fn outcome(result: &Value) -> &'static str {
    // Only an application settles the apply reservation. Older verified SENT
    // receipts can lack submitted. A contradictory no-click receipt is unsafe.
    if result["applied"] == true && result["status"] == "SENT"
        && (result["submitted"] == true || result.get("submitted").is_none())
    {
        return "SENT";
    }
    if result["submitted"] != false || result["applied"] == true || result["textSent"] == true {
        return "UNKNOWN";
    }
    match result["status"].as_str().unwrap_or("") {
        "OFFLINE" => "OFFLINE",
        "ALREADY_CONTACTED" => "ALREADY_CONTACTED",
        "AUTH_EXPIRED" => "AUTH_EXPIRED",
        "VERIFICATION_REQUIRED" => "VERIFICATION_REQUIRED",
        "LIMIT" => "LIMIT",
        "PREPARED_HANDOFF" | "CHECK_ACTION" | "CHECK_DIALOG" | "CHAT_ONLY" | "CHECK_TARGET"
        | "CHECK_ACCOUNT" | "CHECK_RESUME" | "STOPPED" => "PREPARED_HANDOFF",
        _ => "UNKNOWN",
    }
}

pub(super) async fn process(
    run: &Run,
    state: &AppState,
    custom_bin: &str,
    row: &Value,
    work: &Value,
    claim: &mut DeliveryClaim,
) -> Result<bool, String> {
    let platform = work["platform"].as_str().ok_or("缺少平台")?;
    let script = match platform {
        "liepin" => DELIVER_LIEPIN_JS,
        "job51" => DELIVER_JOB51_JS,
        "nowcoder" => DELIVER_NOWCODER_JS,
        "zhaopin" => DELIVER_ZHAOPIN_JS,
        _ => return Err("不支持自动投递".into()),
    };
    let id = row["id"].as_i64().ok_or("缺少岗位编号")?;
    let Some(external) = row["external_id"].as_str().filter(|s| !s.trim().is_empty()) else {
        run.log("跳过缺少平台岗位编号的候选");
        return Ok(false);
    };
    let profile = work_string(work, "accountId");
    if profile != run.profile_id {
        return Err("岗位账号与任务不一致".into());
    }
    let company = work_string(work, "company");
    // An apply button can belong to a company rather than an individual chat.
    let hr = row
        .pointer("/external_meta/recruiter_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("employer:{}", company_key(&company)));
    let key = hr_key_hash(&hr);
    if claim.bind_hr_key(&key).is_err() {
        return Ok(false);
    }
    let mut payload = build_gate_payload(
        work,
        &hr,
        &run.search_at,
        row["created_at"].as_str().unwrap_or(""),
    );
    payload["jobId"] = json!(external);
    if gate_manual_check(run, &payload).await?.is_none() || run.is_stopped() {
        return Ok(false);
    }
    if verify_db_fresh(state, id, &company, &run.search_at, &key).is_err()
        || crate::auto_candidate::qualify(state, row).as_ref() != Ok(work)
        || state
            .db
            .get_job_by_id(id)
            .as_ref()
            .is_none_or(|j| j["external_id"] != external)
    {
        return Ok(false);
    }
    payload["action"] = json!("manualReserve");
    let reserve = run_gate_async(&payload).await?;
    if reserve["ok"] != true || reserve["status"] != "locked" {
        if is_gate_skip_code(reserve["code"].as_str().unwrap_or("")) {
            return Ok(false);
        }
        return Err("投递预约未确认，已停发".into());
    }
    let ticket = reserve["ticket"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("投递预约缺少票据")?;
    run.one_attempt_spent
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let log = state
        .db
        .insert_delivery_log(&json!({"job_id":id,"company_name":company,
        "job_title":work["title"],"track_key":"A","profile_id":profile,"platform":platform,
        "action":"AUTO_APPLY","status":"PENDING","hr_key":key,"detail":"等待原生投递回执"}))?;
    let result = if run.is_stopped() {
        json!({"status":"STOPPED","submitted":false})
    } else {
        let args = json!({"profileId":profile,"targetUrl":work["url"],"autoSend":true,
            "strictBatch":true,"autoApply":true,"stopFile":run.stop_file,
            "batchTarget":{"company_name":company,"job_title":work["title"]}});
        match crate::ego::run_ego_script_in_slot(
            &state.slots,
            &format!("{platform}:{profile}"),
            "原生岗位投递",
            EGO_KIND,
            custom_bin,
            script,
            args,
            SEND_TIMEOUT_SECS,
            |_| {},
        )
        .await
        {
            Ok((raw, false, false)) => parse_result_marker_json(&raw).unwrap_or(Value::Null),
            _ => Value::Null,
        }
    };
    let status = outcome(&result);
    let space_owned = result["taskSpaceId"]
        .as_str()
        .map(String::from)
        .or_else(|| result["taskSpaceId"].as_i64().map(|n| n.to_string()))
        .unwrap_or_default();
    let space = space_owned.as_str();
    state.db.finish_native_apply(id, log, platform, status, space)?;
    if matches!(
        result["status"].as_str(),
        Some("VERIFICATION_REQUIRED" | "AUTH_EXPIRED" | "LIMIT")
    ) {
        trip_platform(state, platform, result["status"].as_str().unwrap());
    }
    run.record(platform, status, id, space);
    run.log(&format!("{platform} 岗位 {id} 回执 {status}"));
    match status {
        "UNKNOWN" => {
            report_unknown_receipt(run, ticket).await;
            return Err("投递结果不确定，保留预约并停止，须人工核实".into());
        }
        "SENT" => {
            run.note_sent();
            let receipt = send_receipt(run, ticket, "sent").await?;
            if receipt["unlocked"] != true || receipt["status"] != "sent" {
                return Err("投递回执确认失败".into());
            }
        }
        _ => {
            let resp = run_gate_async(
                &json!({"action":"receipt","profileId":profile,"ticket":ticket,"status":"not_submitted",
                "submitted":false,"outcome":status}),
            )
            .await?;
            if resp["unlocked"] != true || resp["status"] != "not_submitted" {
                return Err("未提交回执确认失败".into());
            }
        }
    }
    Ok(status == "SENT")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verified_application_is_independent_of_greeting() {
        for text in [false, true] {
            let mut r = json!({"status":"SENT","applied":true,"textSent":text});
            assert_eq!(outcome(&r), "SENT");
            r["submitted"] = json!(true);
            assert_eq!(outcome(&r), "SENT");
            r["submitted"] = json!(false);
            assert_eq!(outcome(&r), "UNKNOWN");
        }
        for submitted in [false, true] {
            let only = json!({"status":"SENT","applied":false,"textSent":true,"submitted":submitted});
            assert_eq!(outcome(&only), "UNKNOWN");
        }
        assert_eq!(outcome(&json!({"status":"UNKNOWN_TEXT","submitted":true,"applied":true})), "UNKNOWN");
    }
    #[test]
    fn native_receipts_distinguish_pre_click_handoff_and_uncertain_submission() {
        for code in [
            "OFFLINE",
            "ALREADY_CONTACTED",
            "AUTH_EXPIRED",
            "VERIFICATION_REQUIRED",
            "PREPARED_HANDOFF",
        ] {
            assert_eq!(outcome(&json!({"status":code,"submitted":false})), code);
            assert_eq!(outcome(&json!({"status":code,"submitted":true})), "UNKNOWN");
        }
        assert_eq!(outcome(&json!({"status":"SENT"})), "UNKNOWN");
        assert_eq!(
            outcome(&json!({"status":"SENT","submitted":true,"applied":true})),
            "SENT"
        );
        assert_eq!(
            outcome(&json!({"status":"CHECK_DIALOG","submitted":false})),
            "PREPARED_HANDOFF"
        );
    }
}
