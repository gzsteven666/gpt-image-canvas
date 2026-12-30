import { Check, CopyPlus, Ellipsis, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PageRecordType, useValue, type Editor, type TLPageId } from "tldraw";
import { useI18n } from "../../shared/i18n";
import { GENERATION_PLACEHOLDER_TYPE } from "./GenerationPlaceholderShape";
import { uniqueCanvasName } from "./canvasWorkspace";
import "./canvasTabs.css";

export function CanvasTabs({ editor, agentPage }: { editor: Editor; agentPage?: TLPageId }) {
  const { t } = useI18n();
  const pages = useValue("canvas list", () => editor.getPages(), [editor]);
  const current = useValue("current canvas", () => editor.getCurrentPageId(), [editor]);
  const [editing, setEditing] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const full = pages.length >= editor.options.maxPages;
  const displayName = (name: string) => name === "Page 1" ? t("canvasTabName", { index: 1 }) : name;

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current, pages]);

  function createCanvas() {
    if (full) return;
    const id = PageRecordType.createId();
    const names = new Set(pages.map(({ name }) => displayName(name)));
    let index = 1;
    while (names.has(t("canvasTabName", { index }))) index++;
    editor.markHistoryStoppingPoint("create canvas");
    editor.createPage({ id, name: t("canvasTabName", { index }) }).setCurrentPage(id);
  }

  return (
    <div className="canvas-tabs" data-testid="canvas-tabs">
      <div ref={list} className="canvas-tabs__list" role="tablist" aria-label={t("canvasTabs")}>
        {pages.map(({ id, name }, index) => (
          <button key={id} type="button" role="tab" data-testid="canvas-tab" title={displayName(name)}
            aria-selected={current === id} tabIndex={current === id ? 0 : -1}
            onClick={() => { if (id !== current) editor.setCurrentPage(id); }}
            onDoubleClick={() => setEditing(true)}
            onKeyDown={(event) => {
              const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: pages.length - 1 }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              const i = (next + pages.length) % pages.length;
              editor.setCurrentPage(pages[i].id);
              list.current?.querySelectorAll("button")[i]?.focus();
            }}>
            {displayName(name)}
          </button>
        ))}
      </div>
      <button type="button" className="canvas-tabs__tool" data-testid="canvas-add" disabled={full}
        title={t(full ? "canvasTabsLimit" : "canvasTabAdd")} aria-label={t("canvasTabAdd")} onClick={createCanvas}>
        <Plus size={18} />
      </button>
      <button type="button" className="canvas-tabs__tool" data-testid="canvas-manage"
        title={t("canvasTabManage")} aria-label={t("canvasTabManage")} onClick={() => setEditing(true)}>
        <Ellipsis size={18} />
      </button>
      {editing && <CanvasSettings key={current} editor={editor} full={full} agentPage={agentPage}
        name={displayName(editor.getCurrentPage().name)} onClose={() => setEditing(false)} />}
    </div>
  );
}

function CanvasSettings({ editor, name, full, agentPage, onClose }: {
  editor: Editor; name: string; full: boolean; agentPage?: TLPageId; onClose: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(name);
  const [confirm, setConfirm] = useState(false);
  const id = editor.getCurrentPageId();
  const busy = useValue("canvas has running tasks", () => agentPage === id || editor.getCurrentPageShapes()
    .some((shape) => shape.type === GENERATION_PLACEHOLDER_TYPE && shape.props.status === "loading"), [editor, agentPage, id]);
  const candidate = value.trim() === "Page 1" ? t("canvasTabName", { index: 1 }) : value.trim();
  const duplicateName = editor.getPages().some((page) => page.id !== id &&
    (page.name === "Page 1" ? t("canvasTabName", { index: 1 }) : page.name) === candidate);
  const canDelete = !busy && editor.getPages().length > 1;

  useEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    panel.querySelector("input")?.select();
    return () => panel.close();
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby="canvas-settings-title" className="canvas-settings" onCancel={onClose}
      onKeyDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
      <header>
        <h2 id="canvas-settings-title">{t(confirm ? "canvasTabDelete" : "canvasTabManage")}</h2>
        <button type="button" className="canvas-tabs__tool" aria-label={t("commonClose")} onClick={onClose}><X size={18} /></button>
      </header>
      {confirm ? (
        <>
          <p>{t("canvasTabDeleteConfirm", { name })}</p>
          <footer>
            <button type="button" className="secondary-action" onClick={() => setConfirm(false)}>{t("commonCancel")}</button>
            <button type="button" className="danger-action" disabled={!canDelete} data-testid="canvas-delete-confirm"
              onClick={() => {
                editor.markHistoryStoppingPoint("delete canvas");
                editor.deletePage(id);
                onClose();
              }}><Trash2 size={16} />{t("canvasTabDelete")}</button>
          </footer>
        </>
      ) : (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!value.trim() || duplicateName) return;
          if (value.trim() !== name) {
            editor.markHistoryStoppingPoint("rename canvas");
            editor.renamePage(id, value.trim());
          }
          onClose();
        }}>
          <label className="provider-field">
            <span>{t("canvasTabLabel")}</span>
            <input className="provider-field__control" required maxLength={80} value={value}
              data-testid="canvas-name" onChange={(event) => setValue(event.target.value)} />
          </label>
          {duplicateName && <p role="alert">{t("canvasTabDuplicateName")}</p>}
          {busy && <p role="status">{t("canvasTabBusy")}</p>}
          <footer>
            <button type="button" className="canvas-tabs__tool canvas-settings__delete" disabled={!canDelete}
              title={t("canvasTabDelete")} aria-label={t("canvasTabDelete")} data-testid="canvas-delete"
              onClick={() => setConfirm(true)}><Trash2 size={17} /></button>
            <button type="button" className="secondary-action" data-testid="canvas-duplicate" disabled={full || busy}
              onClick={() => {
                const copy = PageRecordType.createId();
                const copyName = uniqueCanvasName(t("canvasTabCopyName", { name }), editor.getPages().map(page => page.name));
                editor.markHistoryStoppingPoint("duplicate canvas");
                editor.duplicatePage(id, copy);
                if (editor.getPage(copy)) editor.renamePage(copy, copyName);
                onClose();
              }}><CopyPlus size={16} />{t("canvasTabDuplicate")}</button>
            <button type="submit" className="primary-action" data-testid="canvas-rename" disabled={!value.trim() || duplicateName}>
              <Check size={16} />{t("canvasTabSave")}
            </button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
