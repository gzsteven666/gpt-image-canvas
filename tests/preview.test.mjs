import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Hono } = require("hono");
const sharp = require("sharp");
for (const dir of [root, join(root, "apps/api"), process.cwd()]) {
  assert.ok(!existsSync(resolve(dir, ".env")), "Run only in a checkout without .env files");
}
mkdirSync(join(root, ".codex-temp"), { recursive: true });
const dir = process.env.DATA_DIR = mkdtempSync(join(root, ".codex-temp/preview-test-"));
const { db } = await import("../apps/api/dist/infrastructure/database.js");
after(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, maxRetries: 3 });
});
const { assets, storageConfigs } = await import("../apps/api/dist/infrastructure/schema.js");
const { CosAssetStorageAdapter, LocalAssetStorageAdapter } = await import("../apps/api/dist/infrastructure/storage/asset-storage.js");
const { parsePreviewWidth } = await import("../apps/api/dist/domain/assets/preview.js");
const { registerAssetRoutes } = await import("../apps/api/dist/server/routes/assets.js");
const app = new Hono();
registerAssetRoutes(app);

const createdAt = "2026-01-01T00:00:00Z";
const width = 640;
const height = 320;
const png = (background) => sharp({ create: { width, height, channels: 3, background } })
  .png({ compressionLevel: 0 }).toBuffer();
const red = await png("#ff0000");
const blue = await png("#0000ff");

async function asset(id, bytes = red, extra = {}) {
  const fileName = encodeURIComponent(id) + ".png";
  const relativePath = `assets/${fileName}`;
  const path = join(dir, relativePath);
  await writeFile(path, bytes);
  db.insert(assets).values({ id, fileName, relativePath, width, height, mimeType: "image/png", createdAt, ...extra }).run();
  return path;
}

function request(id, size = 256, init) {
  return app.request(`/api/assets/${encodeURIComponent(id)}/preview?width=${encodeURIComponent(size)}`, init);
}

async function preview(id, size) {
  const response = await request(id, size);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/webp");
  return Buffer.from(await response.arrayBuffer());
}

test("every integer width maps to the smallest supported bucket; invalid inputs fail before lookup", async () => {
  for (let n = 1; n <= 1024; n++) {
    const expected = n <= 256 ? 256 : n <= 512 ? 512 : 1024;
    assert.deepEqual(parsePreviewWidth(String(n).padStart(5, "0")), { ok: true, width: expected });
  }
  for (const invalid of ["", "0", "-1", "1.5", "1e2", " 1", "256\n", "1025", "9".repeat(350)]) {
    assert.equal((await request("absent", invalid)).status, 400, invalid);
  }
  await asset("sizes");
  for (const n of [1, 256, 257, 512, 513, 1024]) {
    const info = await sharp(await preview("sizes", n)).metadata();
    const expected = n <= 256 ? 256 : n <= 512 ? 512 : width;
    assert.deepEqual([info.format, info.width, info.height], ["webp", expected, expected / 2]);
  }
});

test("warm requests skip original reads while concurrent misses return complete images", async (t) => {
  await asset("hot");
  const reads = t.mock.method(LocalAssetStorageAdapter.prototype, "getObject");
  const renders = t.mock.method(sharp.prototype, "toBuffer");
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => preview("hot", 255 + i % 2)));
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(renders.mock.callCount(), 1);
  reads.mock.resetCalls();
  const hit = await preview("hot", 256);
  for (const bytes of results) assert.deepEqual(bytes, hit);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(renders.mock.callCount(), 1);
  assert.match((await request("hot")).headers.get("cache-control"), /no-cache|no-store/);
});

test("aborting one request does not cancel the same preview for another caller", async (t) => {
  await asset("abort");
  const controller = new AbortController();
  const get = LocalAssetStorageAdapter.prototype.getObject;
  const reads = t.mock.method(LocalAssetStorageAdapter.prototype, "getObject", async function (input) {
    controller.abort();
    return get.call(this, input);
  });
  const [first, other] = await Promise.allSettled([
    request("abort", 256, { signal: controller.signal }),
    preview("abort")
  ]);
  assert.ok(controller.signal.aborted);
  if (first.status === "rejected") assert.equal(first.reason.name, "AbortError");
  assert.equal(other.status, "fulfilled");
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(other.value, await preview("abort"));
});

