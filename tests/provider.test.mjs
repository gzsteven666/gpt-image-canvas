import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Hono } = requireApi("hono");
const root = fileURLToPath(new URL("../.codex-temp/", import.meta.url));
mkdirSync(root, { recursive: true });
const dataDir = mkdtempSync(join(root, "provider-"));
const env = {
  NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  DATA_DIR: dataDir,
  OPENAI_API_KEY: "test-env",
  OPENAI_BASE_URL: "https://env.invalid/v1",
  OPENAI_IMAGE_MODEL: "gpt-image-2"
};

const originalEnv = process.env;
process.env = { ...env };
mock.method(requireApi("dotenv"), "config", () => ({ parsed: {} }));
let respond;
mock.method(globalThis, "fetch", async (url, init) => respond(new Request(url, init)));
beforeEach(() => {
  process.env = { ...env };
  respond = () => assert.fail("Unexpected provider request");
});
after(() => {
  closeDatabase();
  mock.restoreAll();
  process.env = originalEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

const { closeDatabase } = await import("../apps/api/dist/infrastructure/database.js");
const { registerAgentConfigRoutes } = await import("../apps/api/dist/server/routes/agent-config.js");
const { registerProviderConfigRoutes } = await import("../apps/api/dist/server/routes/provider-config.js");
const { parseGeneratePayload, parseEditPayload } = await import("../apps/api/dist/server/http/validation.js");
const { createOpenAIImageProvider, ProviderError } = await import("../apps/api/dist/infrastructure/providers/image-provider.js");
const { createCodexImageProvider } = await import("../apps/api/dist/infrastructure/providers/codex-image-provider.js");
const { createConfiguredImageProvider } = await import("../apps/api/dist/domain/providers/image-provider-selection.js");
const { saveProviderConfig } = await import("../apps/api/dist/domain/providers/provider-config.js");
const { startTextToImageGenerationTask, readGenerationTaskRecord } = await import("../apps/api/dist/domain/generation/generation-tasks.js");
const { getGalleryImages, getProjectState } = await import("../apps/api/dist/domain/project/project-store.js");
const {
  getGenerationRecord, readStoredAsset, readStoredAssetMetadata, runReferenceImageGeneration, runTextToImageGeneration,
  saveReferenceImageInput
} = await import("../apps/api/dist/domain/generation/image-generation.js");
const app = new Hono();
registerProviderConfigRoutes(app);
registerAgentConfigRoutes(app);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const otherPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const referenceImages = [{ dataUrl: `data:image/png;base64,${png}` }];
const payload = { prompt: "square", size: { width: 1024, height: 1024 }, outputFormat: "png", count: 1 };
const config = { apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL, model: env.OPENAI_IMAGE_MODEL, timeoutMs: 5000 };

test("ae7acd2: Images JSON and text have the same result; malformed responses reject the whole batch", async () => {
  const provider = createOpenAIImageProvider(config);
  const good = { b64_json: otherPng };
  const body = JSON.stringify({ data: [good, { url: referenceImages[0].dataUrl }] });
  const malformed = ["", "not JSON", "{", "[}", "[]", "null", "{}", '{"data":{}}', '{"data":[]}'];
  for (const bad of [null, 42, {}, { b64_json: "" }, { b64_json: 1 }, { url: "file:///invalid" }]) {
    malformed.push(JSON.stringify({ data: [good, bad] }));
  }
  for (const action of ["generate", "edit"]) {
    const parsed = action === "generate"
      ? parseGeneratePayload(payload)
      : await parseEditPayload({ ...payload, referenceImages });
    assert.ok(parsed.ok);
    for (const space of ["", " \n\t"]) {
      const text = space + body + space;
      for (const response of [new Response(text), Response.json(JSON.parse(text)), Response.json(text)]) {
        respond = () => response;
        const result = await provider[action]({ ...parsed.value, count: 2 });
        assert.deepEqual(result.images, [{ b64Json: otherPng }, { b64Json: png }]);
      }
    }
    for (const text of malformed) {
      respond = () => new Response(text);
      await assert.rejects(provider[action](parsed.value), {
        constructor: ProviderError, code: "unsupported_provider_behavior", status: 502
      }, `${action}: ${text}`);
    }
  }
});

async function models() {
  const response = await app.request("/api/provider-config/env-openai/models");
  assert.equal(response.status, 200);
  return response.json();
}

test("Agent model discovery uses only the saved chat channel and preserves manual deployments", async () => {
  const saved = { baseUrl: "https://chat.invalid/v1/", apiKey: "test-agent", model: "my-deployment", timeoutMs: 5000, supportsVision: true };
  const calls = [];
  const list = async () => {
    const response = await app.request("/api/agent-config/models?baseUrl=https://other.invalid");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return response.json();
  };
  const save = async (baseUrl) => {
    const result = await app.request("/api/agent-config", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...saved, baseUrl })
    });
    assert.equal(result.status, 200);
  };
  const chat = ["gpt-5.5", "org/chat:latest", "gemini-3.1-pro", "grok-4"];
  const other = ["gpt-image-2.6-flare", "dall-e-3", "gemini-3.1-flash-image", "xai/grok-imagine-image", "text-embedding-3",
    "tts-1", "whisper-1", "audio", "sora-2", "rerank-v3", "veo-3.0-generate-preview", "stable-diffusion-xl",
    "stable_diffusion_xl", "stable-diffusion3-medium", "dall_e_3", "stabilityai/stable.diffusion.3.5",
    "text-to-video", "flux-1.1-pro", "nano-banana-pro", "gpt-4o-transcribe", saved.apiKey, "bad id", 34, null];
  respond = (request) => {
    calls.push([request.method, request.url, request.headers.get("Authorization"), request.redirect]);
    return Response.json({ data: [null, ...[...other, ...chat, ...chat].map(id => ({ id }))] });
  };
  assert.deepEqual(await list(), { models: [], discovered: false });
  assert.deepEqual(calls, []);
  await save(saved.baseUrl);
  assert.deepEqual(await list(), { models: [saved.model, ...chat], discovered: true });
  assert.deepEqual(calls, [["GET", saved.baseUrl + "models", "Bearer " + saved.apiKey, "error"]]);

  const fallback = { models: [saved.model], discovered: false };
  for (const response of [Response.json({ data: other.map(id => ({ id })) }), Response.json({}), new Response("not JSON"),
    new Response(saved.apiKey, { status: 403 })]) {
    respond = () => response;
    assert.deepEqual(await list(), fallback);
  }
  respond = () => new Response(saved.apiKey, { status: 401 });
  assert.deepEqual(await list(), { ...fallback, unauthorized: true });
  respond = () => { throw new Error(saved.apiKey); };
  assert.deepEqual(await list(), fallback);
  await save("https://test.openai.azure.com/openai/v1");
  respond = () => { calls.push("unexpected catalog request"); };
  assert.deepEqual(await list(), fallback);
  assert.equal(calls.length, 1);
});

