import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Hono } = requireApi("hono");
const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dataDir = mkdtempSync(join(root, "queue-"));
mock.method(requireApi("dotenv"), "config", () => ({ parsed: {} }));
const originalEnv = process.env;
process.env = {
  NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  DATA_DIR: dataDir,
  OPENAI_API_KEY: "test",
  OPENAI_BASE_URL: "https://queue.invalid/v1",
  OPENAI_IMAGE_MODEL: "gpt-image-2"
};
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const payload = { prompt: "test", size: { width: 1024, height: 1024 }, count: 1, providerSourceId: "env-openai" };
const success = () => Response.json({ data: [{ b64_json: png }] });
let respond;
mock.method(globalThis, "fetch", async (url, init) => respond(new Request(url, init)));
const { registerImageRoutes } = await import("../apps/api/dist/server/routes/images.js");
const { closeDatabase, db } = await import("../apps/api/dist/infrastructure/database.js");
const { deleteGalleryOutput } = await import("../apps/api/dist/domain/project/project-store.js");
const { runTextToImageGeneration, createRunningTextToImageGeneration, markInterruptedGenerationRecordsFailed } =
  await import("../apps/api/dist/domain/generation/image-generation.js");
const tasks = await import("../apps/api/dist/domain/generation/generation-tasks.js");
const { createCodexImageProvider } = await import("../apps/api/dist/infrastructure/providers/codex-image-provider.js");
const { saveProviderConfig } = await import("../apps/api/dist/domain/providers/provider-config.js");
const { createConfiguredImageProvider } = await import("../apps/api/dist/domain/providers/image-provider-selection.js");
const { readGenerationHistory } = await import("../apps/api/dist/domain/generation/records.js");
const app = new Hono();
registerImageRoutes(app);
after(() => {
  closeDatabase();
  mock.restoreAll();
  process.env = originalEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

async function request(path, body, method = body ? "POST" : "GET", status = 200) {
  const response = await app.request("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, status);
  return response.json();
}

const read = async (id) => (await request("generations/" + id)).record;
const submit = async (input, mode = "generate") => (await request("images/" + mode, { ...payload, ...input })).record;
const cancel = async (id) => (await request("generations/" + id + "/cancel", {})).record;
const limit = (concurrency, status) => request("generation-queue", { concurrency }, "PUT", status);

async function until(check) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
    await setImmediate();
  }
  assert.fail("Timed out waiting for queue state");
}

async function finished(id) {
  return until(async () => {
    const record = await read(id);
    return record.completedAt && record;
  });
}

test("default limit is shared by batches and duplicate submissions", async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  respond = async (req) => {
    calls.push(await req.json());
    await gate.promise;
    return success();
  };
  const first = { clientRequestId: randomUUID(), count: 4 };
  const second = { clientRequestId: randomUUID(), count: 2 };
  const [a, b, copy] = await Promise.all([submit(first), submit(second), submit(first)]);
  try {
    await until(() => calls.length >= 2);
    await setImmediate();
    assert.equal(calls.length, 2);
    assert.equal(a.id, copy.id);
    assert.equal((await read(a.id)).status, "running");
    assert.equal((await read(b.id)).status, "pending");
    assert.equal(b.startedAt, undefined);
  } finally {
    gate.resolve();
  }
  for (const { id, count } of [a, b]) {
    const record = await finished(id);
    assert.equal(record.status, "succeeded");
    assert.equal(record.outputs.length, count);
    assert.ok(record.createdAt <= record.startedAt && record.startedAt <= record.completedAt);
  }
  assert.equal((await submit(first)).status, "succeeded");
  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.n === 1));
});

test("only integer limits 1-4 persist and changes take effect without preempting work", async () => {
  assert.deepEqual(await request("generation-queue"), { concurrency: 2 });
  for (const value of [0, 5, null, -1, 1.5, true, "2", undefined]) {
    await limit(value, 400);
  }
  assert.deepEqual(await request("generation-queue"), { concurrency: 2 });
  const gates = [];
  respond = () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  };
  await limit(1);
  const { id } = await submit({ count: 4 });
  await until(() => gates.length === 1);
  assert.deepEqual(await limit(3), { concurrency: 3 });
  await until(() => gates.length === 3);
  await limit(1);
  gates[0].resolve(success());
  gates[1].resolve(success());
  await until(async () => (await read(id)).outputs.length === 2);
  assert.equal(gates.length, 3);
  gates[2].resolve(success());
  await until(() => gates.length === 4);
  gates[3].resolve(success());
  assert.equal((await finished(id)).status, "succeeded");
  assert.deepEqual(await request("generation-queue"), { concurrency: 1 });
});