test("failed processing can be retried for the same source version", async (t) => {
  await asset("retry");
  const render = t.mock.method(sharp.prototype, "toBuffer");
  render.mock.mockImplementationOnce(async () => { throw new Error("transient failure"); });
  const isolated = new Hono();
  isolated.onError(() => new Response(null, { status: 500 }));
  registerAssetRoutes(isolated);
  assert.equal((await isolated.request("/api/assets/retry/preview?width=256")).status, 500);
  assert.equal((await sharp(await preview("retry")).metadata()).width, 256);
  assert.equal(render.mock.callCount(), 2);
});

test("only a matching preview returns a bodyless 304 with private cache headers", async (t) => {
  const path = await asset("conditional");
  const first = await request("conditional");
  const tag = first.headers.get("etag");
  assert.match(tag, /^"[^"]+"$/);
  const check = (value, size = 256) => request("conditional", size, { headers: { "If-None-Match": value } });
  const reads = t.mock.method(LocalAssetStorageAdapter.prototype, "getObject");
  for (const value of [tag, `"old", W/${tag}, "other"`, "*"]) {
    const hit = await check(value, 255);
    assert.equal(hit.status, 304);
    assert.equal(hit.body, null);
    assert.equal(hit.headers.get("etag"), tag);
    assert.equal(hit.headers.get("cache-control"), "private, no-cache");
  }
  const miss = await check('"other"');
  assert.equal(miss.status, 200);
  assert.deepEqual(await miss.arrayBuffer(), await first.arrayBuffer());
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await check("*", 0)).status, 400);
  const larger = await check(tag, 512);
  assert.equal(larger.status, 200);
  assert.notEqual(larger.headers.get("etag"), tag);
  await writeFile(path, blue);
  const replaced = await check(tag);
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.headers.get("etag"), tag);
  const pixels = await sharp(Buffer.from(await replaced.arrayBuffer())).raw().toBuffer();
  assert.ok(pixels[2] > 240 && pixels[0] < 15);
  await rm(path);
  assert.equal((await check(replaced.headers.get("etag"))).status, 404);
  assert.equal((await check("*")).status, 404);
});

test("IDs with colliding cache prefixes stay independent and truncated previews regenerate", async () => {
  await asset("pair.a", red);
  await asset("pair_a", blue);
  const expected = await preview("pair.a");
  assert.notDeepEqual(await preview("pair_a"), expected);
  const cache = join(dir, "asset-previews");
  for (const name of await readdir(cache)) {
    if (name.startsWith("pair_a-")) await writeFile(join(cache, name), expected.subarray(0, 16));
  }
  assert.deepEqual(await preview("pair.a"), expected);
});

test("a RIFF length tag alone does not make a cached file a valid WebP", async () => {
  await asset("malformed");
  const expected = await preview("malformed");
  const directory = join(dir, "asset-previews");
  const name = (await readdir(directory)).find(entry => entry.startsWith("malformed-"));
  const tag = (await request("malformed")).headers.get("etag");
  for (const length of [16, 28, expected.length]) {
    const broken = Buffer.alloc(length);
    broken.write("RIFF");
    broken.writeUInt32LE(length - 8, 4);
    broken.write("WEBP", 8);
    await writeFile(join(directory, name), broken);
    assert.equal((await request("malformed", 256, { headers: { "If-None-Match": tag } })).status, 304);
    assert.deepEqual(await readFile(join(directory, name)), expected);
    assert.deepEqual(await preview("malformed"), expected);
  }
});

test("overwrites and replacements preserve current pixels even with the same length and mtime", async () => {
  assert.equal(red.length, blue.length);
  const path = await asset("version");
  const time = 1700000000;
  await utimes(path, time, time);
  for (let i = 0; i < 12; i++) {
    if (i) {
      const target = i % 3 === 0 ? path + ".new" : path;
      await writeFile(target, i % 2 ? blue : red);
      await utimes(target, time, time);
      if (target !== path) await rename(target, path);
    }
    for (const size of [256, 512]) {
      const pixels = await sharp(await preview("version", size)).raw().toBuffer();
      assert.ok(i % 2 ? pixels[2] > 240 && pixels[0] < 15 : pixels[0] > 240 && pixels[2] < 15, `step ${i}, width ${size}`);
    }
  }
});

