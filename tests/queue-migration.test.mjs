import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("upgrade preserves legacy order, gaps, settings and terminal states across restarts", async (t) => {
  const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
  const Database = requireApi("better-sqlite3");
  const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "queue-migration-"));
  const originalEnv = process.env;
  process.env = { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, DATA_DIR: dir };
  t.mock.method(requireApi("dotenv"), "config", () => ({ parsed: {} }));
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected image request"));
  let sql = new Database(join(dir, "gpt-image-canvas.sqlite"));
  t.after(() => {
    if (sql.open) sql.close();
    process.env = originalEnv;
    rmSync(dir, { recursive: true, force: true });
  });
  sql.exec(`
    CREATE TABLE generation_records (
      id TEXT PRIMARY KEY, mode TEXT, prompt TEXT, effective_prompt TEXT, preset_id TEXT,
      width INTEGER, height INTEGER, quality TEXT, output_format TEXT, count INTEGER,
      status TEXT, error TEXT, reference_asset_id TEXT, created_at TEXT
    );
    CREATE TABLE generation_outputs (
      id TEXT PRIMARY KEY, generation_id TEXT, status TEXT, asset_id TEXT, error TEXT, created_at TEXT
    );
    INSERT INTO generation_records (id, status) VALUES ('a','failed'), ('b','running'), ('c','pending');
    INSERT INTO generation_outputs (id, generation_id, status, created_at) VALUES
      ('last','a','failed','2026-01-02'), ('z','a','failed','2026-01-01'),
      ('other','b','failed','2026-01-01'), ('first','a','failed','2026-01-01');
  `);
  sql.close();
  const { registerImageRoutes } = await import("../apps/api/dist/server/routes/images.js");
  const { db } = await import("../apps/api/dist/infrastructure/database.js");
  const { Hono } = requireApi("hono");
  sql = db.$client;
  sql.exec(`
    INSERT INTO generation_records (id, count, status) VALUES ('mid', 16, 'running');
    INSERT INTO generation_outputs (id, generation_id, output_index, status) VALUES
      ('kept', 'mid', 1, 'succeeded'), ('gone', 'mid', 15, 'succeeded');
    DELETE FROM generation_outputs WHERE id = 'gone';
  `);
  const reader = new Database(join(dir, "gpt-image-canvas.sqlite"), { readonly: true });
  try {
    assert.equal(reader.prepare("SELECT deleted_slots FROM generation_records WHERE id='mid'").pluck().get(), 1 << 15);
  } finally {
    reader.close();
  }
  const app = new Hono();
  registerImageRoutes(app);
  const read = async (id) => (await (await app.request("/api/generations/" + id)).json()).record;
  const legacy = await read("a");
  const mid = await read("mid");
  assert.equal(mid.status, "partial");
  assert.deepEqual(mid.outputs.map(o => o.outputIndex), Array.from({ length: 15 }, (_, i) => i));
  assert.equal(mid.outputs[1].id, "kept");
  assert.equal(mid.outputs.filter(o => o.status === "failed").length, 14);
  assert.equal(legacy.completedAt, undefined);
  assert.deepEqual(legacy.outputs.map((o) => [o.id, o.outputIndex]), [["z", 0], ["first", 1], ["last", 2]]);
  const interrupted = await read("b");
  assert.equal(interrupted.outputs[0].outputIndex, 0);
  for (const record of [interrupted, await read("c")]) {
    assert.equal(record.status, "failed");
    assert.ok(Date.parse(record.completedAt));
    assert.equal(record.startedAt, undefined);
  }
  registerImageRoutes(new Hono());
  assert.deepEqual(await read("b"), interrupted);
  sql.exec("DELETE FROM generation_outputs WHERE id = 'z'");
  const setting = await app.request("/api/generation-queue", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ concurrency: 4 })
  });
  assert.equal(setting.status, 200);
  sql.close();
  const reopened = await import("../apps/api/dist/infrastructure/database.js?restart");
  sql = reopened.db.$client;
  assert.equal(sql.prepare("SELECT concurrency FROM generation_queue_settings").pluck().get(), 4);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(sql.prepare("SELECT output_index FROM generation_outputs WHERE generation_id='a' ORDER BY output_index").pluck().all(), [1, 2]);
});
