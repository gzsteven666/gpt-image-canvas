import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const sharp = require("sharp");
const { Hono } = require("hono");
for (const dir of [root, join(root, "apps/api"), process.cwd()]) {
  assert.ok(!existsSync(join(dir, ".env")), "Run only in a checkout without .env files");
}
mkdirSync(join(root, ".codex-temp"), { recursive: true });
const dir = process.env.DATA_DIR = mkdtempSync(join(root, ".codex-temp/preview-burst-"));
const { db } = await import("../apps/api/dist/infrastructure/database.js");
try {
  const { assets } = await import("../apps/api/dist/infrastructure/schema.js");
  const { LocalAssetStorageAdapter } = await import("../apps/api/dist/infrastructure/storage/asset-storage.js");
  const { registerAssetRoutes } = await import("../apps/api/dist/server/routes/assets.js");
  const app = new Hono();
  registerAssetRoutes(app);
  const width = 2048, height = 1536, concurrency = 8;
  const png = await sharp({ create: { width, height, channels: 3, background: "#cb4038" } })
    .png({ compressionLevel: 0 }).toBuffer();
  const expected = await sharp(png).resize(256).webp({ quality: 78, effort: 4 }).toBuffer();
  const reads = mock.method(LocalAssetStorageAdapter.prototype, "getObject").mock;
  const renders = mock.method(sharp.prototype, "toBuffer").mock;
  console.log({ node: process.version, sharp: sharp.versions.sharp, width, height, concurrency, png: png.length });
  for (let round = 1; round <= 5; round++) {
    const id = "burst-" + round;
    const fileName = id + ".png";
    const relativePath = "assets/" + fileName;
    writeFileSync(join(dir, relativePath), png);
    db.insert(assets).values({ id, fileName, relativePath, mimeType: "image/png", width, height,
      createdAt: "2026-01-01T00:00:00Z" }).run();
    const url = `/api/assets/${id}/preview?width=256`;
    reads.resetCalls();
    renders.resetCalls();
    const responses = await Promise.all(Array.from({ length: concurrency }, () => app.request(url)));
    const tag = responses[0].headers.get("etag");
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("etag"), tag);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected));
    }
    const coldReads = reads.callCount(), coldRenders = renders.callCount();
    assert.ok(coldReads && coldRenders);
    reads.resetCalls();
    renders.resetCalls();
    const warm = await app.request(url, { headers: { "If-None-Match": tag ?? '"absent"' } });
    const body = Buffer.from(await warm.arrayBuffer());
    assert.equal(warm.status, tag ? 304 : 200);
    assert.ok(tag ? body.length === 0 : body.equals(expected));
    assert.equal(reads.callCount(), 0);
    assert.equal(renders.callCount(), 0);
    console.log({ round, coldReads, coldRenders, warmStatus: warm.status, warmBytes: body.length });
  }
} finally {
  mock.restoreAll();
  db.$client.close();
  rmSync(dir, { recursive: true, maxRetries: 3 });
}