test("e1ce6a7: discovery retains configured models first and adds only distinct Images models", async () => {
  process.env.OPENAI_IMAGE_MODELS = "custom, gpt-image-2, custom";
  const configured = ["gpt-image-2", "custom"];
  const supported = ["gpt-image-2.5", "DALL-E-3", "GPT-IMAGE-1"];
  const other = ["gpt-5.5", "gemini-3.1-flash-image", "not-gpt-image-2", "dall-e", "", null, 42];
  for (const first of supported) {
    for (const second of supported) {
      const ids = [first, ...other, ...configured, second, first];
      respond = () => Response.json({ data: [null, { id: "gpt-image-bad id" }, ...ids.map((id) => ({ id }))] });
      assert.deepEqual(await models(), {
        models: first === second ? [...configured, first] : [...configured, first, second],
        discovered: true
      });
    }
  }
  for (const failure of [new Response("", { status: 403 }), new Response("bad JSON")]) {
    respond = () => failure;
    assert.deepEqual(await models(), { models: configured, discovered: false });
  }
});

test("bd3f0bd: Azure returns deployment names without consulting the catalog", async () => {
  const requests = [];
  respond = (request) => {
    requests.push(request.url);
    return Response.json({ data: [{ id: "gpt-image-catalog" }] });
  };
  for (const suffix of ["services.ai.azure.com", "openai.azure.com"]) {
    process.env.OPENAI_BASE_URL = `https://test.${suffix}/openai/v1/`;
    process.env.OPENAI_IMAGE_MODEL = "deploy-v1";
    for (const extra of ["production", "east_2", "gpt-image-2.5-flare"]) {
      process.env.OPENAI_IMAGE_MODELS = ` , ${extra}, deploy-v1,\t${extra},,`;
      assert.deepEqual(await models(), { models: ["deploy-v1", extra], discovered: false });
    }
  }
  assert.deepEqual(requests, []);
});

async function checkOutput(record, expected, bytes) {
  assert.equal(record.status, "succeeded");
  assert.equal(record.outputs.length, 1);
  const { id: outputId, asset } = record.outputs[0];
  const history = getProjectState().history.find((item) => item.id === record.id);
  const gallery = getGalleryImages().items.find((item) => item.outputId === outputId);
  for (const item of [record, history, gallery]) assert.partialDeepStrictEqual(item, expected);
  assert.equal(history.outputs[0].asset.id, asset.id);
  assert.equal(gallery.generationId, record.id);
  assert.equal(gallery.asset.id, asset.id);
  assert.partialDeepStrictEqual(await readStoredAssetMetadata(asset.id), { id: asset.id, model: expected.model });
  assert.equal((await readStoredAsset(asset.id)).bytes.toString("base64"), bytes);
  return asset.id;
}

