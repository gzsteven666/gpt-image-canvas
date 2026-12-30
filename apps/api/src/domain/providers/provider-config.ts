import { eq } from "drizzle-orm";
import {
  IMAGE_MODEL,
  PROVIDER_SOURCE_IDS,
  MAX_CUSTOM_PROVIDERS,
  isCustomId,
  isProviderSourceId,
  type CustomProviderId,
  type CodexAuthSessionView,
  type LocalOpenAIProviderConfigView,
  type MaskedSecret,
  type ProviderConfigResponse,
  type ProviderSourceId,
  type ProviderSourceSummary,
  type ProviderSourceView,
  type RuntimeImageProvider,
  type SaveLocalOpenAIProviderConfig,
  type SaveProviderConfigRequest
} from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import {
  DEFAULT_OPENAI_IMAGE_TIMEOUT_MS,
  getConfiguredImageModel,
  parseOpenAIImageEndpointMode,
  parseOpenAIImageTimeoutMs,
  type OpenAIImageProviderConfig
} from "../../infrastructure/providers/image-provider.js";
import { codexOAuthTokens, providerConfigs } from "../../infrastructure/schema.js";

const ACTIVE_PROVIDER_CONFIG_ID = "active";
const CODEX_TOKEN_ROW_ID = "default";

export const DEFAULT_PROVIDER_SOURCE_ORDER: ProviderSourceId[] = ["env-openai", "local-openai", "codex"];

type ProviderConfigRow = typeof providerConfigs.$inferSelect;
type CodexTokenRow = typeof codexOAuthTokens.$inferSelect;

interface ResolvedLocalConfig {
  localApiKey: string | null;
  localBaseUrl: string | null;
  localModel: string | null;
  localTimeoutMs: number | null;
}

export function getProviderConfig(): ProviderConfigResponse {
  const row = getProviderConfigRow();
  const sourceOrder = readSavedSourceOrder(row?.sourceOrderJson);
  const sourcesById = new Map(providerSources(row).map((source) => [source.id, source]));
  const sources = sourceOrder.map((sourceId) => sourcesById.get(sourceId)).filter(isDefined);
  const activeSource = sources.find((source) => source.available);

  return {
    sourceOrder,
    sources,
    localOpenAI: localOpenAIConfigView(row),
    activeSource: activeSource ? providerSourceSummary(activeSource) : undefined
  };
}

export function saveProviderConfig(input: SaveProviderConfigRequest): ProviderConfigResponse {
  if (!isProviderSourceOrder(input.sourceOrder)) throw new Error("Invalid provider order.");
  const now = new Date().toISOString();
  const changes = input.customProviders ?? [];
  const removed = new Set(input.removedProviderIds);
  const additions = new Map(changes.map((item) => [item.id, item]));
  if (additions.size !== changes.length || [...removed].some((id) => !isCustomId(id) || input.sourceOrder.includes(id)) ||
      changes.some(({ id }) => !isCustomId(id) || !input.sourceOrder.includes(id))) {
    throw new Error("Conflicting provider changes.");
  }

  db.transaction((tx) => {
    const rows = new Map(tx.select().from(providerConfigs).all().map((row) => [row.id, row]));
    const order = [...input.sourceOrder];
    for (const id of rows.keys()) {
      if (isCustomId(id) && !order.includes(id) && !removed.has(id)) order.push(id);
    }
    if (!isProviderSourceOrder(order)) throw new Error("Too many providers.");
    for (const id of removed) tx.delete(providerConfigs).where(eq(providerConfigs.id, id)).run();

    for (const source of ["local-openai" as const, ...order.filter(isCustomId)]) {
      const named = source !== "local-openai";
      const id = named ? source : ACTIVE_PROVIDER_CONFIG_ID;
      const previous = rows.get(id);
      const change = named ? additions.get(source) : undefined;
      if (named && !change) {
        if (!previous) throw new Error("Unknown provider. Refresh the provider list.");
        continue;
      }
      const values = {
        label: change?.label.trim() ?? null,
        sourceOrderJson: named ? "[]" : JSON.stringify(order),
        ...resolveLocalConfigForSave(change ?? input.localOpenAI, previous),
        updatedAt: now
      };
      tx.insert(providerConfigs).values({ id, ...values, createdAt: previous?.createdAt ?? now })
        .onConflictDoUpdate({ target: providerConfigs.id, set: values }).run();
    }
  });
  return getProviderConfig();
}

export function getProviderSourceOrder(): ProviderSourceId[] {
  return readSavedSourceOrder(getProviderConfigRow()?.sourceOrderJson);
}

