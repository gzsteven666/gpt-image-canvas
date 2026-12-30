import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Hono } = api("hono");
const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "canvas-version-"));
const env = process.env;
process.env = { NODE_TEST_CONTEXT: env.NODE_TEST_CONTEXT, DATA_DIR: dir, SQLITE_JOURNAL_MODE: "WAL" };
mock.method(api("dotenv"), "config", () => ({ parsed: {} }));
const { closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
const { registerProjectRoutes } = await import("../apps/api/dist/server/routes/project.js");
const app = new Hono();
registerProjectRoutes(app);
after(() => {
  closeDatabase();
  mock.restoreAll();
  process.env = env;
  rmSync(dir, { recursive: true, force: true });
});

const read = async () => (await app.request("/api/project")).json();
function save(snapshot, version) {
  const headers = { "Content-Type": "application/json" };
  if (version) Object.assign(headers, { "X-Project-Version": version, Prefer: "return=minimal" });
  return app.request("/api/project", { method: "PUT", headers, body: JSON.stringify({ snapshot }) });
}

test("stale saves cannot replace a newer canvas, even in one clock tick; replays do not fork the revision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  let version = (await read()).updatedAt;
  const revisions = [];
  for (let i = 0; i < 32; i++) {
    const frames = [0, 1].map(side => ({ store: { ["shape:" + i]: { side } } }));
    revisions.push(version);
    const responses = await Promise.all(frames.map(frame => save(frame, version)));
    assert.deepEqual(responses.map(r => r.status).sort(), [204, 412]);
    const winner = responses.findIndex(r => r.status === 204);
    const next = responses[winner].headers.get("X-Project-Version");
    assert.ok(Date.parse(next) > Date.parse(version));
    for (const rev of [revisions[0], version]) {
      const replay = await save(frames[winner], rev);
      assert.equal(replay.status, 204);
      assert.equal(replay.headers.get("X-Project-Version"), next);
      assert.equal((await save(frames[1 - winner], rev)).status, 412);
    }
    assert.deepEqual((await read()).snapshot, frames[winner]);
    version = next;
  }
  const legacy = await save({ store: { "shape:legacy": {} } });
  assert.equal(legacy.status, 200);
  assert.deepEqual((await legacy.json()).snapshot, (await read()).snapshot);
});

test("db9145b: only a WAL shared-memory open error permits falling back to exclusive DELETE", async t => {
  closeDatabase();
  const Driver = api("better-sqlite3");
  const pragma = Driver.prototype.pragma;
  for (const code of ["SQLITE_IOERR", "SQLITE_BUSY", "SQLITE_IOERR_SHMOPEN"]) {
    let connection;
    const hook = t.mock.method(Driver.prototype, "pragma", function (sql, ...args) {
      if (sql === "journal_mode = WAL") {
        connection = this;
        throw Object.assign(new Error("test"), { code });
      }
      return pragma.call(this, sql, ...args);
    });
    try {
      const open = import("../apps/api/dist/infrastructure/database.js?test=" + code);
      if (code === "SQLITE_IOERR_SHMOPEN") {
        const { db } = await open;
        assert.equal(db.$client.pragma("locking_mode", { simple: true }), "exclusive");
        assert.equal(db.$client.pragma("journal_mode", { simple: true }), "delete");
        assert.equal(db.$client.pragma("quick_check", { simple: true }), "ok");
      } else {
        await assert.rejects(open, { code });
      }
    } finally {
      hook.mock.restore();
      connection?.close();
    }
  }
});
