import { test } from "node:test";
import assert from "node:assert/strict";
import {
  freeRetryPosition, generationGrid, keepRecentTasks, needsCameraRecovery, outputForSlot, resolveTargets, retryProvider, retrySlots
} from "../apps/web/src/features/canvas/generationFlow.ts";

const sizes = Array.from({ length: 16 }, (_, i) => i + 1);

test("all output masks: sparse, out-of-order results retain their original slot and only failures are retried", () => {
  for (const count of sizes) {
    for (let mask = 0; mask < 2 ** count; mask++) {
      const failed = [];
      const outputs = Array.from({ length: count }, (_, outputIndex) => {
        const failure = !!(mask & (1 << outputIndex));
        if (failure) failed.push(outputIndex);
        return { outputIndex, status: failure ? "failed" : "succeeded" };
      });
      assert.deepEqual(retrySlots({ count, outputs, status: "partial" }), failed);
      const sparse = outputs.filter((item) => item.status === "failed").reverse();
      for (let slot = 0; slot < count; slot++) {
        assert.equal(outputForSlot(sparse, slot), mask & (1 << slot) ? outputs[slot] : undefined);
      }
    }
    assert.deepEqual(retrySlots({ count, outputs: [], status: "failed" }), Array.from({ length: count }, (_, slot) => slot));
  }
  const legacy = [{ status: "failed" }, { status: "succeeded" }];
  assert.equal(outputForSlot(legacy, 1), legacy[1]);
});

test("source + resolved model is the identity, including default aliases; compare requests are capped", () => {
  const sources = ["local-openai", "env-openai", "codex"].map((id) =>
    ({ id, available: id !== "codex", details: { model: "gpt-image-2" } }));
  const choices = sources.flatMap(({ id }) => [undefined, "gpt-image-2", "gpt-image-2.6-flare"].map(
    (model) => ({ providerSourceId: id, model })));
  for (const a of choices) for (const b of choices) for (const count of sizes) {
    const result = resolveTargets([a, b], sources, count);
    const valid = count <= 8 && [a,b].every((t) => t.providerSourceId !== "codex")
      && (a.providerSourceId !== b.providerSourceId || (a.model ?? "gpt-image-2") !== (b.model ?? "gpt-image-2"));
    assert.equal(Boolean(result.jobs), valid);
    if (valid) assert.deepEqual(result.jobs, [a,b].map((t) => ({ ...t, model: t.model ?? "gpt-image-2" })));
  }
});

test("retry never falls back to another provider when the recorded or selected one is missing", () => {
  for (const original of [undefined, "env-openai", "local-openai", "custom-gone"]) {
    for (const selected of ["", "env-openai", "local-openai", "custom-gone"]) {
      for (const available of [true, false]) {
        const sources = [{ id: "env-openai", available: true }, { id: "local-openai", available }];
        const requested = selected || original;
        assert.equal(retryProvider(sources, original, selected)?.id,
          requested === "env-openai" || (requested === "local-openai" && available) ? requested : undefined);
      }
    }
  }
});

test("retry without a placeholder does not cover an earlier result, even when boxes are out of order", () => {
  for (const count of sizes) for (const width of [169, 300, 524]) {
    const cell = { width, height: 300 };
    const start = { x: 368, y: 10 };
    const occupied = Array.from({ length: count }, (_, i) => ({
      x: start.x + (width + 48) * i, y: start.y, w: width, h: cell.height
    })).reverse();
    for (let i = 0; i < count; i++) {
      const point = freeRetryPosition(start, cell, occupied);
      assert.equal(point.x, start.x + (width + 48) * (count + i));
      assert.equal(point.y, start.y);
      occupied.push({ ...point, w: width, h: cell.height });
    }
    const above = { ...start, y: start.y - cell.height - 80 };
    assert.deepEqual(freeRetryPosition(above, cell, occupied), above);
  }
});

