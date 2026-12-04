/**
 * OfferRouter Standalone Website Interactivity
 * - Zero backend / zero external JS dependencies
 * - OS-aware download CTA & GitHub Releases live hydration (graceful fallback)
 * - Modern dark-mode-toggle state management (<meta name="color-scheme"> + storage sync)
 * - Live Risk & Match Router Simulator (3 tracks x 3 company risk modes)
 * - Accessible FAQ expand/collapse all & one-click command copy
 */

const REPO = "ShawnLi-code/OfferRouter";
const RELEASES_FALLBACK = `https://github.com/${REPO}/releases/latest`;

/* --------------------------------------------------------------------------
   1. Color Scheme Toggle (obeys modern-web-guidance: dark-mode-toggle)
   -------------------------------------------------------------------------- */
function initThemeToggle() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const btn = document.getElementById("theme-toggle");
  if (!meta || !btn) return;

  const getSystemScheme = () =>
    window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

  const getStoredScheme = () => {
    try {
      const val = localStorage.getItem("color-scheme");
      return val === "light" || val === "dark" ? val : null;
    } catch {
      return null;
    }
  };

  const applyScheme = (stored) => {
    meta.content = stored ?? "light dark";
  };

  btn.addEventListener("click", () => {
    const system = getSystemScheme();
    const currentRendered = getStoredScheme() ?? system;
    const target = currentRendered === "dark" ? "light" : "dark";

    let nextStored = null;
    if (target !== system) {
      nextStored = target;
      try {
        localStorage.setItem("color-scheme", target);
      } catch {}
    } else {
      try {
        localStorage.removeItem("color-scheme");
      } catch {}
    }
    applyScheme(nextStored);

    // Sync hero stage preview unless visitor explicitly locked a screenshot theme
    const stageMedia = document.getElementById("hero-stage-media");
    if (stageMedia && stageMedia.dataset.userPicked !== "true") {
      setStageShot(target, false);
    }
  });

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") {
      applyScheme(getStoredScheme());
    }
  });
}

/* --------------------------------------------------------------------------
   2. Hero Stage Light / Dark Screenshot Switcher
   -------------------------------------------------------------------------- */
function setStageShot(shot, userPicked = true) {
  const stageMedia = document.getElementById("hero-stage-media");
  if (!stageMedia) return;
  stageMedia.dataset.activeShot = shot;
  if (userPicked) stageMedia.dataset.userPicked = "true";
  document.querySelectorAll("[data-stage-shot]").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.stageShot === shot);
  });
}

function initHeroStageSwitcher() {
  document.querySelectorAll("[data-stage-shot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setStageShot(btn.dataset.stageShot, true);
    });
  });
}

/* --------------------------------------------------------------------------
   3. OS Detection + Live GitHub Releases / Stars Hydration
   -------------------------------------------------------------------------- */
function detectVisitorOs() {
  const ua = (navigator.userAgent || "").toLowerCase();
  const plat = (navigator.platform || "").toLowerCase();
  if (ua.includes("win") || plat.includes("win")) return "windows";
  if (ua.includes("mac") || plat.includes("mac")) return "macos";
  if (ua.includes("linux") || plat.includes("linux")) return "linux";
  return "windows";
}

function highlightDetectedOs(osKey) {
  document.querySelectorAll("[data-os-card]").forEach((el) => {
    el.classList.toggle("is-detected", el.dataset.osCard === osKey);
  });
  const heroBtn = document.getElementById("hero-os-download");
  if (!heroBtn) return;
  const labels = {
    windows: "下载 Windows 版 (v1.0.0)",
    macos: "下载 macOS 版 (v1.0.0)",
    linux: "下载 Linux 版 (v1.0.0)",
  };
  heroBtn.textContent = labels[osKey] || "下载 v1.0.0 桌面版";
}

