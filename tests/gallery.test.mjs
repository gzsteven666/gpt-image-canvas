import assert from "node:assert/strict";
import { test } from "node:test";
import { filterGallery, indexGallery, matchSelection } from "../apps/web/src/features/gallery/gallery-model.ts";
import { buildVersionTree } from "../apps/web/src/features/gallery/version-tree.ts";

function image(id, overrides = {}) {
  return {
    outputId: id,
    asset: { id, width: 800, height: 600, url: "/api/assets/" + id },
    model: "M", providerSourceId: "studio", providerLabel: "Studio",
    size: { width: 1024, height: 1024 },
    prompt: " Sea   GLASS ", effectivePrompt: "Blue sky",
    createdAt: new Date(2026, 2, 15, 23, 59, 59).toISOString(),
    ...overrides
  };
}

test("filters intersect across local inclusive dates, actual pixels, provider, model and normalized prompt", () => {
  const items = [
    image("exact"),
    image("day before", { createdAt: new Date(2026, 2, 14, 23, 59, 59).toISOString() }),
    image("day after", { createdAt: new Date(2026, 2, 16, 0).toISOString() }),
    image("other model", { model: "N" }),
    image("same label", { providerSourceId: "other" }),
    image("other prompt", { prompt: "Lake" }),
    image("other size", { asset: { id: "x", width: 1024, height: 1024 } })
  ];
  const index = indexGallery(items);
  const filtered = filterGallery(index, {
    query: "sea glass", model: "M", provider: "studio", size: "800 x 600", from: "2026-03-15", to: "2026-03-15"
  });
  assert.deepEqual(filtered, [items[0]]);
  assert.deepEqual(filterGallery(index, { query: "  BLUE   Sky " }), items);
  assert.deepEqual(filterGallery(index, {}), items);
});

test("selection and compare order exclude non-matches, deleted IDs and duplicates, including after reset", () => {
  const index = indexGallery([image("a"), image("b", { model: "N" }), image("c")]);
  const matches = filterGallery(index, { model: "M" });
  const selected = matchSelection(matches, ["c", "b", "deleted", "a", "c"]);
  assert.deepEqual(selected.map(item => item.outputId), ["c", "a"]);
  assert.deepEqual(matchSelection(filterGallery(index, {}), selected.map(item => item.outputId)), selected);
  assert.deepEqual(matchSelection([], ["c", "b", "a"]), []);
});

test("the tree follows both directions across branches and merges without duplicating a version", () => {
  const items = [
    image("merged", { referenceAssetIds: ["right", "left", "missing"] }),
    image("right", { referenceAssetIds: ["upload", "upload"] }),
    image("left", { referenceAssetIds: ["upload"] }),
    image("unrelated")
  ];
  for (const start of ["left", "right", "upload", "merged"]) {
    const { nodes, byId, hasCycle } = buildVersionTree(items, start);
    assert.equal(hasCycle, false);
    assert.deepEqual(nodes.map(node => node.id).sort(), ["left", "merged", "missing", "right", "upload"]);
    assert.deepEqual(byId.get("merged").parents, ["right", "left", "missing"]);
    assert.equal(byId.get("missing").item, undefined);
    assert.deepEqual(byId.get("upload").children, ["left", "right"]);
    assert.equal(byId.get("right").item, items[1]);
    assert.equal(byId.get("left").depth, 1);
  }
  assert.deepEqual(buildVersionTree([], "upload").nodes.map(node => node.id), ["upload"]);
});

test("cycles, self references and deep chains remain finite and preserve every reachable node", () => {
  const cycle = buildVersionTree([
    image("a", { referenceAssetIds: ["b"] }), image("b", { referenceAssetIds: ["a"] })
  ], "a");
  assert.equal(cycle.hasCycle, true);
  assert.equal(cycle.nodes.length, 2);
  assert.equal(buildVersionTree([image("a", { referenceAssetIds: ["a"] })], "a").hasCycle, true);
  const chain = Array.from({ length: 12000 }, (_, i) => image(String(i + 1), { referenceAssetIds: [String(i)] }));
  const tree = buildVersionTree(chain, "12000");
  assert.equal(tree.nodes.length, 12001);
  assert.equal(tree.nodes.at(-1).depth, 12000);
  assert.equal(tree.hasCycle, false);
});
