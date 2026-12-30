import { Check, ChevronDown, Columns2, Plus, Server, Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isImageModel, type ProviderConfigResponse, type ProviderSourceView } from "@gpt-image-canvas/shared";
import { useI18n } from "../../shared/i18n";
import { maxTargets, resolveTargets, type ImageTarget } from "./generationFlow";
import "./imageTargets.css";

interface ImageTargetsProps {
  config: ProviderConfigResponse | null;
  primary: ImageTarget;
  extra?: ImageTarget[];
  disabled: boolean;
  onPrimary: (target: ImageTarget) => void;
  onExtra: (targets: ImageTarget[]) => void;
  onManage: () => void;
}

export function providerHost(baseUrl?: string) {
  try {
    return new URL(baseUrl || "https://api.openai.com").host;
  } catch {
    return "";
  }
}

export function ImageTargets({ config, primary, extra, disabled, onPrimary, onExtra, onManage }: ImageTargetsProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<number>();
  const targets = [primary, ...(extra ?? [])];
  const sources = config?.sources ?? [];
  const title = t(extra ? "imageChannel" : "agentImageChannel");

  function apply(next: ImageTarget) {
    if (!editing) onPrimary(next);
    else {
      const rows = [...(extra ?? [])];
      rows[editing - 1] = next;
      onExtra(rows);
    }
    setEditing(undefined);
  }

  return (
    <section className="image-targets" data-testid="image-targets" aria-label={title}>
      <div className="image-targets__head">
        <strong>{title}</strong>
        {extra && targets.length < maxTargets && (
          <button type="button" data-testid="compare-add" disabled={disabled || !primary.providerSourceId}
            onClick={() => setEditing(targets.length)}>
            {extra.length ? <Plus size={15} /> : <Columns2 size={15} />}
            {t(extra.length ? "compareMore" : "compareAdd")}
          </button>
        )}
      </div>
      <div className="image-targets__list">
        {targets.map(({ providerSourceId, model }, index) => {
          const source = sources.find((s) => s.id === providerSourceId);
          return (
            <div key={index} className="image-target">
              <button className="image-target__choice" data-testid={index ? "compare-provider" : "canvas-image-provider"}
                disabled={disabled || !config} type="button" aria-haspopup="dialog"
                onClick={() => setEditing(index)}>
                {extra?.length ? <b>{String.fromCharCode(65 + index)}</b> : <Server size={17} />}
                <span>
                  <strong>{source?.label || t("taskUnknownProvider")}</strong>
                  <span data-testid={index ? "compare-model" : "canvas-image-model"}>
                    {source?.available ? model || source.details.model || t("compareDefault") :
                      t(config ? "providerUnavailable" : "providerConfigLoading")}
                  </span>
                </span>
                <ChevronDown size={16} />
              </button>
              {index > 0 && (
                <button className="history-icon-action" type="button" title={t("compareRemove")} aria-label={t("compareRemove")}
                  onClick={() => onExtra(targets.slice(1).filter((_, i) => i + 1 !== index))}>
                  <X size={15} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {editing !== undefined && (
        <ImagePicker title={title} sources={sources} initial={targets[editing]}
          others={targets.filter((_, i) => i !== editing)} onApply={apply}
          onClose={() => setEditing(undefined)}
          onManage={() => { setEditing(undefined); onManage(); }} />
      )}
    </section>
  );
}

interface ImagePickerProps {
  title: string;
  sources: ProviderSourceView[];
  initial?: ImageTarget;
  others: ImageTarget[];
  onApply: (target: ImageTarget) => void;
  onClose: () => void;
  onManage: () => void;
}

function ImagePicker({ title, sources, initial, others, onApply, onClose, onManage }: ImagePickerProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<ImageTarget>(initial ?? {});
  const [models, setModels] = useState<string[] | null>();
  const source = sources.find((s) => s.id === draft.providerSourceId);
  const selected = draft.model || source?.details.model;
  const choices = [...new Set([source?.details.model, ...(models ?? []), selected].filter(isImageModel))];
  const error = resolveTargets([...others, draft], sources, 1).error;

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!source?.available) return;
    const controller = new AbortController();
    setModels(undefined);
    void fetch(`/api/provider-config/${source.id}/models`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json() as { models: string[] };
        if (!controller.signal.aborted) setModels(data.models);
      })
      .catch(() => { if (!controller.signal.aborted) setModels(null); });
    return () => controller.abort();
  }, [source]);

  return (
    <dialog className="image-picker" ref={dialog} aria-label={title} data-testid="image-picker" onClose={onClose}
      onClick={(event) => { if (event.target === dialog.current) onClose(); }}>
      <div className="image-picker__inner">
        <header>
          <h2>{title}</h2>
          <button type="button" onClick={onClose} title={t("commonClose")} aria-label={t("commonClose")}><X size={18} /></button>
        </header>
        <div className="image-picker__columns">
          <section>
            <h3>{t("compareProvider")}</h3>
            <div>
              {sources.map((item) => (
                <button key={item.id} type="button" data-testid="source-option" disabled={!item.available}
                  aria-pressed={item.id === source?.id} onClick={() => {
                    if (source?.id !== item.id) {
                      setModels(undefined);
                      setDraft({ providerSourceId: item.id });
                    }
                  }}>
                  <span><strong>{item.label}</strong>
                    {item.kind !== "codex" && <small>
                      {item.id.startsWith("custom-") ? "" : t("sourceLabel", { sourceId: item.id }) + " · "}
                      {providerHost(item.details.baseUrl)}
                    </small>}
                  </span>
                  <small>{t(item.available ? "providerAvailable" : "providerUnavailable")}</small>
                </button>
              ))}
            </div>
          </section>
          <section>
            <h3>{t("providerImageModelTab")}</h3>
            <div>
              {!source && <p>{t(draft.providerSourceId ? "compareUnavailable" : "chooseSource")}</p>}
              {source?.available && choices.map((model) => (
                <button key={model} type="button" data-testid="model-option" aria-pressed={selected === model}
                  onClick={() => setDraft({ ...draft, model })}>
                  <span><strong>{model}</strong>{model === source.details.model && <small>{t("providerModelDefault")}</small>}</span>
                  {selected === model && <Check size={17} />}
                </button>
              ))}
              {source?.available && !choices.length && <p>{t("compareDefault")}</p>}
              {source?.available && !models && <p role="status">{t(models === null ? "compareModelsError" : "providerConfigLoading")}</p>}
            </div>
          </section>
        </div>
        <footer>
          <button type="button" data-testid="manage-providers" onClick={onManage}><Settings size={15} />{t("manageSources")}</button>
          {draft.providerSourceId && error && <p role="alert">{t(error)}</p>}
          <button className="primary-action" type="button" data-testid="apply-image-target" disabled={!!error}
            onClick={() => onApply({ ...draft, model: selected })}>{t("useImageTarget")}</button>
        </footer>
      </div>
    </dialog>
  );
}