async function hydrateGitHubData(osKey) {
  const CACHE_KEY = "offerrouter_gh_cache_v1";
  let payload = null;
  try {
    const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
    if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
      payload = cached.data;
    }
  } catch {}

  if (!payload) {
    try {
      const [repoRes, relRes] = await Promise.all([
        fetch(`https://api.github.com/repos/${REPO}`, { headers: { Accept: "application/vnd.github+json" } }),
        fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: "application/vnd.github+json" } }),
      ]);
      const repoJson = repoRes.ok ? await repoRes.json() : null;
      const relJson = relRes.ok ? await relRes.json() : null;
      payload = {
        stars: repoJson?.stargazers_count ?? null,
        tag: relJson?.tag_name || "v1.0.0",
        htmlUrl: relJson?.html_url || RELEASES_FALLBACK,
        assets: Array.isArray(relJson?.assets)
          ? relJson.assets.map((a) => ({ name: a.name, url: a.browser_download_url }))
          : [],
      };
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data: payload }));
      } catch {}
    } catch {
      return;
    }
  }

  if (typeof payload.stars === "number") {
    const starEl = document.getElementById("github-star-count");
    if (starEl) starEl.textContent = `${payload.stars} Stars`;
  }

  const tag = payload.tag || "v1.0.0";
  const findAsset = (re) => payload.assets.find((a) => re.test(a.name))?.url || payload.htmlUrl || RELEASES_FALLBACK;

  const assetMap = {
    "win-setup": findAsset(/setup\.exe$/i),
    "win-portable": findAsset(/portable.*\.exe$/i),
    "mac-arm": findAsset(/aarch64\.dmg$/i),
    "mac-intel": findAsset(/x64\.dmg$/i),
    "linux-appimage": findAsset(/\.AppImage$/i),
    "linux-deb": findAsset(/\.deb$/i),
  };

  document.querySelectorAll("[data-asset-key]").forEach((a) => {
    const href = assetMap[a.dataset.assetKey];
    if (href) a.href = href;
  });

  const heroBtn = document.getElementById("hero-os-download");
  if (heroBtn) {
    const osHref =
      osKey === "macos"
        ? assetMap["mac-arm"]
        : osKey === "linux"
          ? assetMap["linux-appimage"]
          : assetMap["win-setup"];
    const osName = osKey === "macos" ? "macOS" : osKey === "linux" ? "Linux" : "Windows";
    heroBtn.href = osHref;
    heroBtn.textContent = `下载 ${osName} 版 (${tag})`;
  }

  const lead = document.getElementById("download-version-lead");
  if (lead) {
    lead.textContent = `所有发行包均由 GitHub Actions 从公开源码自动编译构建，当前最新版本 ${tag}。运行前请在本机准备好 Ego Lite 浏览器。`;
  }
}

/* --------------------------------------------------------------------------
   4. Live Interactive Risk & Match Router Simulator (3 tracks x 3 risk modes)
   -------------------------------------------------------------------------- */