test("4509fae: generate and edit reject the same invalid models and provider IDs", async () => {
  for (const value of [null, 42, {}, [], "", "bad id", "x\ny", "a".repeat(201)]) {
    for (const field of ["model", "providerSourceId"]) {
      const input = { ...payload, [field]: value };
      for (const parsed of [parseGeneratePayload(input), await parseEditPayload({ ...input, referenceImages })]) {
        assert.equal(parsed.ok, false, JSON.stringify(input));
        assert.equal(parsed.error.error.code, field === "model" ? "invalid_model" : "invalid_provider");
      }
    }
  }
});

test("4509fae/3006024: generation and edit preserve model and quality through history and metadata", async () => {
  const requests = [];
  respond = (request) => {
    requests.push(request);
    return Response.json({ data: [{ b64_json: png }] });
  };
  const provider = await createConfiguredImageProvider(undefined, "env-openai");
  for (const model of [undefined, "gpt-image-2.5", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "org/custom:v1"]) {
    for (const quality of ["auto", "xhigh", "max"]) {
      const input = { ...payload, model, quality };
      const expected = { model: model ?? "gpt-image-2", quality, providerSourceId: "env-openai" };
      const parsed = parseGeneratePayload(input);
      assert.ok(parsed.ok);
      const generated = await runTextToImageGeneration(parsed.value, provider);
      const id = await checkOutput(generated.record, { ...expected, mode: "generate" }, png);
      const generate = requests.shift();
      assert.equal(generate.url, config.baseURL + "/images/generations");
      assert.partialDeepStrictEqual(await generate.json(), { model: expected.model, quality, n: 1 });

      const edit = await parseEditPayload({ ...input, referenceImages, referenceAssetIds: [id] });
      assert.ok(edit.ok);
      const edited = await runReferenceImageGeneration(edit.value, provider);
      const editedId = await checkOutput(edited.record, { ...expected, mode: "edit" }, png);
      assert.notEqual(editedId, id);
      assert.deepEqual(getGenerationRecord(edited.record.id).referenceAssetIds, [id]);
      const request = requests.shift();
      assert.equal(request.url, config.baseURL + "/images/edits");
      const form = await request.formData();
      assert.equal(form.get("model"), expected.model);
      assert.equal(form.get("quality"), quality);
      assert.equal(requests.length, 0);
    }
  }
});

test("ID-only edits resolve stored references in order and reject missing or invalid lists", async () => {
  const provider = createOpenAIImageProvider(config);
  const [first, second] = await Promise.all([png, otherPng].map(async (bytes) => {
    const asset = await saveReferenceImageInput({ dataUrl: `data:image/png;base64,${bytes}` });
    return { id: asset.id, bytes };
  }));
  for (const referenceAssetIds of [[], ["missing"], [first.id, "missing"], Array(4).fill(first.id)]) {
    assert.equal((await parseEditPayload({ ...payload, referenceAssetIds })).ok, false);
  }
  for (const refs of [[first], [first, second], [second, first]]) {
    const referenceAssetIds = refs.map((ref) => ref.id);
    const parsed = await parseEditPayload({ ...payload, referenceAssetIds });
    assert.ok(parsed.ok);
    let form;
    respond = async (request) => {
      form = await request.formData();
      return Response.json({ data: [{ b64_json: png }] });
    };
    const { record } = await runReferenceImageGeneration(parsed.value, provider);
    assert.equal(record.status, "succeeded");
    const images = [...form.values()].filter((entry) => entry instanceof File);
    const bytes = await Promise.all(images.map(async (file) => Buffer.from(await file.arrayBuffer()).toString("base64")));
    assert.deepEqual(bytes, refs.map((ref) => ref.bytes));
    assert.deepEqual(getGenerationRecord(record.id).referenceAssetIds, referenceAssetIds);
    assert.equal((await readStoredAssetMetadata(record.outputs[0].asset.id)).generationId, record.id);
  }
});

