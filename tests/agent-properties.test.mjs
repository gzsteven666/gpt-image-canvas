import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { after, mock, test } from "node:test";

const scratch = join(import.meta.dirname, "..", ".codex-temp");
mkdirSync(scratch, { recursive: true });
const dataDir = mkdtempSync(join(scratch, "agent-properties-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = {
  NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  DATA_DIR: dataDir, SQLITE_JOURNAL_MODE: "DELETE", HOME: dataDir, USERPROFILE: dataDir
};
globalThis.fetch = async () => assert.fail("Unexpected provider request");
const connect = mock.method(Socket.prototype, "connect", () => assert.fail("Unexpected socket connection"));
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "dotenv") {
      return { shortCircuit: true, url: "data:text/javascript,export function config() {}" };
    }
    return nextResolve(specifier, context);
  }
});

let db;
after(() => {
  db?.closeDatabase();
  hooks.deregister();
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
  rmSync(dataDir, { recursive: true, force: true });
  connect.mock.restore();
  assert.equal(connect.mock.callCount(), 0);
});

const { runtimePaths } = await import("../apps/api/dist/infrastructure/runtime.js");
assert.equal(runtimePaths.dataDir, dataDir);
db = await import("../apps/api/dist/infrastructure/database.js");
const { createGenerationPlan, validateGenerationPlan, parseSelectedCanvasReferences } =
  await import("../apps/api/dist/domain/agent/planner.js");
const { executeGenerationPlan, isExecutableGenerationPlan } = await import("../apps/api/dist/domain/agent/executor.js");
const { resolveImplicitAgentContextReferences } = await import("../apps/api/dist/domain/agent/websocket-session.js");
const conversations = await import("../apps/api/dist/domain/agent/conversation-store.js");
const skills = await import("../apps/api/dist/domain/agent/skill-store.js");

const now = new Date("2026-01-01T00:00:00Z");
const defaults = { size: { width: 1024, height: 1024 }, quality: "auto", outputFormat: "png", count: 1 };
const llmConfig = { model: "deepseek-v4-pro", apiKey: "mock", baseUrl: "https://mock.invalid/v1", supportsVision: false, timeoutMs: 5000 };

function job(id, overrides = {}) {
  return { id, role: "final_image", prompt: id, count: 1, references: [], ...overrides };
}

function draft(jobs = [job("poster")], edges = []) {
  return { schemaVersion: 1, title: "Poster", status: "awaiting_confirmation", createdBy: "agent", defaults, jobs, edges };
}

function validate(plan, selectedReferences = []) {
  return validateGenerationPlan(plan, { defaults, selectedReferences, now, planId: "test-plan" });
}

function accepted(result) {
  assert.equal(result.ok, true, result.message);
  assert.equal(isExecutableGenerationPlan(result.plan), true);
  return result.plan;
}

function planWith(userText, selectedReferences, reply, options = {}) {
  return createGenerationPlan({
    userText, defaults, selectedReferences, now, llmConfig,
    runner: { async invoke(request) { return { output: JSON.stringify(reply(request)) }; } },
    ...options
  });
}

function images(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: "shape-" + (i + 1), assetId: "asset-" + (i + 1), label: "Poster " + (i + 1)
  }));
}

test("05d3ee1: model role aliases normalize across case and separators; unknown roles fail", () => {
  const aliases = {
    final_image: ["main_image", "image_generation", "product_detail_page", "hero"],
    reference_anchor: ["base_image", "seed_image"],
    character_anchor: ["character_reference", "character_seed"],
    style_anchor: ["style_reference", "style_guide"],
    variation: ["variant", "variant_image"]
  };
  for (const [expected, names] of Object.entries(aliases)) {
    for (const name of [expected, ...names]) {
      for (const separator of ["_", "-", " ", ""]) {
        const role = " " + name.replaceAll("_", separator).toUpperCase() + " ";
        const plan = accepted(validate(draft([job("a", { role })])));
        assert.equal(plan.jobs[0].role, expected, role);
        assert.equal(accepted(validate(plan)).jobs[0].role, expected);
      }
    }
  }
  for (const role of ["", "unknown", "main_image_extra", null, 0, {}]) {
    assert.equal(validate(draft([job("a", { role })])).code, "invalid_plan_job");
  }
});