const SIM_DATA = {
  ai_algo: [
    {
      id: "ai-1",
      title: "AI Agent 应用研发工程师",
      company: "极光智算科技（示例）",
      meta: "深圳 · 南山区 · C轮 · 500-999人 · 技术负责人直招",
      salary: "22-35K·15薪",
      matchScore: 94,
      advice: "推荐沟通",
      skills: ["LLM Agent", "RAG 混合检索", "Python / Rust", "评测闭环"],
      greeting: "陈总您好，看到贵司在招 AI Agent 应用研发。我过去两年主要在做企业知识库 RAG 架构与多工具 Agent 编排，对检索召回和坏例评测闭环比较熟，方便发份简历进一步沟通岗位侧重吗？",
      modes: {
        balanced: {
          zone: "GREEN",
          label: "绿区 · 常规直投",
          riskScore: 10,
          evidence: ["业务技术负责人直招，无外包与收费实训特征", "C轮 500-999 人成长型自研团队，口碑检索无异常", "JD 与候选人 Agent / RAG 核心经历高度吻合"],
        },
        big_tech: {
          zone: "GREEN",
          label: "绿区 · 稳健优先",
          riskScore: 8,
          evidence: ["C轮中大规模规范融资企业，稳健模式正向加分", "核心研发自研岗位，无驻场或人力外派标识", "技术栈与目标薪资区间完全命中"],
        },
        strict_bgcheck: {
          zone: "YELLOW",
          label: "黄区 · 探底确认",
          riskScore: 38,
          evidence: ["500+ 人 C 轮企业通常存在标准入职背调流程", "无外包与负面舆情，但严背调模式建议二面前确认背调范围", "可先正常沟通技术匹配度，再评估入职流程"],
        },
      },
    },
    {
      id: "ai-2",
      title: "大模型工程效能与评测工程师",
      company: "启明云动网络（示例）",
      meta: "上海 · 徐汇区 · 已上市 · 1000-9999人 · HRBP",
      salary: "18-28K·14薪",
      matchScore: 86,
      advice: "匹配良好",
      skills: ["模型评测集", "幻觉检测", "Prompt 调优", "Docker"],
      greeting: "陆女士您好，看到贵司大模型评测平台岗位。我之前搭过离线/在线 RAG 评测集和坏例回流工具，平时 Python 和工程自动化用得比较多，方便先看下简历聊聊具体业务场景吗？",
      modes: {
        balanced: {
          zone: "GREEN",
          label: "绿区 · 常规直投",
          riskScore: 14,
          evidence: ["上市公司与 HRBP 在平衡模式下仅作中性标注，不扣风险分", "岗位职责清晰，无画饼或培训引流信号", "评测与工程效能方向匹配良好"],
        },
        big_tech: {
          zone: "GREEN",
          label: "绿区 · 大厂优先",
          riskScore: 5,
          evidence: ["已上市千人以上规模企业，命中大厂稳健优先加分规则", "业务线稳定，技术团队建制规范", "推荐作为稳健梯队优先沟通"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 严背调预警",
          riskScore: 78,
          evidence: ["已上市千人企业 + HRBP 招聘链路，高概率启用第三方深度背调", "严背调避险模式下自动抬升风险分，提醒谨慎核对经历口径", "建议优先投递绿区直招自研团队"],
        },
      },
    },
    {
      id: "ai-3",
      title: "大模型驻场开发工程师（客户项目组）",
      company: "示例外包人力科技",
      meta: "深圳 · 福田区 · 不需要融资 · 驻场外包 · 招聘顾问",
      salary: "15-20K",
      matchScore: 61,
      advice: "匹配偏低",
      skills: ["Python 接口", "驻场联调"],
      greeting: "您好，看到该岗位标注为驻场项目组形式，想先确认一下劳动合同主体与日常办公安排，方便的话再进一步交换简历。",
      modes: {
        balanced: {
          zone: "RED",
          label: "红区 · 外包提示",
          riskScore: 82,
          evidence: ["JD 明确出现「外包驻场」与人力服务特征", "合同主体与实际用工方分离，常规模式下标红提示", "薪资位于期望下沿，建议慎重决定是否沟通"],
        },
        big_tech: {
          zone: "RED",
          label: "红区 · 外包拦截",
          riskScore: 88,
          evidence: ["非自研主体 + 驻场外包，在大厂稳健模式下触发高风险预警", "企业无规范融资信息，职业成长路径受限", "建议跳过或加入个人观察名单"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 双重高危",
          riskScore: 92,
          evidence: ["同时命中「驻场外包」与「客户方第三方严背调」两项高危信号", "自动归入谨慎核对区，防止批量打招呼误投", "默认从批量快捷选岗中排除"],
        },
      },
    },
  ],
  qa_ai: [
    {
      id: "qa-1",
      title: "AI 应用测试与语音评测工程师",
      company: "声域智能科技（示例）",
      meta: "广州 · 天河区 · B轮 · 100-499人 · 测试负责人",
      salary: "14-22K·14薪",
      matchScore: 93,
      advice: "推荐沟通",
      skills: ["大模型评测", "语音交互", "Python / Pytest", "接口自动化"],
      greeting: "您好，看到贵司在招 AI 应用与语音交互评测。我平时主要做大模型问答效果评估、坏例归因和 Python 接口自动化，对对话质量指标和回归脚本比较熟，方便发份简历看看吗？",
      modes: {
        balanced: {
          zone: "GREEN",
          label: "绿区 · 常规直投",
          riskScore: 9,
          evidence: ["命中「语音/AI 评测」智能专题标签", "B轮 100-499 人自研团队，测试负责人直招", "无外包、培训或画饼特征，推荐优先直投"],
        },
        big_tech: {
          zone: "YELLOW",
          label: "黄区 · 规模核对",
          riskScore: 32,
          evidence: ["B轮中小型团队，技术贴合度极高但规模未达千人上市公司门槛", "大厂稳健模式下提示核对业务现金流与团队稳定性", "建议面中重点了解核心产品商业化进展"],
        },
        strict_bgcheck: {
          zone: "GREEN",
          label: "绿区 · 低背调直招",
          riskScore: 15,
          evidence: ["中型自研技术团队，无央国企/金融强背调信号", "负责人直招流程轻快，适合快速推进面试", "匹配分 93，建议优先发出图片简历"],
        },
      },
    },
    {
      id: "qa-2",
      title: "软件测试工程师（银行核心业务）",
      company: "华信金服科技（示例）",
      meta: "深圳 · 福田区 · 已上市 · 1000-9999人 · HRBP",
      salary: "15-20K",
      matchScore: 79,
      advice: "匹配良好",
      skills: ["功能测试", "接口测试", "SQL 校验", "缺陷管理"],
      greeting: "您好，看到贵司金融业务测试岗位。我具备完整的功能回归、接口自动化和数据库校验经验，想先了解一下岗位是自研编制还是项目驻场形式，方便的话发份简历给您看下。",
      modes: {
        balanced: {
          zone: "YELLOW",
          label: "黄区 · 探底确认",
          riskScore: 44,
          evidence: ["金融核心业务通常伴随较严合规审计与排期压力", "无明确外包字样，但建议先确认合同归属与加班节奏", "核心测试能力匹配良好"],
        },
        big_tech: {
          zone: "GREEN",
          label: "绿区 · 稳健平台",
          riskScore: 18,
          evidence: ["已上市千人以上规模金融科技公司，组织规范度高", "在稳健优先模式下风险权重下调", "适合看重平台稳定性的候选人"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 金融严背调",
          riskScore: 86,
          evidence: ["命中「银行/金融 + 上市公司 + HRBP」严背调高危组合", "高概率要求查流水、个税及多层雇主核验", "严背调避险模式已标红拦截"],
        },
      },
    },
    {
      id: "qa-3",
      title: "零基础 AI 测试实训生（岗前培训）",
      company: "某优才实训中心（示例）",
      meta: "广州 · 白云区 · 0-20人 · 招聘专员",
      salary: "8-15K",
      matchScore: 28,
      advice: "匹配偏低",
      skills: ["未命中核心技术栈"],
      greeting: "该岗位已触发反诈/培训引流闸门，系统已自动跳过，不建议发起沟通。",
      modes: {
        balanced: {
          zone: "RED",
          label: "红区 · 培训引流拦截",
          riskScore: 95,
          evidence: ["命中「零基础 + 岗前培训」高危培训贷/招转培特征", "所有风控模式下均强制拦截，保护求职者免踩坑", "已自动过滤出待沟通队列"],
        },
        big_tech: {
          zone: "RED",
          label: "红区 · 培训引流拦截",
          riskScore: 96,
          evidence: ["命中招转培反诈闸门 + 极小微无融资主体", "强制标红并禁止批量自动打招呼", "建议直接拉黑同主体公司"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 培训引流拦截",
          riskScore: 96,
          evidence: ["命中反诈/岗前实训拦截规则，所有模式下零容忍", "不消耗任何每日沟通额度", "支持一键加入本地黑名单"],
        },
      },
    },
  ],
  backend: [
    {
      id: "be-1",
      title: "Rust / Go 高并发服务端开发工程师",
      company: "云帆基础软件（示例）",
      meta: "杭州 · 滨江区 · C轮 · 500-999人 · 架构师直招",
      salary: "25-40K·15薪",
      matchScore: 96,
      advice: "推荐沟通",
      skills: ["Rust / Go", "高并发微服务", "PostgreSQL", "Redis / K8s"],
      greeting: "您好，看到贵司 Rust / Go 服务端岗位。我最近三年主要负责高并发微服务和存储引擎研发，对 PostgreSQL 调优和线上性能排查比较有经验，方便发份简历细聊架构方向吗？",
      modes: {
        balanced: {
          zone: "GREEN",
          label: "绿区 · 常规直投",
          riskScore: 8,
          evidence: ["架构师直招基础软件自研岗位，技术含量高", "命中「高并发/微服务」智能标签，核心栈 100% 覆盖", "无外包与不良口碑信号"],
        },
        big_tech: {
          zone: "GREEN",
          label: "绿区 · 稳健优先",
          riskScore: 6,
          evidence: ["C轮 500+ 人明星基础软件企业，研发投入稳定", "理想薪资高亮区间内，匹配分 96", "推荐置顶收藏并优先沟通"],
        },
        strict_bgcheck: {
          zone: "YELLOW",
          label: "黄区 · 探底确认",
          riskScore: 36,
          evidence: ["中大型 C 轮技术公司可能有常规背景核验", "无外包/金融等高危背调项，建议面中温和确认", "技术契合度极高，值得推进"],
        },
      },
    },
    {
      id: "be-2",
      title: "Java 后端开发（电商中台）",
      company: "星驰零售集团（示例）",
      meta: "上海 · 长宁区 · 已上市 · 10000人以上 · HRBP",
      salary: "22-32K·15薪",
      matchScore: 84,
      advice: "匹配良好",
      skills: ["Java / Spring", "分布式事务", "MySQL", "Kafka"],
      greeting: "您好，看到贵司电商中台后端岗位。我有三年高并发交易链路与消息队列优化经验，对分布式事务和稳定性治理比较熟悉，方便先发份简历给业务团队看下吗？",
      modes: {
        balanced: {
          zone: "GREEN",
          label: "绿区 · 常规直投",
          riskScore: 12,
          evidence: ["万人上市公司中性展示，无异常负面标签", "核心中台业务明确，薪资符合预期", "可直接投递沟通"],
        },
        big_tech: {
          zone: "GREEN",
          label: "绿区 · 大厂首选",
          riskScore: 4,
          evidence: ["万人已上市头部平台，命中大厂稳健优先最高加分档", "简历背书与规范度俱佳", "优先推荐投递"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 大厂严背调",
          riskScore: 80,
          evidence: ["万人上市公司 + HRBP 体系，通常执行标准第三方严背调", "严背调避险模式下标红提醒", "建议按需核对工作履历与流水一致性"],
        },
      },
    },
    {
      id: "be-3",
      title: "后端驻场开发（某大厂外包团队）",
      company: "示例数科外包服务",
      meta: "深圳 · 南山区 · 1000-9999人 · 驻场外包 · 招聘顾问",
      salary: "16-22K",
      matchScore: 66,
      advice: "匹配偏低",
      skills: ["Go / Java", "需求迭代"],
      greeting: "您好，看到该岗位为驻场外包模式，想先了解下驻场周期、转正机制和薪资结构，再决定是否推进面试。",
      modes: {
        balanced: {
          zone: "RED",
          label: "红区 · 外包预警",
          riskScore: 84,
          evidence: ["命中大厂驻场外包 + 人力服务商特征", "普通平衡模式下已标红提示风险", "不建议优先消耗沟通额度"],
        },
        big_tech: {
          zone: "RED",
          label: "红区 · 外包拦截",
          riskScore: 90,
          evidence: ["外包驻场不符合自研稳健优先标准", "已自动区分于大厂正式编制岗位", "批量投递默认跳过"],
        },
        strict_bgcheck: {
          zone: "RED",
          label: "红区 · 驻场+严背调",
          riskScore: 94,
          evidence: ["大厂驻场外包往往需同时通过外包方与甲方双重背调", "风险分 94，强烈建议跳过", "支持一键加入企业黑名单"],
        },
      },
    },
  ],
};

function initRouterSimulator() {
  const listEl = document.getElementById("sim-job-list");
  const inspEl = document.getElementById("sim-inspector");
  const trackBox = document.getElementById("sim-track-group");
  const riskBox = document.getElementById("sim-risk-group");
  if (!listEl || !inspEl || !trackBox || !riskBox) return;

  let activeTrack = "ai_algo";
  let activeRisk = "balanced";
  let selectedId = SIM_DATA[activeTrack][0].id;

  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function render() {
    const jobs = SIM_DATA[activeTrack];
    if (!jobs.some((j) => j.id === selectedId)) {
      selectedId = jobs[0].id;
    }

    listEl.innerHTML = jobs
      .map((j) => {
        const m = j.modes[activeRisk];
        const isSel = j.id === selectedId;
        return `
          <button
            type="button"
            class="sim-job-btn ${isSel ? "is-selected" : ""}"
            role="option"
            aria-selected="${isSel}"
            data-job-id="${esc(j.id)}"
          >
            <div class="sim-job-top">
              <span class="sim-job-title">${esc(j.title)}</span>
              <span class="sim-job-salary">${esc(j.salary)}</span>
            </div>
            <div class="sim-job-company">${esc(j.company)} · ${esc(j.meta)}</div>
            <div class="sim-job-tags">
              <span class="zone-chip zone-${esc(m.zone)}">${esc(m.label)}</span>
              <span class="match-chip">匹配 ${j.matchScore} 分 · 风险 ${m.riskScore} · ${esc(j.advice)}</span>
            </div>
          </button>
        `;
      })
      .join("");

    const activeJob = jobs.find((j) => j.id === selectedId) || jobs[0];
    const m = activeJob.modes[activeRisk];
    inspEl.innerHTML = `
      <div class="insp-head">
        <h3>${esc(activeJob.title)}</h3>
        <p class="insp-sub">${esc(activeJob.company)} · ${esc(activeJob.meta)}</p>
      </div>
      <div class="insp-metrics">
        <div class="insp-metric">
          <span>综合匹配分</span>
          <strong>${activeJob.matchScore} / 100</strong>
        </div>
        <div class="insp-metric">
          <span>企业风险分</span>
          <strong>${m.riskScore} / 100</strong>
        </div>
        <div class="insp-metric">
          <span>路由建议</span>
          <strong>${esc(activeJob.advice)}</strong>
        </div>
      </div>
      <div class="insp-block">
        <h4>当前风控策略判定依据</h4>
        <ul class="insp-evidence">
          ${m.evidence.map((line) => `<li>${esc(line)}</li>`).join("")}
        </ul>
      </div>
      <div class="insp-block">
        <h4>命中核心能力：${esc(activeJob.skills.join(" / "))}</h4>
        <p class="insp-greeting">${esc(activeJob.greeting)}</p>
      </div>
    `;
  }

  listEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-job-id]");
    if (!btn) return;
    selectedId = btn.dataset.jobId;
    render();
  });

  trackBox.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-track]");
    if (!btn) return;
    activeTrack = btn.dataset.track;
    selectedId = SIM_DATA[activeTrack][0].id;
    trackBox.querySelectorAll("[data-track]").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    render();
  });

  riskBox.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-risk]");
    if (!btn) return;
    activeRisk = btn.dataset.risk;
    riskBox.querySelectorAll("[data-risk]").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    render();
  });

  render();
}

