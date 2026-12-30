import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commit, coverage, emptyMask, imagePoint, readPixels, step, supportedSize, writePixels
} from "../apps/web/src/features/canvas/inpaintMask.ts";

const area = { x: 0, y: 0, width: 5, height: 2 };
const pixels = (...alphas) => Uint8ClampedArray.from(alphas.flatMap(a => [12, 42, 78, a]));

function alpha(mask, target = "png", region = area) {
  const data = new Uint8ClampedArray(region.width * region.height * 4);
  writePixels(mask, region, data, target);
  return [...data.filter((_, i) => i % 4 === 3)];
}

test("the canvas accepts 4K in either orientation and rejects invalid or oversized dimensions", () => {
  for (const [width, height] of [[3840, 2160], [2160, 3840], [4096, 4096]]) {
    assert.equal(supportedSize({ width, height }), true);
  }
  for (const [width, height] of [[0, 1], [1, -1], [5.2, 3], [4097, 1], [1, 8192]]) {
    assert.equal(supportedSize({ width, height }), false);
  }
});

test("pointer coordinates follow the displayed image after resize, page zoom and offsets", () => {
  const size = { width: 3840, height: 2160 };
  for (const scale of [0.078125, 0.5, 1, 2.25]) {
    const rect = { left: -10.25, top: 82.5, width: size.width * scale, height: size.height * scale };
    const event = { clientX: rect.left + rect.width / 4, clientY: rect.top + rect.height * 0.75 };
    assert.deepEqual(imagePoint(event, rect, size), { x: 960, y: 1620 });
  }
});

test("only painted pixels become transparent, including clipped strokes across row and byte boundaries", () => {
  const mask = emptyMask(area);
  assert.equal(coverage(mask), "empty");
  const rect = { x: 2, y: 0, width: 3, height: 2 };
  readPixels(mask, rect, pixels(0, 127, 128, 255, 0, 255), "overlay");
  assert.equal(coverage(mask), "partial");
  assert.deepEqual(alpha(mask), [255,255,255,255,0, 255,255,0,255,0]);
  assert.deepEqual(alpha(mask, "overlay", rect), [0,0,255, 255,0,255]);
  const reopened = emptyMask(area);
  readPixels(reopened, area, pixels(...alpha(mask)), "png");
  assert.deepEqual(alpha(reopened), alpha(mask));
  readPixels(reopened, rect, pixels(0,0,0,0,0,0), "overlay");
  assert.equal(coverage(reopened), "empty");
  assert.ok(alpha(reopened).every(a => a === 255));
});

test("a full mask cannot apply until at least one pixel is erased", () => {
  const mask = emptyMask(area);
  readPixels(mask, area, new Uint8ClampedArray(40), "png");
  assert.equal(coverage(mask), "full");
  readPixels(mask, { x: 4, y: 1, width: 1, height: 1 }, pixels(0), "overlay");
  assert.equal(coverage(mask), "partial");
  assert.deepEqual(alpha(mask), [0,0,0,0,0, 0,0,0,0,255]);
});

test("clear can be undone and redone, and only a changed stroke replaces the redo branch", () => {
  const painted = emptyMask(area);
  readPixels(painted, { x: 0, y: 0, width: 1, height: 1 }, pixels(255), "overlay");
  const original = { past: [], current: painted, future: [] };
  const cleared = commit(original, emptyMask(area));
  const undone = step(cleared, "undo");
  assert.deepEqual(alpha(undone.current), alpha(painted));
  assert.equal(coverage(step(commit(undone, structuredClone(painted)), "redo").current), "empty");
  const replacement = emptyMask(area);
  readPixels(replacement, { x: 4, y: 1, width: 1, height: 1 }, pixels(255), "overlay");
  const changed = commit(undone, replacement);
  assert.deepEqual(alpha(step(changed, "redo").current), [255,255,255,255,255, 255,255,255,255,0]);
  assert.deepEqual(alpha(step(changed, "undo").current), alpha(painted));
});

test("4K history drops the oldest changes and redoes every retained stroke", () => {
  const size = { width: 4096, height: 4096 };
  let history = { past: [], current: emptyMask(size), future: [] };
  for (let i = 0; i < 10; i++) {
    const next = structuredClone(history.current);
    readPixels(next, { x: i, y: 4095, width: 1, height: 1 }, pixels(255), "overlay");
    history = commit(history, next);
  }
  for (let i = 0; i < 10; i++) history = step(history, "undo");
  const row = { x: 0, y: 4095, width: 10, height: 1 };
  assert.deepEqual(alpha(history.current, "png", row), [0,0,255,255,255,255,255,255,255,255]);
  for (let i = 0; i < 10; i++) history = step(history, "redo");
  assert.deepEqual(alpha(history.current, "png", row), Array(10).fill(0));
});