test("05d3ee1: required skill survives disable; enabled skills alone reach the runner", async () => {
  const core = "canvas-image-planning";
  const commerce = "ecommerce-visual-copywriting";
  const custom = "poster-tone";
  skills.listAgentSkills();
  assert.throws(() => skills.saveAgentSkill(core, { enabled: false }), { code: "agent_skill_required" });
  skills.createAgentSkill({
    slug: custom, name: "Poster tone", description: "Keep copy short.", enabled: true, triggerMode: "auto",
    files: [{ path: "SKILL.md", content: "---\nname: poster-tone\ndescription: Keep copy short.\n---\n# Poster tone" }]
  });
  for (const mask of [0, 1, 3, 2, 0]) {
    const enabled = [core];
    for (const [i, slug] of [commerce, custom].entries()) {
      const on = Boolean(mask & (1 << i));
      skills.saveAgentSkill(slug, { enabled: on });
      if (on) enabled.push(slug);
    }
    let paths;
    accepted(await planWith("Make a marketplace poster.", [], ({ files }) => {
      paths = Object.keys(files).filter(path => path.startsWith("/skills/"));
      return draft();
    }, { skillLoadout: skills.resolveAvailablePlanningSkillLoadout() }));
    for (const slug of [core, commerce, custom]) {
      assert.equal(paths.includes("/skills/" + slug + "/SKILL.md"), enabled.includes(slug), slug);
      if (!enabled.includes(slug)) assert.ok(!paths.some(path => path.startsWith("/skills/" + slug + "/")));
    }
  }
});

const ordinals = "一 二 三 四 五 六 七 八 九 十 十一 十二 十三 十四 十五 十六".split(" ");

test("e14887e/8ed1872: saved context retains asset identity, not inline data, across transcript writes", () => {
  for (let n = 1; n <= 16; n++) {
    const id = "conversation-" + n;
    const previousOutputs = images(n).map(({ assetId }, i) => ({ index: i + 1, assetId: id + assetId }));
    const plan = draft([job("a", { references: [{ dataUrl: "data:image/png;base64,AAAA" }] })]);
    conversations.saveAgentConversationContext(id, { previousOutputs, previousPlan: plan, pendingUserText: id });
    const message = { id, role: "user", content: "Retouch", plan, timestamp: now.toISOString() };
    conversations.saveAgentConversation({ id, messages: [message] });
    const context = conversations.getAgentConversationContext(id);
    assert.equal(context.pendingUserText, id);
    const saved = conversations.getAgentConversation(id);
    assert.equal(saved.messages[0].content, message.content);
    assert.equal(context.previousPlan.title, plan.title);
    assert.doesNotMatch(JSON.stringify([context, saved]), /data:image/);

    const resolve = userText => resolveImplicitAgentContextReferences({ userText, previousOutputs: context.previousOutputs });
    function expectImages(text, expected) {
      const result = resolve(text);
      assert.equal(result.ok, true, text);
      const ids = expected.map(output => output.assetId);
      assert.deepEqual(result.resolvedOutputs.map(output => output.assetId), ids, text);
      assert.deepEqual(result.selectedReferences.map(ref => ref.assetId), ids, text);
    }
    for (let i = 1; i <= n; i++) {
      expectImages("Adjust image " + i, [previousOutputs[i - 1]]);
      expectImages("调整第" + ordinals[i - 1] + "张图", [previousOutputs[i - 1]]);
      expectImages("Edit #" + i + " and image " + i, [previousOutputs[i - 1]]);
    }
    expectImages("Edit all previous outputs", previousOutputs);
    expectImages("Edit last image", previousOutputs.slice(-1));
    expectImages("Generate new posters", []);
    if (n === 1) expectImages("Edit this image", previousOutputs);
    else assert.equal(resolve("Edit this image").code, "agent_context_reference_ambiguous");
    for (const index of [0, n + 1]) {
      assert.equal(resolve("Edit image 1 and #" + index).code, "agent_context_reference_out_of_range");
    }
  }
  assert.equal(conversations.getAgentConversationContext("conversation-1").previousOutputs.length, 1);
});

