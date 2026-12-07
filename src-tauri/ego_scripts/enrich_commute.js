const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const jobs = Array.isArray(__ARGS__.jobs) ? __ARGS__.jobs : [];
const homeAddress = String(__ARGS__.homeAddress || "");
const homeCity = String(__ARGS__.homeCity || "广州").replace(/市$/, "").trim();
const defaultCityCode = Number(__ARGS__.defaultCityCode || 257);
const fetchMissing = Boolean(__ARGS__.fetchMissing !== false);
const profileId = __ARGS__.profileId || "Profile 1";
const commuteMode = ["transit", "bike", "drive"].includes(String(__ARGS__.commuteMode || ""))
  ? String(__ARGS__.commuteMode)
  : "transit";

const cityCodeFallback = {
  广州: 257, 深圳: 340, 佛山: 138, 东莞: 119, 珠海: 140, 北京: 131,
  上海: 289, 杭州: 179, 成都: 75, 芜湖: 129, 武汉: 218, 南京: 315,
  苏州: 224, 西安: 233, 重庆: 4, 长沙: 206, 天津: 332, 厦门: 194,
  青岛: 236, 合肥: 127, 郑州: 268, 福州: 300, 济南: 288, 大连: 167,
  沈阳: 58, 无锡: 317, 宁波: 330, 昆明: 104, 贵阳: 146, 南宁: 261,
};

const normalizeCity = (value) => String(value || "").replace(/市$/, "").trim();
const fallbackCityCode = (city) => cityCodeFallback[normalizeCity(city)] || defaultCityCode;

function inferEffectiveCity(job) {
  const direct = normalizeCity(job.city);
  if (direct && direct !== "全国") return direct;
  const hint = `${job.work_address || ""} ${job.job_title || ""}`;
  for (const city of Object.keys(cityCodeFallback)) {
    if (hint.includes(city)) return city;
  }
  return homeCity || "广州";
}

