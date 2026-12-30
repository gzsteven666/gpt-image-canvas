import { isImageModel, PROVIDER_SOURCE_IDS } from "@gpt-image-canvas/shared";
import type {
  AgentLlmConfigView,
  CustomProviderId,
  LocalOpenAIProviderConfigView,
  ProviderConfigResponse,
  ProviderSourceId,
  SaveAgentLlmConfigRequest,
  SaveProviderConfigRequest
} from "@gpt-image-canvas/shared";

interface EndpointDraft {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: string;
}

export interface ProviderDraft extends EndpointDraft {
  id: "local-openai" | CustomProviderId;
  label: string;
  saved?: LocalOpenAIProviderConfigView & { label: string };
  clearApiKey?: boolean;
}

export interface AgentDraft extends EndpointDraft {
  supportsVision: boolean;
  saved?: AgentLlmConfigView;
  clearApiKey?: never;
}

export function isEndpointConfig(value: LocalOpenAIProviderConfigView | null) {
  return typeof value?.apiKey?.hasSecret === "boolean" && typeof value.baseUrl === "string"
    && typeof value.model === "string" && typeof value.timeoutMs === "number";
}

export function isCustom(id: ProviderSourceId): id is CustomProviderId {
  return id.startsWith("custom-");
}

export function providerOrder(order: ProviderSourceId[], drafts: ProviderDraft[]) {
  const ids = new Set<ProviderSourceId>([...PROVIDER_SOURCE_IDS, ...drafts.map((draft) => draft.id)]);
  return [...new Set([...order.filter((id) => ids.has(id)), ...ids])];
}

export function newProvider(label: string, official: boolean): ProviderDraft {
  return {
    id: `custom-${crypto.randomUUID()}`,
    label,
    apiKey: "",
    baseUrl: official ? "https://api.openai.com/v1" : "",
    model: official ? "gpt-image-2" : "",
    timeoutMs: "1200000"
  };
}

export function providerDrafts(config: ProviderConfigResponse): ProviderDraft[] {
  const local = config.localOpenAI;
  const drafts: ProviderDraft[] = [{
    id: "local-openai",
    label: "",
    apiKey: "",
    baseUrl: local.baseUrl,
    model: local.model,
    timeoutMs: String(local.timeoutMs),
    saved: { ...local, label: "" }
  }];
  for (const { id, label, details, secret } of config.sources) {
    if (!isCustom(id)) continue;
    const { baseUrl = "", model = "", timeoutMs = 1200000 } = details;
    drafts.push({
      id, label, apiKey: "", baseUrl, model, timeoutMs: String(timeoutMs),
      saved: { baseUrl, model, timeoutMs, label, apiKey: secret }
    });
  }
  return drafts;
}

export function agentDraft(saved?: AgentLlmConfigView): AgentDraft {
  return {
    saved,
    apiKey: "",
    baseUrl: saved?.baseUrl ?? "",
    model: saved?.model ?? "",
    timeoutMs: String(saved?.timeoutMs ?? 60000),
    supportsVision: saved?.supportsVision ?? false
  };
}

export function needsNewKey(draft: ProviderDraft | AgentDraft) {
  return !draft.clearApiKey && draft.saved?.apiKey.hasSecret && draft.baseUrl.trim() !== draft.saved.baseUrl.trim();
}

export function savedKeyFor(draft: ProviderDraft | AgentDraft) {
  return draft.clearApiKey || needsNewKey(draft) ? undefined : draft.saved?.apiKey;
}

export function updateDraft<T extends ProviderDraft | AgentDraft>(draft: T, patch: Partial<Omit<T, "saved" | "id">>): T {
  const next = { ...draft, ...patch };
  if (next.baseUrl.trim() !== draft.baseUrl.trim() || next.clearApiKey) next.apiKey = "";
  return next;
}

function endpointFields(draft: ProviderDraft | AgentDraft) {
  const apiKey = draft.clearApiKey ? "" : draft.apiKey.trim();
  return {
    apiKey,
    preserveApiKey: !apiKey && !!savedKeyFor(draft)?.hasSecret,
    baseUrl: draft.baseUrl.trim(),
    model: draft.model.trim(),
    timeoutMs: Number(draft.timeoutMs)
  };
}

function unchanged(fields: ReturnType<typeof endpointFields>, saved: LocalOpenAIProviderConfigView) {
  return !fields.apiKey && fields.preserveApiKey === saved.apiKey.hasSecret
    && fields.baseUrl === saved.baseUrl.trim() && fields.model === saved.model.trim()
    && fields.timeoutMs === saved.timeoutMs;
}

export function agentPayload(draft: AgentDraft) {
  const { saved, supportsVision } = draft;
  const body = { ...endpointFields(draft), supportsVision } satisfies SaveAgentLlmConfigRequest;
  if (!saved || (unchanged(body, saved) && supportsVision === saved.supportsVision)) return { body: null };
  if (!body.apiKey && needsNewKey(draft)) return { error: "providerKeyRequiredAfterChange" } as const;
  if (!body.apiKey && !body.preserveApiKey) return { error: "agentConfigApiKeyRequired" } as const;
  if (!body.model) return { error: "agentConfigModelRequired" } as const;
  if (!Number.isSafeInteger(body.timeoutMs) || body.timeoutMs <= 0) return { error: "agentConfigTimeoutInvalid" } as const;
  return { body };
}

export function providerPayload(
  drafts: ProviderDraft[], sourceOrder: ProviderSourceId[], removedProviderIds: CustomProviderId[], savedOrder: ProviderSourceId[] = []
) {
  const customProviders: NonNullable<SaveProviderConfigRequest["customProviders"]> = [];
  const body: SaveProviderConfigRequest = { sourceOrder, customProviders, removedProviderIds };
  for (const draft of drafts) {
    const { id, saved } = draft;
    const label = draft.label.trim();
    const fields = endpointFields(draft);
    if (saved && unchanged(fields, saved) && (!isCustom(id) || label === saved.label.trim())) continue;
    const { apiKey, baseUrl, model, timeoutMs } = fields;
    if (isCustom(id) && !label) return { id, error: "providerNameRequired" } as const;
    if (isCustom(id) && !baseUrl) return { id, error: "providerUrlRequired" } as const;
    if (isCustom(id) && !isImageModel(model)) return { id, error: "providerModelInvalid" } as const;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return { id, error: "providerLocalTimeoutInvalid" } as const;
    if (!apiKey && needsNewKey(draft)) return { id, error: "providerKeyRequiredAfterChange" } as const;

    if (isCustom(id)) customProviders.push({ ...fields, id, label });
    else body.localOpenAI = fields;
  }
  const reordered = sourceOrder.length !== savedOrder.length || sourceOrder.some((id, i) => id !== savedOrder[i]);
  return { body: reordered || removedProviderIds.length || customProviders.length || body.localOpenAI ? body : null };
}
