import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Hono } = requireApi("hono");
const sharp = requireApi("sharp");
const Database = requireApi("better-sqlite3");
const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dataDir = mkdtempSync(join(root, "inpaint-"));
const originalEnv = process.env;
process.env = {
  NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  DATA_DIR: dataDir,
  OPENAI_API_KEY: "inpaint-test-credential",
  OPENAI_BASE_URL: "https://images.invalid/v1"
};
mock.method(requireApi("dotenv"), "config", () => ({ parsed: {} }));
const calls = [];
let respond;
mock.method(globalThis, "fetch", async (url, init) => {
  if (url === "data:,") return new Response();
  const request = new Request(url, init);
  calls.push(request);
  return respond();
});

const legacy = new Database(join(dataDir, "gpt-image-canvas.sqlite"));
legacy.exec(`
  CREATE TABLE generation_records (
    id TEXT PRIMARY KEY, mode TEXT, prompt TEXT, effective_prompt TEXT, preset_id TEXT,
    width INTEGER, height INTEGER, quality TEXT, output_format TEXT, count INTEGER,
    status TEXT, error TEXT, reference_asset_id TEXT, created_at TEXT
  );
  INSERT INTO generation_records (id, mode, status) VALUES ('old', 'edit', 'failed');
`);
legacy.close();
const { registerImageRoutes } = await import("../apps/api/dist/server/routes/images.js");
const { db, closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
const { readGenerationHistory } = await import("../apps/api/dist/domain/generation/records.js");
const { readStoredAsset } = await import("../apps/api/dist/domain/generation/image-generation.js");
const { shutdownGenerationTaskManager } = await import("../apps/api/dist/domain/generation/generation-tasks.js");
const { cleanupAssets } = await import("../apps/api/dist/domain/assets/asset-cleanup.js");
const app = new Hono();
registerImageRoutes(app);
after(async () => {
  await shutdownGenerationTaskManager();
  closeDatabase();
  mock.restoreAll();
  process.env = originalEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

const image = (width, alpha) => sharp({ create: { width, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha } } });
const original = await image(2, 1).removeAlpha().png().toBuffer();
const png = await sharp(Buffer.from([0, 0, 0, 0, 255, 255, 255, 255]), {
  raw: { width: 2, height: 1, channels: 4 }
}).png().toBuffer();
const input = (bytes, format = "png") => ({ dataUrl: "data:image/" + format + ";base64," + bytes.toString("base64") });
const mask = input(png);
const payload = { prompt: "replace left pixel", size: { width: 1024, height: 1024 } };
const edit = { ...payload, referenceImages: [input(original)] };
const success = () => Response.json({ data: [{ b64_json: original.toString("base64") }] });
beforeEach(() => {
  calls.length = 0;
  respond = success;
  delete process.env.OPENAI_IMAGE_ENDPOINT;
});

async function post(body, status = 200, mode = "edit") {
  const response = await app.request("/api/images/" + mode, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  if (response.ok && status !== 200) await finished((await response.json()).record.id);
  assert.equal(response.status, status);
  return response.json();
}

async function finished(id) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { record } = await (await app.request("/api/generations/" + id)).json();
    if (record.completedAt) return record;
    await setImmediate();
  }
  assert.fail("Generation did not finish");
}

const getMask = (id) => app.request("/api/generations/" + id + "/mask");

test("legacy edits have no mask; normal editing and generation keep their original transports", async () => {
  assert.ok(!readGenerationHistory().find((row) => row.id === "old").hasMask);
  assert.equal((await getMask("old")).status, 404);
  for (const [mode, body] of [["edit", edit], ["generate", payload]]) {
    const { record } = await post(body, 200, mode);
    assert.ok(!record.hasMask);
    assert.equal((await finished(record.id)).status, "succeeded");
    assert.equal((await getMask(record.id)).status, 404);
  }
  assert.equal((await calls[0].formData()).has("mask"), false);
  assert.equal((await calls[1].json()).prompt, payload.prompt);
});

test("invalid masks and incompatible endpoints never submit a generation", async () => {
  const count = () => db.$client.prepare("SELECT count(*) FROM generation_records").pluck().get();
  const before = count();
  const almostTransparent = await sharp(new Uint16Array([0, 0, 0, 1, 0, 0, 0, 65535]), {
    raw: { width: 2, height: 1, channels: 4 }
  }).toColourspace("rgb16").png().toBuffer();
  for (const bad of [
    null, {}, { dataUrl: "data:image/png;base64," }, { dataUrl: mask.dataUrl + "!" },
    { dataUrl: mask.dataUrl.replace("image/png", "image/jpeg") }, input(Buffer.from("not png")),
    input(await image(2, 0).webp().toBuffer()), input(original), input(await image(2, 1).png().toBuffer()),
    input(await image(2, 0).png().toBuffer()), input(await image(2, 0.5).png().toBuffer()), input(await image(3, 0).png().toBuffer()),
    input(Buffer.alloc(4 * 1024 * 1024)), input(png.subarray(0, 45)), input(png.subarray(0, -1)), input(almostTransparent)
  ]) {
    assert.equal((await post({ ...edit, mask: bad }, 400)).error.code, "invalid_mask");
  }
  for (const referenceImages of [[], [input(original), input(original)]]) {
    assert.equal((await post({ ...payload, mask, referenceImages }, 400)).error.code, "invalid_mask");
  }
  const wide = input(await image(8193, 0).png().toBuffer());
  assert.equal((await post({ ...payload, mask: wide, referenceImages: [wide] }, 400)).error.code, "invalid_mask");
  const broken = input(original.subarray(0, -1));
  assert.equal((await post({ ...payload, mask, referenceImages: [broken] }, 400)).error.code, "invalid_mask");
  assert.equal((await post({ ...payload, mask }, 400, "generate")).error.code, "invalid_mask");
  assert.equal((await post({ ...edit, mask, providerSourceId: "codex" }, 400)).error.code, "unsupported_mask");
  process.env.OPENAI_IMAGE_ENDPOINT = "chat-completions";
  assert.equal((await post({ ...edit, mask }, 400)).error.code, "unsupported_mask");
  assert.equal(count(), before);
  assert.equal(calls.length, 0);
});

for (const target of ["source", "mask"]) {
  test(`a bad IDAT CRC in the ${target} rejects the edit before submission`, async () => {
    const damaged = Buffer.from(target === "source" ? original : png);
    const idat = damaged.indexOf("IDAT");
    assert.ok(idat > 0);
    const crc = idat + 4 + damaged.readUInt32BE(idat - 4);
    damaged[crc] ^= 1;
    const body = target === "source"
      ? { ...payload, referenceImages: [input(damaged)], mask }
      : { ...edit, mask: input(damaged) };
    assert.equal((await post(body, 400)).error.code, "invalid_mask");
    assert.equal(calls.length, 0);
  });
}

test("masked edits preserve JPEG bytes when EXIF orientation is normal", async () => {
  const jpeg = await image(2, 1).withMetadata({ orientation: 1 }).jpeg().toBuffer();
  const body = { ...payload, referenceImage: input(jpeg, "jpeg"), mask };
  assert.equal((await finished((await post(body)).record.id)).status, "succeeded");
  const form = await calls[0].formData();
  assert.deepEqual(Buffer.from(await form.get("image").arrayBuffer()), jpeg);
  assert.deepEqual(Buffer.from(await form.get("mask").arrayBuffer()), png);
});

test("EXIF 6 edits align image pixels with the displayed mask and reuse the original JPEG", async () => {
  const half = (background) => ({ create: { width: 32, height: 32, channels: 3, background } });
  const jpeg = await sharp(half("red")).extend({ right: 32, background: "blue" })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const portrait = await sharp(half("black")).ensureAlpha()
    .extend({ top: 32, background: "transparent" }).png().toBuffer();
  const body = { ...payload, mask: input(portrait) };
  const referenceImage = input(jpeg, "jpeg");
  respond = () => calls.length === 1
    ? Response.json({ error: { message: "Slow down" } }, { status: 429, headers: { "Retry-After": "0" } })
    : success();
  const first = await finished((await post({ ...body, referenceImage })).record.id);
  assert.equal(first.status, "succeeded");
  const id = first.referenceAssetId;
  assert.deepEqual((await readStoredAsset(id)).bytes, jpeg);
  for (const reuse of [{ referenceAssetIds: [id] }, { referenceAssetId: id, referenceImage }]) {
    const record = await finished((await post({ ...body, ...reuse })).record.id);
    assert.equal(record.status, "succeeded");
    assert.deepEqual(record.referenceAssetIds, [id]);
  }
  assert.equal(calls.length, 4);
  let sent;
  for (const request of calls) {
    const form = await request.formData();
    assert.deepEqual(Buffer.from(await form.get("mask").arrayBuffer()), portrait);
    const bytes = Buffer.from(await form.get("image").arrayBuffer());
    sent ??= bytes;
    assert.deepEqual(bytes, sent);
  }
  const { data, info } = await sharp(sent).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [32, 64]);
  assert.ok(data[0] > 240 && data[2] < 15);
  assert.ok(data.at(-3) < 15 && data.at(-1) > 240);
  assert.deepEqual((await readStoredAsset(id)).bytes, jpeg);
  const mismatch = { ...body, referenceAssetId: id, referenceImage: input(sent, (await sharp(sent).metadata()).format) };
  assert.equal((await post(mismatch, 400)).error.code, "invalid_mask");
  assert.equal(calls.length, 4);
});

