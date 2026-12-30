import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildVersionTree } from "../apps/web/src/features/gallery/version-tree.ts";

const api = createRequire(new URL("../apps/api/package.json", import.meta.url));

test("gallery keeps ordered reference paths through deleted outputs", async (t) => {
  const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "gallery-"));
  const env = process.env;
  process.env = { DATA_DIR: dir, TSX_DISABLE_CACHE: "1", SQLITE_JOURNAL_MODE: "DELETE" };
  t.mock.method(api("dotenv"), "config", () => ({ parsed: {} }));
  const unregister = api("tsx/cjs/api").register();
  let close;
  t.after(() => {
    close?.();
    unregister();
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });

  const { db, closeDatabase } = api("./src/infrastructure/database.ts");
  close = closeDatabase;
  const { assets, generationRecords, generationOutputs, generationReferenceAssets } = api("./src/infrastructure/schema.ts");
  const project = api("./src/domain/project/project-store.ts");
  const createdAt = "2026-03-25T13:00:00Z";
  for (const id of ["upload", "original", "left", "right", "old", "merged", "tip"]) {
    const relativePath = "assets/" + id;
    writeFileSync(join(dir, relativePath), id);
    db.insert(assets).values({ id, fileName: id, relativePath, mimeType: "image/png", width: 800, height: 600, createdAt }).run();
  }
  for (const [id, referenceAssetId, outputs] of [
    ["base", null, ["original"]],
    ["edit", "upload", ["left", "right"]],
    ["private-legacy", "original", ["old"]],
    ["merge", "old", ["merged"]],
    ["final", "merged", ["tip"]]
  ]) {
    db.insert(generationRecords).values({
      id, referenceAssetId, mode: referenceAssetId ? "edit" : "generate", prompt: id, effectivePrompt: id,
      presetId: "none", width: 1024, height: 1024, quality: "auto", outputFormat: "png",
      count: outputs.length, status: "succeeded", createdAt
    }).run();
    outputs.forEach((assetId, outputIndex) => db.insert(generationOutputs).values({
      id: assetId, generationId: id, outputIndex, assetId, status: "succeeded", createdAt
    }).run());
  }
  for (const [assetId, position] of [["original", 1], ["upload", 0]]) {
    db.insert(generationReferenceAssets).values({ generationId: "edit", assetId, position, createdAt }).run();
  }
  for (const [assetId, position] of [["old", 0], ["left", 1]]) {
    db.insert(generationReferenceAssets).values({ generationId: "merge", assetId, position, createdAt }).run();
  }
  const { items } = project.getGalleryImages();
  assert.equal(items.length, 6);
  assert.deepEqual(Object.fromEntries(items.map(item => [item.outputId, item.referenceAssetIds])), {
    original: undefined, old: ["original"], left: ["upload", "original"], right: ["upload", "original"],
    merged: ["old", "left"], tip: ["merged"]
  });
  assert.equal(items[0].asset.width, 800);
  assert.equal(items[0].size.width, 1024);

  assert.equal(project.deleteGalleryOutput("old"), true);
  assert.equal(project.deleteGalleryOutput("old"), false);
  const reloaded = project.getGalleryImages().items;
  for (const [name, gallery] of [
    ["reloaded gallery", reloaded],
    ["in-place deletion", items.filter(item => item.outputId !== "old")]
  ]) {
    await t.test(name, () => {
      const { byId } = buildVersionTree(gallery, "merged");
      assert.deepEqual(byId.get("old").parents, ["original"]);
      assert.equal(byId.get("old").item, undefined);
      assert.deepEqual(byId.get("merged").parents, ["old", "left"]);
      assert.doesNotMatch(JSON.stringify(gallery), /private-legacy/);
    });
  }
  assert.deepEqual(project.getGalleryExportAssets(["old"]), []);
  assert.deepEqual(project.deleteGalleryOutputsByAssetIds(["left", "merged"]).sort(), ["left", "merged"]);
  const remaining = project.getGalleryImages().items;
  assert.deepEqual(remaining.map(item => item.outputId).sort(), ["original", "right", "tip"]);
  assert.deepEqual(remaining.find(item => item.outputId === "tip").ancestry, [
    { assetId: "merged", referenceAssetIds: ["old", "left"] },
    { assetId: "old", referenceAssetIds: ["original"] },
    { assetId: "left", referenceAssetIds: ["upload", "original"] }
  ]);
  for (const start of ["original", "tip"]) {
    const { byId, hasCycle } = buildVersionTree(remaining, start);
    assert.equal(hasCycle, false);
    assert.deepEqual(byId.get("left").parents, ["upload", "original"]);
    assert.deepEqual(byId.get("right").parents, ["upload", "original"]);
    assert.deepEqual(byId.get("merged").parents, ["old", "left"]);
    assert.equal(byId.get("tip").depth, 3);
  }
  assert.equal(existsSync(join(dir, "assets/old")), true);
  db.$client.exec("DELETE FROM generation_records WHERE id = 'merge'");
  assert.equal(project.deleteUnreferencedAsset("old").deleted, true);
  assert.equal(existsSync(join(dir, "assets/old")), false);
  assert.deepEqual(buildVersionTree(project.getGalleryImages().items, "tip").nodes.map(node => node.id), ["merged", "tip"]);
  db.insert(assets).values({
    id: "old", fileName: "other", relativePath: "assets/other", mimeType: "image/png", width: 1, height: 1, createdAt
  }).run();
  db.$client.exec("UPDATE generation_records SET reference_asset_id = 'old' WHERE id = 'final'");
  assert.deepEqual(buildVersionTree(project.getGalleryImages().items, "tip").nodes.map(node => node.id), ["old", "tip"]);
  assert.deepEqual(db.$client.pragma("foreign_key_check"), []);
});
