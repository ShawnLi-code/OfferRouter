#!/usr/bin/env node
// OfferRouter V1 offline governance verification.
// Runs syntax checks, V1 core behavior tests, the existing Node suite, and the
// new Rust production API/DB integration tests against isolated data only.
// No network, credentials, browser automation, real delivery, or user data.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_RUST = process.argv.includes("--skip-rust");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "offerrouter-verify-v1-"));
const cleanups = [sandbox];

function log(message) {
  process.stdout.write(`[verify:v1] ${message}\n`);
}

function run(label, command, args, extraEnv = {}) {
  log(`RUN ${label}: ${command} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  const res = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      OFFERROUTER_BASELINE_FIXTURE: "",
      OFFERROUTER_DATA_DIR: path.join(sandbox, "data"),
      BOSS_ROUTER_DATA_DIR: path.join(sandbox, "data"),
      ROUTER_DB_PATH: path.join(sandbox, "data", "router.db"),
      ...extraEnv,
    },
  });
  if (res.error) {
    log(`FAIL ${label}: ${res.error.message}`);
    return 1;
  }
  const code = res.status ?? 1;
  if (code !== 0) {
    log(`FAIL ${label} (exit ${code})`);
    return code;
  }
  log(`PASS ${label} (exit 0)`);
  return 0;
}

function fail(code) {
  process.exitCode = code || 1;
}

try {
  fs.mkdirSync(path.join(sandbox, "data"), { recursive: true });

  const syntaxTargets = [
    "public/app.js",
    "src/server.mjs",
    "src/db.mjs",
    "src/platform-sync.mjs",
    "src/ego-worker.mjs",
    "scripts/offer-gate.mjs",
    "scripts/offer-copy.mjs",
    "scripts/verify-v1.mjs",
  ];
  for (const rel of syntaxTargets) {
    const code = run(`syntax ${rel}`, process.execPath, ["--check", rel]);
    if (code !== 0) {
      fail(code);
      throw new Error(`syntax check failed: ${rel}`);
    }
  }

  const nodeBehavior = run("V1 core behavior (gate process)", process.execPath, [
    "--test",
    "tests/v1-core-behavior.test.mjs",
  ]);
  if (nodeBehavior !== 0) {
    fail(nodeBehavior);
    throw new Error("V1 Node behavior tests failed");
  }

  const testFiles = fs
    .readdirSync(path.join(ROOT, "tests"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => path.join("tests", name));
  const fullNode = run("existing Node suite", process.execPath, ["--test", ...testFiles]);
  if (fullNode !== 0) {
    fail(fullNode);
    throw new Error("existing Node suite failed");
  }

  if (SKIP_RUST) {
    log("SKIP Rust core behavior (explicit --skip-rust)");
  } else {
    const rustBehavior = run(
      "V1 core behavior (Rust production API/DB)",
      "cargo",
      [
        "test",
        "--locked",
        "--offline",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "--test",
        "v1_core_behavior",
        "--",
        "--test-threads=1",
      ]
    );
    if (rustBehavior !== 0) {
      fail(rustBehavior);
      throw new Error("V1 Rust behavior tests failed");
    }
  }

  log("PASS all phases (exit 0)");
  process.exitCode = 0;
} catch (err) {
  log(`STOP: ${err.message}`);
  if (!process.exitCode) process.exitCode = 1;
} finally {
  for (const dir of cleanups) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}