function seeded(seed) {
  return (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * bound);
  };
}

test("seed 0x51a7: output slots survive out-of-order success, failure, deletion and replay", async () => {
  const choose = seeded(0x51a7);
  const sharp = requireApi("sharp");
  const images = await Promise.all(Array.from({ length: 16 }, async (_, i) => {
    const bytes = await sharp({ create: { width: i + 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
    return JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }] });
  }));
  for (const count of [4, 8, 16, 4, 8, 16]) {
    const concurrency = choose(3) + 2;
    await limit(concurrency);
    const pending = [];
    let calls = 0;
    respond = () => {
      const gate = Promise.withResolvers();
      pending.push({ index: calls++, gate });
      return gate.promise;
    };
    const input = { clientRequestId: randomUUID(), count };
    const { id } = await submit(input);
    const expected = [];
    const failedIndex = choose(count);
    for (let remaining = count; remaining > 0; remaining--) {
      await until(() => pending.length === Math.min(remaining, concurrency));
      const [{ index, gate }] = pending.splice(choose(pending.length), 1);
      const failed = index === failedIndex;
      gate.resolve(failed ? new Response(null, { status: 400 }) : new Response(images[index]));
      const output = await until(async () => (await read(id)).outputs.find((o) => o.outputIndex === index));
      assert.equal(output.status, failed ? "failed" : "succeeded");
      assert.equal(output.asset?.width, failed ? undefined : index + 1);
      if (!failed && remaining > 1 && (remaining >= count - 1 || choose(3) === 0)) {
        assert.ok(deleteGalleryOutput(output.id));
      } else {
        expected.push([index, output.id]);
      }
    }
    expected.sort(([a], [b]) => a - b);
    const record = await finished(id);
    assert.equal(record.status, "partial");
    assert.equal(calls, count);
    for (const item of [record, await submit(input), readGenerationHistory().find((r) => r.id === id)]) {
      assert.deepEqual(item.outputs.map((o) => [o.outputIndex, o.id]), expected);
    }
  }
});

test("seed 0xcace: cancellation stops pending and active images and ignores late replies", async () => {
  const choose = seeded(0xcace);
  for (const concurrency of [1, 2, 3, 4]) {
    await limit(concurrency);
    const calls = [];
    respond = (req) => {
      const gate = Promise.withResolvers();
      calls.push({ gate, signal: req.signal });
      return gate.promise;
    };
    const running = await submit({ count: 16 });
    const queued = await submit({ count: 2 ** choose(5) });
    const completed = choose(5);
    for (let i = 0; i < completed; i++) {
      await until(() => calls.length === concurrency + i);
      calls[i].gate.resolve(success());
    }
    await until(async () => calls.length === concurrency + completed && (await read(running.id)).outputs.length === completed);
    const pending = await cancel(queued.id);
    assert.equal(pending.status, "cancelled");
    assert.equal(pending.startedAt, undefined);
    assert.ok(pending.completedAt);
    const stopped = await cancel(running.id);
    assert.equal(stopped.status, "cancelled");
    assert.ok(stopped.startedAt <= stopped.completedAt);
    assert.equal(stopped.outputs.length, completed);
    for (const { gate, signal } of calls.slice(completed)) {
      assert.ok(signal.aborted);
      gate.resolve(choose(2) ? success() : new Response(null, { status: 500 }));
    }
    const total = calls.length;
    respond = () => { calls.push(null); return success(); };
    const next = await submit({ count: 4 });
    assert.equal((await finished(next.id)).status, "succeeded");
    assert.equal(calls.length, total + 4);
    for (const record of [pending, stopped]) {
      assert.deepEqual(await read(record.id), record);
      assert.deepEqual(await cancel(record.id), record);
      assert.deepEqual(await submit({ clientRequestId: record.id }), record);
    }
  }
  await request("generations/missing/cancel", {}, "POST", 404);
});