const task = await taskSpace("boss-commute-" + Date.now(), { profileId });
let homePt = null;
const items = [];
const cityCodeCache = new Map();
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));

  let bossBlocked = false;
  if (fetchMissing) {
    for (const job of jobs) {
      if (job.work_address || !job.job_url || !job.job_url.includes("zhipin.com/job_detail") || bossBlocked) continue;
      await page.goto(job.job_url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(randDelay(1400, 2100));
      const detail = await page.evaluate(() => {
        const body = (document.body?.innerText || "").slice(0, 500);
        if (/verify-slider|security-check|\/security(?:\/|$)/i.test(location.pathname) || /请完成安全验证|拖动滑块|访问异常/.test(body)) {
          return { blocked: true };
        }
        const addrEl = document.querySelector(".location-address, .job-address");
        const rawAddr = (addrEl?.innerText || "").replace(/^工作地址\s*/g, "").replace(/点击查看地图/g, "").trim();
        const mapUrl = document.querySelector(".job-location-map img, img[src*='center=']")?.getAttribute("src") || "";
        const centerMatch = mapUrl.match(/center=([0-9.]+),([0-9.]+)/);
        return {
          blocked: false,
          work_address: rawAddr,
          longitude: centerMatch ? Number(centerMatch[1]) : null,
          latitude: centerMatch ? Number(centerMatch[2]) : null,
        };
      }).catch(() => ({ blocked: false }));
      if (detail.blocked) {
        bossBlocked = true;
        console.error("[COMMUTE] Boss detail hit verification, falling back to company name lookup on Baidu Map.");
        break;
      } else if (detail.work_address) {
        job.work_address = detail.work_address;
        if (detail.longitude) job.longitude = detail.longitude;
        if (detail.latitude) job.latitude = detail.latitude;
      }
    }
  }

  await page.goto("https://map.baidu.com/", { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(900);

  async function resolveCityCode(city) {
    const clean = normalizeCity(city) || homeCity || "广州";
    if (cityCodeCache.has(clean)) return cityCodeCache.get(clean);
    const resolved = await page.evaluate(async ({ cityName, fallback }) => {
      try {
        const res = await fetch(`/?qt=s&wd=${encodeURIComponent(cityName)}&c=1`).then((r) => r.json());
        const code = Number(res?.current_city?.code || res?.content?.[0]?.cityCode || 0);
        return code || fallback;
      } catch {
        return fallback;
      }
    }, { cityName: clean, fallback: fallbackCityCode(clean) }).catch(() => fallbackCityCode(clean));
    cityCodeCache.set(clean, resolved);
    return resolved;
  }

  const homeCityCode = await resolveCityCode(homeCity);
  homePt = await page.evaluate(async ({ homeAddress, homeCity, cityCode }) => {
    const geocode = async (wd, c) => {
      const res = await fetch(`/?qt=s&wd=${encodeURIComponent(wd)}&c=${c}`).then((r) => r.json()).catch(() => null);
      const pt = res?.content?.[0];
      if (!pt || !pt.x || !pt.y) return null;
      return { name: pt.name || wd, addr: pt.addr || "", x: pt.x / 100, y: pt.y / 100, cityCode: Number(res?.current_city?.code || c) };
    };
    const homeWd = homeAddress.includes(homeCity) ? homeAddress : `${homeCity}${homeAddress}`;
    return (await geocode(homeWd, cityCode)) || (await geocode(homeAddress, cityCode));
  }, { homeAddress, homeCity, cityCode: homeCityCode });

  for (const job of jobs) {
    const effCity = inferEffectiveCity(job);
    const cCode = await resolveCityCode(effCity);
    const item = await page.evaluate(async ({ job, homePt, homeCity, effCity, cityCode, commuteMode }) => {
      const fetchJson = async (url) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6000);
        try {
          return await fetch(url, { signal: ctrl.signal }).then((r) => r.json()).catch(() => null);
        } finally {
          clearTimeout(t);
        }
      };
      const geocode = async (wd, c) => {
        const res = await fetchJson(`/?qt=s&wd=${encodeURIComponent(wd)}&c=${c}`);
        const pt = res?.content?.[0];
        if (!pt || !pt.x || !pt.y) return null;
        return { name: pt.name || wd, addr: pt.addr || "", x: pt.x / 100, y: pt.y / 100, cityCode: Number(res?.current_city?.code || c) };
      };
      const pointParam = (pt) => `${pt.x},${pt.y}$$${encodeURIComponent(pt.name)}`;

      const destQuery = job.work_address
        ? (job.work_address.includes(effCity) ? job.work_address : `${effCity} ${job.work_address}`)
        : `${effCity} ${job.area_district || ""} ${job.company_name}`.replace(/\s+/g, " ").trim();

      let destPt = await geocode(destQuery, cityCode);
      if (!destPt) destPt = await geocode(`${effCity} ${job.company_name}`, cityCode);
      if (!homePt || !destPt) {
        return { id: job.id, work_address: job.work_address || "", destPt, route: null };
      }

      const straightLineM = Math.round(Math.hypot(destPt.x - homePt.x, destPt.y - homePt.y));
      let route = null;
      if (straightLineM <= 95000 && effCity === homeCity) {
        const sn = `1$$$$${pointParam(homePt)}$$$$`;
        const en = `1$$$$${pointParam(destPt)}$$$$`;
        if (commuteMode === "transit") {
          const bt = await fetchJson(`/?qt=bt&c=${cityCode}&sn=${sn}&en=${en}&sy=0`);
          const c0 = bt?.content?.[0];
          const ext = c0?.exts?.[0] || null;
          const lines = (c0?.lines?.[0] || []).filter((l) => l && l.name).map((l) => l.name);
          if (ext) {
            route = {
              mode: "transit",
              distanceM: Number(ext.distance || 0),
              totalSec: Number(ext.time || 0),
              walkDistanceM: Number(ext.walk_distance || 0),
              walkSec: Number(ext.walk_time || 0),
              priceFen: Number(ext.price || 0),
              lines,
            };
          }
        } else if (commuteMode === "drive") {
          const nav = await fetchJson(`/?qt=nav&c=${cityCode}&sn=${sn}&en=${en}&sy=0`);
          const candidates = nav?.routes || nav?.result?.routes || nav?.content?.[0]?.routes || [];
          const first = Array.isArray(candidates) ? candidates[0] : candidates;
          const distance = Number(first?.distance || first?.distanceM || first?.totalDistance || 0);
          const duration = Number(first?.duration || first?.time || first?.totalTime || 0);
          route = {
            mode: "drive",
            distanceM: distance || Math.round(straightLineM * 1.35),
            totalSec: duration,
            walkDistanceM: 0,
            walkSec: 0,
            priceFen: 0,
            lines: [],
          };
        } else {
          // 百度地图没有稳定的公开骑行路线 JSON 接口；用地图直线距离乘道路系数得到骑行路距，
          // 具体耗时由后端按城市骑行速度估算，避免把步行距离强行折算成共享单车。
          route = {
            mode: "bike",
            distanceM: Math.round(straightLineM * 1.28),
            totalSec: 0,
            walkDistanceM: 0,
            walkSec: 0,
            priceFen: 0,
            lines: [],
          };
        }
      }

      return {
        id: job.id,
        work_address: job.work_address || destPt.addr || destPt.name || "",
        dest_name: destPt.name || "",
        dest_addr: destPt.addr || "",
        longitude: job.longitude ?? null,
        latitude: job.latitude ?? null,
        straightLineM,
        route,
      };
    }, { job, homePt, homeCity, effCity, cityCode: cCode, commuteMode }).catch((err) => ({
      id: job.id,
      work_address: job.work_address || "",
      route: null,
      error: String(err?.message || err),
    }));
    items.push(item);
  }
} finally {
  await task.finish({ keep: [] }).catch(() => {});
}
console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", homePt, commuteMode, cityCodes: Object.fromEntries(cityCodeCache), items }));
