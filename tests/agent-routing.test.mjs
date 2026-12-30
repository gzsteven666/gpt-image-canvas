import assert from "node:assert/strict";
import { bindAgentTarget } from "../apps/web/src/features/canvas/generationFlow.ts";
import { on, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { after, mock, test } from "node:test";

const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const defaults = { size: { width: 1024, height: 1024 }, quality: "auto", outputFormat: "png", count: 1 };

function isolate() {
  const scratch = join(import.meta.dirname, "..", ".codex-temp");
  mkdirSync(scratch, { recursive: true });
  const dataDir = mkdtempSync(join(scratch, "agent-routing-"));
  const env = process.env;
  process.env = {
    NODE_TEST_CONTEXT: env.NODE_TEST_CONTEXT,
    DATA_DIR: dataDir, HOME: dataDir, USERPROFILE: dataDir, SQLITE_JOURNAL_MODE: "DELETE"
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "dotenv") return { shortCircuit: true, url: "data:text/javascript,export function config() {}" };
      return next(specifier, context);
    }
  });
  let blocked = 0;
  after(() => {
    mock.restoreAll();
    hooks.deregister();
    process.env = env;
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(blocked, 0, "Unexpected outbound connection");
  });

  const connect = Socket.prototype.connect;
  mock.method(Socket.prototype, "connect", function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options.host !== "127.0.0.1") {
      blocked++;
      throw new Error("Only loopback connections are allowed");
    }
    return connect.apply(this, args);
  });
  // LangChain normally downloads the tokenizer. Use the installed ranks instead.
  const openai = createRequire(api.resolve("@langchain/openai"));
  const core = createRequire(openai.resolve("@langchain/core/messages"));
  const send = globalThis.fetch;
  mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.href === "data:,") return new Response("");
    if (url.hostname === "tiktoken.pages.dev") {
      const name = url.pathname.split("/").at(-1).replace(".json", "");
      return Response.json(core("js-tiktoken/ranks/" + name));
    }
    if (url.hostname !== "127.0.0.1") {
      blocked++;
      throw new Error("Unexpected provider request");
    }
    return send(input, { ...init, redirect: "error" });
  });
  return dataDir;
}

async function run(socket, message, expectedStatus = "succeeded") {
  const events = on(socket, "message", { signal: AbortSignal.timeout(10000) });
  socket.send(JSON.stringify(message));
  let result;
  for await (const [data] of events) {
    const event = JSON.parse(data);
    if (event.type === "error") assert.fail(event.code);
    if (event.type === "plan_created") result = event.plan;
    if (event.type === "job_completed") result = event.record;
    if (event.type === "plan_updated" && expectedStatus === "failed") result = event.plan;
    if (event.type === "run_done") {
      assert.equal(event.status, expectedStatus, message.type);
      assert.ok(result, message.type);
      return result;
    }
  }
}

