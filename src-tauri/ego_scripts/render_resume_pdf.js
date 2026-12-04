const fs = await import("node:fs");
const path = await import("node:path");
const profileId = __ARGS__.profileId || "Profile 1";
const outFile = __ARGS__.outputPath;
const resumePrintHtml = String(__ARGS__.resumePrintHtml || "");
const printData = __ARGS__.printData || null;

const task = await taskSpace("boss-pdf-" + Date.now(), { profileId });
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  const injectedHtml = resumePrintHtml.replace(
    "<head>",
    `<head><script>window.__RESUME_PRINT_DATA__ = ${JSON.stringify(printData)};</script>`
  );
  await page.setContent(injectedHtml, { waitUntil: "load", timeout: 15000 });
  await page.waitForFunction(() => window.__RESUME_READY === true, undefined, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  const pdfRes = await page.cdp("Page.printToPDF", {
    printBackground: true,
    preferCSSPageSize: true,
    marginTop: 0.35,
    marginBottom: 0.35,
    marginLeft: 0.35,
    marginRight: 0.35,
  });
  const buf = Buffer.from(pdfRes.data, "base64");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, buf);
  console.log("RESULT_JSON:" + JSON.stringify({ ok: true, path: outFile, bytes: buf.length }));
} finally {
  await task.finish({ keep: [] }).catch(() => {});
}
