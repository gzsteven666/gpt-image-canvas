import { ChevronLeft, ChevronRight, CornerDownRight, GitFork, ImageOff, Images, Pin, RotateCcw, Sparkles, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { GalleryImageItem } from "@gpt-image-canvas/shared";
import { assetInlineUrl, assetPreviewUrl } from "../../shared/api/assets";
import { useI18n } from "../../shared/i18n";
import { actualSize, galleryBatchSize } from "./gallery-model";
import { ImageCompareDialog } from "./ImageCompareDialog";
import { useGallery } from "./useGallery";
import { buildVersionTree, type VersionNode } from "./version-tree";
import "./version-tree.css";

interface VersionTreeDialogProps {
  assetId: string;
  items?: GalleryImageItem[];
  onContinue?: (source: GalleryImageItem | string) => void;
  onReuse: (item: GalleryImageItem) => void;
  onClose: () => void;
}

export function VersionTreeDialog(props: VersionTreeDialogProps) {
  const { t } = useI18n();
  const { items, isLoading, error } = useGallery(props.items);
  const tree = useMemo(() => buildVersionTree(items, props.assetId), [items, props.assetId]);
  if (isLoading || error) {
    return (
      <VersionFrame onClose={props.onClose}>
        <p className="version-tree__message" role={error ? "alert" : "status"}>{error || t("galleryLoading")}</p>
      </VersionFrame>
    );
  }
  return <VersionBrowser key={props.assetId} {...props} tree={tree} />;
}

function VersionFrame({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      aria-labelledby={title}
      aria-modal="true"
      className="version-tree app-modal-surface"
      data-testid="version-tree-dialog"
      ref={dialog}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => {
        event.stopPropagation();
        if (event.currentTarget === event.target) onClose();
      }}
      onKeyDown={event => event.stopPropagation()}
      onKeyUp={event => event.stopPropagation()}
    >
      <div className="version-tree__panel">
        <header>
          <h2 id={title}><GitFork className="size-5" aria-hidden="true" />{t("galleryVersionTree")}</h2>
          <button className="gallery-icon-action" aria-label={t("commonClose")} title={t("commonClose")} type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function VersionBrowser({ assetId, onClose, onContinue, onReuse, tree }: VersionTreeDialogProps & {
  tree: ReturnType<typeof buildVersionTree>;
}) {
  const { t } = useI18n();
  const { nodes, byId, hasCycle } = tree;
  const [activeId, setActiveId] = useState(assetId);
  const active = byId.get(activeId) ?? byId.get(assetId)!;
  const [baseId, setBaseId] = useState(() => {
    let source = active;
    while (source.parents.length && source.depth > 0) {
      const parent = byId.get(source.parents[0])!;
      if (parent.depth >= source.depth) break;
      source = parent;
    }
    return source.id;
  });
  const [comparing, setComparing] = useState(false);
  const [missing, setMissing] = useState(() => new Set<string>());
  const pageOf = (node: VersionNode) => Math.floor((node.number - 1) / galleryBatchSize);
  const [page, setPage] = useState(() => pageOf(active));
  const pages = Math.ceil(nodes.length / galleryBatchSize);
  const pageStart = page * galleryBatchSize;
  const base = byId.get(baseId) ?? active;
  const item = active.item;
  const unavailable = missing.has(active.id);
  const isBase = active === base;
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const selected = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (selected) selected.scrollIntoView({ block: "nearest", inline: "nearest" });
    else list.current?.scrollTo(0, 0);
  }, [active.id, page, comparing]);

  function select(node: VersionNode) {
    setActiveId(node.id);
    setPage(pageOf(node));
  }

  function label(node: VersionNode) {
    if (missing.has(node.id)) return `${t("galleryMissing")} #${node.number}`;
    if (!node.item && !node.parents.length) return `${t("galleryOriginal")} #${node.number}`;
    return t("galleryVersionNumber", { number: node.number });
  }

  function preview(node: VersionNode, width: number) {
    if (missing.has(node.id)) return <ImageOff className="size-5" aria-hidden="true" />;
    return (
      <img
        alt={width === 256 ? "" : node.item?.prompt || label(node)}
        decoding="async"
        loading={width === 256 ? "lazy" : "eager"}
        src={assetPreviewUrl(node.id, width)}
        onError={() => setMissing(current => new Set(current).add(node.id))}
      />
    );
  }

  function original(node: VersionNode) {
    return { src: node.item?.asset.url ?? assetInlineUrl(node.id), label: label(node) };
  }

  if (comparing) {
    return <ImageCompareDialog before={original(base)} after={original(active)} onClose={() => setComparing(false)} />;
  }

  return (
    <VersionFrame onClose={onClose}>
      {hasCycle ? <p role="status" className="version-tree__message">{t("galleryCycle")}</p> : null}
      <div className="version-tree__body">
        <nav aria-label={t("galleryVersionTree")}>
          <div className="version-tree__list" ref={list}>
            {nodes.slice(pageStart, pageStart + galleryBatchSize).map(node => (
              <button
                key={node.id}
                type="button"
                aria-current={node === active}
                className="version-tree__node"
                style={{ "--indent": `${Math.min(node.depth, 5) * 0.7}rem` } as CSSProperties}
                onClick={() => select(node)}
              >
                {preview(node, 256)}
                <span>
                  <strong>{label(node)}</strong>
                  {node === base ? <Pin className="size-3" aria-label={t("galleryBase")} /> : null}
                  {node.parents.length > 0 ? (
                    <small>
                      <CornerDownRight className="size-3" aria-hidden="true" />
                      {t("galleryReferences")} {node.parents.map(id => `#${byId.get(id)!.number}`).join(", ")}
                    </small>
                  ) : null}
                  <small>{node.item?.prompt ?? (node.parents.length ? t("galleryRemovedVersion") : t("galleryOriginal"))}</small>
                </span>
              </button>
            ))}
          </div>
          {pages > 1 ? (
            <div className="version-tree__pages">
              <button type="button" className="gallery-icon-action" title={t("galleryPrevVersions")} aria-label={t("galleryPrevVersions")}
                disabled={!page} onClick={() => setPage(page - 1)}>
                <ChevronLeft className="size-4" aria-hidden="true" />
              </button>
              <span>{page + 1} / {pages}</span>
              <button type="button" className="gallery-icon-action" title={t("galleryNextVersions")} aria-label={t("galleryNextVersions")}
                disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>
                <ChevronRight className="size-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </nav>
        <section className="version-tree__detail" key={active.id} aria-label={label(active)}>
          <div className="version-tree__preview">{preview(active, 1024)}</div>
          <h3 aria-live="polite">{label(active)}</h3>
          {active.parents.length > 0 ? (
            <div className="version-tree__refs">
              <strong>{t("galleryReferences")}</strong>
              {active.parents.map(id => {
                const parent = byId.get(id)!;
                return (
                  <button type="button" key={id} onClick={() => select(parent)}>
                    {preview(parent, 256)}
                    {label(parent)}
                  </button>
                );
              })}
            </div>
          ) : null}
          {item ? <VersionParameters item={item} /> : <p>{active.parents.length ? t("galleryRemovedVersion") : t("galleryOriginal")}</p>}
        </section>
      </div>
      <footer>
        <button type="button" className="secondary-action" disabled={unavailable || isBase} onClick={() => setBaseId(active.id)}>
          <Pin className="size-4" aria-hidden="true" />
          {isBase ? t("galleryBase") : t("gallerySetBase")}
        </button>
        <button type="button" className="secondary-action" disabled={unavailable || isBase || missing.has(base.id)} onClick={() => setComparing(true)}>
          <Images className="size-4" aria-hidden="true" />
          {t("galleryCompareWith", { label: label(base) })}
        </button>
        {item ? (
          <button type="button" className="secondary-action" onClick={() => { onClose(); onReuse(item); }}>
            <RotateCcw className="size-4" aria-hidden="true" />
            {t("galleryReuseSettings")}
          </button>
        ) : null}
        {onContinue ? (
          <button type="button" className="primary-action" disabled={unavailable} onClick={() => { onClose(); onContinue(item ?? active.id); }}>
            <Sparkles className="size-4" aria-hidden="true" />
            {t("galleryContinue")}
          </button>
        ) : null}
      </footer>
    </VersionFrame>
  );
}

function VersionParameters({ item }: { item: GalleryImageItem }) {
  const { formatDateTime, t } = useI18n();
  return (
    <>
      <div className="gallery-tags">
        <span className="gallery-tag">{formatDateTime(item.createdAt)}</span>
        <span className="gallery-tag">{t("galleryModeLabel", { mode: item.mode })}</span>
        <span className="gallery-tag">{t("galleryModel")} · {item.model || t("galleryUnknown")}</span>
        <span className="gallery-tag">{t("galleryProvider")} · {item.providerLabel || item.providerSourceId || t("galleryUnknown")}</span>
        <span className="gallery-tag">{t("galleryActualSize")} · {actualSize(item)}</span>
        {item.size.width !== item.asset.width || item.size.height !== item.asset.height ? (
          <span className="gallery-tag">{t("galleryRequestedSize")} · {item.size.width} x {item.size.height}</span>
        ) : null}
        <span className="gallery-tag">{t("qualityLabel", { quality: item.quality })}</span>
        <span className="gallery-tag">{item.outputFormat.toUpperCase()}</span>
        <span className="gallery-tag">{t("stylePresetLabel", { presetId: item.presetId })}</span>
      </div>
      <strong>{t("galleryPromptLabel")}</strong>
      <p>{item.prompt}</p>
      {item.effectivePrompt && item.effectivePrompt !== item.prompt ? (
        <details>
          <summary>{t("galleryEffectivePrompt")}</summary>
          <p>{item.effectivePrompt}</p>
        </details>
      ) : null}
    </>
  );
}
