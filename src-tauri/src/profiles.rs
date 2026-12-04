use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize)]
pub struct CityOption {
    pub code: &'static str,
    pub name: &'static str,
}

pub const BOSS_CITY_OPTIONS: &[CityOption] = &[
    CityOption { code: "100010000", name: "全国" },
    CityOption { code: "101010100", name: "北京" },
    CityOption { code: "101020100", name: "上海" },
    CityOption { code: "101280100", name: "广州" },
    CityOption { code: "101280600", name: "深圳" },
    CityOption { code: "101210100", name: "杭州" },
    CityOption { code: "101270100", name: "成都" },
    CityOption { code: "101190100", name: "南京" },
    CityOption { code: "101200100", name: "武汉" },
    CityOption { code: "101190400", name: "苏州" },
    CityOption { code: "101110100", name: "西安" },
    CityOption { code: "101040100", name: "重庆" },
    CityOption { code: "101250100", name: "长沙" },
    CityOption { code: "101030100", name: "天津" },
    CityOption { code: "101230200", name: "厦门" },
    CityOption { code: "101120200", name: "青岛" },
    CityOption { code: "101220100", name: "合肥" },
    CityOption { code: "101180100", name: "郑州" },
    CityOption { code: "101280700", name: "珠海" },
    CityOption { code: "101280800", name: "佛山" },
    CityOption { code: "101281600", name: "东莞" },
    CityOption { code: "101190200", name: "无锡" },
    CityOption { code: "101210400", name: "宁波" },
    CityOption { code: "101230100", name: "福州" },
    CityOption { code: "101120100", name: "济南" },
    CityOption { code: "101070200", name: "大连" },
    CityOption { code: "101070100", name: "沈阳" },
];

pub fn known_china_cities() -> Vec<&'static str> {
    let mut out: Vec<&'static str> = BOSS_CITY_OPTIONS
        .iter()
        .map(|c| c.name)
        .filter(|n| *n != "全国")
        .collect();
    out.extend_from_slice(&[
        "芜湖", "泉州", "南宁", "昆明", "贵阳", "哈尔滨", "长春", "太原",
        "石家庄", "南昌", "温州", "常州", "南通", "嘉兴", "烟台", "海口",
    ]);
    out
}

pub fn find_boss_city_by_code(code: &str) -> Option<&'static CityOption> {
    let clean = code.trim();
    BOSS_CITY_OPTIONS.iter().find(|c| c.code == clean)
}

