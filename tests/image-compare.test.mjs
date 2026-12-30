import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.TSX_DISABLE_CACHE = "1";
process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL("../apps/web/tsconfig.json", import.meta.url));
const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { createElement: h } = web("react");
const { renderToStaticMarkup } = web("react-dom/server");
const unregister = api("tsx/cjs/api").register();
web.extensions[".css"] = () => {};
const { initialView, changeView } = web("./src/features/gallery/imageCompare.ts");
const { ImageCompareDialog } = web("./src/features/gallery/ImageCompareDialog.tsx");
const { LanguageProvider } = web("./src/shared/i18n/index.tsx");
delete web.extensions[".css"];
unregister();

function render(locale, src) {
  globalThis.window = { localStorage: { getItem: () => locale } };
  try {
    return renderToStaticMarkup(h(LanguageProvider, null, h(ImageCompareDialog, {
      before: { src: "/api/assets/42/original", label: "A <draft>" },
      after: { src, label: "B" },
      onClose() {}
    })));
  } finally {
    delete globalThis.window;
  }
}

test("opens with both original sources, localized loading status and accessible controls", () => {
  for (const [locale, src, title, status, slider, close] of [
    ["zh-CN", "blob:https://local.invalid/abc", "图片对比", "正在加载原图", "对比分界线", "关闭"],
    ["en", "data:image/png;base64,iVBORw0KGgo=", "Compare images", "Loading originals", "Comparison divider", "Close"]
  ]) {
    const html = render(locale, src);
    assert.match(html, /<dialog [^>]*aria-modal="true"/);
    assert.ok(html.includes(title));
    assert.ok(html.includes(status));
    assert.ok(html.includes(`aria-label="${close}"`));
    assert.ok(html.includes(`aria-label="${slider}"`));
    assert.match(html, /<input [^>]*type="range"[^>]*value="50"/);
    assert.match(html, /<img [^>]*src="\/api\/assets\/42\/original"/);
    assert.ok(html.includes(`src="${src}"`));
    assert.ok(html.includes("A &lt;draft&gt;"));
  }
});

test("swapping keeps the divider and zoom, reset restores the original centered pair", () => {
  let view = changeView(initialView, { type: "split", value: 23 });
  view = changeView(view, { type: "zoom", delta: 1 });
  view = changeView(view, { type: "swap" });
  assert.equal(view.swapped, true);
  assert.equal(view.split, 23);
  assert.equal(view.zoom, 1.5);
  assert.equal(changeView(view, { type: "swap" }).swapped, false);
  assert.deepEqual(changeView(view, { type: "reset" }), {
    split: 50, swapped: false, zoom: 1, panning: false, x: 50, y: 50
  });
});

test("the divider can reveal either full image and zoom stays between fit and 400%", () => {
  assert.equal(changeView(initialView, { type: "split", value: 0 }).split, 0);
  assert.equal(changeView(initialView, { type: "split", value: 100 }).split, 100);
  assert.equal(changeView(initialView, { type: "togglePan" }).panning, false);
  assert.equal(changeView(initialView, { type: "zoom", delta: -1 }).zoom, 1);
  let view = initialView;
  for (let step = 0; step < 8; step++) view = changeView(view, { type: "zoom", delta: 1 });
  assert.equal(view.zoom, 4);
});

test("panning follows the drag, stops at the image bounds and exits when zoom returns to fit", () => {
  let view = changeView(initialView, { type: "zoom", delta: 1 });
  view = changeView(view, { type: "togglePan" });
  view = changeView(view, { type: "pan", dx: 10, dy: -5 });
  assert.deepEqual([view.x, view.y], [30, 60]);
  view = changeView(view, { type: "pan", dx: 200, dy: -200 });
  assert.deepEqual([view.x, view.y], [0, 100]);
  assert.deepEqual(changeView(view, { type: "zoom", delta: -1 }), initialView);
});
