import assert from "node:assert/strict";
import { test } from "node:test";
import {
  needsNewKey, newProvider, providerDrafts, providerOrder, providerPayload, updateDraft
} from "../apps/web/src/features/provider-config/providerDrafts.ts";

const base = ["env-openai", "local-openai", "codex"];
const secret = { hasSecret: true, value: "masked-sample" };
const details = { baseUrl: "https://sample.invalid/v1", model: "sample-image", timeoutMs: 5000 };
function config(count) {
  const sources = Array.from({ length: count }, (_, i) => ({
    id: `custom-${i}`, label: `Channel ${i}`, details, secret
  }));
  return { sources, localOpenAI: { ...details, apiKey: secret } };
}

test("provider priority is a stable permutation; only explicit removals and edits go to the API", () => {
  for (let count = 0; count <= 12; count++) {
    const drafts = providerDrafts(config(count));
    const all = [...base, ...drafts.slice(1).map((item) => item.id)];
    for (let i = 0; i < all.length; i++) {
      const order = [...all.slice(i), ...all.slice(0, i)];
      assert.deepEqual(providerOrder([...order, ...order], drafts), order);
      assert.deepEqual(providerOrder(order.slice(1), drafts).toSorted(), all.toSorted());
      const removed = drafts.slice(1, 1 + i).map((item) => item.id);
      const kept = drafts.filter((item) => !removed.includes(item.id));
      const next = providerOrder(order, kept);
      assert.deepEqual(next, order.filter((id) => !removed.includes(id)));
      const { body } = providerPayload(kept, next, removed);
      assert.deepEqual(body.removedProviderIds, removed);
      assert.deepEqual(body.sourceOrder, next);
      assert.deepEqual(body.customProviders, []);
      assert.equal(body.localOpenAI, undefined);
      assert.doesNotMatch(JSON.stringify(body), /masked-sample/);
    }
  }
});

test("saved keys never migrate to an edited endpoint, including the original local provider", () => {
  const drafts = providerDrafts(config(2));
  const order = providerOrder(base, drafts);
  for (const draft of drafts) {
    const payload = (item) => providerPayload(drafts.map((entry) => entry === draft ? item : entry), order, []);
    const saved = (item) => draft.id === "local-openai" ? payload(item).body.localOpenAI : payload(item).body.customProviders[0];
    const renamed = updateDraft(draft, { label: "New name", model: "image-v2" });
    assert.equal(saved(renamed).preserveApiKey, true);
    assert.equal(saved(renamed).apiKey, "");
    if (draft.id !== "local-openai") assert.equal(saved(renamed).label, "New name");
    for (const baseUrl of ["https://other.invalid/v1", "http://sample.invalid/v1", "https://sample.invalid/v2"]) {
      const changed = updateDraft(updateDraft(draft, { apiKey: "first-input" }), { baseUrl });
      assert.equal(needsNewKey(changed), true);
      assert.equal(payload(changed).error, "providerKeyRequiredAfterChange");
      assert.equal(payload(updateDraft(changed, { apiKey: "  " })).body, undefined);
      const entered = updateDraft(changed, { apiKey: "new-input" });
      assert.equal(saved(entered).preserveApiKey, false);
      assert.equal(saved(entered).apiKey, "new-input");
      assert.equal(saved(updateDraft(entered, { baseUrl: details.baseUrl })), undefined);
    }
  }
});

test("the official preset is opt-in and never inherits credentials", () => {
  const blank = newProvider("Blank", false);
  const official = newProvider("Official", true);
  assert.equal(blank.baseUrl, "");
  assert.equal(blank.model, "");
  assert.notEqual(official.id, blank.id);
  assert.match(official.id, /^custom-[a-f0-9-]{36}$/);
  assert.equal(official.baseUrl, "https://api.openai.com/v1");
  assert.equal(official.model, "gpt-image-2");
  const drafts = [...providerDrafts(config(0)), official];
  const { body } = providerPayload(drafts, providerOrder(base, drafts), []);
  assert.deepEqual(body.sourceOrder, [...base, official.id]);
  assert.equal(body.customProviders[0].apiKey, "");
  assert.equal(body.customProviders[0].preserveApiKey, false);
});