test("simultaneous edits reuse one reference per asset and pin each model", async () => {
  const models = ["gpt-image-2.5", "gpt-image-2.5-flare"];
  const sent = [];
  respond = async (req) => {
    const body = await req.formData();
    sent.push([new URL(req.url).pathname, body.get("model"), body.get("n")]);
    return success();
  };
  const inputs = models.map((model) => ({
    clientRequestId: randomUUID(), model, referenceImages: [{ dataUrl: "data:image/png;base64," + png }]
  }));
  const [a, b, duplicate] = await Promise.all([...inputs, inputs[0]].map((input) => submit(input, "edit")));
  assert.equal(a.id, duplicate.id);
  assert.deepEqual(a.referenceAssetIds, b.referenceAssetIds);
  assert.equal(a.referenceAssetIds.length, 1);
  for (const record of [a, b]) assert.equal((await finished(record.id)).status, "succeeded");
  assert.deepEqual(sent.sort(), models.map((m) => ["/v1/images/edits", m, "1"]).sort());
  const reuse = await submit({ referenceAssetIds: a.referenceAssetIds }, "edit");
  assert.equal((await finished(reuse.id)).status, "succeeded");
  assert.deepEqual(reuse.referenceAssetIds, a.referenceAssetIds);
});

const limited = (retryAfter) => Response.json({ error: { message: "Slow down" } }, {
  status: 429, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter }
});

test("Codex keeps the Responses model separate and does not retry unqualified 429s", async () => {
  const provider = createCodexImageProvider({
    baseURL: "https://codex.invalid", imageModel: "default", responsesModel: "planner",
    timeoutMs: 5000, getSession: async () => ({ accessToken: "fake" })
  });
  const bodies = [];
  respond = async (req) => {
    bodies.push(await req.json());
    return limited();
  };
  const { record } = await runTextToImageGeneration({
    ...payload, model: "gpt-image-2.5", quality: "auto", originalPrompt: "test", outputFormat: "png",
    presetId: "none", sizeApiValue: "1024x1024"
  }, provider);
  assert.equal(record.status, "failed");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, "planner");
  assert.equal(bodies[0].tools[0].model, record.model);
});

test("missing or invalid Retry-After and a throttled image download never replay a generation", async () => {
  for (const value of [undefined, "-1", "1.5", "1sec", "invalid", "9".repeat(400), "Sun, 06 Nov 1994 08:49:37 GMT"]) {
    let calls = 0;
    respond = () => ++calls === 1 ? limited(value) : success();
    assert.equal((await finished((await submit({})).id)).status, "failed");
    assert.equal(calls, 1);
  }
  const methods = [];
  respond = (req) => {
    methods.push(req.method);
    return req.method === "POST" ? Response.json({ data: [{ url: "https://asset.invalid/1" }] }) : limited("1");
  };
  assert.equal((await finished((await submit({})).id)).status, "failed");
  assert.deepEqual(methods, ["POST", "GET"]);
});

