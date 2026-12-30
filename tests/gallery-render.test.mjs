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
const { LanguageProvider } = web("./src/shared/i18n/index.tsx");
const { VersionTreeDialog } = web("./src/features/gallery/VersionTreeDialog.tsx");
const source = web.cache[web.resolve("./src/features/gallery/useGallery.ts")];
const original = source.exports;
const items = Array.from({ length: 1000 }, (_, i) => ({
  outputId: String(i), generationId: "g" + i, prompt: "Image " + i, effectivePrompt: "Paint " + i,
  providerLabel: "Studio", model: "example-model", createdAt: "2026-01-01T10:20:00Z",
  presetId: "none", quality: "high", outputFormat: "png", mode: "edit",
  size: { width: 1024, height: 1024 }, referenceAssetIds: ["upload"],
  asset: { id: "id-" + i, width: 800, height: 600, url: "/api/assets/id-" + i }
}));
source.exports = { ...original, useGallery: () => ({ items, isLoading: false, error: "" }) };
const { GalleryPage } = web("./src/features/gallery/GalleryPage.tsx");
source.exports = original;
delete web.extensions[".css"];
unregister();

function render(element, locale) {
  globalThis.window = { localStorage: { getItem: () => locale } };
  try {
    return renderToStaticMarkup(h(LanguageProvider, null, element));
  } finally {
    delete globalThis.window;
  }
}

test("the first gallery batch shows matches and actual pixels, not 1000 cards or original images", () => {
  for (const locale of ["zh-CN", "en"]) {
    const html = render(h(GalleryPage), locale);
    assert.match(html, locale === "en" ? /1000 of 1000 matched/ : /匹配 1000 \/ 1000 张/);
    assert.match(html, locale === "en" ? /Load 24 more/ : /再加载 24 张/);
    assert.match(html, /800 x 600/);
    assert.doesNotMatch(html, /1024 x 1024/);
    assert.equal(html.match(/<img /g).length, 24);
    assert.equal(html.match(/\/preview\?width=/g).length, 24);
    assert.equal(html.match(/loading="lazy"/g).length, 23);
  }
});

test("version details preserve generation settings, uploaded parent and both actions in each locale", () => {
  const props = { assetId: "id-3", items, onContinue() {}, onReuse() {}, onClose() {} };
  for (const locale of ["zh-CN", "en"]) {
    const html = render(h(VersionTreeDialog, props), locale);
    assert.ok(html.match(/<img /g).length <= 26);
    assert.match(html, /example-model/);
    assert.match(html, /Studio/);
    assert.match(html, /800 x 600/);
    assert.match(html, /1024 x 1024/);
    assert.match(html, /Paint 3</);
    assert.match(html, /\/api\/assets\/upload\/preview/);
    assert.match(html, locale === "en" ? /Compare with Original/ : /与原图/);
    assert.match(html, locale === "en" ? /Continue editing/ : /继续创作/);
    assert.match(html, locale === "en" ? /Reuse settings/ : /复用参数/);
  }
  const upload = render(h(VersionTreeDialog, { ...props, assetId: "a/b", items: [] }), "en");
  assert.match(upload, /\/api\/assets\/a%2Fb\/preview/);
  assert.match(upload, /Continue editing/);
  assert.doesNotMatch(upload, /Reuse settings|example-model/);
  const standalone = render(h(VersionTreeDialog, { ...props, items: undefined }), "en");
  assert.match(standalone, /role="status"/);
  assert.doesNotMatch(standalone, /<img /);
});
