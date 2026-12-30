import type { GenerationRecord } from "@gpt-image-canvas/shared";

const failureKinds = [
  ["taskQuota", /insufficient[_ ]quota|billing|balance|额度不足|余额不足|配额不足/i],
  ["taskSafety", /moderation|content[_ ]policy|safety|审核|内容政策/i],
  ["taskRateLimit", /\b429\b|rate[_ -]?limit|too many requests|限流|过于频繁/i],
  ["taskAuth", /\b(401|403)\b|api[_ ]?key|unauthorized|forbidden|authentication|auth[_ -]?unavailable|no\s*auth\s*available|凭据|认证|权限|未登录/i],
  ["taskTimeout", /\b(408|504)\b|timed?\s*out|超时/i],
  ["taskNetwork", /network|connection|fetch failed|failed to fetch|econn|enotfound|stream disconnected|socket hang up|网络|连接/i],
  ["taskInvalid", /\b(400|422)\b|invalid[_ ]|model[_ ]not[_ ]found|unsupported|参数|模型/i],
  ["taskService", /\b5\d\d\b|upstream|上游/i]
] as const;

export function taskSummary(record: GenerationRecord) {
  const assets = record.outputs.flatMap((output) => output.status === "succeeded" && output.asset ? [output.asset] : []);
  const failures = record.outputs.filter((output) => output.status === "failed");
  const errors = [...new Set([...failures.map((output) => output.error), record.error]
    .flatMap((error) => error?.trim() ? [error.trim()] : []))];
  const sizes = assets.length ? assets : [record.size];
  const cloudFailures = assets.filter((asset) => asset.cloud?.status === "failed");

  return {
    successful: assets.length,
    failed: failures.length,
    sizes: [...new Set(sizes.map(({ width, height }) => `${width} x ${height}`))],
    uploaded: assets.filter((asset) => asset.cloud?.status === "uploaded").length,
    cloudFailed: cloudFailures.length,
    cloudError: cloudFailures[0]?.cloud?.lastError,
    errors,
    category: failureKinds.find(([, pattern]) => errors.some((error) => pattern.test(error)))?.[0] ?? ("taskUnknown" as const)
  };
}

export function isTaskActive(record: GenerationRecord) {
  return record.status === "pending" || record.status === "running";
}

export function taskTiming(record: GenerationRecord, now: number) {
  const active = isTaskActive(record);
  const start = Date.parse(record.startedAt ?? record.createdAt);
  const end = active ? now : Date.parse(record.completedAt ?? "");
  const retry = active && record.retryAt ? Date.parse(record.retryAt) : 0;
  return {
    elapsed: record.status !== "pending" && Number.isFinite(end - start) ? Math.max(0, Math.floor((end - start) / 1000)) : undefined,
    remaining: retry > now ? Math.ceil((retry - now) / 1000) : 0
  };
}

export const concurrencyLevels = [1, 2, 3, 4];

export async function queueConcurrency(value?: number, signal?: AbortSignal): Promise<number> {
  if (value !== undefined && !concurrencyLevels.includes(value)) throw new RangeError();
  const response = await fetch("/api/generation-queue", value === undefined ? { signal } : {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ concurrency: value })
  });
  if (!response.ok) throw new Error();
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("concurrency" in body) ||
      typeof body.concurrency !== "number" || !concurrencyLevels.includes(body.concurrency)) {
    throw new TypeError();
  }
  return body.concurrency;
}