test("unsupported providers reject masked edits even outside the queue", async () => {
  const { parseEditPayload } = await import("../apps/api/dist/server/http/validation.js");
  const { createOpenAIImageProvider } = await import("../apps/api/dist/infrastructure/providers/image-provider.js");
  const { createCodexImageProvider } = await import("../apps/api/dist/infrastructure/providers/codex-image-provider.js");
  const parsed = await parseEditPayload({ ...edit, mask });
  assert.ok(parsed.ok);
  const config = { baseURL: "https://unsupported.invalid", timeoutMs: 5000 };
  const chat = createOpenAIImageProvider({ ...config, apiKey: "test", model: "test", endpointMode: "chat-completions" });
  const codex = createCodexImageProvider({ ...config, getSession: () => assert.fail("Unexpected login") });
  for (const provider of [chat, codex]) {
    await assert.rejects(provider.edit(parsed.value), { code: "unsupported_mask", status: 400 });
  }
  assert.equal(calls.length, 0);
});

test("a rate-limited retry sends the same PNG, even when source dimensions differ from requested output", async () => {
  respond = () => calls.length === 1
    ? Response.json({ error: { message: "Slow down" } }, { status: 429, headers: { "Retry-After": "0" } })
    : success();
  const record = await finished((await post({ ...edit, mask })).record.id);
  assert.equal(record.status, "succeeded");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const form = await call.formData();
    assert.deepEqual(Buffer.from(await form.get("mask").arrayBuffer()), png);
  }
  const mixed = { ...edit, mask, referenceAssetIds: record.referenceAssetIds, referenceImages: [mask] };
  assert.equal((await post(mixed, 400)).error.code, "invalid_mask");
  assert.equal(calls.length, 2);
});