const dataDir = isolate();
test("Agent chat, planned images and manual images route independently", { timeout: 60000 }, async t => {
  const { runtimePaths } = await import("../apps/api/dist/infrastructure/runtime.js");
  assert.equal(runtimePaths.dataDir, dataDir);
  const { closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
  const { app, agentWebSocketServer } = await import("../apps/api/dist/server/app.js");
  const { closeAllAgentSessions } = await import("../apps/api/dist/domain/agent/websocket-session.js");
  // The upgrade handler and server need the same ESM instance for their WebSocket symbols.
  const { serve } = await import("../apps/api/node_modules/@hono/node-server/dist/index.mjs");
  const WebSocket = api("ws");
  const server = serve({
    fetch: app.fetch, websocket: { server: agentWebSocketServer }, hostname: "127.0.0.1", port: 0
  });
  const calls = [];
  let leakedRoute = false;
  let injected;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const edits = req.url.endsWith("/images/edits");
    const form = edits ? await new Response(bytes, { headers: req.headers }).formData() : undefined;
    if (edits) {
      const image = form.get("image") ?? form.get("image[]");
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(png, "base64"));
    }
    const body = edits ? "" : bytes.toString();
    const model = edits ? form.get("model") : JSON.parse(body).model;
    const label = req.url.split("/")[1];
    calls.push([req.method, req.url, model, req.headers.authorization === "Bearer fake-" + label]);
    if (req.url.endsWith("/chat/completions")) {
      leakedRoute ||= routeValues.some(value => body.includes(value));
      const content = JSON.stringify({
        schemaVersion: 1, title: "Poster", status: "awaiting_confirmation", createdBy: "agent",
        defaults: { ...defaults, ...injected },
        jobs: [{ id: "poster", role: "final_image", prompt: "Poster", count: 1, references: [], ...injected }],
        edges: []
      });
      res.setHeader("Content-Type", "text/event-stream");
      for (const delta of [{ role: "assistant", content }, {}]) {
        res.write("data: " + JSON.stringify({
          id: "chatcmpl-test", object: "chat.completion.chunk", model, created: 0,
          choices: [{ index: 0, delta, finish_reason: delta.content ? null : "stop" }]
        }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ b64_json: png }] }));
    }
  });
  t.after(() => {
    closeAllAgentSessions();
    agentWebSocketServer.close();
    server.close();
    upstream.closeAllConnections();
    upstream.close();
    closeDatabase();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = "http://127.0.0.1:" + upstream.address().port;
  const chat = {
    apiKey: "fake-chat", baseUrl: origin + "/chat/v1", model: "deepseek-v4-pro", supportsVision: false, timeoutMs: 5000
  };
  const sources = ["alpha", "beta", "gamma"].map((label, i) => ({
    id: "custom-00000000-0000-4000-8000-00000000000" + i, label, model: label + "-default",
    apiKey: "fake-" + label, baseUrl: origin + "/" + label + "/v1", timeoutMs: 5000
  }));
  const routeValues = ["providerSourceId", "agent-chosen", ...sources.flatMap(s => [s.id, s.model, s.apiKey, s.baseUrl])];
  async function connect(t) {
    calls.length = 0;
    const socket = new WebSocket("ws://127.0.0.1:" + server.address().port + "/api/agent/ws");
    t.after(() => socket.terminate());
    await once(socket, "open");
    return socket;
  }
  async function request(path, body, method = body ? "PUT" : "GET") {
    const response = await app.request(path, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 200, method + " " + path);
    return response.json();
  }
  async function configure(order, customProviders) {
    const sourceOrder = [...order.map(s => s.id), "local-openai", "env-openai", "codex"];
    const config = await request("/api/provider-config", { sourceOrder, customProviders });
    assert.equal(config.activeSource.id, order[0].id);
  }
  function checkImage(record, source, model) {
    assert.deepEqual(calls.splice(0), [["POST", "/" + source.label + "/v1/images/generations", model, true]]);
    assert.equal(record.status, "succeeded");
    assert.equal(record.providerSourceId, source.id);
    assert.equal(record.model, model);
  }

  await t.test("planning without an available image source invents no route", async t => {
    const socket = await connect(t);
    await request("/api/agent-config", chat);
    assert.equal((await request("/api/provider-config")).activeSource, undefined);
    injected = { providerSourceId: sources[0].id, model: "unauthorized" };
    const plan = await run(socket, { type: "user_message", text: "Create one poster." });
    assert.equal(plan.defaults.providerSourceId, undefined);
    assert.equal(plan.defaults.model, undefined);
    assert.deepEqual(calls, [["POST", "/chat/v1/chat/completions", chat.model, true]]);
  });

  const cases = ["012", "021", "102", "120", "201", "210"].map(order => [
    order, { providerSourceId: sources[order[0]].id, model: "agent-chosen" }
  ]);
  cases.push(["012", { providerSourceId: sources[0].id }], ["012", { model: "agent-chosen" }], ["012", {}]);
  for (const [index, [order, selection]] of cases.entries()) {
    const [agent, manual, other] = [...order].map(n => sources[n]);
    const chatFirst = index % 2 === 0;
    const fields = Object.keys(selection).join(" + ") || "defaults";
    await t.test(`${fields}: Agent ${agent.label}, manual ${manual.label}, switch to ${other.label}`, async t => {
      const socket = await connect(t);
      if (chatFirst) await request("/api/agent-config", chat);
      await configure(selection.providerSourceId ? [manual, agent, other] : [agent, manual, other], sources);
      if (!chatFirst) await request("/api/agent-config", chat);
      const model = selection.model ?? agent.model;

      injected = { providerSourceId: manual.id, model: "unauthorized" };
      const plan = await run(socket, {
        type: "user_message", text: "Create one poster.", defaults: { ...defaults, ...selection }
      });
      assert.deepEqual(calls.splice(0), [["POST", "/chat/v1/chat/completions", chat.model, true]]);
      assert.notEqual(plan.defaults.providerSourceId, injected.providerSourceId);
      assert.notEqual(plan.defaults.model, injected.model);

      await configure([other, manual, agent], [{ ...agent, model: "changed" }]);
      let { record } = await request("/api/images/generate", {
        ...defaults, prompt: "Manual", providerSourceId: manual.id, model: "manual-chosen"
      }, "POST");
      await t.waitFor(async () => {
        ({ record } = await request("/api/generations/" + record.id));
        assert.ok(record.completedAt);
      }, { interval: 5, timeout: 5000 });
      checkImage(record, manual, "manual-chosen");

      const executed = await run(socket, { type: "execute_plan", planId: plan.id, plan: chatFirst ? undefined : plan });
      checkImage(executed, agent, model);
      assert.equal(plan.defaults.providerSourceId, agent.id);
      assert.equal(plan.defaults.model, model);
    });
  }

  await t.test("a restored plan without a source cannot use the global route, and uses the displayed Agent choice on confirmation", async t => {
    const [manual, agent] = sources;
    await configure(sources, sources);
    const socket = await connect(t);
    const original = await run(socket, {
      type: "user_message", text: "Keep the original product", defaults: { ...defaults, preservePrompt: true },
      selectedReferences: [{ id: "original", assetId: "external", label: "original.png", dataUrl: "data:image/png;base64," + png }]
    });
    const assetId = original.jobs[0].references[0].assetId;
    assert.ok(assetId && assetId !== "external");
    const legacy = structuredClone(original);
    delete legacy.defaults.providerSourceId;
    assert.equal(legacy.defaults.model, manual.model);
    socket.terminate();
    const resumed = await connect(t);
    const failed = await run(resumed, { type: "execute_plan", planId: legacy.id, plan: legacy }, "failed");
    assert.equal(failed.jobs[0].status, "blocked");
    assert.deepEqual(calls, []);
    const target = { providerSourceId: agent.id, model: "agent-chosen" };
    assert.equal(bindAgentTarget(legacy), legacy);
    assert.equal(bindAgentTarget(original, target), original);
    const plan = bindAgentTarget(legacy, target);
    assert.equal(legacy.defaults.providerSourceId, undefined);
    const executed = await run(await connect(t), { type: "execute_plan", planId: plan.id, plan });
    assert.deepEqual(calls.splice(0), [["POST", "/beta/v1/images/edits", target.model, true]]);
    assert.equal(executed.providerSourceId, agent.id);
    assert.equal(executed.status, "succeeded");
  });
  await t.test("an explicitly missing source cannot borrow the active source or its model", async t => {
    const socket = await connect(t);
    const [missing, active] = sources;
    await configure([active, missing], [active, { ...missing, apiKey: "" }]);
    injected = { providerSourceId: active.id, model: active.model };
    const plan = await run(socket, {
      type: "user_message", text: "Create one poster.", defaults: { providerSourceId: missing.id }
    });
    assert.equal(plan.defaults.providerSourceId, missing.id);
    assert.equal(plan.defaults.model, undefined);
    const failed = await run(socket, { type: "execute_plan", planId: plan.id }, "failed");
    assert.equal(failed.jobs[0].status, "blocked");
    assert.deepEqual(calls, [["POST", "/chat/v1/chat/completions", chat.model, true]]);
  });
  await t.test("deleting a pinned source blocks the original-prompt plan instead of rerouting", async t => {
    const socket = await connect(t);
    const [original, replacement] = sources;
    await configure(sources, sources);
    const plan = await run(socket, {
      type: "user_message", text: "Original poster", defaults: { preservePrompt: true }
    });
    assert.equal(plan.defaults.providerSourceId, original.id);
    assert.equal(plan.defaults.model, original.model);
    const config = await request("/api/provider-config", {
      sourceOrder: [replacement.id, "local-openai", "env-openai", "codex"],
      removedProviderIds: [original.id]
    });
    assert.equal(config.activeSource.id, replacement.id);
    const failed = await run(socket, { type: "execute_plan", planId: plan.id, plan }, "failed");
    assert.equal(failed.jobs[0].status, "blocked");
    assert.deepEqual(calls, []);
  });
  assert.equal(leakedRoute, false, "Image route in chat request");
});
