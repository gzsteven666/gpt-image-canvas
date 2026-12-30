import { RefreshCw, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { GenerationFailureCategory, GenerationStats, GenerationStatus, ProviderConfigResponse } from "@gpt-image-canvas/shared";
import { useI18n } from "../../shared/i18n";
import "./generationStats.css";

const failureLabels = {
  quota: "taskQuota", safety: "taskSafety", rateLimit: "taskRateLimit", auth: "taskAuth",
  timeout: "taskTimeout", network: "taskNetwork", invalid: "taskInvalid", service: "taskService", unknown: "taskUnknown"
} as const satisfies Record<GenerationFailureCategory, string>;

const all = { model: "*", provider: "*", from: "", to: "" };

function statsQuery({ model, provider, from, to }: typeof all) {
  const params = new URLSearchParams();
  if (model !== "*") params.set("model", model);
  if (provider !== "*") params.set("provider", provider);
  if (from) params.set("from", new Date(from + "T00:00:00").toISOString());
  if (to) {
    const next = new Date(to + "T00:00:00");
    next.setDate(next.getDate() + 1);
    params.set("to", next.toISOString());
  }
  return params.toString();
}

interface StatsDialogProps {
  sources: ProviderConfigResponse["sources"];
  onClose: () => void;
}

export default function GenerationStatsDialog({ sources, onClose }: StatsDialogProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [filters, setFilters] = useState(all);
  const [data, setData] = useState<GenerationStats>();
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const invalid = Boolean(filters.from && filters.to && filters.from > filters.to);

  useEffect(() => { dialog.current?.showModal(); }, []);

  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setState("loading");
      try {
        const response = await fetch("/api/generation-stats?" + statsQuery(filters), { signal });
        if (!response.ok) throw new Error();
        const result: GenerationStats = await response.json();
        if (signal.aborted) return;
        setData(result);
        setState("ready");
      } catch {
        if (!signal.aborted) setState("error");
      }
    }
    void load();
    return () => controller.abort();
  }, [filters, invalid]);

  const models = new Set(data?.models);
  const providers = new Set<string | null>(data?.providers);
  if (filters.model !== "*") models.add(filters.model || null);
  if (filters.provider !== "*") providers.add(filters.provider || null);

  return (
    <dialog className="generation-stats" data-testid="generation-stats" ref={dialog} aria-label={t("statsTitle")}
      onClose={onClose} onKeyDown={(event) => event.stopPropagation()}>
      <header>
        <h2>{t("statsTitle")}</h2>
        <button type="button" className="history-icon-action" title={t("statsReset")} aria-label={t("statsReset")}
          disabled={filters.model === "*" && filters.provider === "*" && !filters.from && !filters.to}
          onClick={() => setFilters(all)}>
          <RotateCcw size={16} aria-hidden="true" />
        </button>
        <button type="button" className="history-icon-action" title={t("statsRefresh")} aria-label={t("statsRefresh")}
          disabled={invalid || state === "loading"} onClick={() => setFilters({ ...filters })}>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        <button type="button" className="history-icon-action" title={t("commonClose")} aria-label={t("commonClose")}
          onClick={() => dialog.current?.close()}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <div className="generation-stats__filters">
        <label>{t("statsModel")}
          <select value={filters.model} onChange={(event) => setFilters({ ...filters, model: event.target.value })}>
            <option value="*">{t("statsAllModels")}</option>
            {[...models].map((model) => <option key={model ?? ""} value={model ?? ""}>{model ?? t("imageModelUnknown")}</option>)}
          </select>
        </label>
        <label>{t("statsProvider")}
          <select value={filters.provider} onChange={(event) => setFilters({ ...filters, provider: event.target.value })}>
            <option value="*">{t("statsAllProviders")}</option>
            {[...providers].map((id) => (
              <option key={id ?? ""} value={id ?? ""}>
                {sources.find((source) => source.id === id)?.label ?? id ?? t("taskUnknownProvider")}
              </option>
            ))}
          </select>
        </label>
        <label>{t("statsFrom")}
          <input type="date" value={filters.from} max={filters.to || "9999-12-31"}
            onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
        </label>
        <label>{t("statsTo")}
          <input type="date" value={filters.to} min={filters.from} max="9999-12-31" aria-invalid={invalid}
            onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
        </label>
      </div>
      <div className="generation-stats__result" aria-live="polite">
        {invalid ? <p role="alert">{t("statsInvalidRange")}</p>
          : state === "error" ? <p role="alert">{t("statsLoadError")}</p>
          : state === "loading" ? <p role="status">{t("statsLoading")}</p>
          : data?.total ? <StatsSummary data={data} /> : <p>{t("statsEmpty")}</p>}
      </div>
      <p className="generation-stats__basis">{t("statsBasis")}</p>
    </dialog>
  );
}

function StatsSummary({ data }: { data: GenerationStats }) {
  const { t, locale } = useI18n();
  const rate = data.successRate?.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  const duration = data.averageDurationMs === null ? null :
    (data.averageDurationMs / 1000).toLocaleString(locale, { style: "unit", unit: "second", maximumFractionDigits: 3 });
  const failures = Object.entries(data.failures).sort((a, b) => b[1] - a[1]);

  return (
    <>
      <dl className="generation-stats__metrics">
        <div><dt>{t("statsTotal")}</dt><dd>{data.total.toLocaleString(locale)}</dd></div>
        <div><dt>{t("statsSuccessRate")}</dt><dd>{rate ?? t("commonNotRecorded")}</dd></div>
        <div><dt>{t("statsImages")}</dt><dd>{data.images.toLocaleString(locale)}</dd></div>
        <div><dt>{t("statsDuration")}</dt><dd>{duration ?? t("commonNotRecorded")}</dd></div>
      </dl>
      <dl className="generation-stats__statuses">
        {Object.entries(data.statuses).map(([status, count]) => (
          <div key={status}><dt>{t("statusLabel", { status: status as GenerationStatus })}</dt><dd>{count.toLocaleString(locale)}</dd></div>
        ))}
      </dl>
      <h3>{t("statsFailures")}</h3>
      <p>{t(failures.length ? "statsFailureBasis" : "statsNoFailures")}</p>
      <dl className="generation-stats__failures">
        {failures.map(([category, count]) => (
          <div key={category}>
            <dt>{t(failureLabels[category as GenerationFailureCategory])}</dt>
            <dd>{count.toLocaleString(locale)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
