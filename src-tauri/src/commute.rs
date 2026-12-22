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

#[derive(Debug, Clone)]
pub struct AmapPoint {
    pub name: String,
    pub address: String,
    pub city: String,
    pub lng: f64,
    pub lat: f64,
}

fn normalize_cn_city(raw: &str) -> String {
    raw.trim()
        .trim_end_matches('市')
        .replace("全国", "")
        .trim()
        .to_string()
}

pub fn haversine_meters(lng1: f64, lat1: f64, lng2: f64, lat2: f64) -> f64 {
    const EARTH_R: f64 = 6_371_000.0;
    let d_lat = (lat2 - lat1).to_radians();
    let d_lng = (lng2 - lng1).to_radians();
    let a = (d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lng / 2.0).sin().powi(2);
    let c = 2.0 * a.sqrt().atan2((1.0 - a).max(0.0).sqrt());
    EARTH_R * c
}

fn parse_lng_lat(loc: &str) -> Option<(f64, f64)> {
    let mut parts = loc.trim().split(',');
    let lng = parts.next()?.trim().parse::<f64>().ok()?;
    let lat = parts.next()?.trim().parse::<f64>().ok()?;
    if lng.is_finite() && lat.is_finite() {
        Some((lng, lat))
    } else {
        None
    }
}

fn json_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn friendly_amap_error(_info: &str, infocode: &str) -> String {
    match infocode {
        "10001" | "10009" => "高德 API Key 无效或类型不匹配（请在控制台创建「Web 服务」类型 Key，不要选 Web 端 JS API）".to_string(),
        "10003" | "10044" => "高德 API 今日配额已达上限，请明日再试或更换 Key".to_string(),
        "10004" | "10019" | "10020" | "10021" => "高德接口触发 QPS 限流，请稍等几秒后重试".to_string(),
        _ if infocode.len() == 5 && infocode.bytes().all(|c| c.is_ascii_digit()) => format!("高德地图接口返回错误（code={infocode}）"),
        _ => "高德地图接口返回错误".to_owned(),
    }
}

async fn amap_geocode_point(
    client: &reqwest::Client,
    key: &str,
    query: &str,
    city: &str,
) -> Result<Option<AmapPoint>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(None);
    }
    let clean_city = normalize_cn_city(city);
    let mut params: Vec<(&str, String)> = vec![
        ("key", key.to_string()),
        ("address", q.to_string()),
    ];
    if !clean_city.is_empty() {
        params.push(("city", clean_city.clone()));
    }
    if let Ok(resp) = client
        .get("https://restapi.amap.com/v3/geocode/geo")
        .query(&params)
        .send()
        .await
    {
        if let Ok(body) = resp.json::<Value>().await {
            if body.get("status").and_then(|v| v.as_str()) == Some("0") {
                let info = body.get("info").and_then(|v| v.as_str()).unwrap_or("UNKNOWN");
                let code = body.get("infocode").and_then(|v| v.as_str()).unwrap_or("");
                if matches!(code, "10001" | "10003" | "10009" | "10044") {
                    return Err(friendly_amap_error(info, code));
                }
            }
            if let Some(first) = body.pointer("/geocodes/0") {
                if let Some((lng, lat)) = first
                    .get("location")
                    .and_then(|v| v.as_str())
                    .and_then(parse_lng_lat)
                {
                    let formatted = first
                        .get("formatted_address")
                        .and_then(|v| v.as_str())
                        .unwrap_or(q)
                        .to_string();
                    let found_city = first
                        .get("city")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .or_else(|| first.get("province").and_then(|v| v.as_str()))
                        .unwrap_or(&clean_city);
                    return Ok(Some(AmapPoint {
                        name: formatted.clone(),
                        address: formatted,
                        city: normalize_cn_city(found_city),
                        lng,
                        lat,
                    }));
                }
            }
        }
    }

    // Fallback to Amap POI text search (handles office buildings, banks, parks & subways much better)
    let mut poi_params: Vec<(&str, String)> = vec![
        ("key", key.to_string()),
        ("keywords", q.to_string()),
        ("offset", "1".to_string()),
        ("page", "1".to_string()),
    ];
    if !clean_city.is_empty() {
        poi_params.push(("city", clean_city.clone()));
        poi_params.push(("citylimit", "false".to_string()));
    }
    let resp = client
        .get("https://restapi.amap.com/v3/place/text")
        .query(&poi_params)
        .send()
        .await
        .map_err(|e| format!("请求高德地点检索失败: {}", e.without_url()))?;
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析高德地点响应失败: {}", e.without_url()))?;
    if body.get("status").and_then(|v| v.as_str()) == Some("0") {
        let info = body.get("info").and_then(|v| v.as_str()).unwrap_or("UNKNOWN");
        let code = body.get("infocode").and_then(|v| v.as_str()).unwrap_or("");
        return Err(friendly_amap_error(info, code));
    }
    if let Some(poi) = body.pointer("/pois/0") {
        if let Some((lng, lat)) = poi
            .get("location")
            .and_then(|v| v.as_str())
            .and_then(parse_lng_lat)
        {
            let name = poi.get("name").and_then(|v| v.as_str()).unwrap_or(q).to_string();
            let addr = poi
                .get("address")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&name)
                .to_string();
            let found_city = poi
                .get("cityname")
                .and_then(|v| v.as_str())
                .unwrap_or(&clean_city);
            return Ok(Some(AmapPoint {
                name,
                address: addr,
                city: normalize_cn_city(found_city),
                lng,
                lat,
            }));
        }
    }
    Ok(None)
}

