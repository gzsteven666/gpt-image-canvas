import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const sharp = require("sharp");
const { Hono } = require("hono");
const baseline = "e7c6c74";
const rounds = 9;
const hits = 12;

async function makeApp(base) {
  const app = new Hono();
  const suffix = "?" + baseline;
  const hooks = base && registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith(suffix) && specifier.endsWith("/assets/preview.js")) {
        specifier += suffix;
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.endsWith(suffix)) return next(url, context);
      const path = new URL(url).pathname.split("/apps/api/dist/")[1].replace(/\.js$/, ".ts");
      const source = execFileSync("git", ["show", `${baseline}:apps/api/src/${path}`], { cwd: root, encoding: "utf8" });
      return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
    }
  });
  try {
    const routes = await import("../apps/api/dist/server/routes/assets.js" + (base ? suffix : ""));
    routes.registerAssetRoutes(app);
    return app;
  } finally {
    if (hooks) hooks.deregister();
  }
}

for (const dir of [root, join(root, "apps/api"), process.cwd()]) {
  assert.ok(!existsSync(resolve(dir, ".env")), "Run only in a checkout without .env files");
}
mkdirSync(join(root, ".codex-temp"), { recursive: true });
const dir = process.env.DATA_DIR = mkdtempSync(join(root, ".codex-temp/preview-bench-"));
const { db } = await import("../apps/api/dist/infrastructure/database.js");
try {
  const { assets } = await import("../apps/api/dist/infrastructure/schema.js");
  const { LocalAssetStorageAdapter } = await import("../apps/api/dist/infrastructure/storage/asset-storage.js");
  const width = 2048;
  const height = 1536;
  const raw = Buffer.alloc(width * height * 3);
  let seed = 42;
  for (let i = 0; i < raw.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raw[i] = seed >>> 24;
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const expected = await sharp(png).resize(256).webp({ quality: 78, effort: 4 }).toBuffer();
  writeFileSync(join(dir, "assets/bench.png"), png);
  db.insert(assets).values({
    id: "bench", fileName: "bench.png", relativePath: "assets/bench.png", mimeType: "image/png",
    width, height, createdAt: "2026-01-01T00:00:00Z"
  }).run();
  const arms = [
    { name: baseline, app: await makeApp(true), cold: [], warm: [] },
    { name: "dist", app: await makeApp(false), cold: [], warm: [] }
  ];
  console.log({ node: process.version, sharp: sharp.versions.sharp, width, height, png: png.length, webp: expected.length, rounds, hits });
  const cache = join(dir, "asset-previews");
  function clearCache() {
    for (const name of readdirSync(cache)) rmSync(join(cache, name));
  }

  async function request(app) {
    const start = performance.now();
    const response = await app.request("/api/assets/bench/preview?width=256");
    const body = Buffer.from(await response.arrayBuffer());
    const ms = performance.now() - start;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.ok(body.equals(expected), "preview mismatch");
    return ms;
  }

  const local = LocalAssetStorageAdapter.prototype;
  const get = local.getObject;
  let bytes = 0;
  local.getObject = async function (input) {
    const data = await get.call(this, input);
    bytes += data.length;
    return data;
  };
  try {
    for (const arm of arms) {
      clearCache();
      bytes = 0;
      await request(arm.app);
      assert.equal(bytes, png.length);
      bytes = 0;
      await request(arm.app);
      console.log(arm.name, "original bytes per warm request:", bytes);
      assert.equal(bytes, arm.name === baseline ? png.length : 0);
    }
  } finally {
    local.getObject = get;
  }

  for (let round = 0; round < rounds; round++) {
    for (const arm of round % 2 ? arms.toReversed() : arms) {
      clearCache();
      arm.cold.push(await request(arm.app));
      let sum = 0;
      for (let i = 0; i < hits; i++) sum += await request(arm.app);
      arm.warm.push(sum / hits);
    }
  }
  console.log("Hono in-process, serial ms/request. Cold = empty preview cache, not cold OS cache. No network/browser.");
  for (const phase of ["cold", "warm"]) {
    const medians = arms.map((arm) => {
      const times = arm[phase].toSorted((a, b) => a - b);
      const median = times[Math.floor(rounds / 2)];
      console.log(phase, arm.name, "median/min/max", ...[median, times[0], times.at(-1)].map((n) => n.toFixed(3)));
      return median;
    });
    console.log(phase, "median change %", ((medians[1] / medians[0] - 1) * 100).toFixed(1));
  }
  console.log(rounds * arms.length * (hits + 1), "timed responses matched; 0 failures");
} finally {
  db.$client.close();
  rmSync(dir, { recursive: true, maxRetries: 3 });
}
