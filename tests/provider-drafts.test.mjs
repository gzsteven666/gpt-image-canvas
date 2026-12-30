import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentDraft, agentPayload, isEndpointConfig, newProvider, providerDrafts, providerPayload, updateDraft
} from "../apps/web/src/features/provider-config/providerDrafts.ts";

const details = { baseUrl: "https://a.invalid/v1", model: "image-a", timeoutMs: 5000 };
const other = "https://b.invalid/v1";
const secret = { hasSecret: true, value: "masked-only" };
const id = "custom-10000000-0000-0000-0000-000000000000";
const order = ["env-openai", "local-openai", id, "codex"];
const config = {
  sourceOrder: order,
  localOpenAI: { ...details, apiKey: secret },
  sources: [{ id, label: "Sample", details, secret }]
};
const drafts = providerDrafts(config);
const agent = agentDraft({ ...details, apiKey: secret, supportsVision: false, configured: true });
const save = (items, next = order, removed = []) => providerPayload(items, next, removed, order);

test("a failed or incomplete response is not a blank but editable endpoint", () => {
  const blank = { baseUrl: "", model: "", apiKey: { hasSecret: false }, timeoutMs: 60000 };
  assert.equal(isEndpointConfig(blank), true);
  for (const value of [null, {}, { ...blank, apiKey: {} }, { ...blank, baseUrl: null }]) {
    assert.equal(isEndpointConfig(value), false);
  }
});

test("unchanged, normalized and reverted drafts do not produce a PUT body", () => {
  assert.equal(save(drafts).body, null);
  for (const draft of drafts) {
    for (const field of ["model", "baseUrl", "timeoutMs", "apiKey"]) {
      const edited = updateDraft(draft, { [field]: "temporary" });
      const restored = updateDraft(edited, { [field]: " " + draft[field] + " " });
      assert.equal(save(drafts.map(item => item === draft ? restored : item)).body, null);
    }
  }
});

test("each edit subset sends only the changed image sources", () => {
  for (let bits = 0; bits < 1 << drafts.length; bits++) {
    const items = drafts.map((draft, i) => bits & (1 << i) ? updateDraft(draft, { model: "image-b" }) : draft);
    const { body } = save(items, order.toReversed());
    assert.deepEqual(body.sourceOrder, order.toReversed());
    assert.equal("localOpenAI" in body, Boolean(bits & 1));
    assert.deepEqual(body.customProviders.map(item => item.id), bits & 2 ? [id] : []);
    assert.doesNotMatch(JSON.stringify(body), /masked-only/);
  }
});

test("a typed key cannot follow a new provider to a different URL", () => {
  for (const official of [false, true]) {
    const draft = updateDraft(newProvider("New", official), { apiKey: "temporary", model: "image-b" });
    const moved = updateDraft(draft, { baseUrl: other });
    const { body } = save([...drafts, moved], [...order, moved.id]);
    assert.equal(body.customProviders[0].apiKey, "");
    assert.equal(body.customProviders[0].preserveApiKey, false);
  }
});

test("saved keys are retained only at the original URL and never serialized", () => {
  for (const draft of [...drafts, agent]) {
    const submit = item => {
      if (draft === agent) return agentPayload(item);
      const result = save(drafts.map(entry => entry === draft ? item : entry));
      return { error: result.error, body: result.body?.localOpenAI ?? result.body?.customProviders[0] ?? null };
    };
    for (const baseUrl of [other, "http://a.invalid/v1", "https://a.invalid/v2"]) {
      const moved = updateDraft(updateDraft(draft, { apiKey: "before" }), { baseUrl });
      assert.equal(submit(moved).error, "providerKeyRequiredAfterChange");
      const replaced = updateDraft(moved, { apiKey: "after" });
      const { body } = submit(replaced);
      assert.equal(body.apiKey, "after");
      assert.equal(body.preserveApiKey, false);
      assert.deepEqual(submit(replaced).body, body);
      const restored = updateDraft(replaced, { baseUrl: details.baseUrl });
      assert.equal(submit(restored).body, null);
      const renamed = submit(updateDraft(restored, { model: "image-b" })).body;
      assert.equal(renamed.preserveApiKey, true);
      assert.equal(renamed.apiKey, "");
      assert.doesNotMatch(JSON.stringify(renamed), /masked-only|before|after/);
    }
  }
});

test("clearing an image key is explicit, reversible, and independent of channel deletion", () => {
  for (const draft of drafts) {
    const replace = item => drafts.map(entry => entry === draft ? item : entry);
    const cleared = updateDraft(updateDraft(draft, { apiKey: "before" }), { clearApiKey: true });
    for (const baseUrl of [details.baseUrl, other]) {
      const { body } = save(replace(updateDraft(cleared, { baseUrl })));
      const fields = body.localOpenAI ?? body.customProviders[0];
      assert.equal(fields.apiKey, "");
      assert.equal(fields.preserveApiKey, false);
      assert.deepEqual(body.removedProviderIds, []);
    }
    assert.equal(save(replace(updateDraft(cleared, { clearApiKey: false }))).body, null);
  }
  const { body } = save([drafts[0]], order.filter(value => value !== id), [id]);
  assert.deepEqual(body.removedProviderIds, [id]);
  assert.equal(body.localOpenAI, undefined);
});

test("only changed Agent settings are validated and submitted", () => {
  const empty = agentDraft({ baseUrl: "", model: "", timeoutMs: 60000, supportsVision: false, apiKey: { hasSecret: false } });
  for (const draft of [agentDraft(), empty, agent]) assert.equal(agentPayload(draft).body, null);
  assert.equal(agentPayload(updateDraft(agentDraft(), { model: "not-loaded" })).body, null);
  const withKey = updateDraft(empty, { apiKey: "first-input" });
  assert.equal(agentPayload(withKey).error, "agentConfigModelRequired");
  assert.equal(agentPayload(updateDraft(withKey, { baseUrl: other })).error, "agentConfigApiKeyRequired");
  for (const timeoutMs of ["", "-1", "1.5", "10oops", "9007199254740992"]) {
    assert.equal(agentPayload(updateDraft(agent, { timeoutMs })).error, "agentConfigTimeoutInvalid");
  }
  for (const patch of [{ supportsVision: true }, { model: "chat" }, { timeoutMs: "8000" }, { apiKey: "next" }]) {
    const changed = updateDraft(agent, patch);
    const { body } = agentPayload(changed);
    assert.deepEqual(body, {
      ...details, supportsVision: false, apiKey: "", ...patch,
      timeoutMs: Number(patch.timeoutMs ?? details.timeoutMs), preserveApiKey: !patch.apiKey
    });
    assert.equal(agentPayload(agentDraft({ ...body, apiKey: secret })).body, null);
  }
});