/* --------------------------------------------------------------------------
   5. Copy Command Buttons & FAQ Expand/Collapse All
   -------------------------------------------------------------------------- */
function initCopyButtons() {
  document.querySelectorAll("[data-copy-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      const orig = btn.textContent;
      try {
        await navigator.clipboard.writeText(target.textContent.trim());
        btn.textContent = "已复制";
      } catch {
        btn.textContent = "请手动复制";
      }
      setTimeout(() => {
        btn.textContent = orig;
      }, 1600);
    });
  });
}

function initFaqToggleAll() {
  const btn = document.getElementById("faq-toggle-all");
  const acc = document.getElementById("faq-accordion");
  if (!btn || !acc) return;

  const syncBtn = () => {
    const items = [...acc.querySelectorAll(":scope > details")];
    const allOpen = items.length > 0 && items.every((d) => d.open);
    btn.setAttribute("aria-expanded", String(allOpen));
  };

  btn.addEventListener("click", () => {
    const expand = btn.getAttribute("aria-expanded") !== "true";
    for (const d of acc.querySelectorAll(":scope > details")) {
      d.open = expand;
    }
    syncBtn();
  });

  acc.addEventListener(
    "toggle",
    (e) => {
      if (e.target.matches("#faq-accordion > details")) syncBtn();
    },
    { capture: true }
  );

  syncBtn();
}

/* --------------------------------------------------------------------------
   6. Progressive Scroll Entrance Observer (safe static fallback)
   -------------------------------------------------------------------------- */
function initScrollReveal() {
  const items = [...document.querySelectorAll(".reveal-item")];
  if (!items.length) return;

  if (
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    !("IntersectionObserver" in window)
  ) {
    items.forEach((el) => el.classList.add("is-visible"));
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          io.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.08, rootMargin: "0px 0px -30px 0px" }
  );

  items.forEach((el, idx) => {
    el.style.transitionDelay = `${Math.min((idx % 4) * 70, 210)}ms`;
    io.observe(el);
  });
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
const osKey = detectVisitorOs();
initThemeToggle();
initHeroStageSwitcher();
highlightDetectedOs(osKey);
initRouterSimulator();
initCopyButtons();
initFaqToggleAll();
initScrollReveal();
hydrateGitHubData(osKey);
