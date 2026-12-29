use rusqlite::{params, Connection, Result};

#[derive(Default)]
struct Parts {
    body: String,
    customer: String,
    scale: String,
    address: String,
    work: String,
    intro: String,
}

fn split(platform: &str, raw: &str) -> Parts {
    let mut out = Parts::default();
    let lines: Vec<_> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let start = if platform == "nowcoder" {
        lines
            .iter()
            .position(|l| {
                matches!(
                    l.trim_end_matches(['：', ':']),
                    "岗位职责" | "职位描述" | "岗位描述"
                )
            })
            .unwrap_or(0)
    } else {
        0
    };
    let mut end = lines.len();
    let mut body_start = start;
    let duties = lines
        .iter()
        .enumerate()
        .skip(start)
        .find(|(_, l)| {
            [
                "岗位职责",
                "工作职责",
                "职位职责",
                "职位描述",
                "岗位描述",
                "任职要求",
                "岗位要求",
            ]
            .iter()
            .any(|key| l.starts_with(key))
        })
        .map(|(i, _)| i);
    let mut intro = false;
    let mut client = false;
    for (i, &line) in lines.iter().enumerate().skip(start) {
        if Some(i) == duties && end < i {
            // Some postings place company details before the job requirements.
            body_start = i;
            end = lines.len();
            intro = false;
            client = false;
        }
        let (key, val) = line.split_once(['：', ':']).unwrap_or((line, ""));
        let value = if val.trim().is_empty() {
            lines.get(i + 1).copied().unwrap_or("")
        } else {
            val.trim()
        };
        let label = key.trim();
        match label {
            "职位发布者" | "招聘方信息" | "招聘者信息" | "公司信息" | "工商信息" | "相似职位"
            | "公司主页" => {
                client = false;
                intro = false;
            }
            "查看更多职位信息" => break,
            "客户公司信息" => {
                client = true;
                intro = false;
            }
            "公司名称" if client => out.customer = value.into(),
            "客户公司名称" | "客户公司" => out.customer = value.into(),
            "客户公司地址" | "客户地址" => out.address = value.into(),
            "公司地址" if client => out.address = value.into(),
            "公司规模" if client => out.scale = value.into(),
            "客户公司人数" | "客户公司规模" | "客户规模" => {
                out.scale = value.into()
            }
            "工作地点" | "工作地址" | "职位地址" => {
                out.work = value.into();
                if end > i {
                    continue;
                }
            }
            "公司介绍" | "公司简介" | "招聘公司介绍"
                if !client && (i > start || duties.is_some()) =>
            {
                intro = true;
                out.intro = val.trim().into();
            }
            "职能类别" | "关键字" | "关键词" if platform == "job51" => {}
            "行业要求" | "其他信息" if platform == "liepin" => {}
            _ if platform == "nowcoder"
                && line.contains('·')
                && ["HR", "招聘", "经理", "总监", "面试官"]
                    .iter()
                    .any(|s| line.contains(s))
                && line.chars().count() < 48 =>
            {
                end = end.min(i);
                break;
            }
            _ => {
                if intro && !matches!(line, "展开" | "收起" | "查看全部" | "展开全部" | "查看更多")
                {
                    if !out.intro.is_empty() {
                        out.intro.push('\n');
                    }
                    out.intro.push_str(line);
                }
                continue;
            }
        }
        end = end.min(i);
    }
    out.body = lines[body_start..end].join("\n");
    if out.body.is_empty() {
        out.body = raw.into();
    }
    out
}

pub fn refresh(conn: &Connection, id: i64) -> Result<()> {
    let (platform, raw): (String, String) = conn.query_row(
        "SELECT COALESCE(platform,''), COALESCE(jd_text,'') FROM jobs WHERE CAST(id AS INTEGER)=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let p = split(&platform, &raw);
    conn.execute(
        "UPDATE jobs SET jd_body=?1,customer_scale=?2,customer_address=?3,
        customer_brand=coalesce(nullif(customer_brand,''),?4),
        company_intro=coalesce(nullif(company_intro,''),?5),
        work_address=coalesce(nullif(work_address,''),?6) WHERE CAST(id AS INTEGER)=?7",
        params![p.body, p.scale, p.address, p.customer, p.intro, p.work, id],
    )?;
    Ok(())
}

/// Called within the schema upgrade transaction.
pub fn migrate(tx: &Connection) -> Result<()> {
    for (name, def) in [
        ("jd_body", "TEXT"),
        ("customer_scale", "TEXT NOT NULL DEFAULT ''"),
        ("customer_address", "TEXT NOT NULL DEFAULT ''"),
    ] {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('jobs') WHERE name=?)",
            [name],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute(&format!("ALTER TABLE jobs ADD COLUMN {name} {def}"), [])?;
        }
    }
    let has_jd_text: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('jobs') WHERE name='jd_text')",
        [],
        |r| r.get(0),
    )?;
    if !has_jd_text {
        return Ok(());
    }
    let mut stmt = tx.prepare("SELECT CAST(id AS INTEGER) FROM jobs WHERE jd_body IS NULL")?;
    let ids = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<Vec<i64>>>()?;
    drop(stmt);
    for id in ids {
        refresh(tx, id)?;
    }
    Ok(())
}

#[test]
fn sections() {
    let before = split("boss", "公司简介：甲\n岗位职责\n测试");
    assert_eq!(before.body, "岗位职责\n测试");
    assert_eq!(before.intro, "甲");
    let p=split("zhaopin","岗位职责\n测试\n职位发布者\n某人\n工作地点\n甲市\n客户公司信息\n客户公司名称\n乙公司\n客户公司地址\n乙市\n客户公司人数\n20人\n公司信息\n甲公司\n公司介绍\n简介");
    assert_eq!(
        [p.body, p.work, p.customer, p.address, p.scale, p.intro],
        ["岗位职责\n测试", "甲市", "乙公司", "乙市", "20人", "简介"]
    );
    assert_eq!(split("job51", "测试\n职能类别：开发").body, "测试");
    assert_eq!(
        split("nowcoder", "头部\n岗位职责\n测试\n甲 · HR").body,
        "岗位职责\n测试"
    );
    assert_eq!(split("boss", "测试\n工作地址：乙公司").customer, "");
}