test("7ade90f/eb4ad5b: arbitrary counts fit exactly when the whole plan including anchors fits", () => {
  for (let count = 1; count <= 16; count++) {
    for (const explicit of [false, true]) {
      const plan = draft([job("a", { count: explicit ? count : undefined })]);
      if (!explicit) plan.defaults = { ...defaults, count };
      assert.equal(accepted(validate(plan)).jobs[0].count, count);
    }
    for (let second = 1; second <= 16; second++) {
      const result = validate(draft([job("a", { count }), job("b", { count: second })]));
      if (count + second > 16) assert.equal(result.code, "generation_plan_limit_exceeded");
      else assert.deepEqual(accepted(result).jobs.map(j => j.count), [count, second]);
    }
    const edge = { fromJobId: "a", toJobId: "b" };
    const anchor = job("a", { role: "style_anchor" });
    const result = validate(draft([anchor, job("b", { count })], [edge]));
    if (count === 16) assert.equal(result.code, "generation_plan_limit_exceeded");
    else assert.equal(accepted(result).jobs[1].count, count);
    if (count > 1 && count < 16) {
      const source = validate(draft([job("a", { count }), job("b")], [edge]));
      assert.equal(source.code, "invalid_dependency_source_count");
    }
  }
  for (const count of [-1, 0, 1.5, 17, "3.5"]) {
    assert.equal(validate(draft([job("a", { count })])).code, "invalid_plan_job");
  }
});

test("7ade90f/eb4ad5b: references resolve by handle, shape or asset; each job is capped at three", () => {
  const selected = images(16);
  assert.equal(parseSelectedCanvasReferences(selected).ok, true);
  assert.equal(parseSelectedCanvasReferences(images(17)).code, "too_many_selected_references");
  for (const [i, ref] of selected.entries()) {
    for (const assetId of [ref.id, ref.assetId, "ref" + (i + 1), "selected_" + (i + 1)]) {
      const result = validate(draft([job("a", { references: [{ assetId }] })]), selected);
      const [resolved] = accepted(result).jobs[0].references;
      assert.equal(resolved.kind, "selected_canvas_image");
      assert.equal(resolved.assetId, ref.assetId, assetId);
    }
  }
  for (let n = 1; n <= 16; n++) {
    const references = selected.slice(0, n).map(({ assetId }) => ({ kind: "selected_canvas_image", assetId }));
    const plan = draft([job("a", { references })]);
    if (n > 3) assert.equal(validate(plan, selected).code, "generation_job_reference_limit_exceeded");
    else assert.equal(accepted(validate(plan, selected)).jobs[0].references.length, n);
    assert.deepEqual(accepted(validate(plan)).jobs[0].references, []);
  }
});

test("7ade90f/eb4ad5b: batch edits cover all selections; combining more than three asks first", async () => {
  const question = () => ({
    kind: "agent_user_question", code: "agent_requires_user_input", message: "Use originals?", createdBy: "agent"
  });
  for (let n = 1; n <= 16; n++) {
    const selected = images(n);
    const batch = accepted(await planWith("让所有图里面的文案字体统一。", selected, question));
    assert.deepEqual(batch.jobs.map(j => [j.count, ...j.references.map(r => r.assetId)]),
      selected.map(ref => [1, ref.assetId]));
    if (n > 3) {
      const result = await planWith("把所有图合成一张海报。", selected, () => assert.fail("unexpected planning"));
      assert.equal(result.code, "agent_requires_user_input");
    }
    if (n === 1) continue;
    const refs = images(3);
    const text = "参考如下提示词，生成" + n + "张不同的提示词的图片： collage-style design with layered typography.";
    const variants = accepted(await planWith(text, refs, question));
    assert.equal(variants.jobs.length, n);
    for (const variant of variants.jobs) {
      assert.equal(variant.count, 1);
      assert.deepEqual(variant.references.map(r => r.assetId), refs.map(r => r.assetId));
    }
  }
});

test("7ade90f: reflection counts finals, not visible anchors", async () => {
  for (let count = 2; count <= 16; count++) {
    let attempts = 0;
    const plan = accepted(await planWith("Generate " + count + " different poster images.", [], () =>
      ++attempts === 1
        ? draft([job("style", { role: "style_anchor" }), job("a", { count: count - 1 })])
        : draft([job("b", { role: "variation", count })])
    ));
    assert.equal(attempts, 2);
    assert.equal(plan.jobs[0].count, count);
  }
});

const orders = ["abc", "acb", "bac", "bca", "cab", "cba"];