test("Retry-After gates one custom source, releases the shared slot for Agent and can be cancelled", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2025, 0, 1) });
  await limit(1);
  const providers = ["manual", "agent"].map((label) => ({
    id: "custom-" + randomUUID(), label, model: "gpt-image-2", apiKey: "test",
    timeoutMs: 5000, baseUrl: "https://" + label + ".invalid/v1"
  }));
  saveProviderConfig({
    sourceOrder: ["env-openai", "local-openai", "codex", ...providers.map((p) => p.id)],
    customProviders: providers
  });
  const manual = { providerSourceId: providers[0].id };
  const agentProvider = await createConfiguredImageProvider(undefined, providers[1].id);
  const inputs = { ...payload, originalPrompt: "agent", presetId: "none", quality: "auto", outputFormat: "png", sizeApiValue: "1024x1024" };
  for (const cancelRetry of [false, true]) {
    const times = [];
    const start = Date.now();
    const due = new Date(start + 3000);
    const gate = Promise.withResolvers();
    let agentCalls = 0;
    respond = (request) => {
      if (new URL(request.url).hostname === "agent.invalid") {
        agentCalls++;
        return success();
      }
      times.push(Date.now());
      return times.length === 1 ? gate.promise : success();
    };
    const first = await submit(manual);
    const peer = await submit(manual);
    const agent = runTextToImageGeneration(inputs, agentProvider);
    await setImmediate();
    assert.equal(agentCalls, 0);
    gate.resolve(limited(cancelRetry ? due.toUTCString() : "3"));
    await until(async () => (await read(first.id)).retryAt);
    const result = await agent;
    assert.equal(result.record.status, "succeeded");
    assert.equal(result.record.providerSourceId, providers[1].id);
    assert.equal(agentCalls, 1);
    for (const record of [first, peer]) {
      assert.equal((await read(record.id)).retryAt, due.toISOString());
    }
    assert.equal((await read(peer.id)).status, "pending");
    if (cancelRetry) assert.equal((await cancel(first.id)).retryAt, undefined);
    t.mock.timers.tick(2999);
    await setImmediate();
    assert.deepEqual(times, [start]);
    t.mock.timers.tick(1);
    assert.equal((await finished(peer.id)).startedAt, due.toISOString());
    const terminal = await finished(first.id);
    assert.equal(terminal.status, cancelRetry ? "cancelled" : "succeeded");
    assert.equal(terminal.startedAt, first.startedAt);
    assert.equal(terminal.retryAt, undefined);
    assert.deepEqual(times, cancelRetry ? [start, +due] : [start, +due, +due]);
  }
});

test("overlapping throttles use the later deadline and a bounded retry budget per image", async (t) => {
  const start = Date.UTC(2025, 0, 2);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  await limit(2);
  const times = [];
  respond = () => {
    times.push(Date.now() - start);
    return limited(times.length === 1 ? "4" : "1");
  };
  const { id } = await submit({ count: 2 });
  await until(async () => Date.parse((await read(id)).retryAt) === start + 4000);
  t.mock.timers.tick(3999);
  await setImmediate();
  assert.deepEqual(times, [0, 0]);
  t.mock.timers.tick(1);
  await until(async () => Date.parse((await read(id)).retryAt) === start + 5000);
  t.mock.timers.tick(1000);
  const record = await finished(id);
  assert.equal(record.status, "failed");
  assert.equal(record.outputs.length, 2);
  assert.equal(record.retryAt, undefined);
  assert.deepEqual(times, [0, 0, 4000, 4000, 5000, 5000]);
});

test("local credentials without a base URL never follow the environment endpoint", async () => {
  saveProviderConfig({
    sourceOrder: ["env-openai", "local-openai", "codex"],
    localOpenAI: { apiKey: "test-local", baseUrl: "" }
  });
  const sent = [];
  respond = (req) => {
    sent.push([req.url, req.headers.get("authorization") === "Bearer test-local"]);
    return success();
  };
  for (const providerSourceId of ["local-openai", "env-openai"]) {
    assert.equal((await finished((await submit({ providerSourceId })).id)).status, "succeeded");
  }
  assert.deepEqual(sent, [
    ["https://api.openai.com/v1/images/generations", true],
    ["https://queue.invalid/v1/images/generations", false]
  ]);
});

test("active and terminal edits replay without reopening a missing reference", async () => {
  respond = success;
  const { asset } = (await finished((await submit({})).id)).outputs[0];
  const path = join(dataDir, "assets", asset.fileName);
  const input = { clientRequestId: randomUUID(), referenceAssetIds: [asset.id] };
  const gate = Promise.withResolvers();
  let calls = 0;
  respond = (req) => {
    if (req.url === "data:,") return new Response("");
    calls++;
    return gate.promise;
  };
  const active = await submit(input, "edit");
  await until(() => calls === 1);
  renameSync(path, path + ".unavailable");
  try {
    assert.deepEqual(await submit(input, "edit"), active);
    await request("images/edit", { ...payload, ...input, clientRequestId: randomUUID() }, "POST", 400);
    gate.resolve(success());
    const done = await finished(active.id);
    assert.deepEqual(await submit(input, "edit"), done);
    assert.equal(calls, 1);
  } finally {
    gate.resolve(success());
    renameSync(path + ".unavailable", path);
    await finished(active.id);
  }
});

