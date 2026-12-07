use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct CommuteInput {
    #[serde(default)]
    pub distance_m: f64,
    #[serde(default)]
    pub total_sec: f64,
    #[serde(default)]
    pub walk_distance_m: f64,
    #[serde(default)]
    pub walk_sec: f64,
    #[serde(default)]
    pub price_fen: f64,
    #[serde(default)]
    pub straight_line_m: f64,
    #[serde(default)]
    pub lines: Vec<String>,
}

pub fn normalize_commute_mode(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "bike" => "bike",
        "drive" => "drive",
        _ => "transit",
    }
}

fn commute_tier(minutes: Option<i64>) -> (&'static str, &'static str) {
    match minutes {
        Some(m) if m <= 35 => ("NEAR", "极近优选"),
        Some(m) if m <= 55 => ("MODERATE", "通勤适中"),
        Some(m) if m <= 75 => ("FAR", "偏远较累"),
        Some(_) => ("EXTREME", "极远劝退"),
        None => ("UNKNOWN", "待测算"),
    }
}

fn distance_km(meters: f64) -> f64 {
    ((meters.max(0.0) / 1000.0) * 10.0).round() / 10.0
}

fn cleaned_lines(lines: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for line in lines {
        let clean = line
            .find('(')
            .map(|idx| line[..idx].trim())
            .unwrap_or_else(|| line.trim());
        if !clean.is_empty() && !out.iter().any(|x| x == clean) {
            out.push(clean.to_string());
        }
    }
    out
}

pub fn calculate_commute_metrics(input: &CommuteInput, mode: &str) -> Value {
    let mode = normalize_commute_mode(mode);
    let straight_m = input.straight_line_m.max(0.0);
    let route_total_sec = input.total_sec.max(0.0);
    let route_distance_m = input.distance_m.max(0.0);

    if straight_m > 65_000.0 && route_total_sec == 0.0 {
        let straight_km = (straight_m / 1000.0).round() as i64;
        return json!({
            "status": "DONE",
            "mode": mode,
            "effective_min": 999,
            "bike_metro_min": Value::Null,
            "walk_metro_min": Value::Null,
            "direct_bike_min": Value::Null,
            "prefer_direct_bike": false,
            "distance_km": straight_km,
            "bike_access_km": 0,
            "walk_distance_m": 0,
            "price_yuan": 0,
            "metro_lines": [],
            "saved_min": 0,
            "tier": "EXTREME",
            "tier_label": "异地/超远",
            "summary": format!("距家直线约 {straight_km} km · 非同城日常通勤"),
        });
    }

    let line_names = cleaned_lines(&input.lines);
    let walk_distance_m = input.walk_distance_m.max(0.0);
    let price_yuan = (input.price_fen.max(0.0) / 100.0).round() as i64;

    let (effective_min, distance_m, summary, transit_min, bike_min, drive_min) = match mode {
        "bike" => {
            let road_m = if route_distance_m > 0.0 {
                route_distance_m
            } else {
                straight_m * 1.28
            };
            let minutes = if route_total_sec > 0.0 {
                ((route_total_sec / 60.0).round() as i64).max(4)
            } else if road_m > 0.0 {
                ((road_m / 250.0).round() as i64 + 2).max(4)
            } else {
                0
            };
            let minutes_opt = if minutes > 0 { Some(minutes) } else { None };
            let text = if minutes > 0 {
                format!("骑行约 {minutes} 分钟 · {} km", distance_km(road_m))
            } else {
                "暂无路线数据".to_string()
            };
            (minutes_opt, road_m, text, None, minutes_opt, None)
        }
        "drive" => {
            let road_m = if route_distance_m > 0.0 {
                route_distance_m
            } else {
                straight_m * 1.35
            };
            let minutes = if route_total_sec > 0.0 {
                ((route_total_sec / 60.0).round() as i64).max(5)
            } else if road_m > 0.0 {
                ((road_m / 1000.0 * 1.8).round() as i64 + 5).max(5)
            } else {
                0
            };
            let minutes_opt = if minutes > 0 { Some(minutes) } else { None };
            let text = if minutes > 0 {
                format!("驾车约 {minutes} 分钟 · {} km", distance_km(road_m))
            } else {
                "暂无路线数据".to_string()
            };
            (minutes_opt, road_m, text, None, None, minutes_opt)
        }
        _ => {
            let minutes = if route_total_sec > 0.0 {
                Some(((route_total_sec / 60.0).round() as i64).max(5))
            } else {
                None
            };
            let road_m = if route_distance_m > 0.0 {
                route_distance_m
            } else {
                straight_m * 1.2
            };
            let text = if let Some(minutes) = minutes {
                let mut detail = Vec::new();
                if !line_names.is_empty() {
                    detail.push(line_names.join("→"));
                }
                if walk_distance_m > 0.0 {
                    detail.push(format!("步行 {} m", walk_distance_m.round() as i64));
                }
                if price_yuan > 0 {
                    detail.push(format!("¥{price_yuan}"));
                }
                let suffix = if detail.is_empty() {
                    String::new()
                } else {
                    format!("（{}）", detail.join(" · "))
                };
                format!(
                    "地铁/公交约 {minutes} 分钟 · {} km{suffix}",
                    distance_km(road_m)
                )
            } else {
                "暂无路线数据".to_string()
            };
            (minutes, road_m, text, minutes, None, None)
        }
    };

    let (tier, tier_label) = commute_tier(effective_min);
    json!({
        "status": if effective_min.is_some() { "DONE" } else { "NO_ROUTE" },
        "mode": mode,
        "effective_min": effective_min,
        "bike_metro_min": Value::Null,
        "walk_metro_min": transit_min,
        "direct_bike_min": bike_min,
        "drive_min": drive_min,
        "prefer_direct_bike": mode == "bike" && bike_min.is_some(),
        "distance_km": distance_km(distance_m),
        "bike_access_km": if mode == "transit" { distance_km(walk_distance_m) } else { 0.0 },
        "walk_distance_m": walk_distance_m,
        "price_yuan": if mode == "transit" { price_yuan } else { 0 },
        "metro_lines": if mode == "transit" { line_names } else { Vec::<String>::new() },
        "saved_min": 0,
        "tier": tier,
        "tier_label": tier_label,
        "summary": summary,
    })
}

pub fn calculate_bike_plus_metro_metrics(input: &CommuteInput) -> Value {
    calculate_commute_metrics(input, "transit")
}