pub fn find_boss_city_by_name(name: &str) -> Option<&'static CityOption> {
    let clean = name.trim().trim_end_matches('市');
    if clean.is_empty() {
        return None;
    }
    BOSS_CITY_OPTIONS.iter().find(|c| c.name == clean)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapabilityItem {
    pub key: String,
    pub cluster: String,
    pub weight: f64,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SmartTag {
    pub id: String,
    pub label: String,
    pub keywords: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct JobProfilePreset {
    pub key: &'static str,
    pub label: &'static str,
    pub desc: &'static str,
    pub default_watchlist: Vec<&'static str>,
    pub title_positive_pattern: Option<&'static str>,
    pub off_domain_pattern: Option<&'static str>,
    pub taxonomy: Vec<CapabilityItem>,
    pub default_smart_tags: Vec<SmartTag>,
}

fn cap(key: &str, cluster: &str, weight: f64, aliases: &[&str]) -> CapabilityItem {
    CapabilityItem {
        key: key.to_string(),
        cluster: cluster.to_string(),
        weight,
        aliases: aliases.iter().map(|s| s.to_string()).collect(),
    }
}

pub fn qa_capability_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("功能测试", "core_qa", 1.4, &["功能测试", "黑盒测试", "系统测试", "冒烟测试", "业务测试"]),
        cap("测试用例", "core_qa", 1.3, &["测试用例", "测试计划", "测试方案", "测试报告", "需求评审"]),
        cap("缺陷管理", "core_qa", 1.1, &["缺陷管理", "bug定位", "缺陷跟踪", "复现", "质量保障", "全流程"]),
        cap("回归测试", "core_qa", 1.0, &["回归测试", "集成测试", "联调测试", "验收测试", "uat"]),
        cap("接口测试", "automation_api", 1.5, &["接口测试", "api测试", "接口自动化", "postman", "requests", "http接口", "restful"]),
        cap("Python自动化", "automation_api", 1.5, &["python", "pytest", "unittest", "自动化脚本", "自动化框架", "自动化测试"]),
        cap("UI自动化", "automation_api", 1.3, &["playwright", "selenium", "ui自动化", "web自动化", "app自动化", "appium"]),
        cap("CI/CD持续集成", "automation_api", 1.1, &["ci/cd", "cicd", "jenkins", "gitlab", "allure", "git"]),
        cap("性能测试", "perf_infra", 1.2, &["性能测试", "压测", "压力测试", "jmeter", "locust", "负载测试"]),
        cap("数据库/SQL", "perf_infra", 1.2, &["sql", "mysql", "数据库", "redis", "数据校验"]),
        cap("Linux/Docker", "perf_infra", 1.1, &["linux", "docker", "抓包", "charles", "fiddler", "日志定位"]),
        cap("多端/兼容性测试", "perf_infra", 1.1, &["兼容", "android", "ios", "小程序", "web后台", "客户端"]),
        cap("大模型/AI测试", "ai_eval", 1.6, &["大模型", "llm", "ai测试", "ai应用", "生成式ai", "aigc", "智能问答", "对话机器人"]),
        cap("模型效果评测", "ai_eval", 1.6, &["评测", "模型评估", "效果评估", "评测集", "benchmark", "幻觉", "badcase", "准确率", "召回率"]),
        cap("RAG/知识库", "ai_eval", 1.5, &["rag", "知识库", "向量库", "向量检索", "milvus", "chromadb", "embedding"]),
        cap("Prompt/提示词", "ai_eval", 1.5, &["prompt", "提示词", "prompt调优", "提示词工程", "上下文工程"]),
        cap("Agent/工作流", "ai_eval", 1.4, &["agent", "智能体", "dify", "langchain", "coze", "工作流"]),
        cap("语音/外呼/实时交互", "ai_eval", 1.7, &["外呼", "语音机器人", "语音交互", "智能音箱", "智能语音", "语音助手", "asr", "tts", "vad", "barge-in", "打断", "唤醒", "sip", "voip", "freeswitch", "webrtc", "全双工", "wer", "cer", "ttfa", "首响", "呼叫中心", "对话机器人", "智能客服", "声学"]),
        cap("AI训练/微调标注", "ai_eval", 1.3, &["ai训练", "语料", "标注", "sft", "rlhf", "微调", "数据集", "质检"]),
    ]
}

fn backend_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("Java/Spring", "backend_lang", 1.6, &["java", "spring", "spring boot", "spring cloud", "mybatis", "jvm"]),
        cap("Go/Golang", "backend_lang", 1.5, &["go", "golang", "gin", "grpc", "go-zero"]),
        cap("Python/Node后端", "backend_lang", 1.4, &["python", "fastapi", "django", "flask", "node.js", "nodejs", "nestjs", "express"]),
        cap("MySQL/PostgreSQL", "data_storage", 1.5, &["mysql", "postgresql", "postgres", "sql", "分库分表", "索引优化", "事务"]),
        cap("Redis/缓存", "data_storage", 1.4, &["redis", "缓存", "分布式锁", "memcached"]),
        cap("MQ/Kafka/RabbitMQ", "distributed", 1.4, &["kafka", "rabbitmq", "rocketmq", "消息队列", "mq"]),
        cap("微服务/RPC/API", "distributed", 1.5, &["微服务", "rpc", "grpc", "dubbo", "restful", "openapi", "高并发", "分布式"]),
        cap("Docker/K8s/Linux", "infra_ops", 1.3, &["docker", "kubernetes", "k8s", "linux", "ci/cd", "nginx", "云原生"]),
    ]
}

