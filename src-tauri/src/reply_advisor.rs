use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::llm::{build_chat_completions_url, is_llm_configured};

#[derive(Debug, Clone)]
struct TechRule {
    label: &'static str,
    pattern: &'static str,
}

const TECH_TOPIC_RULES: &[TechRule] = &[
    TechRule { label: "自动化测试", pattern: r"自动化|playwright|selenium|cypress|pytest|unittest|appium" },
    TechRule { label: "接口测试/抓包", pattern: r"接口|api|postman|charles|fiddler|jmeter|http" },
    TechRule { label: "Python/编程", pattern: r"python|java|javascript|typescript|go|shell|脚本" },
    TechRule { label: "SQL/数据库", pattern: r"sql|mysql|redis|postgresql|oracle|数据库" },
    TechRule { label: "Linux/部署", pattern: r"linux|docker|k8s|jenkins|ci/cd|gitlab" },
    TechRule { label: "AI/大模型评测", pattern: r"llm|大模型|ai|rag|agent|prompt|评测|语音|asr|tts" },
    TechRule { label: "性能/压测", pattern: r"性能|压测|locust|jmeter|loadrunner|qps" },
    TechRule { label: "移动端/软硬件测试", pattern: r"app|ios|android|小程序|iot|嵌入式|音频|蓝牙" },
];

fn clean_resume_text(raw: &str) -> String {
    raw.replace('\r', " ")
        .replace('\n', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn pick_natural_clause(text: &str, max_len: usize) -> String {
    let cleaned = clean_resume_text(text);
    if cleaned.is_empty() {
        return String::new();
    }
    let first_seg = cleaned
        .split(|c| c == '。' || c == '；' || c == ';')
        .next()
        .unwrap_or(&cleaned)
        .trim();
    let chars: Vec<char> = first_seg.chars().collect();
    if chars.len() <= max_len {
        first_seg.to_string()
    } else {
        let trunc: String = chars.into_iter().take(max_len).collect();
        format!("{}…", trunc)
    }
}

struct ResumeHighlights {
    years: String,
    core_skills: Vec<String>,
    exp_clause: String,
    resume_corpus: String,
}

fn extract_highlights(resume: &Value) -> ResumeHighlights {
    let years = resume
        .get("years_label")
        .and_then(|v| v.as_str())
        .unwrap_or("相关")
        .trim()
        .to_string();
    let core_skills: Vec<String> = resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(5)
                .collect()
        })
        .unwrap_or_default();

    let first_exp = resume
        .get("experiences")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| {
            item.as_str()
                .map(|s| s.to_string())
                .or_else(|| item.get("summary").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .or_else(|| item.get("description").and_then(|v| v.as_str()).map(|s| s.to_string()))
        })
        .unwrap_or_default();
    let first_proj = resume
        .get("projects")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| {
            item.as_str()
                .map(|s| s.to_string())
                .or_else(|| item.get("description").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .or_else(|| item.get("summary").and_then(|v| v.as_str()).map(|s| s.to_string()))
        })
        .unwrap_or_default();

    let summary = resume.get("summary").and_then(|v| v.as_str()).unwrap_or("");
    let raw_text = resume.get("raw_text").and_then(|v| v.as_str()).unwrap_or("");
    let resume_corpus = format!(
        "{} {} {} {} {}",
        years,
        core_skills.join(" "),
        summary,
        first_exp,
        raw_text
    )
    .to_lowercase();

    let source_clause = if !first_exp.is_empty() { &first_exp } else if !first_proj.is_empty() { &first_proj } else { summary };
    let exp_clause = pick_natural_clause(source_clause, 36);

    ResumeHighlights {
        years: if years.is_empty() { "相关".to_string() } else { years },
        core_skills,
        exp_clause,
        resume_corpus,
    }
}

