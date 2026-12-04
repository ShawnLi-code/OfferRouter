#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BINARIES_DIR = path.join(PROJECT_ROOT, "src-tauri", "binaries");

function parseArgs(argv) {
  const out = {
    target: "",
    nodeVersion: process.env.OFFERROUTER_NODE_VERSION || "24.14.1",
    useLocal: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--target" && argv[i + 1]) out.target = argv[++i];
    else if (argv[i] === "--node-version" && argv[i + 1]) out.nodeVersion = argv[++i];
    else if (argv[i] === "--use-local") out.useLocal = true;
  }
  return out;
}

function detectHostTriple() {
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
}

function mapTripleToNodeDist(triple) {
  const map = {
    "x86_64-pc-windows-msvc": { dist: "win-x64", ext: "zip", binSub: "node.exe", isWin: true },
    "aarch64-pc-windows-msvc": { dist: "win-arm64", ext: "zip", binSub: "node.exe", isWin: true },
    "aarch64-apple-darwin": { dist: "darwin-arm64", ext: "tar.gz", binSub: "bin/node", isWin: false },
    "x86_64-apple-darwin": { dist: "darwin-x64", ext: "tar.gz", binSub: "bin/node", isWin: false },
    "x86_64-unknown-linux-gnu": { dist: "linux-x64", ext: "tar.gz", binSub: "bin/node", isWin: false },
    "aarch64-unknown-linux-gnu": { dist: "linux-arm64", ext: "tar.gz", binSub: "bin/node", isWin: false },
  };
  const info = map[triple];
  if (!info) {
    throw new Error(`Unsupported target triple for Node sidecar: ${triple}`);
  }
  return info;
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const ab = await res.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(ab));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const triple = args.target || detectHostTriple();
  const info = mapTripleToNodeDist(triple);
  fs.mkdirSync(BINARIES_DIR, { recursive: true });
  const destBin = path.join(BINARIES_DIR, `offerrouter-node-${triple}${info.isWin ? ".exe" : ""}`);

  if (args.useLocal) {
    fs.copyFileSync(process.execPath, destBin);
    if (!info.isWin) fs.chmodSync(destBin, 0o755);
    console.log(`Copied local Node (${process.version}) -> ${destBin}`);
    return;
  }

  const ver = String(args.nodeVersion).replace(/^v/, "");
  const folder = `node-v${ver}-${info.dist}`;
  const archiveName = `${folder}.${info.ext}`;
  const url = `https://nodejs.org/dist/v${ver}/${archiveName}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-sidecar-"));
  const archivePath = path.join(tmpDir, archiveName);

  try {
    console.log(`Downloading Node v${ver} sidecar from ${url} ...`);
    await downloadFile(url, archivePath);
    if (info.ext === "zip") {
      if (process.platform === "win32") {
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`,
          ],
          { stdio: "inherit" }
        );
      } else {
        execFileSync("unzip", ["-q", "-o", archivePath, "-d", tmpDir], { stdio: "inherit" });
      }
    } else {
      execFileSync("tar", ["-xzf", archivePath, "-C", tmpDir], { stdio: "inherit" });
    }

    const extractedBin = path.join(tmpDir, folder, info.binSub);
    if (!fs.existsSync(extractedBin)) {
      throw new Error(`Extracted Node binary not found at ${extractedBin}`);
    }
    fs.copyFileSync(extractedBin, destBin);
    if (!info.isWin) fs.chmodSync(destBin, 0o755);
    const sizeMb = (fs.statSync(destBin).size / (1024 * 1024)).toFixed(1);
    console.log(`Prepared sidecar (${sizeMb} MB) -> ${destBin}`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
