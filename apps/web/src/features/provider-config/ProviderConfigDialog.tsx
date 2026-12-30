import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCcw,
  Save,
  Server,
  ShieldCheck,
  Trash2,
  UserRound,
  X
} from "lucide-react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  MAX_CUSTOM_PROVIDERS,
  PROVIDER_SOURCE_IDS,
  type AgentLlmConfigView,
  type CustomProviderId,
  type ProviderConfigResponse,
  type ProviderSourceId,
  type ProviderSourceView
} from "@gpt-image-canvas/shared";
import { localizedApiErrorMessage, useI18n, type Locale, type Translate } from "../../shared/i18n";
import {
  agentDraft, agentPayload, isCustom, isEndpointConfig, needsNewKey, newProvider,
  providerDrafts, providerOrder, providerPayload, savedKeyFor, updateDraft, type AgentDraft, type ProviderDraft
} from "./providerDrafts";
import "./providerDirectory.css";
import { AgentModelField } from "./AgentModelField";
import { ProviderPriorityList } from "./ProviderPriorityList";

interface ProviderConfigDialogProps {
  initialTab?: ProviderConfigTab;
  isAuthLoading: boolean;
  isCodexStarting: boolean;
  onClose: () => void;
  onLogoutCodex: () => Promise<void>;
  onRefreshAgentConfig: () => Promise<AgentLlmConfigView | null>;
  onProviderSaved: (saved: ProviderConfigResponse) => void;
  onStartCodexLogin: () => Promise<void>;
}

type DialogMessageTone = "success" | "error";
type ProviderConfigTab = "image" | "agent";

interface DialogMessage {
  tone: DialogMessageTone;
  text: string;
}

const configUrl = { image: "/api/provider-config", agent: "/api/agent-config" };

