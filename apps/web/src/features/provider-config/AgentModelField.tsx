import { List, Loader2, PencilLine, RefreshCcw } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentLlmConfigView } from "@gpt-image-canvas/shared";
import { useI18n } from "../../shared/i18n";

interface AgentModelFieldProps {
  saved?: AgentLlmConfigView;
  value: string;
  onChange: (value: string) => void;
  onKeyRejected: (rejected: boolean) => void;
}

export function AgentModelField({ saved, value, onChange, onKeyRejected }: AgentModelFieldProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[] | null>();
  const [manual, setManual] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setModels(undefined);
    if (!saved) return;
    const controller = new AbortController();
    void fetch("/api/agent-config/models", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const result = response.ok ? await response.json() : null;
        if (controller.signal.aborted) return;
        onKeyRejected(result?.unauthorized === true);
        setModels(result?.unauthorized ? [] : result?.discovered && Array.isArray(result.models) ? result.models : null);
      })
      .catch(() => { if (!controller.signal.aborted) setModels(null); });
    return () => controller.abort();
  }, [saved, refresh, onKeyRejected]);

  const loading = Boolean(saved && models === undefined);
  const useList = saved && !manual;
  const toggleLabel = t(useList ? "agentModelManual" : "agentModelList");
  const field = {
    id: "agent-llm-model",
    name: "agentLlmModel",
    "data-testid": "provider-agent-model",
    "aria-label": t("providerFieldModel"),
    title: value,
    value
  };

  return (
    <div className="provider-field provider-field--span">
      <label className="flex" htmlFor={field.id}><span>{t("providerFieldModel")}</span></label>
      <div className="flex min-w-0 items-stretch gap-2">
        {useList ? (
          <select {...field} className="provider-field__control truncate" aria-busy={loading} onChange={(event) => onChange(event.target.value)}>
            {Array.from(new Set([saved.model, ...(models ?? []), value])).map((id) => (
              <option key={id} value={id}>{id || t("agentModelList")}</option>
            ))}
          </select>
        ) : (
          <input {...field} className="provider-field__control" placeholder={t("agentConfigModelPlaceholder")} onChange={(event) => onChange(event.target.value)} />
        )}
        {saved && (
          <button className="secondary-action w-11 shrink-0 px-0" type="button"
            title={toggleLabel} aria-label={toggleLabel} onClick={() => setManual(!manual)}>
            {useList ? <PencilLine size={17} /> : <List size={17} />}
          </button>
        )}
        {saved && (
          <button className="secondary-action w-11 shrink-0 px-0" type="button"
            title={t("agentModelsRefresh")} aria-label={t("agentModelsRefresh")} disabled={loading}
            onClick={() => setRefresh((current) => current + 1)}>
            {loading ? <Loader2 className="motion-safe:animate-spin" size={17} /> : <RefreshCcw size={17} />}
          </button>
        )}
      </div>
      {saved && models === null && <small role="status" className="text-xs text-[var(--muted-ink)]">{t("agentModelsUnavailable")}</small>}
    </div>
  );
}
