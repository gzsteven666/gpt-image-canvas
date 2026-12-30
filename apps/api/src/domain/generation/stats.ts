import type { GenerationFailureCategory, GenerationStats, GenerationStatus, ProviderSourceId } from "@gpt-image-canvas/shared";
import { isImageModel, isProviderSourceId } from "../contracts.js";
import { db } from "../../infrastructure/database.js";

interface StatsRow {
  model: string | null;
  provider: string | null;
  status: GenerationStatus;
  started: string | null;
  completed: string | null;
  images: number;
  error: string | null;
  outputErrors: string | null;
}

const categories: [GenerationFailureCategory, RegExp][] = [
  ["quota", /insufficient[_ ]quota|billing|balance|额度不足|余额不足|配额不足/i],
  ["safety", /moderation|content[_ ]policy|safety|审核|内容政策/i],
  ["rateLimit", /\b429\b|rate[_ -]?limit|too many requests|限流|过于频繁/i],
  ["auth", /\b(401|403)\b|api[_ ]?key|unauthorized|forbidden|authentication|auth[_ -]?unavailable|no\s*auth\s*available|凭据|认证|权限|未登录/i],
  ["timeout", /\b(408|504)\b|timed?\s*out|超时/i],
  ["network", /network|connection|fetch failed|failed to fetch|econn|enotfound|stream disconnected|socket hang up|网络|连接/i],
  ["invalid", /\b(400|422)\b|invalid[_ ]|model[_ ]not[_ ]found|unsupported|参数|模型/i],
  ["service", /\b5\d\d\b|upstream|上游/i]
];

function safeModel(value: unknown): value is string {
  return isImageModel(value) && !/(?:^|[^a-z0-9])(?:sk-|bearer[:_-])|:\/\//i.test(value);
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value.slice(0, 10));
}

// An omitted dimension includes all tasks; an empty value selects unrecorded metadata.
export function readGenerationStats({ from, to, model, provider }: Record<string, string>): GenerationStats | undefined {
  if ((from !== undefined && !validDate(from)) || (to !== undefined && !validDate(to)) ||
      (from && to && Date.parse(from) >= Date.parse(to)) ||
      (model && !safeModel(model)) || (provider && !isProviderSourceId(provider))) return undefined;

  const models = new Set<string | null>();
  const providers = new Set<ProviderSourceId | null>();
  const statuses = { pending: 0, running: 0, succeeded: 0, partial: 0, failed: 0, cancelled: 0 };
  const failures: GenerationStats["failures"] = {};
  let total = 0;
  let images = 0;
  let duration = 0;
  let timed = 0;

  // Stream one row per task so multiple outputs never multiply task counts or durations.
  const query = db.$client.prepare<{ from: string | null; to: string | null }, StatsRow>(`
    SELECT r.model, r.provider_source_id AS provider, r.status, r.started_at AS started,
           r.completed_at AS completed, r.error, count(a.id) AS images,
           group_concat(o.error, char(10)) FILTER (WHERE o.status = 'failed') AS outputErrors
    FROM generation_records r
    LEFT JOIN generation_outputs o ON o.generation_id = r.id
    LEFT JOIN assets a ON o.status = 'succeeded' AND a.id = o.asset_id
    WHERE (@from IS NULL OR julianday(r.created_at) >= julianday(@from))
      AND (@to IS NULL OR julianday(r.created_at) < julianday(@to))
    GROUP BY r.id
  `);
  for (const row of query.iterate({ from: from ?? null, to: to ?? null })) {
    const name = safeModel(row.model) ? row.model : null;
    const source = isProviderSourceId(row.provider) ? row.provider : null;
    models.add(name);
    providers.add(source);
    if (model !== undefined && model !== (name ?? "")) continue;
    if (provider !== undefined && provider !== (source ?? "")) continue;

    total++;
    statuses[row.status]++;
    images += row.images;
    if (row.status !== "succeeded" && row.status !== "partial" && row.status !== "failed") continue;
    if (row.started && row.completed) {
      const elapsed = Date.parse(row.completed) - Date.parse(row.started);
      if (elapsed >= 0) {
        duration += elapsed;
        timed++;
      }
    }
    if (row.status !== "succeeded") {
      const category = categories.find(([, pattern]) =>
        pattern.test(row.outputErrors ?? "") || pattern.test(row.error ?? "")
      )?.[0] ?? "unknown";
      failures[category] = (failures[category] ?? 0) + 1;
    }
  }

  const finished = statuses.succeeded + statuses.partial + statuses.failed;
  return {
    models: [...models].sort(),
    providers: [...providers].sort(),
    total, statuses, images, failures,
    successRate: finished ? statuses.succeeded / finished : null,
    averageDurationMs: timed ? Math.round(duration / timed) : null
  };
}