test("failed edits keep their PNG for history, retries and deletion without adding an asset", async () => {
  respond = () => Response.json({ error: { message: process.env.OPENAI_API_KEY + " " + mask.dataUrl } }, { status: 400 });
  const { record } = await post({ ...edit, mask, clientRequestId: "masked" });
  assert.equal(record.hasMask, true);
  const failed = await finished(record.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.hasMask, true);
  assert.equal(failed.referenceAssetIds.length, 1);
  const history = readGenerationHistory();
  assert.equal(history.find((row) => row.id === record.id).hasMask, true);
  assert.doesNotMatch(JSON.stringify([record, failed, history]), /inpaint-test-credential|base64|iVBOR/);
  const response = await getMask(record.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  const saved = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(saved, png);
  respond = success;
  const retry = { ...payload, referenceAssetIds: failed.referenceAssetIds, mask: input(saved), clientRequestId: "retry" };
  const retried = await finished((await post(retry)).record.id);
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.hasMask, true);
  assert.deepEqual(retried.referenceAssetIds, failed.referenceAssetIds);
  assert.deepEqual((await post(retry)).record, retried);
  assert.equal(calls.length, 2);
  for (const request of calls) {
    assert.equal(request.url, "https://images.invalid/v1/images/edits");
    assert.match(request.headers.get("Content-Type"), /^multipart\/form-data;/);
    const form = await request.formData();
    const files = [...form.getAll("image"), ...form.getAll("image[]")];
    assert.equal(files.length, 1);
    assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), original);
    assert.equal(form.getAll("mask").length, 1);
    assert.equal(form.get("mask").type, "image/png");
    assert.deepEqual(Buffer.from(await form.get("mask").arrayBuffer()), png);
  }
  const result = cleanupAssets({ kind: "gallery", ids: [retried.outputs[0].id] });
  assert.deepEqual(result.deletedAssetIds, [retried.outputs[0].asset.id]);
  assert.equal((await getMask(retried.id)).status, 200);
  db.$client.prepare("DELETE FROM generation_records WHERE id = ?").run(record.id);
  assert.equal((await getMask(record.id)).status, 404);
  assert.deepEqual(Buffer.from(await (await getMask(retried.id)).arrayBuffer()), png);
});