test("each model owns one column, rows never overlap, references always stay to the left", () => {
  for (const count of sizes) for (const models of [1,2,3,4]) {
    if (count * models > 16) continue;
    for (const [width,height] of [[340,190],[169,300],[300,300]]) for (const offset of [-1700,0,966]) {
      const center = { x: offset, y: 0 - offset };
      for (const refs of [[], [{ x: offset, y: 2, w: 445, h: 18 }, { x: 1, y: offset, w: 26, h: 553 }]]) {
        const cells = generationGrid(count * models, models, { width,height }, center, refs);
        assert.equal(cells.length, models * count);
        if (refs.length) assert.ok(cells.every((c) => refs.every((r) => c.x > r.x + r.w)));
        else {
          assert.equal((cells[0].x + Math.max(...cells.map((c) => c.x)) + width) / 2, center.x);
          assert.equal((cells[0].y + cells.at(-1).y + height) / 2, center.y);
        }
        cells.forEach((a,i) => {
          if (models > 1) {
            assert.equal(a.x, cells[i % models].x);
            if (i >= models) assert.ok(a.y - cells[i-models].y >= height + 72);
          }
          for (const b of cells.slice(i + 1)) assert.ok(Math.abs(a.x-b.x) > width || Math.abs(a.y-b.y) > height);
        });
      }
    }
  }
});

test("history limit never drops pending or running work", () => {
  for (let i = 0; i < 100; i++) for (const status of ["pending","running","succeeded","partial","cancelled","failed"]) {
    const tasks = Array.from({length:100}, (_, id) => ({ id, status: id === i ? status : "succeeded" }));
    const kept = keepRecentTasks(tasks);
    assert.equal(kept.filter(({ status }) => !["pending","running"].includes(status)).length, 20);
    assert.equal(kept.includes(tasks[i]), i < 20 || ["pending","running"].includes(status));
    assert.deepEqual(keepRecentTasks(kept), kept);
  }
});

test("a hidden editor must not fit on a 1px viewport and can recover its broken fit on first display", () => {
  const content = { x: 368, y: 194, w: 386, h: 300 };
  const view = { x: 551, y: 334, w: 7500, h: 12700 };
  assert.equal(needsCameraRecovery(content, { x: 0, y: 0, w: 1, h: 1 }), false);
  assert.equal(needsCameraRecovery(content, { ...view, w: 20, h: 20 }, 0.05), false);
  assert.equal(needsCameraRecovery(content, view, 0.05), true);
  assert.equal(needsCameraRecovery(content, { ...view, x: -3000, y: -5800 }, 0.05), false);
  assert.equal(needsCameraRecovery(content, view, 1), false);
  const phone = { x: 251, y: 172, w: 375 / 2.89, h: 635 / 2.89 };
  assert.equal(needsCameraRecovery(content, phone, 2.89), true);
  assert.equal(needsCameraRecovery(content, { ...phone, x: 301 }, 2.89), false);
  assert.equal(needsCameraRecovery(content, { ...phone, w: 1320 / 2.89 }, 2.89), false);
});

test("branches advance as a block along the reference row without moving text-only output", () => {
  const center = { x: 200, y: 300 };
  const cell = { width: 169, height: 300 };
  const ref = { x: 368, y: 194, w: 169, h: 300 };
  const occupied = [ref];
  for (let i = 0; i < 12; i++) {
    const grid = generationGrid(4, 2, cell, center, [ref], occupied);
    assert.equal(grid[0].x, 585 + 2 * i * 217);
    for (const p of grid) {
      assert.ok(occupied.every(box => box.x + box.w <= p.x || box.y + box.h <= p.y || p.y + cell.height <= box.y));
      occupied.push({ ...p, w: cell.width, h: cell.height });
    }
  }
  assert.deepEqual(generationGrid(1, 1, cell, center, [], occupied), generationGrid(1, 1, cell, center));
});

test("camera recovery does not move visible content; invalid viewports are ignored", () => {
  const view = { x: 0, y: 0, w: 50, h: 50 };
  for (let x=-15;x<=55;x++) for (let y=-15;y<=55;y++) {
    const content = { x, y, w: 10, h: 10 };
    const visible = Math.min(x+10,50) > Math.max(x,0) && Math.min(y+10,50) > Math.max(y,0);
    assert.equal(needsCameraRecovery(content, view), !visible);
    assert.equal(needsCameraRecovery(content, { ...view, w: 0 }), false);
    assert.equal(needsCameraRecovery(content, { ...view, x: NaN }), false);
  }
});