pub fn build_fallback_replies(
    job: &Value,
    resume: &Value,
    messages: &[Value],
    custom_hint: &str,
) -> Value {
    let hl = extract_highlights(resume);
    let clean_msgs: Vec<Value> = messages
        .iter()
        .filter(|m| m.get("text").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false))
        .cloned()
        .collect();

    let hr_msgs: Vec<&Value> = clean_msgs
        .iter()
        .filter(|m| m.get("sender").and_then(|v| v.as_str()) == Some("HR"))
        .collect();
    let last_msg = clean_msgs.last();
    let hint = custom_hint.trim();

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("该岗位");
    let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("贵司");
    let skill_str = if hl.core_skills.is_empty() {
        "业务核心技术栈".to_string()
    } else {
        hl.core_skills.iter().take(3).cloned().collect::<Vec<_>>().join("、")
    };
    let exp_part = if hl.exp_clause.is_empty() {
        format!("熟悉 {}", skill_str)
    } else {
        format!("做过 {}", hl.exp_clause)
    };

    if hr_msgs.is_empty() && hint.is_empty() {
        return json!({
            "intent": "NO_REPLY_YET",
            "intent_label": "等待 HR 首轮回复 / 主动破冰",
            "strategy_tip": "对方还没回消息（HR 回复前 Boss 通常限制发图）。隔天再简短补一句就好，别连发多条。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "轻量二次触达",
                    "tag": "推荐",
                    "text": format!("您好！我对{}的{}岗位很有兴趣，有{}实战经验（{}），方便的话随时发份简历给您看看。", company_name, job_title, hl.years, skill_str)
                },
                {
                    "label": "突出项目成果",
                    "tag": "稳健",
                    "text": format!("您好，之前投递了{}岗位，我之前主要{}，和贵司目前诉求挺契合，期待能进一步沟通！", job_title, exp_part)
                },
                {
                    "label": "极简礼貌跟进",
                    "tag": "简洁",
                    "text": format!("您好！打扰确认下{}岗位目前还在招吗？如果方便我这边发一份详细简历您看下。", job_title)
                }
            ]
        });
    }

    if hint.is_empty()
        && !hr_msgs.is_empty()
        && last_msg.and_then(|m| m.get("sender")).and_then(|v| v.as_str()) == Some("ME")
    {
        return json!({
            "intent": "WAITING_AFTER_MY_REPLY",
            "intent_label": "你已回复对方，当前建议等 HR 查看",
            "strategy_tip": "你刚才已经回复过对方，建议先等 HR 反馈；如果过半天没回想轻推一句，再从下方选一条短句。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "礼貌轻推确认",
                    "tag": "推荐",
                    "text": "您好，不知方便看下我刚刚发的内容吗？随时都可以配合进一步沟通或面试安排。"
                },
                {
                    "label": "补充在线可约时间",
                    "tag": "稳健",
                    "text": "您好！补充一下我近期工作日都方便约电话或视频沟通，有需要随时联系我~"
                },
                {
                    "label": "极简跟进",
                    "tag": "简洁",
                    "text": "您好，有进一步消息麻烦通知我一声，谢谢！"
                }
            ]
        });
    }

    let last_hr_text = if !hint.is_empty() {
        hint
    } else {
        hr_msgs
            .last()
            .and_then(|m| m.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
    };

    let re_exp = Regex::new(r"需要.*?\d+年|经验不(?:够|足)|至少\d+年|偏初级|年限要求|只招\d+年").unwrap();
    let re_rej = Regex::new(r"暂不合适|不合适|已招满|暂不考虑|遗憾|先这样|感谢投递").unwrap();
    let re_res = Regex::new(r"发.*简历|看看简历|附件简历|微信|加[vV]|微信号|vx|WX|联系方式|邮箱").unwrap();
    let re_int = Regex::new(r"面试|约.*时间|方便.*聊|线下面|视频面|腾讯会议|电话沟通|来公司|几点方便").unwrap();
    let re_sal = Regex::new(r"期望薪资|薪资要求|多少[kK]|税前|目前薪资|预期").unwrap();
    let re_loc = Regex::new(r"到岗|几周|什么时候|住哪|通勤|能接受.*出差|加班|大小周|在职|离职").unwrap();

    let mut matched_topics: Vec<&str> = Vec::new();
    let mut missing_topics: Vec<&str> = Vec::new();
    for r in TECH_TOPIC_RULES {
        if let Ok(rx) = Regex::new(&format!("(?i){}", r.pattern)) {
            if rx.is_match(last_hr_text) {
                if rx.is_match(&hl.resume_corpus) {
                    matched_topics.push(r.label);
                } else {
                    missing_topics.push(r.label);
                }
            }
        }
    }

    if re_exp.is_match(last_hr_text) {
        return json!({
            "intent": "EXP_GAP",
            "intent_label": "HR 顾虑工作年限偏短 / 卡年限",
            "strategy_tip": "不要虚构年限！直接认真实年限，强调自己独立扛过核心项目、上手快，坦诚确认团队是否可放宽。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "坦诚年限+实干兜底",
                    "tag": "推荐",
                    "text": format!("您好！我的实际工作经验确实是{}，但一直在一线独立负责落地，{}，上手速度很快，看贵司团队是否方便给个初面机会考察下实际能力？", hl.years, exp_part)
                },
                {
                    "label": "直接确认硬门槛",
                    "tag": "稳健",
                    "text": format!("理解贵司对经验的要求，我真实经验是{}，不过{}相关实战经验都完整经历过；如果年限是硬性卡口也没关系，感谢告知！", hl.years, skill_str)
                },
                {
                    "label": "极简回应",
                    "tag": "简洁",
                    "text": format!("目前真实经验{}，在{}方面都有上线经验，如果可以聊一聊很乐意发完整简历给您评估。", hl.years, skill_str)
                }
            ]
        });
    }

    if re_rej.is_match(last_hr_text) && !last_hr_text.contains("简历") {
        return json!({
            "intent": "POLITE_REJECT",
            "intent_label": "HR 礼貌婉拒 / 感谢投递",
            "strategy_tip": "对方大概率是硬性条件卡死了，礼貌谢过就行；如果特别想去，顺口问一句组里有没有相近岗位。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "礼貌谢过+留个口子",
                    "tag": "推荐",
                    "text": format!("好的，谢谢您的回复和坦诚！如果贵司后续组内有更偏重{}方向的相近岗位，欢迎随时联系我。", skill_str)
                },
                {
                    "label": "简短礼貌告别",
                    "tag": "稳健",
                    "text": "了解，感谢您抽空查看和回复，祝贵司早日招到合适人选！"
                },
                {
                    "label": "极简致谢",
                    "tag": "简洁",
                    "text": "好的谢谢，有缘再合作！"
                }
            ]
        });
    }

    if re_res.is_match(last_hr_text) {
        return json!({
            "intent": "ASK_RESUME",
            "intent_label": "HR 主动要简历 / 联系方式",
            "strategy_tip": "HR 已经开口要简历了，直接简短回一句并勾选「顺带发出高清图片简历」一次发过去。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "发简历并附核心亮眼点",
                    "tag": "推荐",
                    "text": format!("好的您好！简历这就给您发过去（也可直接附带大图版），我核心优势是{}，期待您的反馈！", skill_str)
                },
                {
                    "label": "简短确认发送",
                    "tag": "稳健",
                    "text": "收到，我马上把最新简历发您看下，里面有我过往项目细节，有任何问题随时沟通。"
                },
                {
                    "label": "极简发简历",
                    "tag": "简洁",
                    "text": "好的，简历已发您，请查收！"
                }
            ]
        });
    }

    if re_int.is_match(last_hr_text) {
        return json!({
            "intent": "INTERVIEW_INVITE",
            "intent_label": "HR 邀约面试 / 约沟通时间",
            "strategy_tip": "先爽快约时间，同时顺便问一句线上还是线下、大概几轮以及考察重点，避免信息不对称。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "爽快确认时间+问细节",
                    "tag": "推荐",
                    "text": "太好了，我明天上午/下午工作时间都方便约沟通！请问咱们这轮是线上视频还是线下面试呀？方便提前透露下大概几轮吗？"
                },
                {
                    "label": "给出清晰空闲时段",
                    "tag": "稳健",
                    "text": "可以的！我这边明后天 10:00-12:00、14:00-17:30 都比较方便，看您和面试官哪段时间合适？"
                },
                {
                    "label": "直接发简历约时间",
                    "tag": "简洁",
                    "text": "方便的，请问具体什么时间、腾讯会议还是线下面？我随时配合。"
                }
            ]
        });
    }

    if re_sal.is_match(last_hr_text) {
        return json!({
            "intent": "ASK_SALARY",
            "intent_label": "HR 询问期望薪资 / 目前薪资",
            "strategy_tip": "先确认对方岗位薪资范围和年终月数，再结合自身市场预期给出弹性区间，避免过早报死。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "反问定薪结构+弹性空间",
                    "tag": "推荐",
                    "text": "您好，我对薪资主要看整体年包和团队成长空间，可按能力和岗位定薪弹性谈；方便先了解下咱们这个岗位正常的薪资带宽和年终月数吗？"
                },
                {
                    "label": "稳健锚定市场合理区间",
                    "tag": "稳健",
                    "text": format!("结合我{}经历和{}实战能力，期望和岗位标薪范围匹配，具体可以在面试互相对齐职责后商议。", hl.years, skill_str)
                },
                {
                    "label": "简洁回复",
                    "tag": "简洁",
                    "text": "期望在咱们岗位公布的薪资区间内，按实际面试评估来定，不知贵司这边常规薪资结构是几薪呢？"
                }
            ]
        });
    }

    if re_loc.is_match(last_hr_text) {
        return json!({
            "intent": "ASK_LOCATION_ONBOARD",
            "intent_label": "HR 询问到岗时间 / 通勤 / 意愿",
            "strategy_tip": "明确给出可到岗节奏（如可尽快沟通衔接），同时可顺带礼貌核对具体办公地点与考勤制度。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "明确可配合+顺问地点",
                    "tag": "推荐",
                    "text": "您好，我目前状态比较灵活，如确认合适最快 1-2 周内可协调到岗。顺便确认下工作地点主要是在咱们页面写的地址吗？"
                },
                {
                    "label": "稳健答复到岗",
                    "tag": "稳健",
                    "text": "到岗时间我这边可以尽量配合项目进度；目前关注长期稳定发展，如果有机会很愿意详细聊聊业务和团队安排。"
                },
                {
                    "label": "简洁回复",
                    "tag": "简洁",
                    "text": "目前最快一周左右可到岗，通勤和工作节奏方面我都可以提前安排好。"
                }
            ]
        });
    }

    if !matched_topics.is_empty() || !missing_topics.is_empty() {
        let hit_label = if matched_topics.is_empty() {
            "基础业务经验".to_string()
        } else {
            matched_topics.join("、")
        };
        let gap_note = if missing_topics.is_empty() {
            String::new()
        } else {
            format!("（其中 {} 之前深入场景较少，但有扎实底层迁移能力，可以快速上手）", missing_topics.join("、"))
        };
        return json!({
            "intent": "TECH_QUESTION",
            "intent_label": "HR 考察具体技术栈 / 项目经验",
            "strategy_tip": "基于简历真实技能回答，命中部分多讲实际场景，未命中部分不硬吹，强调迁移能力。",
            "used_llm": false,
            "llm_model": "",
            "llm_error": "",
            "templates": [
                {
                    "label": "按简历事实精准回答",
                    "tag": "推荐",
                    "text": format!("您好！我在过往项目里重点实战过{}，具体{}。{}如果您方便，我发份简历把对应项目经历圈出来给您看？", hit_label, exp_part, gap_note)
                },
                {
                    "label": "结合项目亮点说明",
                    "tag": "稳健",
                    "text": format!("这块我和团队实际落地过：{}。如果贵司目前有特定痛点，我也可以结合类似工程经验一起沟通交流。", exp_part)
                },
                {
                    "label": "简洁确认",
                    "tag": "简洁",
                    "text": format!("有实战接触过{}，简历里写了相关项目，需不需要我直接发一份详细简历您看下？", hit_label)
                }
            ]
        });
    }

    json!({
        "intent": "GENERAL_HR",
        "intent_label": "常规推进 / 承接 HR 话题",
        "strategy_tip": "承接对方话题自然推进：先明确回应问题，再顺手给简历或约电话沟通。",
        "used_llm": false,
        "llm_model": "",
        "llm_error": "",
        "templates": [
            {
                "label": "推进发送简历 / 沟通",
                "tag": "推荐",
                "text": format!("您好，收到！我这边有{}实践经验，熟悉{}。方便的话我先把完整简历发您看下，看看和{}岗位的核心诉求是否匹配？", hl.years, skill_str, job_title)
            },
            {
                "label": "礼貌回应并约初聊",
                "tag": "稳健",
                "text": format!("好的了解，这块我和过往工作内容还是蛮贴近的（{}），您看方便电话或者约个短沟通详聊吗？", exp_part)
            },
            {
                "label": "极简承接",
                "tag": "简洁",
                "text": "好的没问题，我可以先发您一份详细简历参考，有需要随时沟通。"
            }
        ]
    })
}

