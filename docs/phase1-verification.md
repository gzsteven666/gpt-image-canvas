# Canvas workflow verification

Base: `e7c6c74`. Run on Node 24.15.0, pnpm 9.14.2, Windows x64.
The tests use local fixtures. They do not certify a live provider, its quota, image quality, license validity, or upstream latency.

## Reproduce

Use a checkout without `.env` or private data. The benchmark scripts read the base revision from Git, so a shallow checkout must include that object.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
node scripts/bench-canvas.mjs
node scripts/bench-preview.mjs
```

Typecheck and build passed; 113 automated tests passed with no skips. Agent, planner, executor, image-model and provider-switch smoke checks passed. The planner smoke used the installed tokenizer ranks in place of a network download, as in `tests/agent-routing.test.mjs`. The production build still warns about large chunks and stale browser compatibility data.

## Checked properties

- Target identity is (provider ID, resolved model). The same model on different providers is allowed. Duplicate pairs, more than four targets and totals above 16 are rejected by the comparison UI. A single target still works.
- For column i and row j, the comparison grid index is j times the number of targets plus i. Quotient and remainder recover a unique position. Column stride exceeds image width by 48 and row stride exceeds height by 80, in page units. This covers a single untransformed grid, not arbitrary overlapping user shapes.
- Within one generation, SQLite enforces unique output indices. For n in 1..16, each bit of an n-bit mask represents failure at exactly one index. `canvas-workflow.test.mjs` checks every mask (131,070 total), including reversed sparse results. Deleted successes must not become pending slots after restart.
- In one server process only the queue dispatcher starts an image operation. It increments active after checking active < limit; each start releases one slot in finally. Thus active never exceeds 4 starting from zero. Lowering the setting does not preempt earlier starts. A provider may continue processing after local cancellation.
- Versioned project writes compare the prior revision and advance it by at least one millisecond, including with a frozen clock. Two different writes from one revision cannot both update the same row. Identical minimal saves are no-ops. Legacy unversioned clients do not get stale-write protection.
- Reference counts are compared with a full scan after 12,800 seeded batches. Moving a shape cannot drop a different shape's reference. Asset-level changes can still require a rebuild. Storage tests cover rollback, simultaneous owners, shared references, cloud recovery and cache invalidation.
- The Agent chat endpoint is separate from both image targets. New plans retain their target. A restored unbound plan must be confirmed with a target; the executor rejects a missing source. A WebSocket reconnect test checks the original reference bytes and destination. Changing a base URL cannot silently forward a saved key.

These are bounded checks and local arguments with stated assumptions, not a proof of all program behavior.

## Regression evidence

| Case | Check |
| --- | --- |
| Text-encoded Images replies (`ae7acd2`), discovery (`e1ce6a7`), Azure (`bd3f0bd`), model propagation (`4509fae`, `3006024`), routing (`066337f`), Codex model separation (`0adf543`), redaction (`b9c40fb`) | `provider.test.mjs`, `named-channels.test.mjs`, `provider-drafts.test.mjs` |
| Agent role validation (`05d3ee1`), previous images, reference limits, job dependencies and streaming (`6df4906`) | `agent-properties.test.mjs`, `agent-routing.test.mjs`, `agent-stream.test.mjs` |
| Backup growth (`c62a01e`), SQLite fallback (`db9145b`), Gallery and canvas deletion | `project-version.test.mjs`, `storage.test.mjs`, `asset-recovery.test.mjs`, `image-references.test.mjs`, `preview.test.mjs` |
| Out-of-order batches, cancellation, rate limits, migration and replay | `queue*.test.mjs`, `canvas-workflow.test.mjs`, `tasks-ui*.test.mjs` |
| Gallery positioning (`607f642`) and loading placeholder cost (`e7c6c74`) | Separate browser probes below; not part of the Node count |

Counterexamples found and fixed include parsing image #100 as #10, leaving reversed dependency chains queued after a failure, and sending a restored plan through the manual default. A dropped submission response previously looked like cancellation before the server had confirmed it. The browser now reconciles the original request ID without another generation POST.

The table covers the listed behavior, not every change in the history. In particular it does not exercise live OAuth, tldraw license renewal, playback in unrelated tabs, or every operating system and viewport.

## Browser acceptance

Run `pnpm dev` against isolated data and loopback providers. Import the two functions from `tests/browser-invariants.mjs` in a browser automation runner and pass them to the page's evaluate method. They inspect the current view and do not start any jobs.

- Open the last Gallery item and run `checkGalleryDialog`. At five viewport sizes from 360 x 720 to 1920 x 1080 the detail stayed within the viewport through top, middle and bottom scroll positions.
- Run `checkPlaceholders` while three simulated jobs are loading, with normal and reduced motion. No particle canvas or large infinite animation was present. Cancellation removed the loading shapes.
- Compare two 2160 x 3840 outputs in reverse completion order, restore a pending job on refresh, then reuse an edit from Gallery. Verify reference, model and size, and placement next to the source.
- Complete one image of four. Retry through a different channel and observe three new requests. A simulated 429 with a 3-second Retry-After yielded a second request after 3.016 seconds.
- Drop a successful POST response and the next status read, then cancel before reconnect. Observed one generation POST and one cancel, with no premature cancelled state.
- Set distinct chat, manual and Agent image models. Refresh, restore a conversation and confirm the plan. The recorded image target received one edit request. The official preset was checked without a real key.

## Measurements

Medians [min, max] over nine alternating rounds, Intel Core i7-14700KF. Durations are milliseconds. These measure isolated code paths, not the whole canvas.

| Workload | Base | Updated |
| --- | ---: | ---: |
| 5,000 shapes, mixed tracking per event | 1.248984 [1.226948, 1.276424] | 0.000547 [0.000482, 0.001196] |
| 5,000 shapes, changed references only, per event | 1.237981 [1.233610, 1.307834] | 0.001594 [0.001386, 0.001834] |
| Mixed tracking initialization | 1.1002 [1.0812, 1.1769] | 2.1553 [1.8144, 4.5711] |
| Cached preview, in process | 8.888 [6.836, 10.006] | 2.693 [2.115, 3.791] |
| Empty preview cache, in process | 35.299 [31.367, 39.647] | 36.865 [31.660, 42.474] |

Mixed rounds have 96 camera moves, 96 shape moves, four replacements and four removals. The scanner checked the full store on every event; the index skipped unaffected shapes. Both arms agreed on all 2,520 timed events. Index construction grew more expensive. Neither arm measures rendering, persistence or upstream image generation.

For a synthetic 2048 x 1536 source, warm reads avoided 9,455,513 original bytes per request. All 234 timed responses matched. The empty-cache median increased 4.4%; this run does not establish a cold-cache improvement.

Physical lines of TypeScript, TSX and CSS under the three source roots excluding smoke tests: 46,628 to 46,457. The generation module went from 1,219 lines to 585 plus 156 for scheduling and 89 for record hydration. Test and smoke code grew from 3,257 to 6,699 lines; benchmarks add 291 lines. The main JS chunk is 2,001.20 kB (590.97 kB gzip). Neither a 50% repository reduction nor a 100x application-wide speedup was achieved.
