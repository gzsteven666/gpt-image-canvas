import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canvasAnchor, canvasPreviewWidth, createWorkspaceShapes, focusCanvasShape, reconcileGalleryDeletions,
  spaceOnPage, uniqueCanvasName, workspaceShapes
} from "../apps/web/src/features/canvas/canvasWorkspace.ts";

function workspace() {
  const center = { x: 12, y: -3 };
  const shapes = new Map([["x", { id: "x", page: "one" }], ["y", { id: "y", page: "two" }]]);
  const events = [];
  let current = "two";
  const editor = {
    getPages: () => [{ id: "one" }, { id: "two" }],
    getCurrentPageId: () => current,
    setCurrentPage: (page) => { events.push(["switch", page]); current = page; },
    getPage: (id) => editor.getPages().find(page => page.id === id),
    getViewportPageBounds: () => ({ center }),
    getCurrentPageShapes: () => [...shapes.values()].filter(s => s.page === current),
    getPageShapeIds: page => new Set(["missing", ...[...shapes.values()].filter(s => s.page === page).map(s => s.id)]),
    getShape: id => shapes.get(id),
    getAncestorPageId: id => shapes.get(id)?.page,
    getShapePageBounds: id => { assert.equal(current, shapes.get(id).page); return id === "x" ? { x: 5 } : undefined; },
    select: id => events.push(["select", id]),
    zoomToBounds: bounds => events.push(["bounds", bounds.x]),
    zoomToSelection: () => events.push(["selection"])
  };
  return { editor, center, events, shapes };
}

test("workspace lookup prefers the active page, skips stale shapes and does not change selection", () => {
  const { editor, events } = workspace();
  assert.deepEqual([...workspaceShapes(editor)].map(s => s.id), ["y", "x"]);
  assert.deepEqual(events, []);
});

test("locating a task switches to its page first; removed tasks and pages are a no-op", () => {
  const { editor, events, shapes } = workspace();
  focusCanvasShape(editor, "y");
  focusCanvasShape(editor, "x");
  focusCanvasShape(editor, "deleted");
  shapes.get("y").page = "deleted";
  focusCanvasShape(editor, "y");
  assert.deepEqual(events, [
    ["select", "y"], ["selection"], ["switch", "one"], ["select", "x"], ["bounds", 5]
  ]);
});

test("the submit anchor survives camera movement and page switches", () => {
  const { editor, center } = workspace();
  const initial = canvasAnchor(editor);
  editor.setCurrentPage("one");
  center.x = 70;
  assert.deepEqual(initial, { pageId: "two", center: { x: 12, y: -3 } });
});

test("undo, page removal and interleaved deletion never purge restored or whole-page images", () => {
  const pending = new Set();
  const live = new Set(["a", "b"]);
  function remove(id, page = false) {
    live.delete(id);
    reconcileGalleryDeletions(pending, live, [id], page);
  }
  remove("a");
  remove("b");
  const saving = [...pending];
  live.add("a");
  reconcileGalleryDeletions(pending, live, [], false);
  assert.deepEqual([...pending], ["b"]);
  remove("a", true);
  assert.deepEqual(saving.filter(id => pending.has(id) && !live.has(id)), ["b"]);
  remove("a");
  remove("a", true);
  assert.deepEqual([...pending], ["b"]);
});

test("a full visible page does not prevent inserts in the background or override the target page limit", () => {
  const other = { id: "one", typeName: "page" };
  const placed = new Set();
  const editor = {
    options: { maxShapesPerPage: 1 },
    getCurrentPageId: () => "two",
    getCurrentPageShapeIds: () => new Set(["full"]),
    getPageShapeIds: () => placed,
    getIsReadonly: () => false,
    getHighestIndexForParent: () => "a1",
    getShapeUtil: () => ({ getDefaultProps: () => ({ w: 1 }) }),
    store: {
      get: id => id === other.id ? other : undefined,
      schema: { types: { shape: { create: value => value } } },
      put: ([shape]) => placed.add(shape)
    }
  };
  assert.equal(spaceOnPage(editor, "two"), 0);
  const image = { id: "out", type: "image", parentId: other.id, props: { w: 512 } };
  createWorkspaceShapes(editor, [image]);
  createWorkspaceShapes(editor, [{ ...image, id: "overflow" }]);
  assert.deepEqual([...placed], [{ ...image, index: "a1" }]);
  assert.equal(spaceOnPage(editor, "one"), 0);
});

test("repeated canvas copies stay distinct within the name limit", () => {
  const names = ["画布 副本", "画布 副本 3"];
  assert.equal(uniqueCanvasName("画布 副本", names), "画布 副本 2");
  const long = "a".repeat(80) + " Copy";
  for (let i = 0; i < 40; i++) {
    const next = uniqueCanvasName(long, names);
    assert.ok(next.length <= 80 && !names.includes(next));
    names.push(next);
  }
});

test("preview tiers are monotone in device pixels, bounded, and include exact boundaries", () => {
  for (const dpr of [1, 1.25, 2, 3]) {
    let previous = 0;
    for (let px = 1; px <= 4096; px++) {
      const tier = canvasPreviewWidth(px, 0.5, dpr);
      assert.ok([256, 512, 1024].includes(tier));
      assert.ok(tier >= previous && tier >= Math.min(px * dpr / 2, 1024));
      previous = tier;
    }
  }
  assert.deepEqual([256, 257, 512, 513, 3840].map(w => canvasPreviewWidth(w, 0.5, 2)), [256, 512, 512, 1024, 1024]);
});
