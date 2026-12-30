import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

process.env.TSX_DISABLE_CACHE = "1";
process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL("../apps/web/tsconfig.json", import.meta.url));
const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const api = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { createElement: h } = web("react");
const { renderToStaticMarkup } = web("react-dom/server");
const unregister = api("tsx/cjs/api").register();
web.extensions[".css"] = () => {};
const { TaskCenter } = web("./src/features/canvas/TaskCenter.tsx");
const { default: GenerationStatsDialog } = web("./src/features/canvas/GenerationStatsDialog.tsx");
const { LanguageProvider } = web("./src/shared/i18n/index.tsx");
delete web.extensions[".css"];
unregister();

test("only full task center exposes statistics, including when history is empty", () => {
  const render = (element) => renderToStaticMarkup(h(LanguageProvider, null, element));
  for (const locale of ["zh-CN", "en"]) {
    globalThis.window = { localStorage: { getItem: () => locale } };
    try {
      const title = locale === "en" ? "Generation statistics" : "生图统计";
      const props = { records: [], sources: [] };
      const full = render(h(TaskCenter, props));
      assert.ok(full.includes(`aria-label="${title}"`));
      assert.doesNotMatch(full, /<dialog/);
      assert.ok(!render(h(TaskCenter, { ...props, compact: true })).includes(title));

      const dialog = render(h(GenerationStatsDialog, { sources: [] }));
      assert.ok(dialog.includes(`aria-label="${title}"`));
      assert.match(dialog, locale === "en" ? /All models/ : /全部模型/);
      assert.match(dialog, locale === "en" ? /All providers/ : /全部供应商/);
      assert.equal(dialog.match(/type="date"/g)?.length, 2);
      assert.match(dialog, locale === "en" ? /Loading statistics/ : /正在读取统计/);
    } finally {
      delete globalThis.window;
    }
  }
});
