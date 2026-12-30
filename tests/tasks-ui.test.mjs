import assert from "node:assert/strict";
import { test } from "node:test";
import { queueConcurrency, taskSummary, taskTiming } from "../apps/web/src/features/canvas/taskModel.ts";

const size = { width: 1024, height: 1024 };
const iso = (ms) => new Date(ms).toISOString();

test("only successful assets count, only failed outputs are retried, regardless of order or deleted siblings", () => {
  const variants = [
    { status: "succeeded", asset: { width: 800, height: 600, cloud: { status: "failed" } } },
    { status: "succeeded", asset: { width: 640, height: 480, cloud: { status: "uploaded" } } },
    { status: "failed", error: "429" },
    { status: "succeeded" }
  ];
  for (let mask = 0; mask < 256; mask++) {
    const indexes = [0, 2, 4, 6].map((shift) => (mask >> shift) & 3);
    const outputs = indexes.map((i) => variants[i]);
    const result = taskSummary({ outputs, size, status: "partial", count: 8 });
    const count = (index) => indexes.filter((i) => i === index).length;
    assert.equal(result.successful, count(0) + count(1));
    assert.equal(result.cloudFailed, count(0));
    assert.equal(result.uploaded, count(1));
    assert.equal(result.failed, count(2));
    const sizes = ["800 x 600", "640 x 480"].filter((_, index) => indexes.includes(index));
    assert.deepEqual(result.sizes.toSorted(), sizes.length ? sizes.toSorted() : ["1024 x 1024"]);
    assert.deepEqual(result.errors, count(2) ? ["429"] : []);
  }
});

test("output causes survive a generic summary and retain their category", () => {
  for (const [error, category] of [
    ["429 insufficient_quota", "taskQuota"], ["429 Too Many Requests", "taskRateLimit"],
    ["invalid_api_key", "taskAuth"], ["内容审核失败", "taskSafety"], ["ECONNRESET", "taskNetwork"],
    ["503 auth_unavailable: no auth available", "taskAuth"], ["503 noauth available", "taskAuth"],
    ["502 stream disconnected before completion", "taskNetwork"], ["socket hang up", "taskNetwork"],
    ["request timed out", "taskTimeout"], ["503 Service Unavailable", "taskService"],
    ["model_not_found", "taskInvalid"], ["other", "taskUnknown"]
  ]) {
    const output = { status: "failed", error };
    const result = taskSummary({ size, status: "failed", outputs: [output, output], error: "2 images failed." });
    assert.equal(result.category, category);
    assert.deepEqual(result.errors, [error, "2 images failed."]);
  }
});

test("elapsed time freezes at completion, countdown rounds up and never leaks into terminal states", () => {
  const times = { createdAt: iso(0), startedAt: iso(1000), retryAt: iso(5000) };
  for (let now = 0; now < 12000; now += 83) {
    const live = taskTiming({ ...times, status: "running" }, now);
    assert.equal(live.elapsed, Math.max(0, Math.floor(now / 1000) - 1));
    assert.equal(live.remaining, Math.max(0, 5 - Math.floor(now / 1000)));
    for (const status of ["succeeded", "partial", "failed", "cancelled"]) {
      assert.deepEqual(taskTiming({ ...times, status, completedAt: iso(3200) }, now), { elapsed: 2, remaining: 0 });
      assert.equal(taskTiming({ ...times, status }, now).elapsed, undefined);
    }
  }
  assert.equal(taskTiming({ status: "pending", createdAt: iso(0) }, 5000).elapsed, undefined);
  assert.deepEqual(taskTiming({ status: "running", createdAt: "invalid", retryAt: "invalid" }, 5000),
    { elapsed: undefined, remaining: 0 });
});

test("queue reads and writes only accept integer limits 1 through 4", async (t) => {
  let reply;
  const fetch = t.mock.method(globalThis, "fetch", async () => reply);
  for (const concurrency of [1, 2, 3, 4]) {
    reply = Response.json({ concurrency });
    assert.equal(await queueConcurrency(concurrency), concurrency);
    const [path, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(path, "/api/generation-queue");
    assert.equal(options.method, "PUT");
    assert.deepEqual(JSON.parse(options.body), { concurrency });
    reply = Response.json({ concurrency });
    assert.equal(await queueConcurrency(), concurrency);
    assert.equal(fetch.mock.calls.at(-1).arguments[1]?.method ?? "GET", "GET");
  }
  for (const value of [0, 5, -1, 2.5, "2", null, true]) {
    const count = fetch.mock.callCount();
    await assert.rejects(queueConcurrency(value));
    assert.equal(fetch.mock.callCount(), count);
    reply = Response.json({ concurrency: value });
    await assert.rejects(queueConcurrency());
  }
  reply = Response.json({ concurrency: 1 }, { status: 500 });
  await assert.rejects(queueConcurrency());
});