test("0adf543: Codex uses the conversation model only for Responses and the image model for tool and result", async () => {
  for (const responsesModel of ["gpt-5.5", "conversation-test"]) {
    for (const imageModel of ["gpt-image-2", "gpt-image-2.5-flare"]) {
      const provider = createCodexImageProvider({
        baseURL: "https://codex.invalid", responsesModel, imageModel, timeoutMs: 5000,
        getSession: async () => ({ accessToken: "test-session" })
      });
      for (const action of ["generate", "edit"]) {
        let body;
        respond = async (request) => {
          body = await request.json();
          const item = { type: "image_generation_call", result: png };
          return new Response(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\ndata: [DONE]\n\n`);
        };
        const parsed = action === "generate"
          ? parseGeneratePayload(payload)
          : await parseEditPayload({ ...payload, referenceImages });
        assert.ok(parsed.ok);
        const result = await provider[action](parsed.value);
        assert.equal(body.model, responsesModel);
        assert.equal(body.tools.length, 1);
        assert.partialDeepStrictEqual(body.tools[0], { type: "image_generation", model: imageModel, action, output_format: "png" });
        assert.equal(result.model, imageModel);
        assert.deepEqual(result.images, [{ b64Json: png }]);
      }
    }
  }
});

test("066337f: in-flight images stay with their source across both switch and completion orders", async (t) => {
  const local = {
    apiKey: "test-local", baseUrl: "https://local.invalid/v1", model: "local-default", timeoutMs: 5000
  };
  const sources = [
    { id: "env-openai", url: config.baseURL, key: config.apiKey, model: "gpt-image-2.5", image: png },
    { id: "local-openai", url: local.baseUrl, key: local.apiKey, model: "gpt-image-2.5-flare", image: otherPng }
  ];
  for (const order of [sources, sources.toReversed()]) {
    for (const finish of [order, order.toReversed()]) {
      const [first, second] = order;
      saveProviderConfig({ sourceOrder: [first.id, second.id, "codex"], localOpenAI: local });
      const requests = [];
      const gates = new Map(order.map((source) => [source, Promise.withResolvers()]));
      const ids = new Map();
      respond = async (request) => {
        const source = order.find((item) => request.url === item.url + "/images/generations");
        const { model } = await request.json();
        requests.push([request.url, request.headers.get("authorization"), model]);
        await gates.get(source).promise;
        return Response.json({ data: [{ b64_json: source.image }] });
      };
      try {
        for (const source of order) {
          const parsed = parseGeneratePayload({ ...payload, providerSourceId: source.id, model: source.model });
          assert.ok(parsed.ok);
          const running = await startTextToImageGenerationTask(parsed.value);
          ids.set(source, running.id);
          await t.waitFor(() => assert.equal(requests.length, ids.size), { interval: 1 });
          if (source === first) {
            const response = await app.request("/api/provider-config", {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sourceOrder: [second.id, first.id, "codex"] })
            });
            assert.equal(response.status, 200);
            assert.equal((await createConfiguredImageProvider()).providerSourceId, second.id);
            assert.equal((await createConfiguredImageProvider(undefined, first.id)).providerSourceId, first.id);
          }
        }
        assert.notEqual(ids.get(first), ids.get(second));
        assert.deepEqual(requests, order.map((s) => [s.url + "/images/generations", "Bearer " + s.key, s.model]));
        for (const source of finish) {
          const id = ids.get(source);
          assert.equal(readGenerationTaskRecord(id).status, "running");
          gates.get(source).resolve();
          await t.waitFor(() => assert.notEqual(readGenerationTaskRecord(id).status, "running"), { interval: 1 });
          await checkOutput(readGenerationTaskRecord(id), { providerSourceId: source.id, model: source.model }, source.image);
        }
      } finally {
        for (const gate of gates.values()) gate.resolve();
      }
    }
  }
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(createConfiguredImageProvider(undefined, "env-openai"), { code: "missing_provider" });
  assert.equal((await createConfiguredImageProvider()).providerSourceId, "local-openai");
});

test("b9c40fb: redact Bearer and sk tokens and bound persisted output errors", async () => {
  const provider = createOpenAIImageProvider(config);
  const parsed = parseGeneratePayload(payload);
  assert.ok(parsed.ok);
  for (const scheme of ["Bearer ", "BEARER\t", "bEaReR  "]) {
    for (const padding of [0, 1190, 1500]) {
      const message = `bad input: ${scheme}token_TEST.x~+/==; sk-test_key-012345, sk-abcdefg-, api-key: TEST_ONLY_X, ${"x".repeat(padding)} sk-abcd1234`;
      respond = () => Response.json({ error: { message } }, { status: 400 });
      const { record } = await runTextToImageGeneration(parsed.value, provider);
      const history = getProjectState().history.find((item) => item.id === record.id);
      for (const item of [record, getGenerationRecord(record.id), history]) {
        assert.equal(item.status, "failed");
        assert.doesNotMatch(JSON.stringify(item), /token_TEST|test_key|abcd1234|abcdefg-|TEST_ONLY_X/);
        const output = item.outputs[0];
        assert.equal(output.status, "failed");
        assert.match(output.error, /bad input/);
        assert.ok(output.error.length <= 1200);
      }
    }
  }
});
