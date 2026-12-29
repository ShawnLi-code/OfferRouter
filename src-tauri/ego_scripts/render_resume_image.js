const fs = await import("node:fs");
const path = await import("node:path");
const http = await import("node:http");
const profileId = __ARGS__.profileId || "Profile 1";
const outFile = __ARGS__.outputPath;
const sourcePdfPath = String(__ARGS__.sourcePdfPath || "");
const resumePrintHtml = String(__ARGS__.resumePrintHtml || "");
const printData = __ARGS__.printData || null;

const pdfRendererHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff;}
</style></head><body><script type="module">
async function run() {
  let pdfjs = null;
  let workerUrl = "";
  const cdns = [
    ["https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.mjs", "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs"],
    ["https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.min.mjs", "https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs"]
  ];
  for (const [libUrl, candWorkerUrl] of cdns) {
    try {
      pdfjs = await import(libUrl);
      workerUrl = candWorkerUrl;
      break;
    } catch {}
  }
  if (!pdfjs) throw new Error("PDF.js CDN unreachable");
  try {
    const workerResp = await fetch(workerUrl, { cache: "no-store" });
    if (!workerResp.ok) throw new Error("worker fetch failed: " + workerResp.status);
    const workerSrc = await workerResp.text();
    pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
  } catch {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  }
  const resp = await fetch("/source.pdf", { cache: "no-store" });
  if (!resp.ok) throw new Error("Source PDF missing: " + resp.status);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  const scale = 2.4;
  const pageCanvases = [];
  let totalH = 0;
  let maxW = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale });
    const c = document.createElement("canvas");
    c.width = Math.ceil(vp.width);
    c.height = Math.ceil(vp.height);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    pageCanvases.push(c);
    maxW = Math.max(maxW, c.width);
    totalH += c.height + (p > 1 ? 16 : 0);
  }
  const out = document.createElement("canvas");
  out.width = maxW;
  out.height = totalH;
  const octx = out.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, out.width, out.height);
  let y = 0;
  for (let i = 0; i < pageCanvases.length; i++) {
    if (i > 0) y += 16;
    octx.drawImage(pageCanvases[i], Math.floor((maxW - pageCanvases[i].width) / 2), y);
    y += pageCanvases[i].height;
  }
  window.__PDF_PNG_WIDTH = out.width;
  window.__PDF_PNG_HEIGHT = out.height;
  window.__PDF_PNG_DATA_URL = out.toDataURL("image/png");
  window.__PDF_PNG_READY = true;
}
run().catch((e) => { window.__PDF_PNG_ERROR = String(e?.message || e); });
</script></body></html>`;

const pdfBytes = sourcePdfPath && fs.existsSync(sourcePdfPath) ? fs.readFileSync(sourcePdfPath) : null;
const injectedHtml = resumePrintHtml.replace(
  "<head>",
  `<head><script>window.__RESUME_PRINT_DATA__ = ${JSON.stringify(printData)};</script>`
);

const server = http.createServer((req, res) => {
  const url = (req.url || "").split("?")[0];
  if (req.method === "GET" && url === "/pdf-renderer.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(pdfRendererHtml);
  } else if (req.method === "GET" && url === "/source.pdf" && pdfBytes) {
    res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "no-store" });
    res.end(pdfBytes);
  } else if (req.method === "GET" && url === "/print.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(injectedHtml);
  } else {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", reject);
    resolve();
  });
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const closeServer = () => new Promise((resolve) => {
  try { server.closeAllConnections?.(); } catch {}
  try { server.close(() => resolve()); } catch { resolve(); }
});

const openSpace = typeof createTaskSpace === "function" ? createTaskSpace : taskSpace;
let task = null;
let width = 0;
let height = 0;
let renderSource = "pdf";
try {
  task = await openSpace("boss-resume-img-" + Date.now(), { profileId });
  const page = (await task.pages())[0] ?? (await task.newPage());
  let pngBuffer = null;

  if (pdfBytes) {
    renderSource = "pdf";
    await page.goto(baseUrl + "/pdf-renderer.html", { waitUntil: "load", timeout: 25000 });
    const ok = await page.waitForFunction(
      () => window.__PDF_PNG_READY === true || Boolean(window.__PDF_PNG_ERROR),
      undefined,
      { timeout: 20000 }
    ).then(() => true).catch(() => false);
    const rendered = ok
      ? await page.evaluate(() => ({
          err: window.__PDF_PNG_ERROR || "",
          dataUrl: window.__PDF_PNG_DATA_URL || "",
          w: window.__PDF_PNG_WIDTH || 0,
          h: window.__PDF_PNG_HEIGHT || 0,
        })).catch(() => ({}))
      : {};
    const err = rendered.err || (ok ? "" : "PDF 渲染超时");
    if (!err && typeof rendered.dataUrl === "string" && rendered.dataUrl.startsWith("data:image/png;base64,")) {
      const candidate = Buffer.from(rendered.dataUrl.slice("data:image/png;base64,".length), "base64");
      if (candidate.length > 0 && rendered.w > 0 && rendered.h > 0) {
        pngBuffer = candidate;
        width = rendered.w;
        height = rendered.h;
      }
    }
    if (!pngBuffer) {
      throw new Error("PDF 渲染失败（禁止回退到在线简历排版覆盖 PDF）：" + err);
    }
  } else {
    renderSource = "html";
    await page.cdp("Emulation.setDeviceMetricsOverride", {
      width: 960,
      height: 1400,
      deviceScaleFactor: 2,
      mobile: false,
    }).catch(() => {});
    await page.goto(baseUrl + "/print.html", { waitUntil: "load", timeout: 25000 });
    await page.waitForFunction(() => window.__RESUME_READY === true, undefined, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(300);
    const rect = await page.evaluate(() => {
      const el = document.getElementById("sheet");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) };
    });
    const shot = await page.cdp("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      ...(rect ? { clip: { ...rect, scale: 2 } } : {}),
    });
    pngBuffer = Buffer.from(shot.data, "base64");
    width = rect ? rect.width * 2 : 1640;
    height = rect ? rect.height * 2 : 2240;
  }

  if (!pngBuffer) {
    throw new Error("图片简历渲染失败，请直接上传 PNG/JPG 图片或检查 PDF 文件");
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, pngBuffer);
  console.log("RESULT_JSON:" + JSON.stringify({ ok: true, path: outFile, bytes: pngBuffer.length, width, height, renderSource }));
} finally {
  if (task) await task.finish({ keep: [] }).catch(() => {});
  await closeServer();
}
