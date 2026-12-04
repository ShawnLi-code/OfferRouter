export const BOSS_CITY_OPTIONS = [
  { code: "100010000", name: "全国" },
  { code: "101010100", name: "北京" },
  { code: "101020100", name: "上海" },
  { code: "101280100", name: "广州" },
  { code: "101280600", name: "深圳" },
  { code: "101210100", name: "杭州" },
  { code: "101270100", name: "成都" },
  { code: "101190100", name: "南京" },
  { code: "101200100", name: "武汉" },
  { code: "101190400", name: "苏州" },
  { code: "101110100", name: "西安" },
  { code: "101040100", name: "重庆" },
  { code: "101250100", name: "长沙" },
  { code: "101030100", name: "天津" },
  { code: "101230200", name: "厦门" },
  { code: "101120200", name: "青岛" },
  { code: "101220100", name: "合肥" },
  { code: "101180100", name: "郑州" },
  { code: "101280700", name: "珠海" },
  { code: "101280800", name: "佛山" },
  { code: "101281600", name: "东莞" },
  { code: "101190200", name: "无锡" },
  { code: "101210400", name: "宁波" },
  { code: "101230100", name: "福州" },
  { code: "101120100", name: "济南" },
  { code: "101070200", name: "大连" },
  { code: "101070100", name: "沈阳" },
];

export const KNOWN_CHINA_CITIES = BOSS_CITY_OPTIONS
  .map((c) => c.name)
  .filter((n) => n && n !== "全国")
  .concat(["芜湖", "泉州", "南宁", "昆明", "贵阳", "哈尔滨", "长春", "太原", "石家庄", "南昌", "温州", "常州", "南通", "嘉兴", "烟台", "海口"]);

export function findBossCityByCode(code = "") {
  const clean = String(code || "").trim();
  return BOSS_CITY_OPTIONS.find((c) => c.code === clean) || null;
}

export function findBossCityByName(name = "") {
  const clean = String(name || "").replace(/市$/, "").trim();
  if (!clean) return null;
  return BOSS_CITY_OPTIONS.find((c) => c.name === clean) || null;
}

export const QA_CAPABILITY_TAXONOMY = [
  { key: "功能测试", cluster: "core_qa", weight: 1.4, aliases: ["功能测试", "黑盒测试", "系统测试", "冒烟测试", "业务测试"] },
  { key: "测试用例", cluster: "core_qa", weight: 1.3, aliases: ["测试用例", "测试计划", "测试方案", "测试报告", "需求评审"] },
  { key: "缺陷管理", cluster: "core_qa", weight: 1.1, aliases: ["缺陷管理", "bug定位", "缺陷跟踪", "复现", "质量保障", "全流程"] },
  { key: "回归测试", cluster: "core_qa", weight: 1.0, aliases: ["回归测试", "集成测试", "联调测试", "验收测试", "uat"] },
  { key: "接口测试", cluster: "automation_api", weight: 1.5, aliases: ["接口测试", "api测试", "接口自动化", "postman", "requests", "http接口", "restful"] },
  { key: "Python自动化", cluster: "automation_api", weight: 1.5, aliases: ["python", "pytest", "unittest", "自动化脚本", "自动化框架", "自动化测试"] },
  { key: "UI自动化", cluster: "automation_api", weight: 1.3, aliases: ["playwright", "selenium", "ui自动化", "web自动化", "app自动化", "appium"] },
  { key: "CI/CD持续集成", cluster: "automation_api", weight: 1.1, aliases: ["ci/cd", "cicd", "jenkins", "gitlab", "allure", "git"] },
  { key: "性能测试", cluster: "perf_infra", weight: 1.2, aliases: ["性能测试", "压测", "压力测试", "jmeter", "locust", "负载测试"] },
  { key: "数据库/SQL", cluster: "perf_infra", weight: 1.2, aliases: ["sql", "mysql", "数据库", "redis", "数据校验"] },
  { key: "Linux/Docker", cluster: "perf_infra", weight: 1.1, aliases: ["linux", "docker", "抓包", "charles", "fiddler", "日志定位"] },
  { key: "多端/兼容性测试", cluster: "perf_infra", weight: 1.1, aliases: ["兼容", "android", "ios", "小程序", "web后台", "客户端"] },
  { key: "大模型/AI测试", cluster: "ai_eval", weight: 1.6, aliases: ["大模型", "llm", "ai测试", "ai应用", "生成式ai", "aigc", "智能问答", "对话机器人"] },
  { key: "模型效果评测", cluster: "ai_eval", weight: 1.6, aliases: ["评测", "模型评估", "效果评估", "评测集", "benchmark", "幻觉", "badcase", "准确率", "召回率"] },
  { key: "RAG/知识库", cluster: "ai_eval", weight: 1.5, aliases: ["rag", "知识库", "向量库", "向量检索", "milvus", "chromadb", "embedding"] },
  { key: "Prompt/提示词", cluster: "ai_eval", weight: 1.5, aliases: ["prompt", "提示词", "prompt调优", "提示词工程", "上下文工程"] },
  { key: "Agent/工作流", cluster: "ai_eval", weight: 1.4, aliases: ["agent", "智能体", "dify", "langchain", "coze", "工作流"] },
  { key: "语音/外呼/实时交互", cluster: "ai_eval", weight: 1.7, aliases: ["外呼", "语音机器人", "语音交互", "智能音箱", "智能语音", "语音助手", "asr", "tts", "vad", "barge-in", "打断", "唤醒", "sip", "voip", "freeswitch", "webrtc", "全双工", "wer", "cer", "ttfa", "首响", "呼叫中心", "对话机器人", "智能客服", "声学"] },
  { key: "AI训练/微调标注", cluster: "ai_eval", weight: 1.3, aliases: ["ai训练", "语料", "标注", "sft", "rlhf", "微调", "数据集", "质检"] },
];

