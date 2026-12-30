import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "asset-recovery-"));
mock.method(requireApi("dotenv"), "config", () => ({ parsed: {} }));
const originalEnv = process.env;
process.env = { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, DATA_DIR: dir };
mock.method(globalThis, "fetch", () => { throw Error("network not allowed"); });
const { db, closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
const { runtimePaths } = await import("../apps/api/dist/infrastructure/runtime.js");
assert.equal(runtimePaths.dataDir, dir);
const { CosAssetStorageAdapter, S3CompatibleAssetStorageAdapter } = await import("../apps/api/dist/infrastructure/storage/asset-storage.js");
const { beginGeneration, cancelGenerationRecord, readStoredAsset } = await import("../apps/api/dist/domain/generation/image-generation.js");
const { readGenerationRecord } = await import("../apps/api/dist/domain/generation/records.js");
const { purgeAssetsOutsideGallery } = await import("../apps/api/dist/domain/project/project-store.js");
after(() => {
  closeDatabase();
  mock.restoreAll();
  process.env = originalEnv;
  rmSync(dir, { recursive: true, force: true });
});

const sharp = requireApi("sharp");
const solid = (background) => sharp({ create: { width: 12, height: 12, channels: 3, background } }).png().toBuffer();
const original = await solid("red");
const newer = await solid("blue");
const provider = { generate: async () => ({ images: [{ b64Json: original.toString("base64") }], model: "model" }) };
const input = {
  prompt: "test", originalPrompt: "test", presetId: "none",
  size: { width: 1024, height: 1024 }, quality: "auto", outputFormat: "png", count: 1
};

for (const [kind, Adapter] of [["cos", CosAssetStorageAdapter], ["s3", S3CompatibleAssetStorageAdapter]]) {
  test(kind + ": upload, cancellation, purge and fallback cannot lose or overwrite a committed original", { timeout: 10000 }, async (t) => {
    db.$client.exec("DELETE FROM storage_configs");
    db.$client.prepare(`INSERT INTO storage_configs
      (id,provider,enabled,secret_id,secret_key,bucket,region,key_prefix,endpoint,created_at,updated_at)
      VALUES (?,?,1,'example','example','example','test','test','https://storage.invalid',0,0)`).run(kind,kind);
    let release, entered;
    t.mock.method(Adapter.prototype, "putObject", async ({ key }) => {
      entered.resolve(key);
      return release.promise;
    });
    t.mock.method(Adapter.prototype, "getObject", async () => {
      entered.resolve();
      return release.promise;
    });
    for (const cancel of [false, true]) for (const purge of [false, true]) for (const fail of [false, true]) {
      entered = Promise.withResolvers();
      release = Promise.withResolvers();
      const task = await beginGeneration(input, provider);
      const key = await entered.promise;
      const { asset } = readGenerationRecord(task.record.id).outputs[0];
      const file = join(runtimePaths.assetsDir, asset.fileName);
      if (cancel) cancelGenerationRecord(task.record.id);
      if (purge) purgeAssetsOutsideGallery();
      if (fail) release.reject(new Error("offline"));
      else release.resolve({});
      const done = await task.completion;
      assert.equal(done.status, cancel ? "cancelled" : "succeeded");
      const row = db.$client.prepare("SELECT cloud_status,cloud_object_key FROM assets WHERE id=?").get(asset.id);
      assert.equal(row.cloud_status, fail ? "failed" : "uploaded");
      assert.equal(row.cloud_object_key, key);
      assert.deepEqual(readFileSync(file), original);
      if (fail) continue;

      for (const race of [false, true]) {
        rmSync(file);
        entered = Promise.withResolvers();
        release = Promise.withResolvers();
        const request = readStoredAsset(asset.id);
        await entered.promise;
        if (race) writeFileSync(file, newer);
        release.resolve(original);
        const result = await request;
        assert.ok(existsSync(file));
        assert.deepEqual(readFileSync(file), race ? newer : original);
        assert.deepEqual(result.bytes, race ? newer : original);
      }
    }
  });
}
