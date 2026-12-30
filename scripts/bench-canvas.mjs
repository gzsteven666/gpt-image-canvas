import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { cpus, release } from "node:os";
import ts from "typescript";
import { createImageReferenceIndex } from "../apps/web/src/features/canvas/imageReferences.ts";

const baseline = "e7c6c74";
const images = 5000;
const rounds = 9;
const warmups = 2;

const path = "apps/web/src/features/canvas/CanvasApp.tsx";
const source = execFileSync("git", ["show", `${baseline}:${path}`], {
  cwd: new URL("../", import.meta.url), encoding: "utf8"
});
const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
const names = ["isRecord", "getImageSourceUrl", "getLocalAssetId", "getCanvasImageAssetIds"];
const helpers = file.statements.filter((s) => ts.isFunctionDeclaration(s) && names.includes(s.name?.text));
assert.equal(helpers.length, names.length);
const code = stripTypeScriptTypes(helpers.map((s) => s.getText(file)).join("\n"));
const { getCanvasImageAssetIds, getImageSourceUrl, getLocalAssetId } = new Function(
  "window", `${code}\nreturn { getCanvasImageAssetIds, getImageSourceUrl, getLocalAssetId };`
)({ location: { origin: "https://canvas.invalid" } });

const initial = new Map();
const localIds = [];
initial.set("camera:page", { typeName: "camera", id: "camera:page", x: 0 });
for (let i = 0; i < images; i++) {
  const id = `asset:${i}`;
  const localAssetId = `local-${i}`;
  localIds.push(localAssetId);
  initial.set(id, {
    id, typeName: "asset", type: "image", props: { src: `/api/assets/${localAssetId}` },
    meta: i % 20 === 0 ? {} : { localAssetId }
  });
  initial.set(`shape:${i}`, {
    id: `shape:${i}`, typeName: "shape", type: "image", x: i, props: { assetId: id, url: "" }
  });
}

function event(before, after, expected = []) {
  const changes = { added: {}, removed: {}, updated: {} };
  if (after) changes.updated[before.id] = [before, after];
  else changes.removed[before.id] = before;
  return { id: before.id, after, changes, expected };
}

const changesOnly = [];
for (const i of [0, 2501]) {
  const a = initial.get(`shape:${i}`);
  const b = initial.get(`shape:${i + 1}`);
  const shared = { ...a, props: b.props };
  changesOnly.push(
    event(a, shared, [`local-${i}`]),
    event(b, undefined, []),
    event(shared, a, [`local-${i + 1}`]),
    event(a, undefined, [`local-${i}`])
  );
}
const mixed = [];
let camera = initial.get("camera:page");
let moving = initial.get(`shape:${images - 1}`);
for (const change of changesOnly) {
  for (let i = 0; i < 12; i++) {
    const nextCamera = { ...camera, x: camera.x + 1 };
    const nextShape = { ...moving, x: moving.x + 1 };
    mixed.push(event(camera, nextCamera), event(moving, nextShape));
    camera = nextCamera;
    moving = nextShape;
  }
  mixed.push(change);
}

function fullScan(editor) {
  let previousAssetIds = getCanvasImageAssetIds(editor);
  return {
    has: (id) => previousAssetIds.has(id),
    apply() {
      const currentAssetIds = getCanvasImageAssetIds(editor);
      const removed = [...previousAssetIds].filter((assetId) => !currentAssetIds.has(assetId));
      previousAssetIds = currentAssetIds;
      return removed;
    }
  };
}

function replay(events, create) {
  const records = new Map(initial);
  let scans = 0;
  const editor = {
    store: { allRecords: () => { scans++; return [...records.values()]; } },
    getAsset: (id) => records.get(id)
  };
  const resolve = (shape) => {
    const asset = shape.props.assetId ? editor.getAsset(shape.props.assetId) : undefined;
    return getLocalAssetId(asset, getImageSourceUrl(shape, asset));
  };
  const startInit = performance.now();
  const index = create(editor, resolve);
  const init = performance.now() - startInit;
  assert.equal(scans, 1);
  assert.ok(localIds.every(index.has));
  scans = 0;
  let ms = 0;
  for (const { id, after, changes, expected } of events) {
    if (after) records.set(id, after);
    else records.delete(id);

    const start = performance.now();
    const removed = [...index.apply(changes)];
    ms += performance.now() - start;
    assert.deepEqual(removed, expected, `wrong deletions for ${id}`);
  }
  assert.equal(scans, create === fullScan ? events.length : 0);
  assert.equal(localIds.filter(index.has).length, images - 4);
  return { ms, init, scans };
}

function stats(samples) {
  const times = samples.toSorted((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
  return [median, times[0], times.at(-1)];
}

console.log({
  baseline, node: process.version, os: [process.platform, release(), process.arch],
  cpu: cpus()[0].model, logicalCpus: cpus().length, images, rounds, warmups
});
console.log("Synthetic Node microbenchmark: reference tracking only. No rendering, persistence or network.");
console.log("Mixed: 96 camera moves, 96 image moves, 4 replacements, 4 removals. 5% URL fallback.");
for (const [name, events, repeats] of [["mixed", mixed, 1], ["changes only", changesOnly, 10]]) {
  const arms = [fullScan, createImageReferenceIndex].map((create) => ({ create, times: [], inits: [], scans: 0 }));
  for (let round = -warmups; round < rounds; round++) {
    for (const arm of round % 2 ? arms.toReversed() : arms) {
      let ms = 0;
      for (let i = 0; i < repeats; i++) {
        const result = replay(events, arm.create);
        ms += result.ms;
        if (round >= 0) {
          arm.inits.push(result.init);
          arm.scans += result.scans;
        }
      }
      if (round >= 0) arm.times.push(ms / (events.length * repeats));
    }
  }
  const medians = arms.map((arm) => {
    const times = stats(arm.times);
    console.log(name, arm.create === fullScan ? baseline : "incremental",
      "ms/event median/min/max", ...times.map((v) => v.toFixed(6)), "scans/round", arm.scans / rounds,
      "init ms median/min/max", ...stats(arm.inits).map((v) => v.toFixed(4)));
    return times[0];
  });
  console.log(name, "median speedup", (medians[0] / medians[1]).toFixed(1) + "x",
    "checked events/arm", rounds * events.length * repeats, "0 mismatches");
}