const BACKEND_TAXONOMY = [
  { key: "Java/Spring", cluster: "backend_lang", weight: 1.6, aliases: ["java", "spring", "spring boot", "spring cloud", "mybatis", "jvm"] },
  { key: "Go/Golang", cluster: "backend_lang", weight: 1.5, aliases: ["go", "golang", "gin", "grpc", "go-zero"] },
  { key: "Python/Node后端", cluster: "backend_lang", weight: 1.4, aliases: ["python", "fastapi", "django", "flask", "node.js", "nodejs", "nestjs", "express"] },
  { key: "MySQL/PostgreSQL", cluster: "data_storage", weight: 1.5, aliases: ["mysql", "postgresql", "postgres", "sql", "分库分表", "索引优化", "事务"] },
  { key: "Redis/缓存", cluster: "data_storage", weight: 1.4, aliases: ["redis", "缓存", "分布式锁", "memcached"] },
  { key: "MQ/Kafka/RabbitMQ", cluster: "distributed", weight: 1.4, aliases: ["kafka", "rabbitmq", "rocketmq", "消息队列", "mq"] },
  { key: "微服务/RPC/API", cluster: "distributed", weight: 1.5, aliases: ["微服务", "rpc", "grpc", "dubbo", "restful", "openapi", "高并发", "分布式"] },
  { key: "Docker/K8s/Linux", cluster: "infra_ops", weight: 1.3, aliases: ["docker", "kubernetes", "k8s", "linux", "ci/cd", "nginx", "云原生"] },
];

const FRONTEND_TAXONOMY = [
  { key: "HTML/CSS/JS/TS", cluster: "fe_core", weight: 1.6, aliases: ["typescript", "javascript", "es6", "html5", "css3", "tailwind", "less", "sass"] },
  { key: "React/Next.js", cluster: "fe_framework", weight: 1.6, aliases: ["react", "next.js", "nextjs", "hooks", "redux", "zustand"] },
  { key: "Vue/Nuxt", cluster: "fe_framework", weight: 1.6, aliases: ["vue", "vue3", "vue2", "nuxt", "pinia", "vuex", "element"] },
  { key: "工程化/构建", cluster: "fe_eng", weight: 1.4, aliases: ["vite", "webpack", "rollup", "monorepo", "pnpm", "eslint", "模块化"] },
  { key: "跨端/小程序/App", cluster: "fe_cross", weight: 1.3, aliases: ["小程序", "uniapp", "taro", "electron", "tauri", "react native", "flutter", "h5"] },
  { key: "性能优化/可视化", cluster: "fe_perf", weight: 1.3, aliases: ["性能优化", "首屏", "ssr", "echarts", "canvas", "webgl", "three.js", "浏览器原理"] },
];