test("a replacement and other widths never join an older in-flight preview", async (t) => {
  const path = await asset("overlap");
  const get = LocalAssetStorageAdapter.prototype.getObject;
  const reads = t.mock.method(LocalAssetStorageAdapter.prototype, "getObject");
  let fresh;
  reads.mock.mockImplementationOnce(async function (input) {
    const original = await get.call(this, input);
    await writeFile(path + ".new", blue);
    await rename(path + ".new", path);
    fresh = await Promise.all([preview("overlap", 256), preview("overlap", 512)]);
    return original;
  });
  assert.equal((await request("overlap")).status, 404);
  assert.equal(reads.mock.callCount(), 3);
  for (const [index, bytes] of fresh.entries()) {
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, [256, 512][index]);
    assert.ok(data[2] > 240 && data[0] < 15);
  }
});

test("a warm preview cannot outlive its row, valid path or local file", async () => {
  const path = await asset("removed");
  await preview("removed");
  await rm(path);
  assert.equal((await request("removed")).status, 404);
  await writeFile(path, blue);
  await preview("removed");
  for (const invalid of ["assets", "assets/../outside.png", "../outside.png", "assets-other/removed.png"]) {
    db.$client.prepare("UPDATE assets SET relative_path = ? WHERE id = 'removed'").run(invalid);
    assert.equal((await request("removed")).status, 404);
  }
  db.$client.prepare("DELETE FROM assets WHERE id = 'removed'").run();
  assert.equal((await request("removed")).status, 404);
});

test("a linked directory cannot redirect a valid row outside assets", async () => {
  await asset("linked");
  await preview("linked");
  mkdirSync(join(dir, "outside"));
  await writeFile(join(dir, "outside/linked.png"), blue);
  await symlink(join(dir, "outside"), join(dir, "assets/link"), "junction");
  db.$client.prepare("UPDATE assets SET relative_path = 'assets/link/linked.png' WHERE id = 'linked'").run();
  assert.equal((await request("linked")).status, 404);
});

test("redirected preview directories never receive image data", async () => {
  await asset("redirect");
  const cache = join(dir, "asset-previews");
  const target = join(dir, "redirected");
  mkdirSync(target);
  await rename(cache, cache + ".original");
  try {
    await symlink(target, cache, "junction");
    await preview("redirect");
    assert.deepEqual(await readdir(target), []);
  } finally {
    await rm(cache, { force: true });
    await rename(cache + ".original", cache);
  }
});

test("a row deleted while the original is read cannot publish a successful response", async (t) => {
  await asset("race");
  const get = LocalAssetStorageAdapter.prototype.getObject;
  t.mock.method(LocalAssetStorageAdapter.prototype, "getObject", async function (input) {
    const bytes = await get.call(this, input);
    db.$client.prepare("DELETE FROM assets WHERE id = 'race'").run();
    return bytes;
  });
  assert.equal((await request("race")).status, 404);
  assert.ok(!(await readdir(join(dir, "asset-previews"))).some((name) => name.startsWith("race-")));
});

test("missing local data uses the cloud response, never stale preview bytes", async (t) => {
  db.insert(storageConfigs).values({
    id: "cos", provider: "cos", enabled: 1, secretId: "stub", secretKey: "stub",
    bucket: "test", region: "test", createdAt, updatedAt: createdAt
  }).run();
  const path = await asset("cloud", red, {
    cloudProvider: "cos", cloudStatus: "uploaded", cloudBucket: "test", cloudRegion: "test", cloudObjectKey: "cloud.png"
  });
  const cloud = t.mock.method(CosAssetStorageAdapter.prototype, "getObject", async () => blue);
  const old = await preview("cloud");
  await rm(path);
  const current = await preview("cloud");
  assert.equal(cloud.mock.callCount(), 1);
  assert.notDeepEqual(current, old);
  assert.deepEqual(await readFile(path), blue);
  assert.deepEqual(await preview("cloud"), current);
});