pub fn parse_amap_transit_input(body: &Value, straight_line_m: f64) -> Option<CommuteInput> {
    let first = body.pointer("/route/transits/0")?;
    let total_sec = json_f64(first.get("duration"));
    if total_sec <= 0.0 {
        return None;
    }
    let distance_m = json_f64(first.get("distance"));
    let walk_distance_m = json_f64(first.get("walking_distance"));
    let cost_yuan = json_f64(first.get("cost"));
    let mut lines = Vec::new();
    if let Some(segs) = first.get("segments").and_then(|v| v.as_array()) {
        for seg in segs {
            if let Some(buslines) = seg.pointer("/bus/buslines").and_then(|v| v.as_array()) {
                if let Some(name) = buslines
                    .first()
                    .and_then(|b| b.get("name"))
                    .and_then(|v| v.as_str())
                {
                    let clean = name.trim();
                    if !clean.is_empty() {
                        lines.push(clean.to_string());
                    }
                }
            }
        }
    }
    Some(CommuteInput {
        distance_m,
        total_sec,
        walk_distance_m,
        walk_sec: 0.0,
        price_fen: (cost_yuan * 100.0).round(),
        straight_line_m,
        lines,
    })
}

pub(crate) fn commute_city(raw: &str) -> String {
    let first = raw.trim().split(|c: char| c.is_whitespace() || "-·•/，,、丨".contains(c)).next().unwrap_or("");
    let city = first.split_once('省').map_or(first, |(_, rest)| rest);
    let city = city.split_once('市').map_or(city, |(name, _)| name);
    if matches!(city, "" | "全国" | "不限" | "未知" | "远程" | "异地") {
        String::new()
    } else {
        city.to_owned()
    }
}

pub fn commute_skip(home: &str, job: &Value) -> Option<Value> {
    let origin = commute_city(home);
    let dest = commute_city(job["city"].as_str().unwrap_or(""));
    if origin.is_empty() || dest.is_empty() {
        Some(json!({"status":"CITY_UNKNOWN", "summary":"请确认居住城市和岗位城市，未测算"}))
    } else if origin != dest {
        Some(json!({"status":"CROSS_CITY", "summary":format!("异地（{origin} → {dest}），跳过通勤测算")}))
    } else {
        None
    }
}

