const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const jobs = Array.isArray(__ARGS__.jobs) ? __ARGS__.jobs : [];
const homeAddress = String(__ARGS__.homeAddress || "");
const homeCity = String(__ARGS__.homeCity || "广州");
const defaultCityCode = Number(__ARGS__.defaultCityCode || 257);
const fetchMissing = Boolean(__ARGS__.fetchMissing !== false);
const profileId = __ARGS__.profileId || "Profile 1";

const task = await taskSpace("boss-commute-" + Date.now(), { profileId });
let homePt = null;
const items = [];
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

  homePt = await page.evaluate(async ({ homeAddress, homeCity, defaultCityCode }) => {
    const geocode = async (wd, c) => {
      const res = await fetch(`/?qt=s&wd=${encodeURIComponent(wd)}&c=${c}`).then((r) => r.json()).catch(() => null);
      const pt = res?.content?.[0];
      if (!pt || !pt.x || !pt.y) return null;
      return { name: pt.name || wd, addr: pt.addr || "", x: pt.x / 100, y: pt.y / 100, cityCode: res?.current_city?.code || c };
    };
    const homeWd = homeAddress.includes(homeCity) ? homeAddress : `${homeCity}${homeAddress}`;
    return (await geocode(homeWd, defaultCityCode)) || (await geocode(homeAddress, defaultCityCode));
  }, { homeAddress, homeCity, defaultCityCode });

  for (const job of jobs) {
    const item = await page.evaluate(async ({ job, homePt, homeCity, defaultCityCode }) => {
      const cityCodes = { 广州: 257, 深圳: 340, 佛山: 138, 东莞: 119, 珠海: 140, 北京: 131, 上海: 289, 杭州: 179, 成都: 75, 芜湖: 129, 武汉: 218, 南京: 315 };
      const hintText = `${job.work_address || ""} ${job.job_title || ""}`;
      let effCity = job.city || homeCity;
      for (const cname of Object.keys(cityCodes)) {
        if (hintText.includes(cname)) {
          effCity = cname;
          break;
        }
      }
      const cCode = cityCodes[effCity] || defaultCityCode;
      const fetchJson = async (url) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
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
        return { name: pt.name || wd, addr: pt.addr || "", x: pt.x / 100, y: pt.y / 100, cityCode: res?.current_city?.code || c };
      };

      const destQuery = job.work_address
        ? (job.work_address.includes(effCity) ? job.work_address : `${effCity} ${job.work_address}`)
        : `${effCity} ${job.area_district || ""} ${job.company_name}`.replace(/\s+/g, " ").trim();

      let destPt = await geocode(destQuery, cCode);
      if (!destPt) {
        destPt = await geocode(`${effCity} ${job.company_name}`, cCode);
      }

      if (!homePt || !destPt) {
        return { id: job.id, work_address: job.work_address || "", destPt, route: null };
      }

      const straightLineM = Math.round(Math.hypot(destPt.x - homePt.x, destPt.y - homePt.y));
      let bt = null;
      if (straightLineM <= 95000 && effCity === homeCity) {
        const btUrl = `/?qt=bt&c=${cCode}&sn=1$$$$${homePt.x},${homePt.y}$$${encodeURIComponent(homePt.name)}$$$$&en=1$$$$${destPt.x},${destPt.y}$$${encodeURIComponent(destPt.name)}$$$$&sy=0`;
        bt = await fetchJson(btUrl);
      }
      const c0 = bt?.content?.[0];
      const ext = c0?.exts?.[0] || null;
      const lines = (c0?.lines?.[0] || []).filter((l) => l && l.name).map((l) => l.name);

      return {
        id: job.id,
        work_address: job.work_address || destPt.addr || destPt.name || "",
        dest_name: destPt.name || "",
        dest_addr: destPt.addr || "",
        longitude: job.longitude ?? null,
        latitude: job.latitude ?? null,
        straightLineM,
        route: ext ? {
          distanceM: ext.distance || 0,
          totalSec: ext.time || 0,
          walkDistanceM: ext.walk_distance || 0,
          walkSec: ext.walk_time || 0,
          priceFen: ext.price || 0,
          lines,
        } : null,
      };
    }, { job, homePt, homeCity, defaultCityCode }).catch((err) => ({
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
console.log("RESULT_JSON:" + JSON.stringify({ status: "OK", homePt, items }));
