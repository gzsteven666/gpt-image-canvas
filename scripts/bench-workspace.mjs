import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createImageReferenceIndex } from "../apps/web/src/features/canvas/imageReferences.ts";

const initial = 5000;
const insertions = 100;
function measure() {
  let scans = 0, resolutions = 0;
  const records = new Map();
  function insert(i) {
    const asset = { typeName: "asset", type: "image", id: "asset:" + i, localId: "id:" + i };
    const shape = {
      typeName: "shape", type: "image", id: "shape:" + i, parentId: "page:" + (i % 5),
      props: { assetId: asset.id, url: "" }
    };
    records.set(asset.id, asset);
    records.set(shape.id, shape);
    return { added: { [asset.id]: asset, [shape.id]: shape }, removed: {}, updated: {} };
  }

  for (let i = 0; i < initial; i++) insert(i);
  const editor = { store: { allRecords() { scans++; return [...records.values()]; } } };
  const index = createImageReferenceIndex(editor, shape => {
    resolutions++;
    return records.get(shape.props.assetId)?.localId;
  });
  assert.equal(scans, 1);
  scans = resolutions = 0;
  const start = performance.now();
  for (let i = initial; i < initial + insertions; i++) {
    const lost = index.apply(insert(i));
    assert.equal([...lost].length, 0);
    assert.ok(index.has("id:" + i));
  }
  const ms = performance.now() - start;
  for (let i = 0; i < initial; i++) assert.ok(index.has("id:" + i));
  return { ms, scans, resolutions };
}

measure();
const runs = Array.from({ length: 7 }, measure).sort((a, b) => a.ms - b.ms);
const { scans, resolutions, ms } = runs[3];
console.log({ node: process.version, initial, insertions, scans, resolutions, medianMs: +ms.toFixed(3) });
