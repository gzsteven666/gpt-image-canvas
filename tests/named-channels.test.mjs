import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const builtins = ["local-openai", "env-openai", "codex"];
const config = "/api/provider-config";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const payload = { prompt: "square", size: { width: 1024, height: 1024 }, count: 1, outputFormat: "png" };

if (!isMainThread) {
  requireApi("dotenv").config = () => ({ parsed: {} });
  const send = globalThis.fetch;
  let blocked = 0;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== workerData.origin) {
      blocked++;
      throw new Error("Only the test upstream is allowed");
    }
    return send(input, { ...init, redirect: "error" });
  };

  const { Hono } = requireApi("hono");
  const { closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
  const { registerProviderConfigRoutes } = await import("../apps/api/dist/server/routes/provider-config.js");
  const { registerImageRoutes } = await import("../apps/api/dist/server/routes/images.js");
  const app = new Hono();
  registerProviderConfigRoutes(app);
  registerImageRoutes(app);
  parentPort.on("message", async (request) => {
    if (!request) {
      closeDatabase();
      parentPort.close();
      assert.equal(blocked, 0, "Unexpected outbound fetch");
      return;
    }
    const response = await app.request(request.path, request.init);
    parentPort.postMessage({ status: response.status, text: await response.text() });
  });
} else {
  test("named channels preserve identity from legacy migration through hot switches and restart",
    { timeout: 30000 }, exerciseChannels);
}

