use serde_json::{json, Value};

pub(super) fn report(
    outcome: &str,
    parsed: &Value,
    mut ids: Vec<i64>,
    collected: usize,
    duplicates: usize,
    failed: usize,
) -> Value {
    let stats = &parsed["stats"];
    let keywords = &parsed["keywordStats"];
    let rows = keywords.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut status = outcome;
    let mut reason = None;
    if outcome == "OK" {
        if !parsed["jobs"].is_array() {
            status = "INVALID_RESULT";
        } else if rows.iter().any(|r| r["listStatus"] == "PARSE_FAILED") {
            status = "PARSE_FAILED";
        } else if rows.iter().any(|r| r["listStatus"] == "NO_CARDS_DETECTED") {
            status = "NO_CARDS_DETECTED";
        } else if ids.is_empty() {
            let counts = (
                stats["scannedCards"].as_u64(),
                stats["skippedExisting"].as_u64(),
                stats["skippedPreFilter"].as_u64(),
            );
            match counts {
                _ if collected > 0 && duplicates == collected => reason = Some("DUPLICATE"),
                _ if collected > 0 => status = "MISSING_JOB_IDS",
                (Some(0), Some(0), Some(0))
                    if !rows.is_empty() && rows.iter().all(|r| r["listStatus"] == "EMPTY") =>
                {
                    reason = Some("EMPTY")
                }
                (Some(0), Some(0), Some(0)) => status = "NO_CARDS_DETECTED",
                (Some(n), Some(existing), Some(filtered))
                    if existing.checked_add(filtered) == Some(n) =>
                {
                    reason = Some(if existing == 0 {
                        "PREFILTERED"
                    } else if filtered == 0 {
                        "EXISTING"
                    } else {
                        "EXISTING_AND_PREFILTERED"
                    })
                }
                _ => status = "UNEXPLAINED_ZERO",
            }
        }
    }
    let writes_with_id = ids.len();
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| seen.insert(*id));
    json!({"status":status, "jobIds":ids, "stats":stats, "keywordStats":keywords,
           "uniqueJobCount":ids.len(), "mergedCount":writes_with_id - ids.len(),
           "zeroReason":reason, "collectedCount":collected, "duplicateCount":duplicates,
           "savedCount":collected - duplicates - failed, "saveFailedCount":failed})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_results_need_evidence() {
        for (n, known, filtered, list, status, reason) in [
            (0, 0, 0, "EMPTY", "OK", Some("EMPTY")),
            (0, 0, 0, "PARSE_FAILED", "PARSE_FAILED", None),
            (0, 0, 0, "", "NO_CARDS_DETECTED", None),
            (2, 2, 0, "PARSED", "OK", Some("EXISTING")),
            (2, 0, 2, "PARSED", "OK", Some("PREFILTERED")),
            (2, 1, 1, "PARSED", "OK", Some("EXISTING_AND_PREFILTERED")),
            (2, 0, 1, "PARSED", "UNEXPLAINED_ZERO", None),
        ] {
            let input = json!({"jobs":[], "stats":{"scannedCards":n,"skippedExisting":known,"skippedPreFilter":filtered},
                "keywordStats":[{"listStatus":list}]});
            let result = report("OK", &input, vec![], 0, 0, 0);
            assert_eq!(result["status"], status);
            assert_eq!(result["zeroReason"], json!(reason));
            assert_eq!(result["stats"], input["stats"]);
        }
    }

    #[test]
    fn partial_results_and_failures() {
        let merged = report("OK", &json!({"jobs":[{},{},{}]}), vec![3, 2, 3], 3, 0, 0);
        assert_eq!(merged["jobIds"], json!([3, 2]));
        assert_eq!(merged["uniqueJobCount"], 2);
        assert_eq!(merged["mergedCount"], 1);
        assert_eq!(merged["savedCount"], 3);
        let input = json!({"jobs":[{}],"keywordStats":[{"listStatus":"PARSED"},{"listStatus":"NO_CARDS_DETECTED"}]});
        let result = report("OK", &input, vec![42], 1, 0, 0);
        assert_eq!(result["status"], "NO_CARDS_DETECTED");
        assert_eq!(result["jobIds"], json!([42]));
        for status in [
            "VERIFICATION_REQUIRED",
            "AUTH_EXPIRED",
            "TIMEOUT",
            "CANCELLED",
            "SAVE_FAILED",
            "INVALID_RESULT",
        ] {
            assert_eq!(report(status, &input, vec![], 1, 0, 1)["status"], status);
        }
        assert_eq!(
            report("OK", &json!({}), vec![], 0, 0, 0)["status"],
            "INVALID_RESULT"
        );
        assert_eq!(
            report("OK", &json!({"jobs":[{}]}), vec![], 1, 1, 0)["zeroReason"],
            "DUPLICATE"
        );
    }
}
