import { ChartColumn, ChevronDown, ClipboardPaste, Cloud, Copy, Download, MapPin, RotateCcw, XCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useReducer, useState } from "react";
import type { GenerationRecord, GenerationStatus, ProviderConfigResponse, ProviderSourceId } from "@gpt-image-canvas/shared";
import { useI18n } from "../../shared/i18n";
import { retryProvider } from "./generationFlow";
import { concurrencyLevels, isTaskActive, queueConcurrency, taskSummary, taskTiming } from "./taskModel";
import "./taskCenter.css";

interface TaskCenterProps {
  records: GenerationRecord[];
  sources: ProviderConfigResponse["sources"];
  onReuse: (record: GenerationRecord) => void;
  onRetry: (record: GenerationRecord, sourceId?: ProviderSourceId, failedOnly?: boolean) => Promise<void>;
  onLocate: (record: GenerationRecord) => void;
  onCancel: (id: string) => Promise<void>;
  onCopy: (record: GenerationRecord) => void;
  onDownload: (record: GenerationRecord) => void;
  compact?: boolean;
}

const statuses: GenerationStatus[] = ["pending", "running", "succeeded", "partial", "failed", "cancelled"];
const collapsedLimit = 3;
const GenerationStatsDialog = lazy(() => import("./GenerationStatsDialog"));