export function ProviderConfigDialog({
  initialTab = "image",
  isAuthLoading,
  isCodexStarting,
  onClose,
  onLogoutCodex,
  onRefreshAgentConfig,
  onProviderSaved,
  onStartCodexLogin
}: ProviderConfigDialogProps) {
  const { formatDateTime: formatLocaleDateTime, locale, t } = useI18n();
  const [config, setConfig] = useState<ProviderConfigResponse | null>(null);
  const [sourceOrder, setSourceOrder] = useState<ProviderSourceId[]>([...PROVIDER_SOURCE_IDS]);
  const [drafts, setDrafts] = useState<ProviderDraft[]>([]);
  const [selectedId, setSelectedId] = useState<ProviderSourceId>("local-openai");
  const [removedIds, setRemovedIds] = useState<CustomProviderId[]>([]);
  const [agentForm, setAgentForm] = useState(() => agentDraft());
  const [agentKeyRejected, setAgentKeyRejected] = useState(false);
  const [activeTab, setActiveTab] = useState<ProviderConfigTab>(initialTab);
  const [imageMessage, setImageMessage] = useState<DialogMessage | null>(null);
  const [agentMessage, setAgentMessage] = useState<DialogMessage | null>(null);
  const [loading, setLoading] = useState({ image: true, agent: true });
  const [saving, setSaving] = useState({ image: false, agent: false });
  const isImage = activeTab === "image";
  const isLoading = loading[activeTab];
  const isSaving = saving[activeTab];
  const message = isImage ? imageMessage : agentMessage;
  const setMessage = isImage ? setImageMessage : setAgentMessage;
  const agentConfig = agentForm.saved;
  const agentAvailable = Boolean(agentConfig?.configured && !agentKeyRejected);
  const payload = isImage
    ? config && providerPayload(drafts, sourceOrder, removedIds, config.sourceOrder)
    : agentPayload(agentForm);

  const sourcesById = useMemo(() => {
    return new Map((config?.sources ?? []).map((source) => [source.id, source]));
  }, [config]);

  const activeSourceId = config?.activeSource?.id;
  const draftsById = new Map<ProviderSourceId, ProviderDraft>(drafts.map((draft) => [draft.id, draft]));
  const localForm = draftsById.get(selectedId);
  const savedKey = localForm && savedKeyFor(localForm);
  const atLimit = drafts.length - 1 >= MAX_CUSTOM_PROVIDERS;
  const agentKey = savedKeyFor(agentForm);
  const codexSource = sourcesById.get("codex");
  const codex = codexSource?.details.codex;
  const envSource = sourcesById.get("env-openai");
  const availableSourceCount = sourceOrder.filter(isAvailable).length;

  function isAvailable(id: ProviderSourceId) {
    const draft = draftsById.get(id);
    if (!draft) return Boolean(sourcesById.get(id)?.available);
    return Boolean(draft.apiKey.trim() || savedKeyFor(draft)?.hasSecret);
  }

  function displayName(id: ProviderSourceId) {
    if (!isCustom(id)) return t("sourceLabel", { sourceId: id });
    return draftsById.get(id)?.label.trim() || sourcesById.get(id)?.label || t("providerName");
  }

  const loadConfig = useCallback(async (tab: ProviderConfigTab, signal?: AbortSignal) => {
    const report = tab === "image" ? setImageMessage : setAgentMessage;
    setLoading((current) => ({ ...current, [tab]: true }));
    report(null);
    try {
      const response = await fetch(configUrl[tab], { signal });
      if (!response.ok) throw new Error(await readProviderConfigError(response, locale, t));
      const body = await response.json();
      if (signal?.aborted) return;
      if (tab === "image") {
        applyProviderConfig(body);
        setSelectedId(body.activeSource?.id ?? "local-openai");
      } else applyAgentConfig(body);
    } catch (error) {
      if (!signal?.aborted) {
        report({
          tone: "error",
          text: error instanceof Error ? error.message : t(tab === "image" ? "providerConfigLoadFailed" : "agentConfigLoadFailed")
        });
      }
    } finally {
      if (!signal?.aborted) setLoading((current) => ({ ...current, [tab]: false }));
    }
  }, [locale, t]);

  useEffect(() => {
    const controller = new AbortController();
    void loadConfig("image", controller.signal);
    void loadConfig("agent", controller.signal);
    return () => controller.abort();
  }, [loadConfig]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") {
        return;
      }

      event.preventDefault();
      onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  function applyProviderConfig(nextConfig: ProviderConfigResponse): void {
    if (!isEndpointConfig(nextConfig?.localOpenAI) || !Array.isArray(nextConfig.sources) || !Array.isArray(nextConfig.sourceOrder)) {
      throw new Error(t("providerConfigLoadFailed"));
    }
    const nextDrafts = providerDrafts(nextConfig);
    const order = providerOrder(nextConfig.sourceOrder, nextDrafts);
    setConfig({ ...nextConfig, sourceOrder: order });
    setDrafts(nextDrafts);
    setSourceOrder(order);
    setRemovedIds([]);
    setSelectedId((current) => order.includes(current) ? current : "local-openai");
  }

  function applyAgentConfig(nextConfig: AgentLlmConfigView): void {
    if (!isEndpointConfig(nextConfig) || typeof nextConfig.supportsVision !== "boolean") {
      throw new Error(t("agentConfigLoadFailed"));
    }
    setAgentKeyRejected(false);
    setAgentForm(agentDraft(nextConfig));
  }

  function updateLocalForm(patch: Partial<Omit<ProviderDraft, "id" | "saved">>): void {
    setDrafts((current) => current.map((draft) => draft.id === selectedId ? updateDraft(draft, patch) : draft));
    setMessage(null);
  }

  function addProvider(official: boolean) {
    if (atLimit) return;
    const draft = newProvider(official ? t("providerAddOfficial") : t("providerDefaultName", { index: drafts.length }), official);
    setDrafts([...drafts, draft]);
    setSourceOrder([...sourceOrder, draft.id]);
    setSelectedId(draft.id);
    setMessage(null);
  }

  function removeProvider() {
    if (!localForm) return;
    const id = localForm.id;
    if (!isCustom(id) || !window.confirm(t("providerConfirmDelete", { name: displayName(id) }))) return;
    if (localForm.saved) setRemovedIds([...removedIds, id]);
    setDrafts(drafts.filter((item) => item.id !== id));
    setSourceOrder(sourceOrder.filter((item) => item !== id));
    setSelectedId("local-openai");
    setMessage(null);
  }

  function updateAgentForm(patch: Partial<Omit<AgentDraft, "saved">>): void {
    setAgentForm((current) => updateDraft(current, patch));
    setMessage(null);
  }

  async function saveProviderConfig(): Promise<void> {
    if (!payload || isSaving || isLoading) return;
    if (payload.error) {
      if ("id" in payload) setSelectedId(payload.id);
      setMessage({ tone: "error", text: t(payload.error) });
      return;
    }
    if (!payload.body) return;

    setSaving((current) => ({ ...current, [activeTab]: true }));
    setMessage(null);
    try {
      const response = await fetch(configUrl[activeTab], {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload.body)
      });
      if (!response.ok) throw new Error(await readProviderConfigError(response, locale, t));
      if (isImage) {
        const saved: ProviderConfigResponse = await response.json();
        applyProviderConfig(saved);
        const source = saved.activeSource;
        setMessage({
          tone: "success",
          text: source
            ? t("providerConfigSavedWithSource", { source: isCustom(source.id) ? source.label : displayName(source.id) })
            : t("providerConfigSavedNoSource")
        });
        onProviderSaved(saved);
      } else {
        applyAgentConfig(await response.json());
        setMessage({ tone: "success", text: t("commonSaved") });
        void onRefreshAgentConfig();
      }
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : t("providerConfigSaveFailed") });
    } finally {
      setSaving((current) => ({ ...current, [activeTab]: false }));
    }
  }

  async function handleLogoutCodex(): Promise<void> {
    await onLogoutCodex();
    await loadConfig("image");
  }

  function handleStartCodexLogin(): void {
    void onStartCodexLogin();
  }

  const dialog = (
    <div className="provider-config-backdrop app-modal-backdrop" data-testid="provider-config-dialog" role="presentation" onClick={onClose}>
      <div
        aria-labelledby="provider-config-title"
        aria-modal="true"
        className="provider-config-dialog app-modal-surface"
        role="dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="provider-config-dialog__header">
          <div className="provider-config-dialog__title-group">
            <p>{t("navSettings")}</p>
            <h2 id="provider-config-title">{t("providerConfigTitle")}</h2>
          </div>
          <button aria-label={t("providerCloseConfig")} className="provider-config-dialog__close" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="provider-config-dialog__body">
          {isLoading ? (
            <div className="provider-config-loading" data-testid="provider-config-loading" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t(isImage ? "providerConfigLoading" : "agentConfigLoading")}
            </div>
          ) : null}

          {message ? (
            <div className={`provider-config-message provider-config-message--${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>
              {message.tone === "success" ? <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" /> : <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />}
              <p>{message.text}</p>
            </div>
          ) : null}

          <nav
            className="provider-config-tabs"
            aria-label={t("providerConfigTabsLabel")}
            data-active-tab={activeTab}
            data-testid="provider-config-tabs"
            role="tablist"
          >
            <button
              aria-controls="provider-config-panel-image"
              aria-selected={activeTab === "image"}
              className="provider-config-tab"
              data-active={activeTab === "image"}
              data-testid="provider-config-tab-image"
              id="provider-config-tab-image"
              role="tab"
              tabIndex={activeTab === "image" ? 0 : -1}
              type="button"
              onClick={() => setActiveTab("image")}
            >
              <Server className="size-4" aria-hidden="true" />
              <span className="provider-config-tab__copy">
                <strong>{t("providerImageModelTab")}</strong>
                <span>{t("providerAvailable")} {availableSourceCount}/{sourceOrder.length}</span>
              </span>
            </button>
            <button
              aria-controls="provider-config-panel-agent"
              aria-selected={activeTab === "agent"}
              className="provider-config-tab"
              data-active={activeTab === "agent"}
              data-testid="provider-config-tab-agent"
              id="provider-config-tab-agent"
              role="tab"
              tabIndex={activeTab === "agent" ? 0 : -1}
              type="button"
              onClick={() => setActiveTab("agent")}
            >
              <Bot className="size-4" aria-hidden="true" />
              <span className="provider-config-tab__copy">
                <strong>{t("agentLlmTitle")}</strong>
                <span>{loading.agent ? t("agentConfigLoading") : agentAvailable ? t("providerAvailable") : t("providerUnavailable")}</span>
              </span>
            </button>
          </nav>

          {activeTab === "image" ? (
            <div
              aria-labelledby="provider-config-tab-image"
              className="provider-config-tab-panel"
              data-tab="image"
              data-testid="provider-image-panel"
              id="provider-config-panel-image"
              key="image"
              role="tabpanel"
            >
              <div className="provider-directory">
                <section className="provider-directory-main" aria-labelledby="provider-priority-title">
                  <h3 id="provider-priority-title">{t("providerDirectory")}</h3>
                  <p>{t("providerPriorityNote")}</p>
                  <ProviderPriorityList rows={sourceOrder.map((id) => {
                    const fields = draftsById.get(id) ?? sourcesById.get(id)?.details;
                    return { id, name: displayName(id), available: isAvailable(id), baseUrl: fields?.baseUrl, model: fields?.model };
                  })}
                    selected={selectedId}
                    current={activeSourceId}
                    disabled={isSaving || isLoading || !config}
                    onSelect={setSelectedId}
                    onOrder={(order) => {
                      setSourceOrder(order);
                      setMessage(null);
                    }}
                  />
                  <div className="provider-add-actions">
                    <button type="button" className="secondary-action" disabled={!config || isLoading || isSaving || atLimit}
                      data-testid="provider-custom-add" onClick={() => addProvider(false)}>
                      <Plus size={16} aria-hidden="true" />{t("providerAddSource")}
                    </button>
                    <button type="button" className="secondary-action" disabled={!config || isLoading || isSaving || atLimit}
                      data-testid="provider-openai-add" onClick={() => addProvider(true)}>
                      <Plus size={16} aria-hidden="true" />{t("providerAddOfficial")}
                    </button>
                    {atLimit && <span role="status">{t("providerLimit", { count: MAX_CUSTOM_PROVIDERS })}</span>}
                  </div>
                </section>

                {localForm && (
                  <fieldset className="provider-editor" disabled={isSaving || isLoading} data-testid="provider-local-section"
                    aria-labelledby="provider-local-title">
                    <header>
                      <h3 id="provider-local-title">{displayName(localForm.id)}</h3>
                      {isCustom(localForm.id) && (
                        <button type="button" data-testid="provider-custom-remove" title={t("providerDeleteSource")}
                          aria-label={t("providerDeleteSource")} onClick={removeProvider}>
                          <Trash2 size={16} aria-hidden="true" />
                        </button>
                      )}
                    </header>
                    <p>{t("providerCardLocalHint")}</p>
                    <div className="provider-form-grid" key={localForm.id}>
                      {isCustom(localForm.id) && (
                        <label className="provider-field provider-field--span">
                          <span>{t("providerName")}</span>
                          <input className="provider-field__control" data-testid="provider-custom-label" maxLength={64} value={localForm.label}
                            onChange={(event) => updateLocalForm({ label: event.target.value })} />
                        </label>
                      )}
                      <label className="provider-field provider-field--span">
                        <span>{t("providerFieldBaseUrl")}</span>
                        <input
                          className="provider-field__control"
                          data-testid="provider-local-base-url"
                          name="localOpenAIBaseUrl"
                          placeholder={isCustom(localForm.id) ? undefined : t("providerBaseUrlPlaceholder")}
                          value={localForm.baseUrl}
                          onChange={(event) => updateLocalForm({ baseUrl: event.target.value })}
                        />
                      </label>
                      <label className="provider-field provider-field--span">
                        <span>API Key</span>
                        <input
                          autoComplete="off"
                          className="provider-field__control"
                          data-testid="provider-local-api-key"
                          disabled={localForm.clearApiKey}
                          name="localOpenAIKey"
                          placeholder={savedKey?.value ? t("providerLocalApiKeySaved", { mask: savedKey.value }) : t("providerLocalApiKeyPlaceholder")}
                          type="password"
                          value={localForm.apiKey}
                          onChange={(event) => updateLocalForm({ apiKey: event.target.value })}
                        />
                      </label>
                      {localForm.saved?.apiKey.hasSecret && (
                        <label className="provider-toggle-field provider-field--span">
                          <input
                            checked={!!localForm.clearApiKey}
                            data-testid="provider-clear-api-key"
                            type="checkbox"
                            onChange={(event) => updateLocalForm({ clearApiKey: event.target.checked })}
                          />
                          <span>{t("commonRemove")} API Key</span>
                        </label>
                      )}
                      {needsNewKey(localForm) && !localForm.apiKey.trim() && (
                        <p role="alert" className="provider-field--span">{t("providerKeyRequiredAfterChange")}</p>
                      )}
                      <label className="provider-field">
                        <span>{t("providerModelDefault")}</span>
                        <input
                          className="provider-field__control"
                          data-testid="provider-local-model"
                          name="localOpenAIModel"
                          value={localForm.model}
                          onChange={(event) => updateLocalForm({ model: event.target.value })}
                        />
                      </label>
                      <label className="provider-field">
                        <span>{t("providerTimeoutMs")}</span>
                        <input
                          className="provider-field__control"
                          data-testid="provider-local-timeout"
                          min={1}
                          name="localOpenAITimeout"
                          type="number"
                          value={localForm.timeoutMs}
                          onChange={(event) => updateLocalForm({ timeoutMs: event.target.value })}
                        />
                      </label>
                    </div>
                  </fieldset>
                )}
                {selectedId === "env-openai" && (
                  <ProviderSourceMini description={t("providerCardEnvHint")} source={envSource} sourceId="env-openai">
                    <MiniRow label={t("providerFieldModel")} value={envSource?.details.model || "gpt-image-2"} />
                    <MiniRow label={t("providerFieldBaseUrl")} value={envSource?.details.baseUrl || t("providerApiOfficial")} />
                    <MiniRow label={t("providerFieldTimeout")} value={formatTimeout(envSource?.details.timeoutMs, t)} />
                    <MiniRow label="Key" masked value={envSource?.secret.value ?? (envSource?.secret.hasSecret ? t("commonSaved") : t("commonNotSet"))} />
                  </ProviderSourceMini>
                )}
                {selectedId === "codex" && (
                  <ProviderSourceMini
                    action={
                      codex?.available ? (
                        <button className="secondary-action h-10" disabled={isAuthLoading} data-testid="provider-codex-logout" type="button" onClick={() => void handleLogoutCodex()}>
                          {isAuthLoading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogOut className="size-4" aria-hidden="true" />}
                          {t("providerLogoutCodex")}
                        </button>
                      ) : (
                        <button
                          className="secondary-action h-10"
                          disabled={isAuthLoading || isCodexStarting}
                          data-testid="provider-codex-login"
                          type="button"
                          onClick={handleStartCodexLogin}
                        >
                          {isCodexStarting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <KeyRound className="size-4" aria-hidden="true" />}
                          {t("providerLoginCodex")}
                        </button>
                      )
                    }
                    description={codex?.available ? t("providerStatusCodexCopy") : codex?.unavailableReason || t(codexSource ? "providerSourceMissingCodex" : "providerSourcePending")}
                    source={codexSource}
                    sourceId="codex"
                  >
                    <MiniRow label={t("providerFieldAccount")} value={codex?.email ?? codex?.accountId ?? t("providerLoggedOut")} />
                    <MiniRow label={t("providerFieldExpiresAt")} value={formatOptionalDateTime(codex?.expiresAt, formatLocaleDateTime, t)} />
                    <MiniRow label={t("providerFieldRefreshedAt")} value={formatOptionalDateTime(codex?.refreshedAt, formatLocaleDateTime, t)} />
                  </ProviderSourceMini>
                )}
              </div>
            </div>
          ) : (
            <div
              aria-labelledby="provider-config-tab-agent"
              className="provider-config-tab-panel provider-config-tab-panel--agent"
              data-tab="agent"
              data-testid="provider-agent-panel"
              id="provider-config-panel-agent"
              key="agent"
              role="tabpanel"
            >
              <div className="provider-workspace provider-workspace--agent">
                <section className="provider-detail-card provider-detail-card--agent" data-testid="provider-agent-section" aria-labelledby="provider-agent-title">
                  <header className="provider-detail-card__header">
                    <span className="provider-detail-card__icon">
                      <Bot className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <h3 id="provider-agent-title">{t("agentLlmTitle")}</h3>
                      <p>{t("agentLlmDescription")}</p>
                    </div>
                    <ProviderAvailabilityBadge available={agentAvailable} />
                  </header>
                  <fieldset className="provider-form-grid" disabled={isLoading || isSaving || !agentConfig}>
                    <label className="provider-field provider-field--span">
                      <span>Base URL</span>
                      <input
                        className="provider-field__control"
                        data-testid="provider-agent-base-url"
                        name="agentLlmBaseUrl"
                        placeholder={t("agentConfigBaseUrlPlaceholder")}
                        value={agentForm.baseUrl}
                        onChange={(event) => updateAgentForm({ baseUrl: event.target.value })}
                      />
                    </label>
                    <label className="provider-field provider-field--span">
                      <span>API Key</span>
                      <input
                        autoComplete="off"
                        className="provider-field__control"
                        data-testid="provider-agent-api-key"
                        name="agentLlmKey"
                        placeholder={agentKey?.value ? t("agentConfigApiKeySaved", { mask: agentKey.value }) : t("agentConfigApiKeyPlaceholder")}
                        type="password"
                        value={agentForm.apiKey}
                        onChange={(event) => updateAgentForm({ apiKey: event.target.value })}
                      />
                    </label>
                    {agentKeyRejected && !needsNewKey(agentForm) && !agentForm.apiKey.trim() && (
                      <p role="alert" className="provider-field--span text-sm text-[var(--danger)]">{t("agentModelsUnauthorized")}</p>
                    )}
                    <AgentModelField
                      key={agentConfig?.updatedAt}
                      saved={agentKey?.hasSecret && !agentForm.apiKey.trim() ? agentConfig : undefined}
                      value={agentForm.model}
                      onKeyRejected={setAgentKeyRejected}
                      onChange={(model) => updateAgentForm({ model })}
                    />
                    <label className="provider-field">
                      <span>{t("providerTimeoutMs")}</span>
                      <input
                        className="provider-field__control"
                        data-testid="provider-agent-timeout"
                        min={1}
                        name="agentLlmTimeout"
                        type="number"
                        value={agentForm.timeoutMs}
                        onChange={(event) => updateAgentForm({ timeoutMs: event.target.value })}
                      />
                    </label>
                    <label className="provider-toggle-field">
                      <input
                        checked={agentForm.supportsVision}
                        data-testid="provider-agent-supports-vision"
                        type="checkbox"
                        onChange={(event) => updateAgentForm({ supportsVision: event.target.checked })}
                      />
                      <span>{t("agentConfigSupportsVision")}</span>
                    </label>
                  </fieldset>
                  {needsNewKey(agentForm) && !agentForm.apiKey.trim() && (
                    <p role="alert" className="mt-2 text-sm text-[var(--danger)]">{t("providerKeyRequiredAfterChange")}</p>
                  )}
                  {agentKey?.hasSecret && !agentForm.apiKey ? (
                    <div className="provider-secret-pill">
                      <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
                      {t("agentConfigApiKeySaved", { mask: agentKey.value ?? "" })}
                    </div>
                  ) : null}
                </section>

              </div>
            </div>
          )}
        </div>

        <footer className="provider-config-dialog__footer">
          <button
            className="secondary-action h-10"
            disabled={isLoading || isSaving}
            type="button"
            onClick={() => void loadConfig(activeTab)}
          >
            <RefreshCcw className="size-4" aria-hidden="true" />
            {t("providerRefresh")}
          </button>
          <button className="primary-action h-10" data-testid="provider-config-save" disabled={isLoading || isSaving || !payload || payload.body === null} type="button" onClick={() => void saveProviderConfig()}>
            {isSaving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Save className="size-4" aria-hidden="true" />}
            {t("providerSave")}
          </button>
        </footer>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
}

function ProviderSourceMini({
  action,
  children,
  description,
  source,
  sourceId
}: {
  action?: ReactNode;
  children: ReactNode;
  description?: string;
  source: ProviderSourceView | undefined;
  sourceId: "env-openai" | "codex";
}) {
  const { t } = useI18n();

  return (
    <section className="provider-source-mini" data-available={source?.available ?? false} data-testid={`provider-${sourceId}-mini`}>
      <header className="provider-source-mini__header">
        <span className="provider-source-mini__icon">
          {sourceId === "env-openai" ? <Server className="size-4" aria-hidden /> : <UserRound className="size-4" aria-hidden />}
        </span>
        <div className="provider-source-mini__copy">
          <h3>{t("sourceLabel", { sourceId })}</h3>
          {description ? <p>{description}</p> : null}
        </div>
        <ProviderAvailabilityBadge available={source?.available ?? false} />
      </header>
      <dl className="provider-mini-grid">{children}</dl>
      {action ? <div className="provider-source-mini__action">{action}</div> : null}
    </section>
  );
}

function ProviderAvailabilityBadge({ available }: { available: boolean }) {
  const { t } = useI18n();

  return (
    <span className="provider-source-status" data-available={available}>
      {available ? <ShieldCheck className="size-3.5" aria-hidden="true" /> : <AlertTriangle className="size-3.5" aria-hidden="true" />}
      {available ? t("providerAvailable") : t("providerUnavailable")}
    </span>
  );
}

function MiniRow({ label, masked = false, value }: { label: string; masked?: boolean; value: string }) {
  return (
    <div className="provider-mini-row">
      <dt>{label}</dt>
      <dd data-masked={masked}>{value}</dd>
    </div>
  );
}


function formatTimeout(value: number | undefined, t: Translate): string {
  if (!value) {
    return t("commonNotSet");
  }

  return `${value} ms`;
}

function formatOptionalDateTime(value: string | undefined, formatDateTime: (value: string) => string, t: Translate): string {
  if (!value) {
    return t("commonNotRecorded");
  }

  return formatDateTime(value);
}

async function readProviderConfigError(response: Response, locale: Locale, t: Translate): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    return localizedApiErrorMessage({
      code: body.error?.code,
      fallbackMessage: body.error?.message,
      fallbackText: t("providerConfigRequestFailed", { status: response.status }),
      locale,
      status: response.status
    });
  } catch {
    return t("providerConfigRequestFailed", { status: response.status });
  }
}