test("seed 0x1a7: interruption repairs only unfinished slots, never deleted successes", async () => {
  const choose = seeded(0x1a7);
  const insert = db.$client.prepare(`INSERT INTO generation_outputs
    (id, generation_id, output_index, status, created_at) VALUES (?, ?, ?, ?, ?)`);
  for (let count = 1; count <= 16; count++) {
    const { id } = createRunningTextToImageGeneration({
      ...payload, originalPrompt: "audit", presetId: "none", outputFormat: "png", quality: "auto", count
    });
    const kept = [];
    const failed = [];
    const visible = [];
    for (let slot = 0; slot < count; slot++) {
      const kind = slot === count - 1 ? 0 : choose(4);
      if (kind !== 3) visible.push(slot);
      if (kind < 2) failed.push(slot);
      if (kind === 0) continue;
      const outputId = randomUUID();
      insert.run(outputId, id, slot, kind === 1 ? "failed" : "succeeded", new Date().toISOString());
      if (kind === 3) assert.ok(deleteGalleryOutput(outputId));
      else kept.push(outputId);
    }
    markInterruptedGenerationRecordsFailed();
    const record = await read(id);
    assert.deepEqual(record.outputs.filter(o => o.status === "failed").map(o => o.outputIndex), failed);
    assert.deepEqual(record.outputs.filter(o => kept.includes(o.id)).map(o => o.id), kept);
    assert.deepEqual(record.outputs.map(o => o.outputIndex), visible);
    markInterruptedGenerationRecordsFailed();
    assert.deepEqual(await read(id), record);
  }
});

test("shutdown interrupts retries, running and pending work and rejects new submissions", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  await limit(1);
  saveProviderConfig({
    sourceOrder: ["env-openai", "local-openai", "codex"],
    localOpenAI: { apiKey: "test-local", baseUrl: "https://local.invalid/v1" }
  });
  const { CosAssetStorageAdapter } = await import("../apps/api/dist/infrastructure/storage/asset-storage.js");
  const upload = Promise.withResolvers();
  const put = t.mock.method(CosAssetStorageAdapter.prototype, "putObject", () => upload.promise);
  db.$client.exec(`INSERT OR REPLACE INTO storage_configs
    (id, provider, enabled, secret_id, secret_key, bucket, region, created_at, updated_at)
    VALUES ('cos','cos',1,'test','test','local','test','2026-01-01','2026-01-01')`);
  const gate = Promise.withResolvers();
  const calls = [];
  respond = (req) => {
    calls.push(req.signal);
    if (calls.length === 1) return limited("30");
    return calls.length === 2 ? success() : gate.promise;
  };
  const retry = await submit({});
  await until(async () => (await read(retry.id)).retryAt);
  const running = await submit({ providerSourceId: "local-openai", count: 2 });
  await until(() => calls.length === 3 && put.mock.callCount() === 1);
  const original = (await read(running.id)).outputs[0].asset;
  const pending = await submit({ count: 2 });
  let drained = false;
  const shutdown = tasks.shutdownGenerationTaskManager().then(() => { drained = true; });
  gate.resolve(success());
  await setImmediate();
  try {
    assert.ok(calls[2].aborted);
    assert.equal(drained, false, "shutdown must wait for the sibling upload");
  } finally {
    upload.resolve({});
  }
  await shutdown;
  await tasks.shutdownGenerationTaskManager();
  await request("images/generate", payload, "POST", 503);
  await request("images/edit", { ...payload, referenceAssetIds: ["missing"] }, "POST", 503);
  t.mock.timers.tick(90000);
  await setImmediate();
  assert.equal(calls.length, 3);
  const uploaded = tasks.readGenerationTaskRecord(running.id).outputs[0].asset;
  assert.equal(uploaded.id, original.id);
  assert.equal(uploaded.cloud.status, "uploaded");
  assert.equal(readFileSync(join(dataDir, "assets", uploaded.fileName)).toString("base64"), png);
  for (const record of [retry, pending, running]) {
    const final = tasks.readGenerationTaskRecord(record.id);
    assert.equal(final.status, record === running ? "partial" : "failed");
    assert.equal(final.outputs.at(-1).status, "failed");
    assert.equal(final.outputs.length, record.count);
    assert.ok(final.completedAt);
    assert.equal(final.retryAt, undefined);
  }
});