fn frontend_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("HTML/CSS/JS/TS", "fe_core", 1.6, &["typescript", "javascript", "es6", "html5", "css3", "tailwind", "less", "sass"]),
        cap("React/Next.js", "fe_framework", 1.6, &["react", "next.js", "nextjs", "hooks", "redux", "zustand"]),
        cap("Vue/Nuxt", "fe_framework", 1.6, &["vue", "vue3", "vue2", "nuxt", "pinia", "vuex", "element"]),
        cap("工程化/构建", "fe_eng", 1.4, &["vite", "webpack", "rollup", "monorepo", "pnpm", "eslint", "模块化"]),
        cap("跨端/小程序/App", "fe_cross", 1.3, &["小程序", "uniapp", "taro", "electron", "tauri", "react native", "flutter", "h5"]),
        cap("性能优化/可视化", "fe_perf", 1.3, &["性能优化", "首屏", "ssr", "echarts", "canvas", "webgl", "three.js", "浏览器原理"]),
    ]
}

fn ai_algo_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("LLM/大模型原理", "ai_core", 1.7, &["大模型", "llm", "transformer", "aigc", "多模态", "gpt", "qwen", "deepseek"]),
        cap("PyTorch/训练框架", "ai_framework", 1.5, &["pytorch", "tensorflow", "deepspeed", "megatron", "cuda", "python"]),
        cap("微调/对齐(SFT/RLHF)", "ai_train", 1.5, &["微调", "sft", "lora", "qlora", "rlhf", "dpo", "预训练", "蒸馏"]),
        cap("RAG/Agent/工作流", "ai_app", 1.5, &["rag", "agent", "智能体", "langchain", "llamaindex", "langgraph", "mcp", "function call", "向量检索"]),
        cap("推理加速/部署", "ai_infra", 1.4, &["vllm", "tensorrt", "sglang", "onnx", "量化", "推理加速", "ai infra", "triton"]),
        cap("NLP/CV/推荐/语音", "ai_domain", 1.3, &["nlp", "cv", "目标检测", "ocr", "推荐系统", "asr", "tts", "语音算法"]),
    ]
}

fn product_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("需求分析/PRD/原型", "pm_core", 1.6, &["prd", "需求分析", "需求调研", "原型", "axure", "figma", "墨刀", "产品规划"]),
        cap("B端/SaaS/中台", "pm_domain", 1.5, &["b端", "saas", "erp", "crm", "中台", "工作台", "权限体系", "流程引擎"]),
        cap("C端/用户增长", "pm_domain", 1.4, &["c端", "用户增长", "留存", "转化率", "漏斗", "a/b测试", "ab测试"]),
        cap("AI产品/Agent设计", "pm_ai", 1.5, &["ai产品", "大模型产品", "agent", "rag", "智能体", "prompt", "评测体系"]),
        cap("数据分析/SQL/商业化", "pm_data", 1.3, &["数据分析", "sql", "指标体系", "埋点", "商业化", "竞品分析", "跨部门沟通"]),
    ]
}

fn ops_mkt_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("用户/社群/私域运营", "ops_user", 1.5, &["用户运营", "私域", "社群", "留存", "促活", "生命周期", "sop"]),
        cap("内容/新媒体/短视频", "ops_content", 1.5, &["内容运营", "新媒体", "小红书", "抖音", "公众号", "短视频", "爆款", "文案"]),
        cap("活动策划/投放/增长", "ops_growth", 1.5, &["活动策划", "信息流", "千川", "投流", "roi", "裂变", "拉新", "获客"]),
        cap("电商/店铺/达人合作", "ops_ecom", 1.3, &["电商运营", "直播运营", "达人", "kol", "koc", "选品", "复购"]),
        cap("数据复盘/渠道推进", "ops_data", 1.3, &["数据复盘", "转化率", "excel", "sql", "渠道合作", "bd"]),
    ]
}

fn design_taxonomy() -> Vec<CapabilityItem> {
    vec![
        cap("UI/视觉/规范", "design_ui", 1.6, &["ui设计", "视觉设计", "design system", "设计规范", "组件库", "图标", "b端界面"]),
        cap("UX/交互/原型", "design_ux", 1.6, &["交互设计", "ux", "用户体验", "信息架构", "线框图", "流程图", "可用性测试"]),
        cap("设计工具(Figma/Sketch)", "design_tool", 1.5, &["figma", "sketch", "mastergo", "即时设计", "adobe", "photoshop", "illustrator"]),
        cap("动效/AIGC/3D", "design_plus", 1.3, &["after effects", "ae", "lottie", "c4d", "blender", "aigc", "midjourney", "comfyui"]),
    ]
}