test("f53ff27: all directed three-job graphs without self edges admit a plan iff topologically sortable", () => {
  const ids = ["a", "b", "c"];
  const pairs = ids.flatMap(fromJobId => ids.filter(id => id !== fromJobId).map(toJobId => ({ fromJobId, toJobId })));
  for (let mask = 0; mask < 2 ** pairs.length; mask++) {
    const edges = pairs.filter((_, i) => mask & (1 << i));
    const valid = orders.some(order => edges.every(e => order.indexOf(e.fromJobId) < order.indexOf(e.toJobId)));
    const result = validate(draft(ids.map(id => job(id)), edges));
    if (valid) assert.equal(accepted(result).edges.length, edges.length);
    else assert.equal(result.code, "generation_dependency_cycle", JSON.stringify(edges));
  }
  const references = [{ kind: "generated_output", jobId: "a", usage: "style" }];
  assert.equal(validate(draft([job("a"), job("b", { references })])).code, "invalid_plan_edge");
  assert.equal(validate(draft([job("b", { references })])).code, "unknown_generation_job_reference");
});

function chain(order) {
  const edges = [{ fromJobId: "a", toJobId: "b" }, { fromJobId: "b", toJobId: "c" }];
  const jobs = [...order].map(id => job(id, {
    references: edges.filter(e => e.toJobId === id).map(e => ({
      kind: "generated_output", jobId: e.fromJobId, usage: "style"
    }))
  }));
  return accepted(validate(draft(jobs, edges)));
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

async function execute(plan, mode, failAt) {
  const calls = [];
  const events = [];
  async function render(method, input) {
    calls.push([input.originalPrompt, method, input.referenceImages?.length ?? 0]);
    if (input.originalPrompt === failAt) throw new Error("simulated failure at " + failAt);
    return { model: "mock", size: input.sizeApiValue, images: [{ b64Json: png }] };
  }
  const result = await executeGenerationPlan({
    plan, selectedReferences: [], mode, requestId: "test", runId: mode,
    provider: {
      generate: input => render("generate", input),
      edit: input => render("edit", input),
      retryTransientErrors: false
    },
    signal: new AbortController().signal, isRunActive: () => true, sendEvent: event => events.push(event)
  });
  const eventJobs = type => events.filter(e => e.type === type).map(e => e.jobId).sort();
  assert.deepEqual(events.at(-1).plan, result.plan);
  return { ...result, calls, eventJobs };
}

test("f53ff27: each failure blocks descendants; retry reuses all successful assets", async () => {
  const expectedCalls = [["a", "generate", 0], ["b", "edit", 1], ["c", "edit", 1]];
  for (const [index, [failed]] of expectedCalls.entries()) {
    const initial = chain("abc");
    const first = await execute(initial, "execute", failed);
    assert.equal(first.status, "failed");
    assert.equal(first.plan.status, index === 0 ? "failed" : "partial");
    assert.deepEqual(first.calls, expectedCalls.slice(0, index + 1), first.plan.jobs[index].error);
    assert.deepEqual(first.eventJobs("job_failed"), [failed]);
    assert.deepEqual(first.eventJobs("job_blocked"), [..."abc".slice(index + 1)]);
    assert.deepEqual(first.plan.jobs.map(j => j.status), expectedCalls.map((_, i) =>
      i < index ? "succeeded" : i === index ? "failed" : "blocked"));
    assert.ok(initial.jobs.every(j => j.status === "queued" && j.outputs.length === 0));

    const previous = first.plan.jobs.slice(0, index).map(j => j.outputs[0].asset.id);
    const retry = await execute(first.plan, "retry_failed");
    assert.equal(retry.status, "succeeded");
    assert.deepEqual(retry.calls, expectedCalls.slice(index));
    assert.deepEqual(retry.eventJobs("asset_preview"), [..."abc".slice(index)]);
    assert.deepEqual(retry.plan.jobs.slice(0, index).map(j => j.outputs[0].asset.id), previous);
    assert.ok(retry.plan.jobs.every(j => j.status === "succeeded" && !j.error));
  }
});

test("f53ff27: reversed job order cannot leave queued descendants after failure", async () => {
  for (const order of orders) {
    const result = await execute(chain(order), "execute", "a");
    assert.deepEqual(result.calls, [["a", "generate", 0]], order);
    assert.equal(result.status, "failed");
    const states = Object.fromEntries(result.plan.jobs.map(j => [j.id, j.status]));
    assert.equal(states.a, "failed");
    assert.equal(states.b, "blocked");
    assert.equal(states.c, "blocked", order);
    assert.deepEqual(result.eventJobs("job_blocked"), ["b", "c"], order);
    assert.equal(result.plan.jobs.map(j => j.id).join(""), order);
  }
});

function previousImages(count) {
  return images(count).map(({ assetId }, i) => ({ index: i + 1, assetId }));
}

test("e14887e: three-digit ordinals do not resolve to a two-digit image", () => {
  for (const n of [10, 16]) {
    const previousOutputs = previousImages(n);
    for (const i of [100, 160, 1000]) {
      for (const userText of [`调整第${i}张图`, `Edit #${i}`, `Edit image ${i}`, `Edit the ${i}th output`, `Edit #1 and picture no. ${i}`]) {
        const result = resolveImplicitAgentContextReferences({ userText, previousOutputs });
        assert.equal(result.code, "agent_context_reference_out_of_range", userText + ": " + JSON.stringify(result));
      }
    }
  }
});

test("e14887e: smaller is not a request to edit all images", () => {
  for (const n of [2, 16]) {
    const previousOutputs = previousImages(n);
    const resolve = userText => resolveImplicitAgentContextReferences({ userText, previousOutputs });
    for (const adjective of ["larger", "smaller", "tall", "alluring", "peach", "everyday"]) {
      const userText = "Make the text on this image " + adjective;
      const result = resolve(userText);
      assert.equal(result.code, "agent_context_reference_ambiguous", userText + ": " + JSON.stringify(result));
    }
    for (const text of ["Edit ALL images", "Edit each image", "Edit every image", "调整所有图片", "编辑每一张图"]) {
      assert.deepEqual(resolve(text).resolvedOutputs, previousOutputs, text);
    }
    assert.deepEqual(resolve("Make the last image smaller").resolvedOutputs, previousOutputs.slice(-1));
  }
});

test("6df4906: SSE byte boundaries do not change the plan or mix thinking into assistant text", async t => {
  const prompt = "绘制一张海报\nKeep the title";
  const content = JSON.stringify(draft([job("poster", { prompt })]));
  const split = content.indexOf("海报") + 1;
  const deltas = [
    { role: "assistant", reasoning_content: "mock reasoning" },
    { content: content.slice(0, split) },
    { content: content.slice(split) },
    {}
  ];
  const frames = deltas.map((delta, index) => "data: " + JSON.stringify({
    id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: llmConfig.model,
    choices: [{ index: 0, delta, finish_reason: index === deltas.length - 1 ? "stop" : null }]
  }) + "\n\n");
  const bytes = Buffer.from(frames.join("") + "data: [DONE]\n\n");
  // LangChain normally downloads tokenizer ranks. Serve its installed copy.
  const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
  const openai = createRequire(api.resolve("@langchain/openai"));
  const core = createRequire(openai.resolve("@langchain/core/messages"));
  let baseline;
  for (const width of [bytes.length, 7, 1]) {
    let requests = 0;
    const fetch = t.mock.method(globalThis, "fetch", async input => {
      const url = new URL(input.url ?? input);
      if (url.hostname === "tiktoken.pages.dev") {
        const name = url.pathname.split("/").at(-1).replace(".json", "");
        return Response.json(core("js-tiktoken/ranks/" + name));
      }
      assert.equal(url.href, llmConfig.baseUrl + "/chat/completions");
      requests++;
      return new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.subarray(i, i + width));
          controller.close();
        }
      }), { headers: { "content-type": "text/event-stream" } });
    });
    const assistant = [];
    const thinking = [];
    const plan = accepted(await createGenerationPlan({
      userText: "Create one poster.", defaults, selectedReferences: [], now, llmConfig,
      onAssistantDelta: chunk => assistant.push(chunk), onThinkingDelta: chunk => thinking.push(chunk)
    }));
    assert.equal(plan.jobs[0].prompt, prompt);
    assert.ok(assistant.join("").trim());
    assert.doesNotMatch(assistant.join(""), /mock reasoning/);
    assert.equal(thinking.join(""), "mock reasoning");
    baseline ??= assistant.join("");
    assert.equal(assistant.join(""), baseline);
    assert.equal(requests, 1);
    fetch.mock.restore();
  }
});