pub async fn calc_amap_commute_for_jobs(
    api_key: &str,
    home_address: &str,
    home_city: &str,
    mode: &str,
    jobs: &[Value],
) -> Result<(String, Vec<Value>), String> {
    let mut results = Vec::with_capacity(jobs.len());
    let mut local = Vec::new();
    for job in jobs {
        if let Some(skip) = commute_skip(home_city, job) {
            results.push(json!({"id":job["id"], "commute":skip}));
        } else {
            local.push(job);
        }
    }
    if local.is_empty() {
        return Ok((String::new(), results));
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err("未配置高德 Web 服务 Key".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let norm_mode = normalize_commute_mode(mode);
    let clean_home_city = commute_city(home_city);

    let home_query = if !clean_home_city.is_empty() && !home_address.contains(&clean_home_city) {
        format!("{clean_home_city}{home_address}")
    } else {
        home_address.to_string()
    };
    let home_pt = match amap_geocode_point(&client, key, &home_query, &clean_home_city).await? {
        Some(p) => p,
        None => amap_geocode_point(&client, key, home_address, &clean_home_city)
            .await?
            .ok_or_else(|| "高德地图未能解析通勤起点，请尝试补充区/街道或附近地铁站名".to_owned())?,
    };
    let eff_home_city = if !home_pt.city.is_empty() {
        home_pt.city.clone()
    } else {
        clean_home_city.clone()
    };

    if eff_home_city != clean_home_city {
        return Err("高德返回的起点城市与居住城市不一致，请核对通勤起点".into());
    }
    for job in local {
        let jid = job.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let raw_work_addr = job
            .get("work_address")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let company_name = job
            .get("company_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let job_city = commute_city(
            job.get("city").and_then(|v| v.as_str()).unwrap_or(""),
        );
        let dest_city_hint = if !job_city.is_empty() {
            job_city.clone()
        } else {
            eff_home_city.clone()
        };

        let mut dest_pt = None;
        if !raw_work_addr.is_empty() {
            let trimmed_addr = raw_work_addr.trim_end_matches(|c: char| c.is_ascii_digit() || c == '号' && false);
            let q1 = if !dest_city_hint.is_empty() && !raw_work_addr.contains(&dest_city_hint) {
                format!("{dest_city_hint}{raw_work_addr}")
            } else {
                raw_work_addr.to_string()
            };
            dest_pt = amap_geocode_point(&client, key, &q1, &dest_city_hint).await?;
            if dest_pt.is_none() && trimmed_addr != raw_work_addr && !trimmed_addr.is_empty() {
                dest_pt = amap_geocode_point(&client, key, trimmed_addr, &dest_city_hint).await?;
            }
        }
        if dest_pt.is_none() && !company_name.is_empty() {
            let area = job.get("area_district").and_then(|v| v.as_str()).unwrap_or("").trim();
            let q2 = format!("{dest_city_hint} {area} {company_name}").trim().to_string();
            dest_pt = amap_geocode_point(&client, key, &q2, &dest_city_hint).await?;
        }

        let Some(dpt) = dest_pt else {
            results.push(json!({
                "id": jid,
                "work_address": raw_work_addr,
                "commute": {
                    "status": "NO_ADDRESS",
                    "mode": norm_mode,
                    "provider": "amap",
                    "effective_min": Value::Null,
                    "tier": "UNKNOWN",
                    "tier_label": "未解析地址",
                    "summary": "高德未能定位该公司地址，可点旁侧「高德看路线」手动查看",
                    "home_address": home_address,
                    "home_resolved": home_pt.address,
                }
            }));
            continue;
        };

        let straight_m = haversine_meters(home_pt.lng, home_pt.lat, dpt.lng, dpt.lat).round();
        let eff_dest_city = if !dpt.city.is_empty() {
            dpt.city.clone()
        } else {
            dest_city_hint.clone()
        };
        if eff_home_city != eff_dest_city {
            results.push(json!({"id":jid, "commute":{"status":"CITY_MISMATCH",
                "summary":"高德定位与岗位城市不符，请核对办公地址"}}));
            continue;
        }

        let mut commute_val = if straight_m > 95_000.0 {
            let km = (straight_m / 1000.0).round() as i64;
            let route_note = format!("距家直线约 {km} km · 非同城日常通勤");
            json!({
                "status": "DONE",
                "mode": norm_mode,
                "effective_min": 999,
                "distance_km": km,
                "tier": "EXTREME",
                "tier_label": "异地/超远",
                "summary": route_note,
            })
        } else {
            let origin = format!("{:.6},{:.6}", home_pt.lng, home_pt.lat);
            let destination = format!("{:.6},{:.6}", dpt.lng, dpt.lat);
            let input = match norm_mode {
                "drive" => {
                    let resp = client
                        .get("https://restapi.amap.com/v3/direction/driving")
                        .query(&[
                            ("key", key),
                            ("origin", origin.as_str()),
                            ("destination", destination.as_str()),
                            ("strategy", "0"),
                        ])
                        .send()
                        .await
                        .ok();
                    let body = match resp {
                        Some(r) => r.json::<Value>().await.ok(),
                        None => None,
                    };
                    let path0 = body.as_ref().and_then(|b| b.pointer("/route/paths/0"));
                    CommuteInput {
                        distance_m: json_f64(path0.and_then(|p| p.get("distance"))),
                        total_sec: json_f64(path0.and_then(|p| p.get("duration"))),
                        walk_distance_m: 0.0,
                        walk_sec: 0.0,
                        price_fen: 0.0,
                        straight_line_m: straight_m,
                        lines: vec![],
                    }
                }
                "bike" => {
                    let resp = client
                        .get("https://restapi.amap.com/v4/direction/bicycling")
                        .query(&[
                            ("key", key),
                            ("origin", origin.as_str()),
                            ("destination", destination.as_str()),
                        ])
                        .send()
                        .await
                        .ok();
                    let body = match resp {
                        Some(r) => r.json::<Value>().await.ok(),
                        None => None,
                    };
                    let path0 = body.as_ref().and_then(|b| b.pointer("/data/paths/0"));
                    CommuteInput {
                        distance_m: json_f64(path0.and_then(|p| p.get("distance"))),
                        total_sec: json_f64(path0.and_then(|p| p.get("duration"))),
                        walk_distance_m: 0.0,
                        walk_sec: 0.0,
                        price_fen: 0.0,
                        straight_line_m: straight_m,
                        lines: vec![],
                    }
                }
                _ => {
                    let transit_city = if !eff_home_city.is_empty() {
                        eff_home_city.as_str()
                    } else {
                        eff_dest_city.as_str()
                    };
                    let resp = client
                        .get("https://restapi.amap.com/v3/direction/transit/integrated")
                        .query(&[
                            ("key", key),
                            ("origin", origin.as_str()),
                            ("destination", destination.as_str()),
                            ("city", transit_city),
                            ("cityd", eff_dest_city.as_str()),
                            ("strategy", "0"),
                        ])
                        .send()
                        .await
                        .ok();
                    let body = match resp {
                        Some(r) => r.json::<Value>().await.ok(),
                        None => None,
                    };
                    body.as_ref()
                        .and_then(|b| parse_amap_transit_input(b, straight_m))
                        .unwrap_or(CommuteInput {
                            distance_m: 0.0,
                            total_sec: 0.0,
                            walk_distance_m: 0.0,
                            walk_sec: 0.0,
                            price_fen: 0.0,
                            straight_line_m: straight_m,
                            lines: vec![],
                        })
                }
            };
            calculate_commute_metrics(&input, norm_mode)
        };

        if let Some(obj) = commute_val.as_object_mut() {
            obj.insert("provider".into(), json!("amap"));
            obj.insert("home_address".into(), json!(home_address));
            obj.insert("home_city".into(), json!(clean_home_city));
            obj.insert("home_resolved".into(), json!(home_pt.address));
            obj.insert("dest_resolved".into(), json!(dpt.name));
            obj.insert("straight_line_m".into(), json!(straight_m as i64));
        }
        results.push(json!({
            "id": jid,
            "work_address": if raw_work_addr.is_empty() { dpt.address } else { raw_work_addr.to_string() },
            "longitude": dpt.lng,
            "latitude": dpt.lat,
            "commute": commute_val,
        }));
    }

    Ok((home_pt.address, results))
}
