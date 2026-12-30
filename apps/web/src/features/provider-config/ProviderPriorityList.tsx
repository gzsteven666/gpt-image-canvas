import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { ProviderSourceId } from "@gpt-image-canvas/shared";
import { useI18n } from "../../shared/i18n";
import { isCustom } from "./providerDrafts";

interface PriorityProps {
  rows: Array<{
    id: ProviderSourceId;
    name: string;
    baseUrl?: string;
    model?: string;
    available: boolean;
  }>;
  current?: ProviderSourceId;
  selected: ProviderSourceId;
  disabled: boolean;
  onSelect: (id: ProviderSourceId) => void;
  onOrder: (ids: ProviderSourceId[]) => void;
}

function host(id: ProviderSourceId, baseUrl?: string) {
  if (!baseUrl?.trim()) return isCustom(id) ? "" : "api.openai.com";
  try {
    return new URL(baseUrl).host;
  } catch {
    return "";
  }
}

export function ProviderPriorityList({ rows, current, selected, disabled, onSelect, onOrder }: PriorityProps) {
  const { t } = useI18n();
  const [dragging, setDragging] = useState<ProviderSourceId>();
  const [grabbed, setGrabbed] = useState<{ id: ProviderSourceId; order: ProviderSourceId[] }>();
  const selectedRow = useRef<HTMLLIElement>(null);
  const ids = rows.map((row) => row.id);

  useEffect(() => {
    selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function move(from: number, to: number) {
    if (to === from || to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [id] = next.splice(from, 1);
    next.splice(to, 0, id);
    onOrder(next);
  }

  function drag(event: PointerEvent<HTMLButtonElement>, from: number) {
    if (dragging !== ids[from]) return;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-provider-source-id]");
    if (!target) return;
    const to = ids.findIndex((id) => id === target.dataset.providerSourceId);
    if (to < 0 || to === from) return;
    const rect = target.getBoundingClientRect();
    const below = event.clientY >= rect.top + rect.height / 2;
    move(from, to + Number(below) - Number(from < to));
  }

  return (
    <ol className="provider-directory-list" data-testid="provider-priority-list">
      {rows.map(({ id, name, baseUrl, model, available }, index) => {
        const position = t("providerPosition", { name, rank: index + 1 });
        const domain = host(id, baseUrl);
        return (
          <li key={id} data-provider-source-id={id} data-testid={`provider-priority-${id}`} data-active={current === id}
            data-selected={selected === id} data-dragging={dragging === id || grabbed?.id === id} ref={selected === id ? selectedRow : null}>
            <button type="button" className="provider-grip" disabled={disabled} aria-label={t("providerDragSource", { source: name })}
              title={position} aria-pressed={grabbed?.id === id} aria-keyshortcuts="ArrowUp ArrowDown"
              onKeyDown={(event) => {
                if (event.key === "Escape" && grabbed?.id === id) {
                  event.stopPropagation();
                  onOrder(grabbed.order);
                  setGrabbed(undefined);
                } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                  event.preventDefault();
                  move(index, index + (event.key === "ArrowUp" ? -1 : 1));
                  event.currentTarget.scrollIntoView({ block: "nearest" });
                }
              }}
              onClick={(event) => {
                if (!event.detail) setGrabbed(grabbed ? undefined : { id, order: ids });
              }}
              onBlur={() => setGrabbed(undefined)}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                setDragging(id);
              }}
              onPointerMove={(event) => drag(event, index)}
              onLostPointerCapture={() => setDragging(undefined)}>
              <GripVertical size={15} aria-hidden="true" />{index + 1}
            </button>
            <button type="button" className="provider-choice" aria-pressed={selected === id} data-testid={`provider-select-${id}`}
              title={position} onClick={() => onSelect(id)}>
              <span className="provider-choice-title">
                <strong>{name}</strong>
                {current === id && <span>{t("providerInUse")}</span>}
              </span>
              {id !== "codex" && <span>{domain || t("commonNotSet")}</span>}
              {id !== "codex" && <span>{t("providerModelDefault")} · {model || t("commonNotSet")}</span>}
              <span className="provider-choice-status" data-ready={available}>{t(available ? "providerAvailable" : "providerUnavailable")}</span>
            </button>
            <div className="provider-move">
              <button type="button" aria-label={t("providerMoveUp", { source: name })} title={t("providerMoveUp", { source: name })}
                disabled={disabled || index === 0} onClick={() => move(index, index - 1)}>
                <ArrowUp size={16} aria-hidden="true" />
              </button>
              <button type="button" aria-label={t("providerMoveDown", { source: name })} title={t("providerMoveDown", { source: name })}
                disabled={disabled || index === rows.length - 1} onClick={() => move(index, index + 1)}>
                <ArrowDown size={16} aria-hidden="true" />
              </button>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