fn general_taxonomy() -> Vec<CapabilityItem> {
    let mut out = Vec::new();
    out.extend(backend_taxonomy().into_iter().take(4));
    out.extend(frontend_taxonomy().into_iter().take(3));
    for c in qa_capability_taxonomy() {
        if matches!(
            c.key.as_str(),
            "功能测试" | "接口测试" | "Python自动化" | "大模型/AI测试" | "Agent/工作流" | "RAG/知识库"
        ) {
            out.push(c);
        }
    }
    out.extend(product_taxonomy().into_iter().take(3));
    out.extend(ops_mkt_taxonomy().into_iter().take(2));
    out.extend(design_taxonomy().into_iter().take(2));
    out
}

pub fn get_job_profile_preset(key: &str) -> JobProfilePreset {
    match key.trim().to_lowercase().as_str() {
        "qa_ai" => JobProfilePreset {
            key: "qa_ai",
            label: "软件测试 / AI 应用评测",
            desc: "聚焦功能/接口/自动化/性能/大模型与语音交互评测，自动拦截纯销售/开发/硬件路测杂岗。",
            default_watchlist: vec![
                "AI应用测试", "AI测试", "软件测试", "测试工程师", "AI评测",
                "大模型测试工程师", "模型评测工程师", "AI训练师", "提示词工程师",
            ],
            title_positive_pattern: Some(r"(?i)软件测试|测试工程师|测试开发|测开|AI测试|AI应用测试|大模型测试|模型评测|AI评测|^测试$|功能测试|自动化测试|接口测试|音频测试|语音测试|QA|Quality"),
            off_domain_pattern: None,
            taxonomy: qa_capability_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "voice_ai".to_string(),
                label: "🎙️ 语音/外呼".to_string(),
                keywords: vec![
                    "外呼", "语音机器人", "智能音箱", "语音助手", "语音交互", "智能语音", "对话机器人",
                    "全双工", "barge-in", "freeswitch", "sip", "voip", "asr", "tts", "vad", "wer", "cer", "音频测试", "声学",
                ].into_iter().map(String::from).collect(),
            }],
        },
        "backend" => JobProfilePreset {
            key: "backend",
            label: "后端开发 / 服务端",
            desc: "Java / Go / Python / Node.js 后端、微服务、数据库与高并发架构研发。",
            default_watchlist: vec!["Java开发", "Golang开发", "Python后端", "后端开发工程师", "服务端开发", "Node.js开发"],
            title_positive_pattern: Some(r"(?i)后端|服务端|Java|Golang|Go开发|Python开发|Node\.?js|C\+\+后端|PHP|架构师|中间件|Backend"),
            off_domain_pattern: Some(r"(?i)销售|商务|BD|客服|市场调研|猎头|人事|行政|前台|美工|视频剪辑|外卖|配送|保安"),
            taxonomy: backend_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "high_conc".to_string(),
                label: "⚡ 高并发/微服务".to_string(),
                keywords: ["高并发", "微服务", "分布式", "kafka", "redis", "k8s"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "frontend" => JobProfilePreset {
            key: "frontend",
            label: "前端 / 全栈 / 客户端",
            desc: "React / Vue / TypeScript / Next.js / 小程序 / Electron / 跨端研发。",
            default_watchlist: vec!["前端开发", "Web前端", "React开发", "Vue开发", "全栈工程师", "小程序开发"],
            title_positive_pattern: Some(r"(?i)前端|Web前端|React|Vue|TypeScript|H5|小程序|Electron|全栈|Frontend"),
            off_domain_pattern: Some(r"(?i)销售|商务|BD|客服|猎头|人事|行政|前台|美工|视频剪辑|自动驾驶路测|硬件测试"),
            taxonomy: frontend_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "ai_fe".to_string(),
                label: "✨ AI前端/可视化".to_string(),
                keywords: ["ai", "大模型", "streaming", "canvas", "webgl", "echarts"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "ai_algo" => JobProfilePreset {
            key: "ai_algo",
            label: "AI 大模型 / 算法 / Agent",
            desc: "大模型应用开发、Agent / RAG 工程、微调训练、NLP / CV 与推理优化。",
            default_watchlist: vec!["大模型应用开发", "AI工程师", "Agent开发", "算法工程师", "NLP工程师", "RAG工程师"],
            title_positive_pattern: Some(r"(?i)大模型|LLM|AI工程师|AI应用|Agent|智能体|算法|NLP|CV|深度学习|机器学习|AIGC|多模态|推理优化"),
            off_domain_pattern: Some(r"(?i)电销|地推|客服专员|行政|前台|物流配送"),
            taxonomy: ai_algo_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "agent_rag".to_string(),
                label: "🤖 Agent/RAG".to_string(),
                keywords: ["agent", "智能体", "rag", "mcp", "langchain", "langgraph"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "product" => JobProfilePreset {
            key: "product",
            label: "产品经理 / AI 产品",
            desc: "B端/SaaS、C端增长、AI应用产品规划、需求设计、数据驱动迭代。",
            default_watchlist: vec!["产品经理", "AI产品经理", "B端产品经理", "SaaS产品经理", "数据产品经理", "产品助理"],
            title_positive_pattern: Some(r"(?i)产品经理|产品专家|产品专员|产品策划|产品助理|Product\s*Manager|PM"),
            off_domain_pattern: Some(r"(?i)电话销售|保险代理|骑手|司机|工厂普工|家政"),
            taxonomy: product_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "ai_pm".to_string(),
                label: "🧠 AI产品".to_string(),
                keywords: ["ai", "大模型", "agent", "智能体", "llm", "aigc"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "ops_mkt" => JobProfilePreset {
            key: "ops_mkt",
            label: "运营 / 增长 / 市场营销",
            desc: "用户运营、新媒体内容、投放增长、私域 SOP、电商与商业化变现。",
            default_watchlist: vec!["用户运营", "内容运营", "新媒体运营", "增长运营", "活动运营", "电商运营"],
            title_positive_pattern: Some(r"(?i)运营|新媒体|内容|投放|增长|品牌|市场|媒介|电商|主播|文案"),
            off_domain_pattern: Some(r"(?i)Java开发|C\+\+开发|嵌入式|硬件工程师|司机|快递"),
            taxonomy: ops_mkt_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "growth_roi".to_string(),
                label: "📈 增长/投放".to_string(),
                keywords: ["增长", "投放", "千川", "roi", "裂变", "私域"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "design" => JobProfilePreset {
            key: "design",
            label: "UI / UX / 视觉设计",
            desc: "UI界面、UX交互、Design System 组件规范、Figma 与 AIGC 设计流。",
            default_watchlist: vec!["UI设计师", "UX设计师", "交互设计师", "视觉设计师", "产品设计师", "平面设计师"],
            title_positive_pattern: Some(r"(?i)UI|UX|UE|交互设计|视觉设计|平面设计|产品设计|体验设计|原画|动效"),
            off_domain_pattern: Some(r"(?i)Java开发|Python开发|测试工程师|销售|客服|人事"),
            taxonomy: design_taxonomy(),
            default_smart_tags: vec![SmartTag {
                id: "aigc_design".to_string(),
                label: "🎨 AIGC设计".to_string(),
                keywords: ["aigc", "midjourney", "comfyui", "stable diffusion", "ai辅助"].iter().map(|s| s.to_string()).collect(),
            }],
        },
        "custom" => JobProfilePreset {
            key: "custom",
            label: "自定义赛道（简历+关键词驱动）",
            desc: "完全依据你填的巡检词、简历技能以及自定义包含/排除词来评估匹配度。",
            default_watchlist: vec![],
            title_positive_pattern: None,
            off_domain_pattern: None,
            taxonomy: general_taxonomy(),
            default_smart_tags: vec![],
        },
        _ => JobProfilePreset {
            key: "general",
            label: "通用 / 不限赛道",
            desc: "不预设行业排斥规则，完全依据你的目标关键词与简历内容打分匹配。",
            default_watchlist: vec![],
            title_positive_pattern: None,
            off_domain_pattern: None,
            taxonomy: general_taxonomy(),
            default_smart_tags: vec![],
        },
    }
}

pub fn all_profile_preset_keys() -> &'static [&'static str] {
    &["general", "qa_ai", "backend", "frontend", "ai_algo", "product", "ops_mkt", "design", "custom"]
}

pub fn serialize_profile_presets() -> Vec<Value> {
    all_profile_preset_keys()
        .iter()
        .map(|k| {
            let p = get_job_profile_preset(k);
            json!({
                "key": p.key,
                "label": p.label,
                "desc": p.desc,
                "defaultWatchlist": p.default_watchlist,
                "defaultSmartTags": p.default_smart_tags,
            })
        })
        .collect()
}

pub fn company_risk_modes() -> Value {
    json!([
        {
            "key": "balanced",
            "label": "大众平衡模式（推荐）",
            "desc": "仅对驻场外包、培训贷/收费实训、参保异常、画饼/负面舆情提示风险；大厂、上市公司、国企与 HRBP 不扣风险分。"
        },
        {
            "key": "big_tech",
            "label": "大厂 / 稳健优先",
            "desc": "优先推荐已上市、中大规模或有规范融资的企业；对外包、极小微无融资公司及负面舆情加强提示。"
        },
        {
            "key": "strict_bgcheck",
            "label": "严背调避险模式",
            "desc": "重点识别第三方背调、查个税/流水、央国企/银行金融及驻场外包，对强背调企业标红预警。"
        }
    ])
}

pub fn experience_mode_options() -> Value {
    json!([
        { "key": "all", "label": "不限经验要求（全部保留）" },
        { "key": "fresh_0_1", "label": "应届 / 1年以内 / 不限" },
        { "key": "1_3_only", "label": "严格仅留 1-3年 / 不限" },
        { "key": "prefer_1_3_allow_3_5", "label": "优先 1-3年/不限，强相关可留 3-5年" },
        { "key": "prefer_3_5", "label": "3-5年及以上（保留 1-5年/不限）" },
        { "key": "prefer_5_plus", "label": "资深 / 5年以上（保留所有高年资岗）" }
    ])
}

pub fn llm_provider_presets() -> Value {
    json!([
        { "key": "deepseek", "label": "DeepSeek 官方 (deepseek-chat)", "base_url": "https://api.deepseek.com/v1", "model": "deepseek-chat" },
        { "key": "siliconflow", "label": "硅基流动 SiliconFlow (DeepSeek-V3)", "base_url": "https://api.siliconflow.cn/v1", "model": "deepseek-ai/DeepSeek-V3" },
        { "key": "zhipu", "label": "智谱清言 BigModel (glm-4-flash)", "base_url": "https://open.bigmodel.cn/api/paas/v4", "model": "glm-4-flash" },
        { "key": "qwen", "label": "阿里云百炼 DashScope (qwen-plus)", "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "model": "qwen-plus" },
        { "key": "moonshot", "label": "Moonshot Kimi (moonshot-v1-8k)", "base_url": "https://api.moonshot.cn/v1", "model": "moonshot-v1-8k" },
        { "key": "openai", "label": "OpenAI (gpt-4o-mini)", "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini" },
        { "key": "ollama", "label": "Ollama 本地模型 (qwen2.5:7b)", "base_url": "http://127.0.0.1:11434/v1", "model": "qwen2.5:7b" },
        { "key": "commandcode", "label": "Command Code GOAT", "base_url": "https://api.commandcode.ai/provider/v1", "model": "deepseek/deepseek-v4.1-flash-fast" },
        { "key": "custom", "label": "自定义 OpenAI-Compatible 接口", "base_url": "", "model": "" }
    ])
}

pub fn parse_keyword_list(raw: &str) -> Vec<String> {
    let text = raw.trim();
    if text.is_empty() {
        return Vec::new();
    }
    if text.starts_with('[') {
        if let Ok(arr) = serde_json::from_str::<Vec<Value>>(text) {
            return dedup_strings(
                arr.into_iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty()),
            );
        }
    }
    dedup_strings(
        text.split(|c: char| matches!(c, '\r' | '\n' | ',' | '，' | '、' | ';' | '；'))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
    )
}

pub fn dedup_strings<I: IntoIterator<Item = String>>(items: I) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

pub fn parse_smart_tags(raw: &str) -> Vec<SmartTag> {
    let text = raw.trim();
    if text.is_empty() {
        return Vec::new();
    }
    if text.starts_with('[') {
        if let Ok(arr) = serde_json::from_str::<Vec<Value>>(text) {
            let mut out = Vec::new();
            for (idx, item) in arr.into_iter().enumerate() {
                let label = item
                    .get("label")
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let kws: Vec<String> = item
                    .get("keywords")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                if !label.is_empty() && !kws.is_empty() {
                    let raw_id = item
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("tag_{}", idx + 1));
                    let clean_id: String = raw_id
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
                        .collect();
                    out.push(SmartTag {
                        id: clean_id,
                        label,
                        keywords: kws,
                    });
                }
            }
            return out;
        }
    }

    let mut out = Vec::new();
    for (idx, line) in text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).enumerate() {
        let pos = line.find(':').or_else(|| line.find('：'));
        if let Some(p) = pos {
            if p > 0 {
                let label = line[..p].trim().to_string();
                let sep_len = if line[p..].starts_with('：') { '：'.len_utf8() } else { 1 };
                let kws = parse_keyword_list(&line[p + sep_len..]);
                if !label.is_empty() && !kws.is_empty() {
                    out.push(SmartTag {
                        id: format!("tag_{}", idx + 1),
                        label,
                        keywords: kws,
                    });
                }
            }
        }
    }
    out
}

pub fn is_ascii_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/' | b'+' | b'-'))
}

pub fn contains_ascii_token_boundary(hay_lower: &str, token_lower: &str) -> bool {
    if token_lower.is_empty() {
        return false;
    }
    let hb = hay_lower.as_bytes();
    let mut start = 0;
    while let Some(rel) = hay_lower[start..].find(token_lower) {
        let idx = start + rel;
        let end = idx + token_lower.len();
        let left_ok = idx == 0 || !hb[idx - 1].is_ascii_alphanumeric();
        let right_ok = end >= hb.len() || !hb[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
        while start < hb.len() && !hay_lower.is_char_boundary(start) {
            start += 1;
        }
    }
    false
}

pub fn matches_alias_lower(hay_lower: &str, alias_lower: &str) -> bool {
    let clean = alias_lower.trim();
    if clean.is_empty() {
        return false;
    }
    if is_ascii_token(clean) {
        contains_ascii_token_boundary(hay_lower, clean)
    } else {
        hay_lower.contains(clean)
    }
}

pub fn matches_smart_tag(title: &str, jd: &str, matched_query: &str, tag: &SmartTag) -> bool {
    let hay = format!("{title}\n{jd}\n{matched_query}").to_lowercase();
    tag.keywords
        .iter()
        .any(|kw| matches_alias_lower(&hay, &kw.to_lowercase()))
}

pub fn extract_dynamic_resume_capabilities(
    skills: &[String],
    custom_include_raw: &str,
    existing_taxonomy: &[CapabilityItem],
) -> Vec<CapabilityItem> {
    let mut existing_aliases = HashSet::new();
    for cap in existing_taxonomy {
        existing_aliases.insert(cap.key.to_lowercase());
        for a in &cap.aliases {
            existing_aliases.insert(a.to_lowercase());
        }
    }

    let mut candidates: Vec<(String, f64)> = Vec::new();
    for s in skills {
        let t = s.trim();
        let len = t.chars().count();
        if (2..=28).contains(&len) {
            candidates.push((t.to_string(), 1.4));
        }
    }
    for kw in parse_keyword_list(custom_include_raw) {
        let len = kw.chars().count();
        if (2..=28).contains(&len) {
            candidates.push((kw, 1.5));
        }
    }

    let mut extra = Vec::new();
    let mut seen = HashSet::new();
    for (key, weight) in candidates {
        let low = key.to_lowercase();
        if seen.contains(&low) || existing_aliases.contains(&low) {
            continue;
        }
        seen.insert(low.clone());
        extra.push(CapabilityItem {
            key,
            cluster: "custom_resume".to_string(),
            weight,
            aliases: vec![low],
        });
    }
    extra
}
