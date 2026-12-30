import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageReferenceIndex } from "../apps/web/src/features/canvas/imageReferences.ts";

const shape = (id, assetId, url = "") => ({ id, typeName: "shape", type: "image", props: { assetId, url } });
const asset = (id, localAssetId) => ({ id, typeName: "asset", type: "image", meta: { localAssetId } });

function canvas(...initial) {
  const records = new Map(initial.map((record) => [record.id, record]));
  let scans = 0;
  const editor = {
    store: { allRecords: () => { scans++; return [...records.values()]; } },
    getAsset: (id) => records.get(id)
  };
  const resolve = ({ props }) => editor.getAsset(props.assetId)?.meta.localAssetId || props.url || undefined;
  const index = createImageReferenceIndex(editor, resolve);
  assert.equal(scans, 1);

  function scan() {
    const ids = new Set();
    for (const record of records.values()) {
      if (record.typeName !== "shape" || record.type !== "image") continue;
      const id = resolve(record);
      if (id) ids.add(id);
    }
    return ids;
  }

  let previous = scan();
  const seen = new Set(previous);
  for (const id of seen) assert.ok(index.has(id));

  function stage(...edits) {
    const changes = { added: {}, removed: {}, updated: {} };
    for (const edit of edits) {
      const id = typeof edit === "string" ? edit : edit.id;
      const before = records.get(id);
      if (typeof edit === "string") {
        if (records.delete(id)) changes.removed[id] = before;
      } else {
        if (before) changes.updated[id] = [before, edit];
        else changes.added[id] = edit;
        records.set(id, edit);
      }
    }
    return changes;
  }

  function check(changes) {
    const current = scan();
    const expected = [...previous].filter((id) => !current.has(id));
    assert.deepEqual([...index.apply(changes)].sort(), expected.sort());
    for (const id of current) seen.add(id);
    for (const id of seen) assert.equal(index.has(id), current.has(id), id);
    previous = current;
  }
  return { stage, check, apply: (...edits) => check(stage(...edits)), scans: () => scans };
}

test("moves, swaps, duplicate references and restoration never rescan the store", () => {
  const a = shape("a", "x");
  const b = shape("b", "y");
  const c = canvas(asset("x", "one"), asset("y", "two"), asset("z", "one"), a, b);
  c.apply({ ...a, x: 10 }, { typeName: "camera", id: "camera", x: 3 });
  c.apply(shape("a", "y"), shape("b", "x"));
  c.apply("b", shape("d", "z"), shape("e", null, "one"));
  c.apply("d");
  c.apply("a", "e");
  c.apply(a, b);
  c.apply("a", "b");
  assert.equal(c.scans(), 1);
});

test("asset-only changes rebind all shapes, including unresolved and URL references", () => {
  const c = canvas(shape("a", "x"), shape("b", "x", "fallback"));
  c.apply(asset("x", "one"));
  c.apply(asset("x", "two"));
  c.apply("x");
  c.apply(asset("x", "one"), "b");
  c.apply("a");
});

test("shared assets stay indexed across pages without rescanning on insert or rebind", () => {
  const c = canvas();
  const first = { ...shape("a", "x"), parentId: "page:one" };
  const second = { ...shape("b", "x"), parentId: "page:two" };
  c.apply(asset("x", "old"), first, second);
  c.apply(asset("x", "new"));
  c.apply("a");
  c.apply(asset("y", "new"), { ...second, props: { assetId: "y" } });
  c.apply("x");
  c.apply("b", "y");
  assert.equal(c.scans(), 1);
});

test("a rebuild can already include the next store notification", () => {
  const c = canvas();
  const first = c.stage(asset("x", "one"));
  const second = c.stage(shape("a", "x"));
  c.check(first);
  c.check(second);
  c.apply("a");
});

test("random batches match full scans after every transition", () => {
  for (let seed = 1; seed <= 64; seed++) {
    let state = seed;
    function pick(n) {
      state = (1664525 * state + 1013904223) >>> 0;
      return Math.floor(state / 2 ** 32 * n);
    }
    const local = () => pick(3) ? "local-" + pick(5) : "";
    const c = canvas();
    for (let step = 0; step < 200; step++) {
      const edits = new Map();
      const count = 1 + pick(5);
      for (let i = 0; i < count; i++) {
        const isAsset = pick(6) === 0;
        const id = isAsset ? "asset:" + pick(4) : "shape:" + pick(12);
        if (!pick(4)) edits.set(id, id);
        else if (isAsset) edits.set(id, asset(id, local()));
        else if (!pick(5)) edits.set(id, { id, typeName: "shape", type: "geo" });
        else edits.set(id, shape(id, pick(3) ? "asset:" + pick(4) : null, local()));
      }
      try {
        c.apply(...edits.values());
      } catch (cause) {
        throw new Error(`seed ${seed}, step ${step}`, { cause });
      }
    }
    c.apply(...Array.from({ length: 12 }, (_, i) => "shape:" + i));
  }
});
