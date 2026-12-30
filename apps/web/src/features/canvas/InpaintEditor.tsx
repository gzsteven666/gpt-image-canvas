import { Brush, Check, Eraser, Redo2, Trash2, Undo2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type SyntheticEvent } from "react";
import { useI18n } from "../../shared/i18n";
import { beginStroke, exportMask, syncCanvas } from "./inpaintCanvas";
import { commit, coverage, emptyMask, imagePoint, step, supportedSize, type MaskHistory, type Point } from "./inpaintMask";
import "./inpaintEditor.css";

interface InpaintEditorProps {
  sourceUrl: string;
  initialMask?: string;
  onApply: (dataUrl: string) => void;
  onClose: () => void;
}

type Session = { ctx: CanvasRenderingContext2D; history: MaskHistory; isCurrent: () => boolean };
type LoadState = Session | "inpaintEditorLoading" | "inpaintEditorTooLarge" |
  "inpaintEditorLoadError" | "inpaintEditorMaskError" | "inpaintEditorError";

const stop = (event: SyntheticEvent) => event.stopPropagation();

export function InpaintEditor({ sourceUrl, initialMask, onApply, onClose }: InpaintEditorProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const position = useRef<Point>({ x: 0, y: 0 });
  const drag = useRef<{ id: number; stroke: ReturnType<typeof beginStroke> }>();
  const [state, setState] = useState<LoadState>("inpaintEditorLoading");
  const [erase, setErase] = useState(false);
  const [size, setSize] = useState(32);
  const [activity, setActivity] = useState<"idle" | "drawing" | "exporting" | "exportError">("idle");
  const session = typeof state === "string" ? undefined : state;
  const history = session?.history;
  const mask = history?.current;
  const locked = !session || activity === "drawing" || activity === "exporting";
  const selection = mask && coverage(mask);
  const maxSize = mask ? Math.min(1024, Math.max(mask.width, mask.height)) : 1024;

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useLayoutEffect(() => {
    const source = image.current!;
    const surface = canvas.current!;
    let disposed = false;
    setState("inpaintEditorLoading");
    setActivity("idle");
    drag.current = undefined;
    async function load(): Promise<LoadState> {
      const prior = new Image();
      if (initialMask) {
        if (!initialMask.startsWith("data:image/png;base64,")) return "inpaintEditorMaskError";
        prior.src = initialMask;
      }
      const [original, saved] = await Promise.allSettled([source.decode(), initialMask && prior.decode()]);
      if (disposed || original.status === "rejected") return "inpaintEditorLoadError";
      const width = source.naturalWidth, height = source.naturalHeight;
      if (!supportedSize({ width, height })) return "inpaintEditorTooLarge";
      if (initialMask && (saved.status === "rejected" || prior.naturalWidth !== width || prior.naturalHeight !== height)) {
        return "inpaintEditorMaskError";
      }
      surface.width = width;
      surface.height = height;
      const ctx = surface.getContext("2d", { willReadFrequently: true });
      if (!ctx) return "inpaintEditorError";
      const current = emptyMask({ width, height });
      if (initialMask) {
        ctx.drawImage(prior, 0, 0);
        syncCanvas(ctx, current, "import");
      }
      setSize(Math.max(1, Math.round(Math.max(width, height) / 24)));
      position.current = { x: Math.floor(width / 2) + 0.5, y: Math.floor(height / 2) + 0.5 };
      return { ctx, history: { current, past: [], future: [] }, isCurrent: () => !disposed };
    }
    void load().then(result => { if (!disposed) setState(result); })
      .catch(() => { if (!disposed) setState("inpaintEditorError"); });
    return () => { disposed = true; };
  }, [sourceUrl, initialMask]);

  function change(action: "undo" | "redo" | "clear") {
    if (!session || locked || drag.current) return;
    const { ctx, history } = session;
    const next = action === "clear" ? commit(history, emptyMask(history.current)) : step(history, action);
    if (next === history) return;
    try {
      syncCanvas(ctx, next.current, "restore");
      setState({ ...session, history: next });
    } catch {
      setState("inpaintEditorError");
    }
    setActivity("idle");
  }

  function moveCursor(point: Point) {
    if (!mask || !cursor.current) return;
    const x = Math.max(0.5, Math.min(mask.width - 0.5, point.x));
    const y = Math.max(0.5, Math.min(mask.height - 0.5, point.y));
    position.current = { x, y };
    cursor.current.style.left = `${x * 100 / mask.width}%`;
    cursor.current.style.top = `${y * 100 / mask.height}%`;
  }

  function pointer(event: PointerEvent<HTMLCanvasElement>) {
    const target = event.currentTarget;
    const point = imagePoint(event, target.getBoundingClientRect(), target);
    // Snap to pixel centers so a one-pixel tap always survives alpha thresholding.
    return { x: Math.floor(point.x) + 0.5, y: Math.floor(point.y) + 0.5 };
  }

  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (!session || locked || drag.current || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointer(event);
    moveCursor(point);
    drag.current = { id: event.pointerId, stroke: beginStroke(session.ctx, position.current, size, erase) };
    setActivity("drawing");
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (!session || !event.isPrimary || (drag.current && drag.current.id !== event.pointerId)) return;
    const point = pointer(event);
    moveCursor(point);
    drag.current?.stroke.move(point);
  }

  function finish(stroke: ReturnType<typeof beginStroke>) {
    if (!session) return;
    const { history } = session;
    try {
      setState({ ...session, history: commit(history, stroke.finish(history.current)) });
    } catch {
      setState("inpaintEditorError");
    }
    setActivity("idle");
  }

  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (drag.current?.id !== event.pointerId) return;
    const { stroke } = drag.current;
    drag.current = undefined;
    if (event.type === "pointerup") stroke.move(pointer(event));
    finish(stroke);
  }

  function keyDown(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (!session || !mask || locked) return;
    const key = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (key === "z" || key === "y") {
        event.preventDefault();
        change(key === "y" || event.shiftKey ? "redo" : "undo");
      }
      return;
    }
    if (event.target !== canvas.current) return;
    const point = position.current;
    if (key === " " || key === "enter") {
      event.preventDefault();
      if (!event.repeat) finish(beginStroke(session.ctx, point, size, erase));
    } else if (key.startsWith("arrow")) {
      event.preventDefault();
      const delta = event.shiftKey ? 1 : Math.max(1, Math.floor(size / 2));
      const x = point.x + (key === "arrowright" ? delta : key === "arrowleft" ? -delta : 0);
      const y = point.y + (key === "arrowdown" ? delta : key === "arrowup" ? -delta : 0);
      moveCursor({ x, y });
    }
  }

  async function apply() {
    if (!session || !mask || locked || selection !== "partial") return;
    setActivity("exporting");
    let url: string;
    try {
      url = await exportMask(session.ctx, mask);
    } catch {
      if (session.isCurrent()) setActivity("exportError");
      return;
    }
    if (!session.isCurrent()) return;
    setActivity("idle");
    onApply(url);
  }

  const title = t("inpaintEditorTitle");
  const status = activity === "exportError" ? "inpaintEditorExportError" :
    selection === "full" ? "inpaintEditorFull" : selection === "partial" ? "inpaintEditorSelected" : "inpaintEditorEmpty";
  return (
    <dialog ref={dialog} className="inpaint-editor" data-testid="inpaint-editor" aria-label={title} aria-modal="true"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={keyDown} onKeyUp={stop} onPointerDown={stop} onPointerMove={stop} onPointerUp={stop}
      onMouseDown={stop} onMouseUp={stop} onClick={stop} onDoubleClick={stop} onWheel={stop}
      onCopy={stop} onCut={stop} onPaste={stop}>
      <header>
        <h2>{title}</h2>
        {mask && <span>{mask.width} × {mask.height}</span>}
        <button type="button" onClick={onClose} aria-label={t("commonClose")} title={t("commonClose")}><X size={18} /></button>
      </header>
      <div className="inpaint-editor__tools">
        {([
          ["brush", Brush, "inpaintEditorBrush", !erase, () => setErase(false), false],
          ["eraser", Eraser, "inpaintEditorEraser", erase, () => setErase(true), false],
          ["undo", Undo2, "inpaintEditorUndo", undefined, () => change("undo"), !history?.past.length],
          ["redo", Redo2, "inpaintEditorRedo", undefined, () => change("redo"), !history?.future.length],
          ["clear", Trash2, "inpaintEditorClear", undefined, () => change("clear"), !mask?.count]
        ] as const).map(([id, Icon, label, pressed, action, disabled]) => (
          <button key={id} type="button" data-testid={`inpaint-${id}`} onClick={action} disabled={locked || disabled}
            aria-pressed={pressed} aria-label={t(label)} title={t(label)}><Icon size={19} /></button>
        ))}
        <label>
          {t("inpaintEditorSize")}
          <input type="range" min={1} max={maxSize} value={size} data-testid="inpaint-size" disabled={locked}
            aria-label={t("inpaintEditorSize")} aria-valuetext={`${size} px`}
            onChange={event => setSize(event.currentTarget.valueAsNumber)} />
          <span>{size} px</span>
        </label>
      </div>
      <div className="inpaint-editor__stage">
        <div className="inpaint-editor__frame" hidden={!mask}
          style={mask && { width: `min(100cqw, ${100 * mask.width / mask.height}cqh)`, aspectRatio: `${mask.width} / ${mask.height}` }}>
          <img ref={image} src={sourceUrl} alt="" draggable={false} />
          <canvas ref={canvas} tabIndex={0} role="application" data-testid="inpaint-canvas"
            aria-label={t("inpaintEditorCanvas")} aria-description={t("inpaintEditorKeys")}
            onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
            onContextMenu={event => event.preventDefault()} />
          {mask && <span ref={cursor} className="inpaint-editor__cursor" aria-hidden="true"
            style={{ width: `${100 * size / mask.width}%`, left: `${100 * position.current.x / mask.width}%`, top: `${100 * position.current.y / mask.height}%` }} />}
        </div>
        {typeof state === "string" && <p role={state === "inpaintEditorLoading" ? "status" : "alert"}>{t(state)}</p>}
      </div>
      <footer>
        <p role="status" data-testid="inpaint-status">{mask && t(status)}</p>
        <button type="button" data-testid="inpaint-cancel" onClick={onClose}>{t("commonCancel")}</button>
        <button type="button" className="primary-action" data-testid="inpaint-apply" aria-busy={activity === "exporting"}
          disabled={locked || selection !== "partial"} onClick={apply}><Check size={16} />{t("inpaintEditorApply")}</button>
      </footer>
    </dialog>
  );
}
