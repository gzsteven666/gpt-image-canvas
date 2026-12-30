import { ArrowLeftRight, ChevronsLeftRight, Hand, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useId, useReducer, useRef, useState } from "react";
import { useI18n } from "../../shared/i18n";
import { changeView, initialView, maxZoom } from "./imageCompare";
import "./image-compare.css";

type Original = { src: string; label: string };
type Props = { before: Original; after: Original; onClose: () => void };

function useOriginal(image: Original) {
  const [result, setResult] = useState<{ src: string; aspect: number | "failed" }>();
  const aspect = result?.src === image.src ? result.aspect : undefined;
  return {
    ...image,
    aspect,
    finish: (value: number | "failed") => setResult({ src: image.src, aspect: value }),
    retry: () => setResult(undefined)
  };
}

export function ImageCompareDialog({ before, after, onClose }: Props) {
  const { t } = useI18n();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const panSurface = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number }>();
  const [view, dispatch] = useReducer(changeView, initialView);
  const original = useOriginal(before);
  const edited = useOriginal(after);
  const pair = view.swapped ? [edited, original] : [original, edited];
  const sides = [t("imageCompareLeft"), t("imageCompareRight")];
  const failed = pair.filter((image) => image.aspect === "failed");
  const a = original.aspect;
  const b = edited.aspect;
  const ready = typeof a === "number" && typeof b === "number";

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    drag.current = undefined;
    if (ready) (view.panning ? panSurface : slider).current?.focus({ preventScroll: true });
  }, [ready, view.panning]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      aria-modal="true"
      className="image-compare app-modal-surface"
      data-testid="image-compare-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onKeyUp={(event) => event.stopPropagation()}
    >
      <div className="image-compare__panel">
        <header>
          <h2 id={title}>{t("imageCompareTitle")}</h2>
          <button
            type="button"
            aria-label={t("commonClose")}
            title={t("commonClose")}
            data-testid="image-compare-close"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </header>

        <div className="image-compare__labels" aria-live="polite">
          {pair.map((image, i) => (
            <span key={i} title={image.label}>
              <strong>{sides[i]}</strong>
              <bdi>{image.label}</bdi>
            </span>
          ))}
          <button
            type="button"
            aria-label={t("imageCompareSwap")}
            title={t("imageCompareSwap")}
            data-testid="image-compare-swap"
            onClick={() => dispatch({ type: "swap" })}
          >
            <ArrowLeftRight aria-hidden="true" />
          </button>
        </div>

        <div className="image-compare__viewport">
          <div
            className="image-compare__stage"
            data-testid="image-compare-stage"
            style={ready ? {
              width: `min(100%, ${100 * Math.max(a, b)}cqh)`,
              height: `min(100%, ${100 / Math.min(a, b)}cqw)`
            } : { visibility: "hidden" }}
          >
            {pair.map((image, i) => (
              <div
                key={image === original ? "before" : "after"}
                className="image-compare__layer"
                style={{ clipPath: i === 0 ? `inset(0 ${100 - view.split}% 0 0)` : `inset(0 0 0 ${view.split}%)` }}
              >
                {image.aspect !== "failed" && (
                  <img
                    key={image.src}
                    src={image.src}
                    alt={image.label}
                    draggable={false}
                    data-testid={i === 0 ? "image-compare-left" : "image-compare-right"}
                    style={{ transform: `scale(${view.zoom})`, transformOrigin: `${view.x}% ${view.y}%` }}
                    onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
                      image.finish(naturalWidth && naturalHeight ? naturalWidth / naturalHeight : "failed")
                    }
                    onError={() => image.finish("failed")}
                  />
                )}
              </div>
            ))}
            <div aria-hidden="true" className="image-compare__divider" style={{ left: `${view.split}%` }}>
              <ChevronsLeftRight />
            </div>
            <input
              ref={slider}
              type="range"
              min={0}
              max={100}
              value={view.split}
              disabled={!ready || view.panning}
              aria-label={t("imageCompareSlider")}
              aria-valuetext={`${pair[0].label} ${view.split}% · ${pair[1].label} ${100 - view.split}%`}
              data-testid="image-compare-slider"
              onChange={(event) => dispatch({ type: "split", value: event.currentTarget.valueAsNumber })}
            />
            {view.panning && (
              <div
                ref={panSurface}
                className="image-compare__drag"
                role="group"
                tabIndex={0}
                aria-label={t("imageComparePan")}
                onKeyDown={(event) => {
                  const dx = event.key === "ArrowLeft" ? 5 : event.key === "ArrowRight" ? -5 : 0;
                  const dy = event.key === "ArrowUp" ? 5 : event.key === "ArrowDown" ? -5 : 0;
                  if (!dx && !dy) return;
                  event.preventDefault();
                  dispatch({ type: "pan", dx, dy });
                }}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
                }}
                onPointerMove={(event) => {
                  const start = drag.current;
                  if (start?.id !== event.pointerId) return;
                  dispatch({
                    type: "pan",
                    dx: (event.clientX - start.x) * 100 / event.currentTarget.clientWidth,
                    dy: (event.clientY - start.y) * 100 / event.currentTarget.clientHeight
                  });
                  start.x = event.clientX;
                  start.y = event.clientY;
                }}
                onLostPointerCapture={() => {
                  drag.current = undefined;
                }}
              />
            )}
          </div>
          {failed.length ? (
            <div className="image-compare__status" role="alert">
              <span>{t("imageCompareFailed")} · {failed.map((image) => sides[pair.indexOf(image)]).join(t("commonListSeparator"))}</span>
              <button type="button" data-testid="image-compare-retry" onClick={() => failed.forEach((image) => image.retry())}>
                {t("imageCompareRetry")}
              </button>
            </div>
          ) : !ready && (
            <div className="image-compare__status" role="status">{t("imageCompareLoading")}</div>
          )}
        </div>

        <footer>
          <button
            type="button"
            disabled={!ready || view.zoom === 1}
            aria-label={t("imageCompareZoomOut")}
            title={t("imageCompareZoomOut")}
            data-testid="image-compare-zoom-out"
            onClick={() => dispatch({ type: "zoom", delta: -1 })}
          >
            <ZoomOut aria-hidden="true" />
          </button>
          <output>{view.zoom * 100}%</output>
          <button
            type="button"
            disabled={!ready || view.zoom === maxZoom}
            aria-label={t("imageCompareZoomIn")}
            title={t("imageCompareZoomIn")}
            data-testid="image-compare-zoom-in"
            onClick={() => dispatch({ type: "zoom", delta: 1 })}
          >
            <ZoomIn aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={!ready || view.zoom === 1}
            aria-pressed={view.panning}
            aria-label={t("imageComparePan")}
            title={t("imageComparePan")}
            data-testid="image-compare-pan"
            onClick={() => dispatch({ type: "togglePan" })}
          >
            <Hand aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t("imageCompareReset")}
            title={t("imageCompareReset")}
            data-testid="image-compare-reset"
            onClick={() => dispatch({ type: "reset" })}
          >
            <RotateCcw aria-hidden="true" />
          </button>
        </footer>
      </div>
    </dialog>
  );
}
