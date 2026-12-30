import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dataDir = mkdtempSync(join(root, "storage-"));
const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
requireApi("dotenv").config = () => ({ parsed: {} });
Object.assign(process.env, {
  DATA_DIR: dataDir,
  PROJECT_SNAPSHOT_BACKUP_MAX_COUNT: "4",
  PROJECT_SNAPSHOT_BACKUP_MAX_BYTES: "1024",
  PROJECT_SNAPSHOT_BACKUP_MIN_COUNT: "2",
  PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS: "60000"
});
const { runtimePaths } = await import("../apps/api/dist/infrastructure/runtime.js");
assert.equal(runtimePaths.dataDir, dataDir);
const { db, closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
after(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});
const project = await import("../apps/api/dist/domain/project/project-store.js");
const sql = db.$client;
const original = (id) => join(runtimePaths.assetsDir, id + ".png");
const preview = (id) => join(runtimePaths.assetPreviewsDir, id + "-256.webp");

function random(seed) {
  return (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
}

function snapshot(json) {
  sql.prepare("INSERT OR REPLACE INTO projects VALUES ('default', 'test', ?, '0', '0')").run(json);
}

function asset(id, cloud = null) {
  sql.prepare(`INSERT INTO assets
    (id, file_name, relative_path, mime_type, width, height, cloud_provider, cloud_status, created_at)
    VALUES (?, ?, ?, 'image/png', 1, 1, ?, ?, '0')`).run(id, id + ".png", "assets/" + id + ".png", cloud && "s3", cloud);
  writeFileSync(original(id), id);
  writeFileSync(preview(id), id);
}

function output(id, assetId, status = "succeeded") {
  sql.prepare(`INSERT INTO generation_records
    (id, mode, prompt, effective_prompt, preset_id, width, height, quality, output_format, count, status, created_at)
    VALUES (?, 'generate', '', '', '', 1, 1, 'auto', 'png', 1, ?, '0')`).run(id, status);
  sql.prepare(`INSERT INTO generation_outputs (id, generation_id, output_index, status, asset_id, created_at)
    VALUES (?, ?, 0, ?, ?, '0')`).run(id, id, status, assetId);
}

function checkAsset(id, retained) {
  assert.equal(Boolean(sql.prepare("SELECT 1 FROM assets WHERE id = ?").get(id)), retained, id);
  for (const path of [original(id), preview(id)]) {
    assert.equal(existsSync(path), retained, id);
    if (retained) assert.equal(readFileSync(path, "utf8"), id);
  }
}

test("c62a01e: backup rotation honors count, compressed bytes, recovery floor, interval and deduplication", () => {
  const pick = random(0xc62a01e);
  const dir = runtimePaths.projectSnapshotBackupsDir;
  const files = () => readdirSync(dir).map((file) => join(dir, file));
  const saves = [];
  const save = (snapshotJson) => project.saveProjectSnapshot({ snapshotJson }, true);
  for (let i = 0; i < 18; i++) {
    const length = i < 6 ? 20 : i < 8 ? 3000 : pick(1600);
    const data = Buffer.from(Array.from({ length }, () => pick(256))).toString("base64");
    const json = JSON.stringify({ store: { ["shape:" + i]: { data } } });
    saves.push(json);
    save(json);
    const paths = files();
    const backups = paths.map((path) => readFileSync(path));
    const contents = backups.map((bytes) => gunzipSync(bytes).toString());
    assert.ok(contents.includes(json));
    assert.equal(new Set(contents).size, contents.length);
    assert.ok(contents.length <= 4);
    assert.ok(backups.reduce((n, bytes) => n + bytes.length, 0) <= 1024 || contents.length === 2);
    if (i > 0) assert.ok(contents.includes(saves[i - 1]));
    if (i === 5) assert.equal(contents.length, 4);
    if (i === 7) assert.equal(contents.length, 2);
    save(JSON.stringify({ store: { "asset:throttled": {} } }));
    assert.deepEqual(files(), paths);
    paths.forEach((path, j) => utimesSync(path, 1, 1000 + saves.indexOf(contents[j])));
    save(json);
    assert.deepEqual(files(), paths);
  }
});

test("eb4ad5b: tiny empty saves never replace a large project, but a small live canvas can", () => {
  const pick = random(0xeb4ad5b);
  for (let i = 0; i < 8; i++) {
    const store = { "shape:large": { text: "图".repeat(350000 + pick(1000)) } };
    const large = JSON.stringify(i % 2 ? { document: { store } } : { store });
    snapshot(large);
    const empty = Object.fromEntries(Array.from({ length: i }, (_, j) => ["page:" + j, { typeName: "page" }]));
    const snapshotJson = JSON.stringify(i % 2 ? { store: empty } : { document: { store: empty } });
    assert.throws(() => project.saveProjectSnapshot({ snapshotJson }, true), project.ProjectSnapshotOverwriteRejectedError);
    assert.equal(sql.prepare("SELECT snapshot_json = ? FROM projects WHERE id='default'").pluck().get(large), 1);
    const small = JSON.stringify({ store: { [i % 2 ? "shape:live" : "asset:live"]: {} } });
    project.saveProjectSnapshot({ snapshotJson: small }, true);
    assert.deepEqual(project.getProjectState().snapshot, JSON.parse(small));
  }
});

test("Gallery batches preserve live shapes, ignore detached assets and retry without side effects", () => {
  const pick = random(0xeb4ad5b);
  for (let i = 0; i < 12; i++) {
    const ids = Array.from({ length: 8 }, (_, j) => `batch-${i}-${j}`);
    const store = {};
    const live = new Set();
    for (const [j, id] of ids.entries()) {
      asset(id);
      output("out-" + id, id);
      const key = j % 2 ? "asset:custom-" + id : "asset:" + id;
      store[key] = { typeName: "asset", type: "image", meta: { localAssetId: id }, props: {} };
      if (j === 1 || (j !== 0 && pick(2))) {
        live.add(id);
        store["shape:" + id] = { typeName: "shape", type: "image", props: { assetId: key } };
      }
    }
    const json = JSON.stringify(i % 2 ? { document: { store } } : { store });
    snapshot(json);
    const request = ids.toReversed().map((id) => "out-" + id);
    assert.deepEqual(project.deleteGalleryOutputs([...request, "absent", ...request]), request);
    assert.deepEqual(project.deleteGalleryOutputs(request), []);
    assert.equal(sql.prepare("SELECT snapshot_json FROM projects WHERE id='default'").pluck().get(), json);
    for (const id of ids) checkAsset(id, live.has(id));
  }
});

test("canvas removal deletes only successful outputs and preserves other references", () => {
  snapshot("null");
  const ids = ["free", "free-long", "legacy", "ref", "star", "chat", "context", "uploaded", "failed"];
  for (const id of ids) {
    asset(id, ["uploaded", "failed"].includes(id) ? id : null);
    output("out-" + id, id);
  }
  output("failed-slot", "free-long", "failed");
  output("duplicate", "free");
  sql.exec(`
    UPDATE generation_records SET reference_asset_id='legacy' WHERE id='out-ref';
    INSERT INTO generation_reference_assets VALUES ('out-star', 'ref', 0, '0');
    INSERT INTO prompt_favorites
      (id,source_type,source_id,group_id,title,prompt,model,media_type,asset_url,use_count,created_at,updated_at)
      VALUES ('fav','gallery','out-star','default','','','','image','/api/assets/star/preview?w=256',0,'0','0');
    INSERT INTO agent_conversations VALUES ('c','','[{"assetId":"asset:chat"}]','{"assetId":"context"}','0','0');
  `);
  const expected = [...ids.map((id) => "out-" + id), "duplicate"];
  assert.deepEqual(project.deleteGalleryOutputsByAssetIds([...ids, ...ids]).sort(), expected.sort());
  assert.deepEqual(project.deleteGalleryOutputsByAssetIds(ids), []);
  checkAsset("free", false);
  for (const id of ids.slice(1)) {
    assert.deepEqual(project.deleteUnreferencedAsset(id, { canvasAssetIds: [] }), { deleted: false, reason: "database_reference" });
    checkAsset(id, true);
  }
  assert.equal(sql.prepare("SELECT status FROM generation_outputs WHERE id='failed-slot'").pluck().get(), "failed");
  assert.deepEqual(sql.pragma("foreign_key_check"), []);
});

test("an incomplete client list or unreadable snapshot cannot authorize file deletion", () => {
  asset("protected");
  output("out-protected", "protected");
  const shape = { typeName: "shape", type: "image", props: { assetId: "asset:x" } };
  const file = { typeName: "asset", props: { src: "/api/assets/protected/download" } };
  const store = { "shape:x": shape, "asset:x": file };
  for (const json of ["{", '{"document":{"store":[]}}', JSON.stringify({ store }), JSON.stringify({ store, document: { store: {} } })]) {
    snapshot(json);
    assert.deepEqual(project.deleteGalleryOutputsByAssetIds(["protected"]), []);
    assert.deepEqual(project.deleteUnreferencedAsset("protected", { canvasAssetIds: [] }), { deleted: false, reason: "canvas_reference" });
    checkAsset("protected", true);
  }
  assert.equal(project.deleteGalleryOutput("out-protected"), true);
  snapshot("null");
  assert.equal(project.deleteUnreferencedAsset("protected", { canvasAssetIds: ["protected"] }).deleted, false);
  assert.deepEqual(project.deleteUnreferencedAsset("protected"), { deleted: true });
  assert.deepEqual(project.deleteUnreferencedAsset("protected"), { deleted: false, reason: "not_found" });
  checkAsset("protected", false);
});

test("shared paths, partial Gallery removal and versioned previews", () => {
  snapshot("null");
  asset("owner");
  asset("alias");
  output("first", "owner");
  output("second", "owner");
  output("other", "alias");
  const versioned = join(runtimePaths.assetPreviewsDir, "owner-512-" + "a".repeat(64) + ".webp");
  writeFileSync(versioned, "owner");
  assert.equal(project.deleteGalleryOutput("first"), true);
  assert.equal(project.deleteGalleryOutput("first"), false);
  checkAsset("owner", true);
  sql.exec("UPDATE assets SET relative_path='assets/./owner.png' WHERE id='alias'");
  project.deleteGalleryOutput("other");
  checkAsset("owner", true);
  assert.ok(existsSync(versioned));
  sql.exec("UPDATE assets SET relative_path='assets/alias.png' WHERE id='alias'");
  project.deleteGalleryOutput("second");
  checkAsset("owner", false);
  assert.ok(!existsSync(versioned));
});

test("a rejected SQL batch cannot remove any other output or its file", () => {
  snapshot("null");
  for (const id of ["before", "reject"]) {
    asset(id);
    output("out-" + id, id);
  }
  sql.exec(`CREATE TRIGGER reject_output BEFORE DELETE ON generation_outputs WHEN OLD.id='out-reject'
    BEGIN SELECT RAISE(ABORT, 'rejected'); END`);
  const ids = ["out-before", ...Array.from({ length: 1200 }, (_, i) => String(i)), "out-reject"];
  assert.throws(() => project.deleteGalleryOutputs(ids), { code: "SQLITE_CONSTRAINT_TRIGGER" });
  assert.equal(sql.prepare("SELECT COUNT(*) FROM generation_outputs WHERE id IN ('out-before','out-reject')").pluck().get(), 2);
  checkAsset("before", true);
  checkAsset("reject", true);
  sql.exec("DROP TRIGGER reject_output");
  assert.deepEqual(project.deleteGalleryOutputs(ids), ["out-before", "out-reject"]);
});

test("a file removal error retains the row for retry without stopping sibling cleanup", () => {
  snapshot("null");
  asset("blocked");
  asset("sibling");
  output("out-blocked", "blocked");
  output("out-sibling", "sibling");
  rmSync(original("blocked"));
  mkdirSync(original("blocked"));
  assert.deepEqual(project.deleteGalleryOutputsByAssetIds(["blocked", "sibling"]).sort(), ["out-blocked", "out-sibling"]);
  checkAsset("sibling", false);
  assert.ok(existsSync(preview("blocked")));
  assert.ok(sql.prepare("SELECT 1 FROM assets WHERE id='blocked'").get());
  rmSync(original("blocked"), { recursive: true });
  writeFileSync(original("blocked"), "blocked");
  assert.deepEqual(project.deleteUnreferencedAsset("blocked"), { deleted: true });
  checkAsset("blocked", false);
});

test("replaying canvas removal never deletes an upload without a matching output", () => {
  snapshot("null");
  asset("upload");
  asset("reused");
  output("removed", "reused");
  const request = ["upload", "reused", "reused"];
  assert.deepEqual(project.deleteGalleryOutputsByAssetIds(request), ["removed"]);
  checkAsset("reused", false);
  asset("reused");
  for (const ids of [request, request.toReversed(), [...request, ...request]]) {
    assert.deepEqual(project.deleteGalleryOutputsByAssetIds(ids), []);
    checkAsset("upload", true);
    checkAsset("reused", true);
  }
});

test("restored copies block stale canvas deletes; explicit Gallery removal keeps encoded live assets", () => {
  const pick = random(0xdd45ad5);
  for (let i = 0; i < 12; i++) {
    const id = "live-" + i;
    const other = "gone-" + i;
    for (const name of [id, other]) {
      asset(name);
      output("out-" + name, name);
    }
    const encoded = [...id].map((c, j) => j && pick(2) ? c : "%" + c.charCodeAt(0).toString(16)).join("");
    const src = "/api/assets/" + encoded + ["/preview?width=256", "/download", "#x"][i % 3];
    const store = { "asset:key": { typeName: "asset", type: "image", props: { src } } };
    const copies = 2 + pick(4);
    for (let j = 0; j < copies; j++) {
      store["shape:" + j] = { typeName: "shape", type: "image", props: { assetId: "asset:key" } };
    }
    for (let j = copies - 1; j >= 0; j--) {
      snapshot(JSON.stringify(i % 2 ? { store } : { document: { store } }));
      const removed = project.deleteGalleryOutputsByAssetIds([id, other, id]);
      assert.deepEqual(removed, j === copies - 1 ? ["out-" + other] : []);
      checkAsset(id, true);
      checkAsset(other, false);
      if (j) delete store["shape:" + j];
    }
    assert.equal(project.deleteGalleryOutput("out-" + id), true);
    checkAsset(id, true);
  }
});

test("failed asset deletion or deferred commit rolls back outputs and never unlinks originals or previews", () => {
  snapshot("null");
  sql.exec("CREATE TABLE deferred_check (id TEXT REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED)");
  for (const mode of ["abort", "commit"]) {
    const ids = [mode + "-first", mode + "-last"];
    for (const id of ids) {
      asset(id);
      output("out-" + id, id);
    }
    const failure = mode === "abort" ? "SELECT RAISE(ABORT, 'blocked')" : "INSERT INTO deferred_check VALUES (OLD.id)";
    sql.exec(`CREATE TRIGGER fail_asset AFTER DELETE ON assets WHEN OLD.id='${ids[1]}' BEGIN ${failure}; END`);
    try {
      assert.throws(() => project.deleteGalleryOutputsByAssetIds(ids), {
        code: mode === "abort" ? "SQLITE_CONSTRAINT_TRIGGER" : "SQLITE_CONSTRAINT_FOREIGNKEY"
      });
    } finally {
      sql.exec("DROP TRIGGER fail_asset");
    }
    for (const id of ids) checkAsset(id, true);
    assert.deepEqual(project.deleteGalleryOutputsByAssetIds(ids).sort(), ids.map((id) => "out-" + id));
    for (const id of ids) checkAsset(id, false);
  }
});

test("a new path owner at commit prevents unlink, including case and dot aliases", () => {
  snapshot("null");
  asset("claimed");
  output("out-claimed", "claimed");
  sql.exec(`CREATE TRIGGER claim_path AFTER DELETE ON assets WHEN OLD.id='claimed'
    BEGIN INSERT INTO assets(id,file_name,relative_path,mime_type,width,height,created_at,cloud_status)
      VALUES ('new-owner','claimed.png','assets/./CLAIMED.png','image/png',1,1,'0','uploaded'); END`);
  try {
    assert.equal(project.deleteGalleryOutput("out-claimed"), true);
    checkAsset("claimed", true);
    assert.equal(sql.prepare("SELECT COUNT(*) FROM assets WHERE id='new-owner'").pluck().get(), 1);
  } finally {
    sql.exec("DROP TRIGGER claim_path");
  }
});

test("completed outputs can be removed mid-generation without losing pending upload originals", () => {
  snapshot("null");
  for (const status of ["pending", "running", "cancelled"]) {
    for (const action of ["gallery", "batch", "canvas"]) {
      const id = status + "-" + action;
      const local = id + "-local";
      asset(id, "pending");
      asset(local);
      for (const name of [id, local]) {
        output("out-" + name, name);
        sql.prepare("UPDATE generation_records SET status=? WHERE id=?").run(status, "out-" + name);
      }
      const outs = ["out-" + id, "out-" + local];
      if (action === "gallery") {
        for (const out of outs) assert.equal(project.deleteGalleryOutput(out), true);
      } else if (action === "batch") {
        assert.deepEqual(project.deleteGalleryOutputs([...outs, ...outs]), outs);
      } else {
        assert.deepEqual(project.deleteGalleryOutputsByAssetIds([id, local]).sort(), outs.toSorted());
      }
      assert.deepEqual(project.deleteGalleryOutputs(outs), []);
      assert.equal(project.deleteUnreferencedAsset(id).deleted, false);
      project.purgeAssetsOutsideGallery();
      checkAsset(id, true);
      checkAsset(local, false);
      const result = sql.prepare("UPDATE assets SET cloud_status='uploaded' WHERE id=? AND cloud_status='pending'").run(id);
      assert.equal(result.changes, 1);
    }
  }
});

test("non-Gallery cleanup skips live, shared, cloud, referenced and not-yet-registered files", () => {
  const json = JSON.stringify({ store: { "shape:copy": { typeName: "shape", type: "image", props: { assetId: "asset:kept" } } } });
  snapshot(json);
  for (const id of ["kept", "shared", "visible", "input", "orphan"]) asset(id);
  asset("cloud-failure", "failed");
  output("visible-output", "visible");
  sql.exec(`UPDATE assets SET relative_path='assets/./visible.png' WHERE id='shared';
    INSERT INTO generation_reference_assets VALUES ('visible-output','input',0,'0')`);
  writeFileSync(original("pending"), "pending");
  const result = project.purgeAssetsOutsideGallery();
  assert.ok(result.deletedAssetIds.includes("orphan"));
  checkAsset("orphan", false);
  for (const id of ["kept", "visible", "input", "cloud-failure"]) checkAsset(id, true);
  assert.equal(readFileSync(original("pending"), "utf8"), "pending");
  assert.equal(sql.prepare("SELECT snapshot_json FROM projects WHERE id='default'").pluck().get(), json);
  assert.deepEqual(project.purgeAssetsOutsideGallery(), { deletedAssetIds: [], deletedFileCount: 0 });
});