const AI_ALGO_TAXONOMY = [
  { key: "LLM/大模型原理", cluster: "ai_core", weight: 1.7, aliases: ["大模型", "llm", "transformer", "aigc", "多模态", "gpt", "qwen", "deepseek"] },
  { key: "PyTorch/训练框架", cluster: "ai_framework", weight: 1.5, aliases: ["pytorch", "tensorflow", "deepspeed", "megatron", "cuda", "python"] },
  { key: "微调/对齐(SFT/RLHF)", cluster: "ai_train", weight: 1.5, aliases: ["微调", "sft", "lora", "qlora", "rlhf", "dpo", "预训练", "蒸馏"] },
  { key: "RAG/Agent/工作流", cluster: "ai_app", weight: 1.5, aliases: ["rag", "agent", "智能体", "langchain", "llamaindex", "langgraph", "mcp", "function call", "向量检索"] },
  { key: "推理加速/部署", cluster: "ai_infra", weight: 1.4, aliases: ["vllm", "tensorrt", "sglang", "onnx", "量化", "推理加速", "ai infra", "triton"] },
  { key: "NLP/CV/推荐/语音", cluster: "ai_domain", weight: 1.3, aliases: ["nlp", "cv", "目标检测", "ocr", "推荐系统", "asr", "tts", "语音算法"] },
];

const PRODUCT_TAXONOMY = [
  { key: "需求分析/PRD/原型", cluster: "pm_core", weight: 1.6, aliases: ["prd", "需求分析", "需求调研", "原型", "axure", "figma", "墨刀", "产品规划"] },
  { key: "B端/SaaS/中台", cluster: "pm_domain", weight: 1.5, aliases: ["b端", "saas", "erp", "crm", "中台", "工作台", "权限体系", "流程引擎"] },
  { key: "C端/用户增长", cluster: "pm_domain", weight: 1.4, aliases: ["c端", "用户增长", "留存", "转化率", "漏斗", "a/b测试", "ab测试"] },
  { key: "AI产品/Agent设计", cluster: "pm_ai", weight: 1.5, aliases: ["ai产品", "大模型产品", "agent", "rag", "智能体", "prompt", "评测体系"] },
  { key: "数据分析/SQL/商业化", cluster: "pm_data", weight: 1.3, aliases: ["数据分析", "sql", "指标体系", "埋点", "商业化", "竞品分析", "跨部门沟通"] },
];

const OPS_MKT_TAXONOMY = [
  { key: "用户/社群/私域运营", cluster: "ops_user", weight: 1.5, aliases: ["用户运营", "私域", "社群", "留存", "促活", "生命周期", "sop"] },
  { key: "内容/新媒体/短视频", cluster: "ops_content", weight: 1.5, aliases: ["内容运营", "新媒体", "小红书", "抖音", "公众号", "短视频", "爆款", "文案"] },
  { key: "活动策划/投放/增长", cluster: "ops_growth", weight: 1.5, aliases: ["活动策划", "信息流", "千川", "投流", "roi", "裂变", "拉新", "获客"] },
  { key: "电商/店铺/达人合作", cluster: "ops_ecom", weight: 1.3, aliases: ["电商运营", "直播运营", "达人", "kol", "koc", "选品", "复购"] },
  { key: "数据复盘/渠道推进", cluster: "ops_data", weight: 1.3, aliases: ["数据复盘", "转化率", "excel", "sql", "渠道合作", "bd"] },
];

const DESIGN_TAXONOMY = [
  { key: "UI/视觉/规范", cluster: "design_ui", weight: 1.6, aliases: ["ui设计", "视觉设计", "design system", "设计规范", "组件库", "图标", "b端界面"] },
  { key: "UX/交互/原型", cluster: "design_ux", weight: 1.6, aliases: ["交互设计", "ux", "用户体验", "信息架构", "线框图", "流程图", "可用性测试"] },
  { key: "设计工具(Figma/Sketch)", cluster: "design_tool", weight: 1.5, aliases: ["figma", "sketch", "mastergo", "即时设计", "adobe", "photoshop", "illustrator"] },
  { key: "动效/AIGC/3D", cluster: "design_plus", weight: 1.3, aliases: ["after effects", "ae", "lottie", "c4d", "blender", "aigc", "midjourney", "comfyui"] },
];

const GENERAL_TAXONOMY = [
  ...BACKEND_TAXONOMY.slice(0, 4),
  ...FRONTEND_TAXONOMY.slice(0, 3),
  ...QA_CAPABILITY_TAXONOMY.filter((c) => ["功能测试", "接口测试", "Python自动化", "大模型/AI测试", "Agent/工作流", "RAG/知识库"].includes(c.key)),
  ...PRODUCT_TAXONOMY.slice(0, 3),
  ...OPS_MKT_TAXONOMY.slice(0, 2),
  ...DESIGN_TAXONOMY.slice(0, 2),
];