function getEnvironmentOpenAIImageProviderConfig(): OpenAIImageProviderConfig | undefined {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return undefined;
  }

  const baseURL = process.env.OPENAI_BASE_URL?.trim();
  return {
    apiKey,
    baseURL: baseURL || undefined,
    endpointMode: parseOpenAIImageEndpointMode(process.env.OPENAI_IMAGE_ENDPOINT),
    model: getConfiguredImageModel(),
    timeoutMs: parseOpenAIImageTimeoutMs(process.env.OPENAI_IMAGE_TIMEOUT_MS)
  };
}

export function getSourceConfig(id: ProviderSourceId): OpenAIImageProviderConfig | undefined {
  if (id === "env-openai") return getEnvironmentOpenAIImageProviderConfig();
  if (id === "local-openai" || isCustomId(id)) return getLocalOpenAIImageProviderConfig(id);
}

export function getLocalOpenAIImageProviderConfig(id: "local-openai" | CustomProviderId = "local-openai"): OpenAIImageProviderConfig | undefined {
  const row = getProviderConfigRow(id === "local-openai" ? ACTIVE_PROVIDER_CONFIG_ID : id);
  const apiKey = trimToUndefined(row?.localApiKey);
  if (!apiKey) {
    return undefined;
  }

  return {
    apiKey,
    baseURL: trimToUndefined(row?.localBaseUrl),
    model: trimToUndefined(row?.localModel) ?? IMAGE_MODEL,
    timeoutMs: validTimeoutMs(row?.localTimeoutMs) ?? DEFAULT_OPENAI_IMAGE_TIMEOUT_MS
  };
}

export function isProviderSourceOrder(value: unknown): value is ProviderSourceId[] {
  return parseProviderSourceOrder(value) !== undefined;
}

export { isProviderSourceId, isCustomId };

function getProviderConfigRow(id = ACTIVE_PROVIDER_CONFIG_ID): ProviderConfigRow | undefined {
  return db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get();
}

function localSource(id: "local-openai" | CustomProviderId, row?: ProviderConfigRow): ProviderSourceView {
  const { apiKey, ...details } = localOpenAIConfigView(row);
  return {
    id, kind: "local", label: row?.label ?? providerDisplayName(id, details.baseUrl),
    available: apiKey.hasSecret, status: apiKey.hasSecret ? "available" : "missing_api_key", details, secret: apiKey
  };
}

function providerSources(row: ProviderConfigRow | undefined): ProviderSourceView[] {
  const envConfig = getEnvironmentOpenAIImageProviderConfig();
  const named = db.select().from(providerConfigs).all().flatMap((item) =>
    isCustomId(item.id) ? [localSource(item.id, item)] : []);
  const codex = codexSessionView(getCodexTokenRow());

  return [
    {
      id: "env-openai",
      kind: "environment",
      label: providerDisplayName("env-openai", envConfig?.baseURL),
      available: Boolean(envConfig),
      status: envConfig ? "available" : "missing_api_key",
      details: {
        baseUrl: process.env.OPENAI_BASE_URL?.trim() || "",
        model: getConfiguredImageModel(),
        timeoutMs: parseOpenAIImageTimeoutMs(process.env.OPENAI_IMAGE_TIMEOUT_MS)
      },
      secret: maskedSecret(process.env.OPENAI_API_KEY)
    },
    localSource("local-openai", row),
    ...named,
    {
      id: "codex",
      kind: "codex",
      label: "Codex",
      available: codex.available,
      status: codex.available ? "available" : "missing_codex_session",
      details: {
        codex
      },
      secret: {
        hasSecret: false
      }
    }
  ];
}

function localOpenAIConfigView(row: ProviderConfigRow | undefined): LocalOpenAIProviderConfigView {
  return {
    apiKey: maskedSecret(row?.localApiKey),
    baseUrl: row?.localBaseUrl ?? "",
    model: trimToUndefined(row?.localModel) ?? IMAGE_MODEL,
    timeoutMs: validTimeoutMs(row?.localTimeoutMs) ?? DEFAULT_OPENAI_IMAGE_TIMEOUT_MS
  };
}

function providerSourceSummary(source: ProviderSourceView): ProviderSourceSummary {
  return {
    id: source.id,
    kind: source.kind,
    label: source.label,
    provider: runtimeProviderForSource(source.id),
    available: source.available,
    status: source.status
  };
}

function runtimeProviderForSource(sourceId: ProviderSourceId): RuntimeImageProvider {
  if (sourceId === "codex") {
    return "codex";
  }

  return "openai";
}