function seedLegacy(dataDir, local) {
  const Database = requireApi("better-sqlite3");
  const db = new Database(join(dataDir, "gpt-image-canvas.sqlite"));
  try {
    db.exec(`CREATE TABLE provider_configs (
      id TEXT PRIMARY KEY NOT NULL, source_order_json TEXT NOT NULL,
      local_api_key TEXT, local_base_url TEXT, local_model TEXT, local_timeout_ms INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.prepare("INSERT INTO provider_configs VALUES ('active', ?, ?, ?, ?, ?, datetime('now'), datetime('now'))")
      .run(JSON.stringify(builtins), local.apiKey, local.baseUrl, local.model, local.timeoutMs);
  } finally {
    db.close();
  }
}

async function exerciseChannels(t) {
  const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const dataDir = mkdtempSync(join(root, "named-channels-"));
  const calls = [];
  let gate;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const model = body ? JSON.parse(body).model : undefined;
    calls.push([req.method, req.url, req.headers.authorization, model]);
    const catalog = req.url.endsWith("/models");
    if (!catalog && gate) await gate.promise;
    const data = catalog ? [{ id: "gpt-image-" + req.url.split("/")[1] }] : [{ b64_json: png }];
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data }));
  });
  let api;
  t.after(async () => {
    gate?.resolve();
    await api?.terminate();
    server.closeAllConnections();
    server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const boot = () => new Worker(new URL(import.meta.url), {
    env: { DATA_DIR: dataDir }, workerData: { origin }
  });
  async function shutdown() {
    api.postMessage(null);
    const [code] = await once(api, "exit");
    assert.equal(code, 0);
  }

  const local = {
    id: "local-openai", apiKey: "fake-legacy-secret-0000", baseUrl: origin + "/legacy/v1",
    model: "legacy-model", timeoutMs: 5000
  };
  const named = ["alpha", "beta", "gamma"].map((label, i) => ({
    id: `custom-00000000-0000-4000-8000-00000000000${i}`, label,
    apiKey: i === 1 ? "tiny-key" : `fake-${label}-secret-000${i + 1}`,
    baseUrl: origin + "/" + label + "/v1", model: label + "-model", timeoutMs: 6000 + i
  }));
  const official = {
    id: "custom-00000000-0000-4000-8000-000000000004", label: "OpenAI", apiKey: "fake-official-secret-0004",
    baseUrl: "https://api.openai.com/v1", model: "gpt-image-2", timeoutMs: 1200000
  };
  const [alpha, beta, gamma] = named;
  const moved = { ...alpha, baseUrl: origin + "/moved/v1", apiKey: "fake-replaced-secret-9000" };
  const secrets = [local, ...named, official, moved].map((s) => s.apiKey);
  async function request(path, body, method = body ? "POST" : "GET", status = 200) {
    api.postMessage({ path, init: { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } });
    const [reply] = await once(api, "message");
    assert.ok(!secrets.some((key) => reply.text.includes(key)), "Unmasked API key in response");
    assert.equal(reply.status, status, method + " " + path);
    return JSON.parse(reply.text);
  }
  const save = (body, status) => request(config, body, "PUT", status);
  const order = (...sources) => [...sources.map((s) => s.id), ...builtins];
  function check(view, sourceOrder, sources) {
    assert.deepEqual(view.sourceOrder, sourceOrder);
    assert.deepEqual(view.sources.map((s) => s.id), sourceOrder);
    assert.equal(view.activeSource.id, sourceOrder[0]);
    for (const { id, label, baseUrl, model, timeoutMs, apiKey } of [local, ...sources]) {
      const source = view.sources.find((s) => s.id === id);
      assert.deepEqual(source.details, { baseUrl, model, timeoutMs });
      if (label) assert.equal(source.label, label);
      assert.equal(source.available, true);
      assert.equal(source.secret.hasSecret, true);
      assert.match(source.secret.value, apiKey.length <= 8 ? /^\*+$/ : /^fake\*+\d{4}$/);
      if (apiKey.length > 8) assert.equal(source.secret.value.slice(-4), apiKey.slice(-4));
      if (id === local.id) assert.deepEqual(view.localOpenAI.apiKey, source.secret);
    }
  }
  function expectCall(source, catalog = false) {
    const path = new URL(source.baseUrl).pathname + (catalog ? "/models" : "/images/generations");
    const [method, url, auth, model] = calls.shift();
    assert.deepEqual([method, url, model], [catalog ? "GET" : "POST", path, catalog ? undefined : source.model]);
    assert.ok(auth === "Bearer " + source.apiKey, "Wrong credential for " + path);
  }
  async function discover(source) {
    const result = await request(config + "/" + source.id + "/models");
    const name = new URL(source.baseUrl).pathname.split("/")[1];
    assert.deepEqual(result, { models: [source.model, "gpt-image-" + name], discovered: true });
    expectCall(source, true);
  }
  async function generate(source, count = 1) {
    const { record } = await request("/api/images/generate", { ...payload, count, providerSourceId: source?.id });
    return record.id;
  }
  async function unavailable(source) {
    assert.deepEqual(await request(config + "/" + source.id + "/models"), { models: [], discovered: false });
    const missing = await request("/api/images/generate", { ...payload, providerSourceId: source.id }, "POST", 401);
    assert.equal(missing.error.code, "missing_provider");
    assert.equal(calls.length, 0);
  }
  async function completed(id, source, count = 1) {
    let record;
    await t.waitFor(async () => {
      ({ record } = await request("/api/generations/" + id));
      assert.ok(record.completedAt);
    }, { interval: 5, timeout: 5000 });
    assert.equal(record.status, "succeeded");
    assert.equal(record.providerSourceId, source.id);
    if (source.label) assert.equal(record.providerLabel, source.label);
    assert.equal(record.model, source.model);
    assert.equal(record.outputs.length, count);
    for (let i = 0; i < count; i++) expectCall(source);
  }

  seedLegacy(dataDir, local);
  api = boot();
  check(await request(config), builtins, []);
  await completed(await generate(), local);
  for (let i = 0; i < named.length; i++) {
    const added = named.slice(0, i + 1);
    const sourceOrder = order(...added);
    check(await save({ sourceOrder, customProviders: [named[i]] }), sourceOrder, added);
  }

  for (const first of named) {
    for (const second of named) {
      if (second === first) continue;
      const third = named.find((s) => s !== first && s !== second);
      const sourceOrder = order(first, second, third);
      check(await save({ sourceOrder }), sourceOrder, named);
      await discover(third);
      await completed(await generate(), first);
      await completed(await generate(second), second);
    }
  }

  const sourceOrder = order(...named);
  for (let mask = 0; mask < 2 ** named.length; mask++) {
    const removed = named.filter((_, i) => mask & (1 << i));
    const kept = named.filter((s) => !removed.includes(s));
    const view = await save({ sourceOrder: builtins, removedProviderIds: removed.map((s) => s.id) });
    assert.deepEqual(view.sourceOrder.slice(0, 3), builtins);
    assert.deepEqual(view.sourceOrder.slice(3).sort(), kept.map((s) => s.id).sort());
    check(view, view.sourceOrder, kept);
    for (const source of removed) await unavailable(source);
    check(await save({ sourceOrder, customProviders: removed }), sourceOrder, named);
  }

  const preserved = named.map((s) => ({ ...s, apiKey: "", preserveApiKey: true }));
  const before = await save({ sourceOrder, customProviders: preserved.toReversed() });
  check(before, sourceOrder, named);
  for (const patch of [{}, { apiKey: "", preserveApiKey: true }]) {
    const failure = await save({
      sourceOrder: order(beta, alpha), removedProviderIds: [gamma.id],
      customProviders: [
        { ...preserved[1], label: "changed" },
        { ...moved, apiKey: undefined, ...patch }
      ]
    }, 400);
    assert.equal(failure.error.code, "provider_config_error");
    assert.deepEqual(await request(config), before);
  }
  for (const source of named) await discover(source);

  const cleared = await save({ sourceOrder, customProviders: [{ ...moved, apiKey: "" }] });
  assert.deepEqual(cleared.sources[0].secret, { hasSecret: false });
  assert.equal(cleared.activeSource.id, beta.id);
  await unavailable(alpha);
  await completed(await generate(), beta);
  check(await save({ sourceOrder, customProviders: [alpha] }), sourceOrder, named);

  await request("/api/generation-queue", { concurrency: 1 }, "PUT");
  gate = Promise.withResolvers();
  const batch = await generate(undefined, 2);
  await t.waitFor(() => assert.equal(calls.length, 1), { interval: 5 });
  const switched = order(beta, moved, gamma);
  check(await save({ sourceOrder: switched, customProviders: [moved] }), switched, [beta, moved, gamma]);
  const next = await generate();
  gate.resolve();
  await completed(batch, alpha, 2);
  await completed(next, beta);
  await completed(await generate(moved), moved);

  const legacy = await save({ sourceOrder: builtins, localOpenAI: { apiKey: "", preserveApiKey: true } });
  assert.deepEqual(legacy.sourceOrder.slice(0, 3), builtins);
  assert.deepEqual(legacy.sourceOrder.slice(3).sort(), named.map((s) => s.id).sort());
  check(legacy, legacy.sourceOrder, [moved, beta, gamma]);
  await completed(await generate(), local);

  const retained = [moved, official, gamma];
  const saved = await save({
    sourceOrder: order(moved, official), customProviders: [official], removedProviderIds: [beta.id]
  });
  check(saved, [...order(moved, official), gamma.id], retained);
  assert.equal(calls.length, 0);
  await shutdown();
  api = boot();
  assert.deepEqual(await request(config), saved);
  await unavailable(beta);
  await save({ sourceOrder: order(...named) }, 400);
  assert.deepEqual(await request(config), saved);
  await completed(await generate(), moved);
  for (const source of [gamma, local]) await discover(source);
  assert.equal(calls.length, 0);
  await shutdown();
}