export const JOB_PROFILE_PRESETS = {
  general: {
    key: "general",
    label: "通用 / 不限赛道",
    desc: "不预设行业排斥规则，完全依据你的目标关键词与简历内容打分匹配。",
    defaultWatchlist: [],
    titlePositiveRegex: null,
    offDomainRegex: null,
    taxonomy: GENERAL_TAXONOMY,
    defaultSmartTags: [],
  },
  qa_ai: {
    key: "qa_ai",
    label: "软件测试 / AI 应用评测",
    desc: "聚焦功能/接口/自动化/性能/大模型与语音交互评测，自动拦截纯销售/开发/硬件路测杂岗。",
    defaultWatchlist: [
      "AI应用测试",
      "AI测试",
      "软件测试",
      "测试工程师",
      "AI评测",
      "大模型测试工程师",
      "模型评测工程师",
      "AI训练师",
      "提示词工程师",
    ],
    titlePositiveRegex: /软件测试|测试工程师|测试开发|测开|AI测试|AI应用测试|大模型测试|模型评测|AI评测|^测试$|功能测试|自动化测试|接口测试|音频测试|语音测试|QA|Quality/i,
    offDomainRegex: null, // qa_ai uses legacy deep QA funnel rules
    taxonomy: QA_CAPABILITY_TAXONOMY,
    defaultSmartTags: [
      {
        id: "voice_ai",
        label: "🎙️ 语音/外呼",
        keywords: ["外呼", "语音机器人", "智能音箱", "语音助手", "语音交互", "智能语音", "对话机器人", "全双工", "barge-in", "freeswitch", "sip", "voip", "asr", "tts", "vad", "wer", "cer", "音频测试", "声学"],
      },
    ],
  },
  backend: {
    key: "backend",
    label: "后端开发 / 服务端",
    desc: "Java / Go / Python / Node.js 后端、微服务、数据库与高并发架构研发。",
    defaultWatchlist: ["Java开发", "Golang开发", "Python后端", "后端开发工程师", "服务端开发", "Node.js开发"],
    titlePositiveRegex: /后端|服务端|Java|Golang|Go开发|Python开发|Node\.?js|C\+\+后端|PHP|架构师|中间件|Backend/i,
    offDomainRegex: /销售|商务|BD|客服|市场调研|猎头|人事|行政|前台|美工|视频剪辑|外卖|配送|保安/i,
    taxonomy: BACKEND_TAXONOMY,
    defaultSmartTags: [
      { id: "high_conc", label: "⚡ 高并发/微服务", keywords: ["高并发", "微服务", "分布式", "kafka", "redis", "k8s"] },
    ],
  },
  frontend: {
    key: "frontend",
    label: "前端 / 全栈 / 客户端",
    desc: "React / Vue / TypeScript / Next.js / 小程序 / Electron / 跨端研发。",
    defaultWatchlist: ["前端开发", "Web前端", "React开发", "Vue开发", "全栈工程师", "小程序开发"],
    titlePositiveRegex: /前端|Web前端|React|Vue|TypeScript|H5|小程序|Electron|全栈|Frontend/i,
    offDomainRegex: /销售|商务|BD|客服|猎头|人事|行政|前台|美工|视频剪辑|自动驾驶路测|硬件测试/i,
    taxonomy: FRONTEND_TAXONOMY,
    defaultSmartTags: [
      { id: "ai_fe", label: "✨ AI前端/可视化", keywords: ["ai", "大模型", "streaming", "canvas", "webgl", "echarts"] },
    ],
  },
  ai_algo: {
    key: "ai_algo",
    label: "AI 大模型 / 算法 / Agent",
    desc: "大模型应用开发、Agent / RAG 工程、微调训练、NLP / CV 与推理优化。",
    defaultWatchlist: ["大模型应用开发", "AI工程师", "Agent开发", "算法工程师", "NLP工程师", "RAG工程师"],
    titlePositiveRegex: /大模型|LLM|AI工程师|AI应用|Agent|智能体|算法|NLP|CV|深度学习|机器学习|AIGC|多模态|推理优化/i,
    offDomainRegex: /电销|地推|客服专员|行政|前台|物流配送/i,
    taxonomy: AI_ALGO_TAXONOMY,
    defaultSmartTags: [
      { id: "agent_rag", label: "🤖 Agent/RAG", keywords: ["agent", "智能体", "rag", "mcp", "langchain", "langgraph"] },
    ],
  },
  product: {
    key: "product",
    label: "产品经理 / AI 产品",
    desc: "B端/SaaS、C端增长、AI应用产品规划、需求设计、数据驱动迭代。",
    defaultWatchlist: ["产品经理", "AI产品经理", "B端产品经理", "SaaS产品经理", "数据产品经理", "产品助理"],
    titlePositiveRegex: /产品经理|产品专家|产品专员|产品策划|产品助理|Product\s*Manager|PM/i,
    offDomainRegex: /电话销售|保险代理|骑手|司机|工厂普工|家政/i,
    taxonomy: PRODUCT_TAXONOMY,
    defaultSmartTags: [
      { id: "ai_pm", label: "🧠 AI产品", keywords: ["ai", "大模型", "agent", "智能体", "llm", "aigc"] },
    ],
  },
  ops_mkt: {
    key: "ops_mkt",
    label: "运营 / 增长 / 市场营销",
    desc: "用户运营、新媒体内容、投放增长、私域 SOP、电商与商业化变现。",
    defaultWatchlist: ["用户运营", "内容运营", "新媒体运营", "增长运营", "活动运营", "电商运营"],
    titlePositiveRegex: /运营|新媒体|内容|投放|增长|品牌|市场|媒介|电商|主播|文案/i,
    offDomainRegex: /Java开发|C\+\+开发|嵌入式|硬件工程师|司机|快递/i,
    taxonomy: OPS_MKT_TAXONOMY,
    defaultSmartTags: [
      { id: "growth_roi", label: "📈 增长/投放", keywords: ["增长", "投放", "千川", "roi", "裂变", "私域"] },
    ],
  },
  design: {
    key: "design",
    label: "UI / UX / 视觉设计",
    desc: "UI界面、UX交互、Design System 组件规范、Figma 与 AIGC 设计流。",
    defaultWatchlist: ["UI设计师", "UX设计师", "交互设计师", "视觉设计师", "产品设计师", "平面设计师"],
    titlePositiveRegex: /UI|UX|UE|交互设计|视觉设计|平面设计|产品设计|体验设计|原画|动效/i,
    offDomainRegex: /Java开发|Python开发|测试工程师|销售|客服|人事/i,
    taxonomy: DESIGN_TAXONOMY,
    defaultSmartTags: [
      { id: "aigc_design", label: "🎨 AIGC设计", keywords: ["aigc", "midjourney", "comfyui", "stable diffusion", "ai辅助"] },
    ],
  },
  custom: {
    key: "custom",
    label: "自定义赛道（简历+关键词驱动）",
    desc: "完全依据你填的巡检词、简历技能以及自定义包含/排除词来评估匹配度。",
    defaultWatchlist: [],
    titlePositiveRegex: null,
    offDomainRegex: null,
    taxonomy: GENERAL_TAXONOMY,
    defaultSmartTags: [],
  },
};