export function TaskCenter({ records, sources, compact = false, ...actions }: TaskCenterProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const visible = compact
    ? expanded ? records : records.slice(0, collapsedLimit)
    : filter ? records.filter((record) => record.status === filter) : records;
  const available = sources.filter((source) => source.available);

  return (
    <section className="task-center" aria-label={t(compact ? "generationHistoryTitle" : "taskCenterTitle")}
      data-testid={compact ? "generation-history" : "task-center"} data-history-expanded={!compact || expanded}>
      <div className="task-toolbar">
        {compact ? (
          <>
            <h2 className="text-sm font-semibold">{t("generationHistoryTitle")}</h2>
            <span>{t("generationHistoryCount", { count: records.length })}</span>
            {records.length > collapsedLimit && (
              <button type="button" className="history-toggle" data-testid="history-toggle" aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}>
                {expanded ? t("galleryToggleCollapse") : t("generationHistoryExpand", { count: records.length - collapsedLimit })}
                <ChevronDown size={14} className={expanded ? "rotate-180" : ""} aria-hidden="true" />
              </button>
            )}
          </>
        ) : (
          <>
            <select aria-label={t("taskFilter")} data-testid="task-filter" value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="">{t("taskAll")}</option>
              {statuses.map((status) => <option key={status} value={status}>{t("statusLabel", { status })}</option>)}
            </select>
            <Concurrency />
            <button type="button" className="history-icon-action" data-testid="generation-stats-open"
              aria-haspopup="dialog" aria-label={t("statsTitle")} title={t("statsTitle")} onClick={() => setShowStats(true)}>
              <ChartColumn size={17} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
      {!compact && showStats && (
        <Suspense fallback={<p role="status">{t("statsLoading")}</p>}>
          <GenerationStatsDialog sources={sources} onClose={() => setShowStats(false)} />
        </Suspense>
      )}
      {!visible.length && <p role="status" className="py-4">{t(records.length ? "taskNoMatch" : "generationEmptyHistory")}</p>}
      {visible.map((record) => (
        <TaskRow key={record.id} record={record} compact={compact} sources={available} {...actions} />
      ))}
    </section>
  );
}

function Concurrency() {
  const { t } = useI18n();
  const [limit, setLimit] = useState<number | "loading" | "error">("loading");

  async function update(value?: number, signal?: AbortSignal) {
    setLimit("loading");
    try {
      const next = await queueConcurrency(value, signal);
      if (!signal?.aborted) setLimit(next);
    } catch {
      if (!signal?.aborted) setLimit("error");
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void update(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  if (limit === "error") {
    return (
      <div className="task-line task-error" role="alert">
        {t("taskQueueError")}
        <button type="button" className="history-toggle" onClick={() => void update()}>{t("taskReload")}</button>
      </div>
    );
  }
  return (
    <label className="task-line">
      {t("taskConcurrency")}
      <select data-testid="task-concurrency" disabled={limit === "loading"} value={limit}
        onChange={(event) => void update(Number(event.target.value))}>
        {limit === "loading" && <option value="loading">...</option>}
        {concurrencyLevels.map((value) => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>
  );
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function TaskTime({ record }: { record: GenerationRecord }) {
  const { t } = useI18n();
  const [, tick] = useReducer((value) => value + 1, 0);
  const { elapsed, remaining } = taskTiming(record, Date.now());
  const ticking = record.status === "running" || remaining > 0;
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  return (
    <>
      {elapsed !== undefined && <span>{t("taskElapsed")} {clock(elapsed)}</span>}
      {remaining > 0 && <span className="task-warning">{t("taskRetryIn", { time: clock(remaining) })}</span>}
    </>
  );
}

type TaskRowProps = Omit<TaskCenterProps, "records"> & { record: GenerationRecord };

function TaskRow({ record, compact, sources, onReuse, onRetry, onCancel, onCopy, onLocate, onDownload }: TaskRowProps) {
  const { t, formatDateTime } = useI18n();
  const [sourceId, setSourceId] = useState("");
  const [action, setAction] = useState<"idle" | "busy" | "error">("idle");
  const summary = useMemo(() => taskSummary(record), [record]);
  const created = useMemo(() => formatDateTime(record.createdAt), [formatDateTime, record.createdAt]);
  const active = isTaskActive(record);
  const partial = record.status === "partial";
  const model = record.model || t("imageModelUnknown");
  const excerpt = record.prompt.replace(/\s+/gu, " ").trim().slice(0, 72);
  const source = retryProvider(sources, record.providerSourceId, sourceId);
  const unavailable = !active && !source;
  const retryLabel = partial ? t("taskFailedOnly", { count: summary.failed }) : t("historyRerun");

  async function run(request: () => Promise<void>) {
    setAction("busy");
    try {
      await request();
      setAction("idle");
    } catch {
      setAction("error");
    }
  }

  return (
    <article className="task-row" data-testid="history-record" data-status={record.status}>
      <div className="task-line">
        <span className={`history-status-pill history-status--${record.status}`}>{t("statusLabel", { status: record.status })}</span>
        <span>{t("modeLabel", { mode: record.mode })}</span>
        <time dateTime={record.createdAt} title={t("generationHistoryCreatedAt")}>{created}</time>
      </div>
      <p className="task-prompt" title={record.prompt}>{record.prompt}</p>
      <p data-testid="history-image-model">
        {record.providerLabel || record.providerSourceId || t("taskUnknownProvider")} · <strong>{model}</strong>
      </p>
      <div className="task-line">
        <span title={t(summary.successful ? "taskActual" : "taskRequested")}>{summary.sizes.join(" · ")}</span>
        <span title={t("generationHistoryOutputCount")}>
          {t("generationImageOutputCount", { successful: summary.successful, total: record.count })}
        </span>
        <TaskTime record={record} />
        {summary.uploaded > 0 && <span className="task-line"><Cloud size={13} aria-hidden="true" />{t("taskUploaded", { count: summary.uploaded })}</span>}
        {summary.cloudFailed > 0 && (
          <span className="task-line task-warning" title={summary.cloudError}>
            <Cloud size={13} aria-hidden="true" />{t("generationCloudFailed", { count: summary.cloudFailed })}
          </span>
        )}
      </div>
      {(partial || record.status === "failed") && (
        <details className="task-error">
          <summary>{t(summary.category)}</summary>
          {summary.errors.length ? summary.errors.map((error) => <p key={error}>{error}</p>) : t("commonNotRecorded")}
        </details>
      )}
      <div className="task-actions">
        <button type="button" className="history-icon-action" data-testid="history-copy-prompt"
          aria-label={t("generationHistoryCopyPrompt", { excerpt })} title={t("commonCopy")} onClick={() => onCopy(record)}>
          <Copy size={16} aria-hidden="true" />
        </button>
        <button type="button" className="history-icon-action" data-testid="history-locate"
          aria-label={t("generationHistoryLocate", { excerpt })} title={t("historyLocate")} onClick={() => onLocate(record)}>
          <MapPin size={16} aria-hidden="true" />
        </button>
        <button type="button" className="history-icon-action" data-testid="history-reuse"
          aria-label={`${t("taskReuse")} · ${excerpt}`} title={t("taskReuse")} onClick={() => onReuse(record)}>
          <ClipboardPaste size={16} aria-hidden="true" />
        </button>
        {active ? (
          <button type="button" className="history-icon-action" data-testid="history-cancel" disabled={action === "busy"}
            aria-label={t("historyCancelTask", { excerpt })} title={t("commonCancel")} onClick={() => void run(() => onCancel(record.id))}>
            <XCircle size={16} aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className="history-icon-action" data-testid="history-download" disabled={!summary.successful}
            aria-label={t("generationHistoryDownload", { excerpt })} title={t(summary.successful ? "commonDownload" : "generationHistoryNoDownload")}
            onClick={() => onDownload(record)}>
            <Download size={16} aria-hidden="true" />
          </button>
        )}
        <div className="task-retry">
          {!compact && !active && (sources.length > 0 || unavailable) && (
            <select value={sourceId} data-testid="task-retry-source" disabled={action === "busy"}
              aria-label={`${t("taskSource")} · ${model}`} title={`${source?.label || t("taskSource")} · ${model}`}
              onChange={(event) => setSourceId(event.target.value)}>
              <option value="">{t(!sourceId && unavailable ? "taskSourceUnavailable" : "taskDefaultSource")}</option>
              {unavailable && sourceId && <option disabled value={sourceId}>{t("taskSourceUnavailable")}</option>}
              {sources.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          )}
          <button type="button" className="history-icon-action" data-testid="history-rerun"
            aria-label={partial ? retryLabel : t("generationHistoryRerun", { excerpt })}
            disabled={active || unavailable || action === "busy" || (partial && !summary.failed)}
            title={active ? t("generationRerunRunning") : unavailable ? t("taskSourceUnavailable") : `${retryLabel} · ${model}`}
            onClick={() => void run(() => onRetry(record, source?.id, partial))}>
            <RotateCcw size={16} aria-hidden="true" />
            {partial && <span>{retryLabel}</span>}
          </button>
        </div>
      </div>
      {unavailable && !compact && <p role="alert" className="task-error">{t("taskSourceUnavailable")}</p>}
      {action === "error" && <p role="alert" className="task-error">{t("taskActionFailed")}</p>}
    </article>
  );
}
