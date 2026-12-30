# Canvas pages and image tools: verification

Use Node 24.15.0 and pnpm 9.14.2 in a checkout **without** local configuration, credentials or personal data. Run these commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
node scripts/bench-workspace.mjs
node scripts/bench-preview-concurrency.mjs
```

## Regressions to check

- Submit from page A, switch to B before the result arrives, and refresh. B stays active. Locate the job to return to A. Duplicating A and deleting one of two references must keep the Gallery output. Removing a whole page is not a bulk Gallery delete.
- In Gallery, narrow the results before exporting or deleting. The selection must contain only matching output IDs. Actual pixel dimensions, not requested dimensions, drive filtering. Only the first 24 matching cards mount initially.
- Branch twice from an uploaded or generated image, then edit a branch. The tree must show both branches and the correct ancestors. Multiple references are supported. Missing files and malformed cycles must not cause an infinite traversal.
- Compare two originals with the slider, including unequal aspect ratios. Swap the sides and reset the zoom. Compare and zoom are local and never submit a generation.
- Apply a mask to one image, undo, redo, and edit it. Empty and full masks, mismatched dimensions and unsupported transports must not trigger an unmasked edit. The editor supports source sides up to 4096 pixels. The PNG must be smaller than 4 MiB. Transparent pixels mark the edit region. The upstream model decides how closely to follow a mask.
- Check that the mask survives a retry and that opening history never transfers the binary mask. Masks are stored separately in SQLite with a cascading generation foreign key. The mask endpoint returns a non-cacheable PNG.
- Compare Task center totals against the full database, not just the recent history. The end date includes the entire selected local day. A partial failure counts once, even if several output slots failed. Cancelled work is excluded from the success denominator.

## Performance measurements

The reference index benchmark starts with 5,000 image shapes on five pages. It adds 100 asset-and-shape pairs individually, verifies membership, excludes initialization and reports the median of seven runs following a warm-up. To compare against the prior version, run the same script in a separate checkout of `3c1fe89` with the benchmark file added. The earlier implementation rescanned the store 100 times (505,050 reference resolutions); the new implementation in this scenario avoids all 100 scans. Unmatched standalone asset notifications can still trigger a rebuild for correctness.

The preview benchmark uses eight concurrent requests for the same local image, version and preview width. Each cold round reads and encodes the original once. A conditional request with the returned ETag produces HTTP 304 with no response body. Different versions or sizes must not share an in-flight result.

These are isolated local workloads. They do not measure total browser rendering time or provider response speed. Automated provider tests use fixtures and do not establish that a particular deployment accepts edit masks.