export const COMPANY_RISK_MODES = [
  {
    key: "balanced",
    label: "大众平衡模式（推荐）",
    desc: "仅对驻场外包、培训贷/收费实训、参保异常、画饼/负面舆情提示风险；大厂、上市公司、国企与 HRBP 不扣风险分。",
  },
  {
    key: "big_tech",
    label: "大厂 / 稳健优先",
    desc: "优先推荐已上市、中大规模或有规范融资的企业；对外包、极小微无融资公司及负面舆情加强提示。",
  },
  {
    key: "strict_bgcheck",
    label: "严背调避险模式",
    desc: "重点识别第三方背调、查个税/流水、央国企/银行金融及驻场外包，对强背调企业标红预警。",
  },
];

export const EXPERIENCE_MODE_OPTIONS = [
  { key: "all", label: "不限经验要求（全部保留）" },
  { key: "fresh_0_1", label: "应届 / 1年以内 / 不限" },
  { key: "1_3_only", label: "严格仅留 1-3年 / 不限" },
  { key: "prefer_1_3_allow_3_5", label: "优先 1-3年/不限，强相关可留 3-5年" },
  { key: "prefer_3_5", label: "3-5年及以上（保留 1-5年/不限）" },
  { key: "prefer_5_plus", label: "资深 / 5年以上（保留所有高年资岗）" },
];