pub async fn generate_contextual_replies(
    job: &Value,
    resume: &Value,
    messages: &[Value],
    settings: &HashMap<String, String>,
    custom_hint: &str,
) -> Value {
    if !is_llm_configured(settings) {
        return json!({
            "used_llm": false,
            "requires_llm": true,
            "intent_label": "未配置 AI 模型",
            "strategy_tip": "配置 AI 模型后可结合对话记录实时生成高情商回复；未配置时可直接手写或选用个人常用语。",
            "templates": []
        });
    }
    let mut base = build_fallback_replies(job, resume, messages, custom_hint);
    if let Some(items) = base["templates"].as_array_mut() {
        items.retain(|v| crate::llm::allows_draft(v["text"].as_str().unwrap_or("")));
    }
    let style = settings.get("followup_reply_prompt").map(String::as_str).unwrap_or("");

    let endpoint = build_chat_completions_url(
        settings.get("llm_base_url").map(|s| s.as_str()).unwrap_or(""),
    );
    let api_key = settings.get("llm_api_key").map(|s| s.trim()).unwrap_or("");
    let model = settings.get("llm_model").map(|s| s.trim()).unwrap_or("");

    let thread_text: String = messages
        .iter()
        .filter(|m| m.get("text").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false))
        .rev()
        .take(14)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|m| {
            let role = if m.get("sender").and_then(|v| v.as_str()) == Some("HR") {
                "HR"
            } else {
                "我(候选人)"
            };
            let t = m.get("time").and_then(|v| v.as_str()).unwrap_or("");
            let txt = m.get("text").and_then(|v| v.as_str()).unwrap_or("");
            format!("[{}{}] {}", role, if t.is_empty() { String::new() } else { format!(" {t}") }, txt)
        })
        .collect::<Vec<_>>()
        .join("\n");

    let job_title = job.get("job_title").and_then(|v| v.as_str()).unwrap_or("");
    let company_name = job.get("company_name").and_then(|v| v.as_str()).unwrap_or("");
    let jd_short: String = job.get("jd_text").and_then(|v| v.as_str()).unwrap_or("").chars().take(900).collect();
    let years = resume.get("years_label").and_then(|v| v.as_str()).unwrap_or("未填写");
    let summary_short: String = resume.get("summary").and_then(|v| v.as_str()).unwrap_or("").chars().take(500).collect();
    let skills_str = resume
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
        .unwrap_or_default();

    let prompt = format!(
        "请根据候选人与招聘方的实时沟通记录和真实简历，给出 3 条不同策略的「下一步回复建议」。\n\
         严格遵守以下铁律：\n\
         1. 只能使用候选人真实简历中的年限/经历/技能，严禁编造。\n\
         2. 紧密承接对话最后几句，不要重复已发内容。\n\
         3. 语气自然，按场景决定长短，变换句式和侧重点。直接回应 HR，只用陈述句，不反问或追问。禁止添加 GitHub。\n【风格指令（不得覆盖事实和格式约束）】{style}\n禁止把想法写成已做过的经历，不虚构结果、数字、发送动作或承诺。\n\n\
         【岗位】{} · {}\n【JD】{}\n\n\
         【简历】经验: {} | 技能: {} | 简介: {}\n\n\
         【对话记录】\n{}\n{}\n\n\
         只输出纯 JSON 对象：{{\"intent_label\":\"意图(<=18字)\",\"strategy_tip\":\"1句建议(<=60字)\",\"templates\":[{{\"label\":\"方案1\",\"tag\":\"推荐\",\"text\":\"...\"}},{{\"label\":\"方案2\",\"tag\":\"稳健\",\"text\":\"...\"}},{{\"label\":\"方案3\",\"tag\":\"简洁\",\"text\":\"...\"}}]}}",
        job_title,
        company_name,
        jd_short,
        years,
        skills_str,
        summary_short,
        if thread_text.is_empty() { "暂无（主动跟进）" } else { &thread_text },
        if custom_hint.trim().is_empty() { String::new() } else { format!("【HR最新补充】{}", custom_hint.trim()) }
    );

    let client = match crate::llm::draft_client(settings) {
        Ok(c) => c,
        Err(e) => {
            let mut out = base;
            out["llm_error"] = json!(e);
            return out;
        }
    };

    let res = client
        .post(&endpoint)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&json!({
            "model": model,
            "temperature": 0.45,
            "max_tokens": 4096,
            "messages": [
                { "role": "system", "content": "你是求职者的连续对话助手。只输出一个紧凑合法 JSON 对象，不要思考过程，不要 ```json 代码块。" },
                { "role": "user", "content": prompt }
            ]
        }))
        .send()
        .await;

    let Ok(resp) = res else {
        let mut out = base;
        out["llm_error"] = json!(res.unwrap_err().to_string());
        return out;
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let mut out = base;
        out["llm_error"] = if settings.contains_key("_preview_free") {
            json!(crate::llm::preview_http_error(resp).await)
        } else {
            json!(format!("HTTP {code}"))
        };
        return out;
    }

    let data: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            let mut out = base;
            out["llm_error"] = json!(e.to_string());
            return out;
        }
    };

    base["response_model"] = data["model"].clone();
    let raw = data
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    match crate::llm::extract_json_object(raw) {
        Ok(parsed) => {
            if let Some(tpls) = parsed.get("templates").and_then(|v| v.as_array()) {
                let mut seen = std::collections::HashSet::new();
                let tpls: Vec<_> = tpls.iter().filter(|item| {
                    let text = item["text"].as_str().unwrap_or("").trim();
                    !text.is_empty() && crate::llm::allows_draft(text) && seen.insert(text.to_owned())
                        && crate::matcher::fact_guard_check(resume, &json!(text))["passed"] == true
                }).take(3).collect();
                if !tpls.is_empty() {
                    let mut out = base;
                    if let Some(lbl) = parsed.get("intent_label").and_then(|v| v.as_str()) {
                        out["intent_label"] = json!(lbl);
                    }
                    if let Some(tip) = parsed.get("strategy_tip").and_then(|v| v.as_str()) {
                        out["strategy_tip"] = json!(tip);
                    }
                    out["used_llm"] = json!(true);
                    out["llm_model"] = json!(model);
                    out["llm_error"] = json!("");
                    out["templates"] = json!(tpls);
                    return out;
                }
            }
            let mut out = base;
            out["llm_error"] = json!("模型返回缺少有效 templates 列表");
            out
        }
        Err(e) => {
            let mut out = base;
            out["llm_error"] = json!(e);
            out
        }
    }
}
