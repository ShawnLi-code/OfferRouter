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

pub fn calculate_bike_plus_metro_metrics(input: &CommuteInput) -> Value {
    let safe_total = input.total_sec.max(0.0);
    let safe_walk_m = input.walk_distance_m.max(0.0);
    let safe_walk_sec = input.walk_sec.max(0.0);
    let safe_dist_m = input.distance_m.max(0.0);
    let safe_straight_m = input.straight_line_m.max(0.0);

    if safe_straight_m > 65_000.0 && safe_total == 0.0 {
        let straight_km = (safe_straight_m / 1000.0).round() as i64;
        return json!({
            "status": "DONE",
            "effective_min": 999,
            "bike_metro_min": Value::Null,
            "walk_metro_min": Value::Null,
            "direct_bike_min": Value::Null,
            "prefer_direct_bike": false,
            "distance_km": straight_km,
            "bike_access_km": 0,
            "price_yuan": 0,
            "metro_lines": [],
            "saved_min": 0,
            "tier": "EXTREME",
            "tier_label": "异地/超远",
            "summary": format!("距家直线约 {straight_km} km · 非同城日常通勤"),
        });
    }

    let transit_only_sec = (safe_total - safe_walk_sec).max(0.0);
    let bike_access_sec = if safe_walk_m < 350.0 {
        safe_walk_sec
    } else {
        (safe_walk_m / 3.333).round() + 180.0
    };
    let bike_metro_min = if safe_total > 0.0 {
        Some((((transit_only_sec + bike_access_sec) / 60.0).round() as i64).max(5))
    } else {
        None
    };
    let walk_metro_min = if safe_total > 0.0 {
        Some(((safe_total / 60.0).round() as i64).max(5))
    } else {
        None
    };

    let est_road_bike_m = if safe_straight_m > 0.0 {
        (safe_straight_m * 1.28).round()
    } else {
        safe_dist_m
    };
    let direct_bike_min = if est_road_bike_m > 0.0 && est_road_bike_m <= 9000.0 {
        Some((((est_road_bike_m / 216.0).round() as i64) + 2).max(4))
    } else {
        None
    };

    let prefer_direct_bike = match direct_bike_min {
        Some(dbm) => match bike_metro_min {
            None => true,
            Some(bmm) => dbm <= 24 || dbm < bmm,
        },
        None => false,
    };

    let effective_min = if prefer_direct_bike {
        direct_bike_min
    } else {
        bike_metro_min.or(direct_bike_min)
    };

    let (tier, tier_label) = match effective_min {
        Some(m) if m <= 35 => ("NEAR", "极近优选"),
        Some(m) if m <= 55 => ("MODERATE", "通勤适中"),
        Some(m) if m <= 75 => ("FAR", "偏远较累"),
        Some(_) => ("EXTREME", "极远劝退"),
        None => ("UNKNOWN", "待测算"),
    };

    let mut line_names: Vec<String> = Vec::new();
    for l in &input.lines {
        let clean = match l.find('(') {
            Some(idx) => l[..idx].trim(),
            None => l.trim(),
        };
        if !clean.is_empty() && !line_names.iter().any(|x| x == clean) {
            line_names.push(clean.to_string());
        }
    }

    let base_dist = if safe_dist_m > 0.0 { safe_dist_m } else { est_road_bike_m };
    let distance_km = ((base_dist / 1000.0) * 10.0).round() / 10.0;
    let bike_access_km = ((safe_walk_m / 1000.0) * 10.0).round() / 10.0;
    let price_yuan = (input.price_fen / 100.0).round() as i64;
    let saved_min = match (walk_metro_min, bike_metro_min) {
        (Some(w), Some(b)) => (w - b).max(0),
        _ => 0,
    };

    let summary = if prefer_direct_bike {
        if let Some(dbm) = direct_bike_min {
            let direct_km = ((est_road_bike_m / 1000.0) * 10.0).round() / 10.0;
            let mut s = format!("全程骑单车约 {dbm} 分钟（约 {direct_km} km）");
            if let Some(bmm) = bike_metro_min {
                if !line_names.is_empty() {
                    s.push_str(&format!("；单车+地铁约 {bmm} 分钟（{}）", line_names.join("→")));
                }
            }
            s
        } else {
            "暂无路线数据".to_string()
        }
    } else if let Some(bmm) = bike_metro_min {
        let line_part = if line_names.is_empty() {
            "地铁/公交".to_string()
        } else {
            line_names.join("→")
        };
        let price_part = if price_yuan > 0 {
            format!(" · ¥{price_yuan}")
        } else {
            String::new()
        };
        let save_part = if saved_min >= 3 {
            format!("（比纯步行省 {saved_min} 分钟）")
        } else {
            String::new()
        };
        format!(
            "单车+地铁约 {bmm} 分钟 · {distance_km} km（单车接驳 {bike_access_km} km + {line_part}{price_part}）{save_part}"
        )
    } else {
        "暂无路线数据".to_string()
    };

    json!({
        "status": if effective_min.is_some() { "DONE" } else { "NO_ROUTE" },
        "effective_min": effective_min,
        "bike_metro_min": bike_metro_min,
        "walk_metro_min": walk_metro_min,
        "direct_bike_min": direct_bike_min,
        "prefer_direct_bike": prefer_direct_bike,
        "distance_km": distance_km,
        "bike_access_km": bike_access_km,
        "price_yuan": price_yuan,
        "metro_lines": line_names,
        "saved_min": saved_min,
        "tier": tier,
        "tier_label": tier_label,
        "summary": summary,
    })
}
