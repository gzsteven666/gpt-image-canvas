import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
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
const { ProviderConfigDialog } = web("./src/features/provider-config/ProviderConfigDialog.tsx");
const { ProviderPriorityList } = web("./src/features/provider-config/ProviderPriorityList.tsx");
const { LanguageProvider } = web("./src/shared/i18n/index.tsx");
delete web.extensions[".css"];
unregister();

const sources = [
  { id: "env-openai", available: false, label: "Unavailable channel" },
  { id: "local-openai", available: true, label: "Other channel", details: { model: "other-model" } }
];
const asset = { width: 960, height: 720, cloud: { status: "failed", lastError: "upload failed" } };
const record = {
  id: "a", mode: "generate", status: "partial", prompt: "sample", providerLabel: "Provider A", model: "original-model",
  createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z", completedAt: "2026-01-01T00:01:31Z",
  count: 2, size: { width: 512, height: 512 },
  outputs: [{ status: "succeeded", asset }, { status: "failed", error: "429 <test>" }]
};

function markup(element, locale = "en") {
  globalThis.window = { localStorage: { getItem: () => locale } };
  try {
    return renderToStaticMarkup(h(LanguageProvider, null, element));
  } finally {
    delete globalThis.window;
  }
}

function render(records, compact = false, locale = "en") {
  return markup(h(TaskCenter, { records, sources, compact }), locale);
}

test("provider dialog opens on the requested tab, defaulting to images", (t) => {
  t.mock.method(web("react-dom"), "createPortal", (element) => element);
  globalThis.document = { body: {} };
  try {
    for (const initialTab of [undefined, "image", "agent"]) {
      const html = markup(h(ProviderConfigDialog, { initialTab }));
      assert.equal(html.includes('data-testid="provider-image-panel"'), initialTab !== "agent");
      assert.equal(html.includes('data-testid="provider-agent-panel"'), initialTab === "agent");
    }
  } finally {
    delete globalThis.document;
  }
});

test("the provider in use is distinct from the selected editor, and only the endpoint host is listed", () => {
  const rows = [
    { id: "custom-a", name: "Studio A", baseUrl: "https://a.invalid:1234/v1?hidden=yes", model: "studio-a", available: true },
    { id: "custom-b", name: "Studio B", baseUrl: "https://b.invalid/v1", model: "studio-b", available: false }
  ];
  const html = markup(h(ProviderPriorityList, { rows, current: "custom-a", selected: "custom-b" }));
  const [a, b] = html.split("</li>");
  assert.match(a, /Studio A.*In use.*a.invalid:1234.*studio-a.*Available/);
  assert.match(b, /data-selected="true".*Studio B.*b.invalid.*studio-b.*Unavailable/);
  assert.doesNotMatch(b, /In use/);
  assert.doesNotMatch(html, /hidden=yes|\/v1/);
});

test("partial results keep their original model, actual asset, local download and failure details", () => {
  for (const locale of ["zh-CN", "en"]) {
    const html = render([record], false, locale);
    assert.match(html, /Provider A/);
    assert.match(html, /original-model/);
    assert.match(html, /Other channel/);
    assert.doesNotMatch(html, /other-model|Unavailable channel|512 x 512/);
    assert.match(html, /960 x 720/);
    assert.match(html, /1 \/ 2/);
    assert.match(html, /1:30/);
    assert.match(html, /upload failed/);
    assert.match(html, /429 &lt;test&gt;/);
    assert.match(html, locale === "en" ? /Retry failed only \(1\)/ : /仅重试失败的 1 张/);
    assert.match(html, /<button [^>]*data-testid="history-download"/);
    assert.doesNotMatch(html, /data-testid="history-download"[^>]*disabled/);
  }
});

test("rerun requires explicit selection for missing or disabled sources in both history views", () => {
  for (const providerSourceId of [undefined, "env-openai", "custom-removed", "local-openai"]) {
    for (const compact of [false, true]) {
      const html = render([{ ...record, providerSourceId }], compact);
      assert.equal(/data-testid="history-rerun"[^>]*disabled/.test(html), providerSourceId !== "local-openai");
      assert.equal(html.includes('data-testid="task-retry-source"'), !compact);
    }
  }
});

test("active tasks allow cancellation instead of download or retry", () => {
  for (const status of ["pending", "running", "succeeded", "failed", "partial", "cancelled"]) {
    const html = render([{ ...record, providerSourceId: "local-openai", status, outputs: [] }]);
    const active = status === "pending" || status === "running";
    assert.equal(html.includes('data-testid="history-cancel"'), active);
    assert.equal(html.includes('data-testid="history-download"'), !active);
    assert.equal(/data-testid="history-rerun"[^>]*disabled/.test(html), active || status === "partial");
    assert.equal(html.includes('data-testid="task-retry-source"'), !active);
    for (const action of ["copy-prompt", "locate", "reuse", "rerun"]) {
      assert.ok(html.includes(`data-testid="history-${action}"`));
    }
  }
});

test("only compact history collapses after three rows; full history exposes status and concurrency", () => {
  for (const length of [0, 1, 3, 4, 20]) {
    const records = Array.from({ length }, (_, i) => ({ ...record, id: String(i) }));
    for (const compact of [true, false]) {
      const html = render(records, compact);
      assert.equal([...html.matchAll(/data-testid="history-record"/g)].length, compact ? Math.min(3, length) : length);
      assert.equal(html.includes('data-testid="generation-history"'), compact);
      assert.equal(html.includes('data-testid="history-toggle"'), compact && length > 3);
      assert.equal(html.includes('data-testid="task-filter"'), !compact);
      assert.equal(html.includes('data-testid="task-concurrency"'), !compact);
    }
  }
});
