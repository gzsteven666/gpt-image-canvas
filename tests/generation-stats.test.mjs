import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("generation statistics cover the whole library without returning individual tasks", async (t) => {
  const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
  const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "generation-stats-"));
  const env = process.env;
  process.env = { NODE_TEST_CONTEXT: env.NODE_TEST_CONTEXT, DATA_DIR: dir };
  t.mock.method(api("dotenv"), "config", () => ({ parsed: {} }));
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  let sql;
  t.after(() => {
    if (sql?.open) sql.close();
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });

  const { db } = await import("../apps/api/dist/infrastructure/database.js");
  sql = db.$client;
  const { registerCoreRoutes } = await import("../apps/api/dist/server/routes/core.js");
  const { Hono } = api("hono");
  const app = new Hono();
  registerCoreRoutes(app);
  const request = (query) => app.request("/api/generation-stats" + query);
  async function read(query = "") {
    const response = await request(query);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /private|secret|Bearer|429|prompt|error/i);
    return body;
  }

  const empty = await read();
  assert.equal(empty.total, 0);
  assert.equal(empty.successRate, null);
  assert.equal(empty.averageDurationMs, null);
  assert.deepEqual(empty.failures, {});

  const insert = sql.prepare(`
    INSERT INTO generation_records
      (id, mode, prompt, effective_prompt, preset_id, width, height, quality, output_format, count,
       provider_label, model, provider_source_id, status, created_at, started_at, completed_at, error)
    VALUES (?, 'generate', 'private', 'private', 'none', 512, 512, 'auto', 'png', 2,
            'private', ?, ?, ?, ?, ?, ?, ?)
  `);
  const start = "2026-01-01T16:00:00.000Z";
  const end = "2026-01-02T16:00:00.000Z";
  const two = "2026-01-01T16:00:02.000Z";
  const six = "2026-01-01T16:00:06.000Z";
  insert.run("a", "model-a", "local-openai", "succeeded", start, two, six, null);
  insert.run("b", "model-a", "local-openai", "partial", start, start, two, "1 images failed.");
  insert.run("c", "model-a", "local-openai", "failed", start, six, two, "network private");
  insert.run("d", "model-a", "local-openai", "cancelled", start, start, six, "private");
  insert.run("e", "model-a", "local-openai", "running", start, start, null, null);
  insert.run("f", "model-a", "local-openai", "pending", start, null, null, null);
  insert.run("g", "model-a", "codex", "failed", start, null, six, "private");
  insert.run("h", "model-b", "local-openai", "failed", start, null, null, "insufficient_quota 429");
  insert.run("legacy", null, null, "succeeded", start, null, null, null);
  for (let i = 0; i < 25; i++) {
    insert.run(String(i), "model-a", "local-openai", "failed", end, null, null, "private");
  }
  sql.exec(`
    INSERT INTO assets (id, file_name, relative_path, mime_type, width, height, created_at)
      VALUES ('asset', 'private', 'private', 'image/png', 512, 512, '2026-01-01');
    INSERT INTO generation_outputs (id, generation_id, output_index, status, asset_id, error, created_at) VALUES
      ('one', 'a', 0, 'succeeded', 'asset', NULL, '2026-01-01'),
      ('two', 'a', 1, 'succeeded', 'asset', NULL, '2026-01-01'),
      ('three', 'b', 0, 'succeeded', 'asset', NULL, '2026-01-01'),
      ('four', 'b', 1, 'failed', NULL, '429 Bearer secret', '2026-01-01'),
      ('five', 'd', 0, 'succeeded', 'asset', NULL, '2026-01-01'),
      ('six', 'e', 0, 'succeeded', 'asset', NULL, '2026-01-01'),
      ('seven', 'legacy', 0, 'succeeded', NULL, NULL, '2026-01-01');
  `);

  const all = await read();
  assert.equal(all.total, 34);
  assert.equal(all.images, 5);
  assert.deepEqual(all.failures, { rateLimit: 1, network: 1, quota: 1, unknown: 26 });
  assert.deepEqual(new Set(all.models), new Set(["model-a", "model-b", null]));
  assert.deepEqual(new Set(all.providers), new Set(["codex", "local-openai", null]));

  const query = `?from=${start}&to=${end}&provider=local-openai&model=model-a`;
  const stats = await read(query);
  assert.equal(stats.total, 6);
  assert.deepEqual(stats.statuses, { succeeded: 1, partial: 1, failed: 1, cancelled: 1, pending: 1, running: 1 });
  assert.equal(stats.successRate, 1 / 3);
  assert.equal(stats.averageDurationMs, 3000);
  assert.equal(stats.images, 5);
  assert.deepEqual(stats.failures, { rateLimit: 1, network: 1 });
  assert.equal((await read("?provider=codex")).successRate, 0);
  assert.equal((await read("?model=model-b")).total, 1);
  assert.equal((await read("?model=&provider=")).successRate, 1);
  assert.equal((await read("?from=" + end)).total, 25);
  assert.equal((await read("?to=" + start)).total, 0);

  sql.exec("DELETE FROM generation_outputs WHERE generation_id = 'a'");
  const afterDelete = await read(query);
  assert.equal(afterDelete.images, 3);
  assert.equal(afterDelete.successRate, stats.successRate);
  insert.run("masked", "sk-secret", "private", "failed", end, null, null, "private");
  insert.run("valid", "mask-v2", "local-openai", "failed", end, two, six, "504");
  assert.equal((await read("?model=&provider=")).total, 2);
  for (const [i, value] of ["prod_sk-secret", "custom.Bearer-secret", "sk-secret"].entries()) {
    insert.run("private-model-" + i, value, "local-openai", "failed", end, two, six, null);
    assert.equal((await request("?model=" + encodeURIComponent(value))).status, 400);
  }
  const failed = await read("?model=mask-v2");
  assert.ok(failed.models.includes("mask-v2"));
  assert.ok(!failed.models.some(name => name?.includes("secret")));
  assert.equal(failed.averageDurationMs, 4000);
  assert.deepEqual(failed.failures, { timeout: 1 });
  for (const invalid of ["?from=bad", "?to=2026-02-30", `?from=${end}&to=${start}`, "?model=private%20text", "?provider=bad"]) {
    const response = await request(invalid);
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /private/);
  }
});