export const LLM_PROVIDER_PRESETS = [
  {
    key: "deepseek",
    label: "DeepSeek 官方 (deepseek-chat)",
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    key: "siliconflow",
    label: "硅基流动 SiliconFlow (DeepSeek-V3)",
    base_url: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
  },
  {
    key: "zhipu",
    label: "智谱清言 BigModel (glm-4-flash)",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
  },
  {
    key: "qwen",
    label: "阿里云百炼 DashScope (qwen-plus)",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  {
    key: "moonshot",
    label: "Moonshot Kimi (moonshot-v1-8k)",
    base_url: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  {
    key: "openai",
    label: "OpenAI (gpt-4o-mini)",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    key: "ollama",
    label: "Ollama 本地模型 (qwen2.5:7b)",
    base_url: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
  },
  {
    key: "commandcode",
    label: "Command Code GOAT",
    base_url: "https://api.commandcode.ai/provider/v1",
    model: "deepseek/deepseek-v4.1-flash-fast",
  },
  {
    key: "custom",
    label: "自定义 OpenAI-Compatible 接口",
    base_url: "",
    model: "",
  },
];

export function getJobProfilePreset(key = "general") {
  const k = String(key || "general").trim().toLowerCase();
  return JOB_PROFILE_PRESETS[k] || JOB_PROFILE_PRESETS.general;
}

export function serializeProfilePresets() {
  return Object.values(JOB_PROFILE_PRESETS).map((p) => ({
    key: p.key,
    label: p.label,
    desc: p.desc,
    defaultWatchlist: p.defaultWatchlist,
    defaultSmartTags: p.defaultSmartTags,
  }));
}

export function parseKeywordList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || "").trim()).filter(Boolean))];
  }
  const str = String(raw || "").trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.map((s) => String(s || "").trim()).filter(Boolean))];
      }
    } catch {}
  }
  return [...new Set(str.split(/[\r\n,，、;；]+/).map((s) => s.trim()).filter(Boolean))];
}

/**
 * 解析自定义专题标签：支持 JSON 数组或文本格式（每行 `标签名: 关键词1, 关键词2`）
 */
export function parseSmartTags(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((t) => t && (t.label || t.name) && Array.isArray(t.keywords) && t.keywords.length > 0)
      .map((t, idx) => ({
        id: String(t.id || `tag_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_"),
        label: String(t.label || t.name).trim(),
        keywords: t.keywords.map((k) => String(k || "").trim()).filter(Boolean),
      }));
  }
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parseSmartTags(parsed);
    } catch {}
  }
  const out = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i].search(/[:：]/);
    if (idx <= 0) continue;
    const label = lines[i].slice(0, idx).trim();
    const kws = parseKeywordList(lines[i].slice(idx + 1));
    if (label && kws.length > 0) {
      out.push({ id: `tag_${i + 1}`, label, keywords: kws });
    }
  }
  return out;
}

export function matchesSmartTag(job = {}, tag = null) {
  if (!tag || !Array.isArray(tag.keywords) || tag.keywords.length === 0) return false;
  const hay = `${job.job_title || ""}\n${job.jd_text || job.jd_snippet || ""}\n${job.matched_query || ""}`.toLowerCase();
  return tag.keywords.some((kw) => {
    const clean = String(kw || "").trim().toLowerCase();
    if (!clean) return false;
    if (/^[a-z0-9./+-]+$/i.test(clean)) {
      const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i").test(hay);
    }
    return hay.includes(clean);
  });
}

/**
 * 从用户简历技能 + 自定义目标词中动态提炼能力词条，补全预设词典未能覆盖的专业术语
 */
export function extractDynamicResumeCapabilities(resume = {}, settings = {}, existingTaxonomy = []) {
  const existingAliases = new Set();
  for (const cap of existingTaxonomy) {
    existingAliases.add(String(cap.key || "").toLowerCase());
    for (const a of cap.aliases || []) existingAliases.add(String(a || "").toLowerCase());
  }

  const candidates = [];
  for (const s of resume?.skills || []) {
    const t = String(s || "").trim();
    if (t.length >= 2 && t.length <= 28) candidates.push({ key: t, weight: 1.4 });
  }
  for (const kw of parseKeywordList(settings?.custom_include_keywords)) {
    if (kw.length >= 2 && kw.length <= 28) candidates.push({ key: kw, weight: 1.5 });
  }

  const extra = [];
  const seen = new Set();
  for (const c of candidates) {
    const low = c.key.toLowerCase();
    if (seen.has(low) || existingAliases.has(low)) continue;
    seen.add(low);
    extra.push({
      key: c.key,
      cluster: "custom_resume",
      weight: c.weight,
      aliases: [low],
    });
  }
  return extra;
}