function resolveLocalConfigForSave(
  input: SaveLocalOpenAIProviderConfig | undefined,
  existing: ProviderConfigRow | undefined
): ResolvedLocalConfig {
  if (!input) {
    return {
      localApiKey: existing?.localApiKey ?? null,
      localBaseUrl: existing?.localBaseUrl ?? null,
      localModel: existing?.localModel ?? null,
      localTimeoutMs: existing?.localTimeoutMs ?? null
    };
  }

  const localBaseUrl = Object.hasOwn(input, "baseUrl") ? trimToNull(input.baseUrl) : (existing?.localBaseUrl ?? null);
  const localApiKey = resolveLocalApiKey(input, existing);
  if (existing?.localApiKey && localApiKey && !input.apiKey?.trim() && localBaseUrl !== existing.localBaseUrl) {
    throw new Error("Enter the API key again when changing the base URL.");
  }
  return {
    localApiKey,
    localBaseUrl,
    localModel: Object.hasOwn(input, "model") ? trimToNull(input.model) : (existing?.localModel ?? null),
    localTimeoutMs: Object.hasOwn(input, "timeoutMs")
      ? requiredPositiveInteger(input.timeoutMs, "Custom OpenAI timeout")
      : (existing?.localTimeoutMs ?? null)
  };
}

function resolveLocalApiKey(input: SaveLocalOpenAIProviderConfig, existing: ProviderConfigRow | undefined): string | null {
  if (typeof input.apiKey === "string") {
    const trimmed = input.apiKey.trim();
    if (trimmed) {
      return trimmed;
    }

    return input.preserveApiKey === true ? (existing?.localApiKey ?? null) : null;
  }

  return existing?.localApiKey ?? null;
}

function requiredPositiveInteger(value: number | undefined, label: string): number | null {
  if (value === undefined) {
    return null;
  }

  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }

  return value;
}

function readSavedSourceOrder(value: string | undefined): ProviderSourceId[] {
  if (!value) {
    return [...DEFAULT_PROVIDER_SOURCE_ORDER];
  }

  try {
    return parseProviderSourceOrder(JSON.parse(value) as unknown) ?? [...DEFAULT_PROVIDER_SOURCE_ORDER];
  } catch {
    return [...DEFAULT_PROVIDER_SOURCE_ORDER];
  }
}

function parseProviderSourceOrder(value: unknown): ProviderSourceId[] | undefined {
  if (!Array.isArray(value) || value.length > PROVIDER_SOURCE_IDS.length + MAX_CUSTOM_PROVIDERS) {
    return undefined;
  }

  if (!value.every(isProviderSourceId)) {
    return undefined;
  }

  const unique = new Set(value);
  if (unique.size !== value.length) {
    return undefined;
  }

  return PROVIDER_SOURCE_IDS.every((sourceId) => unique.has(sourceId)) ? [...value] : undefined;
}

function getCodexTokenRow(): CodexTokenRow | undefined {
  return db.select().from(codexOAuthTokens).where(eq(codexOAuthTokens.id, CODEX_TOKEN_ROW_ID)).get();
}

function codexSessionView(row: CodexTokenRow | undefined): CodexAuthSessionView {
  const available = hasUsableTokenMaterial(row);

  return {
    available,
    email: row?.email ?? undefined,
    accountId: row?.accountId ?? undefined,
    expiresAt: row?.expiresAt ?? undefined,
    refreshedAt: row?.refreshedAt ?? undefined,
    unavailableReason: !available ? (row?.unavailableReason ?? undefined) : undefined
  };
}

function hasUsableTokenMaterial(row: CodexTokenRow | undefined): row is CodexTokenRow & {
  accessToken: string;
  refreshToken: string;
} {
  return Boolean(row?.accessToken?.trim() && row.refreshToken?.trim() && !row.unavailableAt);
}

function maskedSecret(value: string | null | undefined): MaskedSecret {
  const trimmed = trimToUndefined(value);
  return {
    hasSecret: Boolean(trimmed),
    value: trimmed ? maskSecret(trimmed) : undefined
  };
}

function maskSecret(value: string): string {
  if (value.length <= 8) {
    return "*".repeat(value.length);
  }

  return `${value.slice(0, 4)}${"*".repeat(Math.min(8, Math.max(4, value.length - 8)))}${value.slice(-4)}`;
}

function trimToUndefined(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function trimToNull(value: string | undefined): string | null {
  return value?.trim() || null;
}

function validTimeoutMs(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

export function providerDisplayName(sourceId: string, baseURL?: string): string {
  if (sourceId === "codex") return "Codex";
  if (isCustomId(sourceId)) return getProviderConfigRow(sourceId)?.label ?? "OpenAI (custom)";
  if (baseURL) {
    try {
      const url = new URL(baseURL);
      if (url.hostname.endsWith(".services.ai.azure.com") || url.hostname.endsWith(".openai.azure.com")) return "Azure";
      if (url.port === "8317") return "CPA";
      return url.hostname;
    } catch { /* Use the source name when the URL is invalid. */ }
  }
  return sourceId === "env-openai" ? "OpenAI (environment)" : "OpenAI (custom)";
}
