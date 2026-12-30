import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Copy,
  Download,
  Check,
  GitFork,
  Images,
  ImageIcon,
  Loader2,
  Maximize2,
  Palette,
  RotateCcw,
  Ruler,
  Search,
  Sparkles,
  Trash2,
  X,
  XCircle
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  SIZE_PRESETS,
  STYLE_PRESETS,
  type GalleryBatchDeleteRequest,
  type GalleryExportRequest,
  type GalleryImageItem
} from "@gpt-image-canvas/shared";
import { useI18n, type Translate } from "../../shared/i18n";
import { assetDownloadUrl, assetPreviewUrl } from "../../shared/api/assets";
import { GalleryFilterBar } from "./GalleryFilters";
import { actualSize, filterGallery, galleryBatchSize, indexGallery, matchSelection, type GalleryFilters } from "./gallery-model";
import { ImageCompareDialog } from "./ImageCompareDialog";
import { readGalleryError, useGallery } from "./useGallery";
import { VersionTreeDialog } from "./VersionTreeDialog";

interface GalleryPageProps {
  onDeleted: (outputId: string) => void;
  onReuse: (item: GalleryImageItem) => void;
  onContinue?: (source: GalleryImageItem | string) => void;
}

type GalleryDialog =
  | { kind: "detail" | "versions"; item: GalleryImageItem }
  | { kind: "delete"; item: GalleryImageItem; fromDetail: boolean }
  | { kind: "bulkDelete" }
  | { kind: "compare"; before: GalleryImageItem; after: GalleryImageItem };

interface GalleryActionHandlers {
  onVersions: (item: GalleryImageItem) => void;
  onCopy: (item: GalleryImageItem) => void;
  onDelete: (item: GalleryImageItem) => void;
  onDownload: (item: GalleryImageItem) => void;
  onReuse: (item: GalleryImageItem) => void;
}

interface GallerySelectionHandlers {
  exportMode: boolean;
  onToggleSelected: (item: GalleryImageItem) => void;
  selectedOutputIds: Set<string>;
}

export function GalleryPage({ onDeleted, onReuse, onContinue }: GalleryPageProps) {
  const { locale, t } = useI18n();
  const { items, setItems, isLoading, error, setError } = useGallery();
  const [filters, setFilters] = useState<GalleryFilters>({});
  const [limit, setLimit] = useState(galleryBatchSize);
  const [statusMessage, setStatusMessage] = useState("");
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<GalleryDialog | null>(null);
  const [versionsStale, setVersionsStale] = useState(false);
  const [deletingOutputId, setDeletingOutputId] = useState<string | null>(null);
  const [isDeletingSelected, setIsDeletingSelected] = useState(false);
  const [copiedOutputId, setCopiedOutputId] = useState<string | null>(null);
  const [exportMode, setExportMode] = useState(false);
  const [selection, setSelectedExportOutputIds] = useState<string[]>([]);
  const [isExporting, setIsExporting] = useState(false);
  const statusTimerRef = useRef<number | undefined>();
  const copiedTimerRef = useRef<number | undefined>();

  const galleryContent = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  function openDialog(next: GalleryDialog) {
    if (!dialog && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    setDialog(next);
  }

  function closeDialog() {
    setDialog(current => current?.kind === "delete" && current.fromDetail ? { kind: "detail", item: current.item } : null);
  }

  useEffect(() => {
    const content = galleryContent.current;
    if (!dialog) {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      opener.current = null;
      return;
    }
    if (!content) return;
    content.inert = true;
    if (dialog.kind === "versions" || dialog.kind === "compare") {
      return () => { content.inert = false; };
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeDialog();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      content.inert = false;
    };
  }, [dialog]);

  useEffect(() => {
    return () => {
      window.clearTimeout(statusTimerRef.current);
      window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const index = useMemo(() => indexGallery(items), [items]);
  const filteredItems = useMemo(() => filterGallery(index, filters), [index, filters]);
  const selectedItems = useMemo(() => matchSelection(filteredItems, selection), [filteredItems, selection]);
  const selectedExportOutputIds = useMemo(() => selectedItems.map(item => item.outputId), [selectedItems]);
  const selectedExportOutputIdSet = useMemo(() => new Set(selectedExportOutputIds), [selectedExportOutputIds]);
  const featuredItem = filteredItems[0];
  const gridItems = filteredItems.slice(1, limit);
  const actionHandlers: GalleryActionHandlers = {
    onVersions: item => openDialog({ kind: "versions", item }),
    onCopy: (item) => void copyPrompt(item),
    onDelete: requestDelete,
    onDownload: downloadItem,
    onReuse
  };
  const selectionHandlers: GallerySelectionHandlers = {
    exportMode,
    onToggleSelected: toggleExportSelection,
    selectedOutputIds: selectedExportOutputIdSet
  };

  useEffect(() => {
    if (selection.length !== selectedExportOutputIds.length) setSelectedExportOutputIds(selectedExportOutputIds);
  }, [selection, selectedExportOutputIds]);

  function changeFilters(next: GalleryFilters) {
    setFilters(next);
    setLimit(galleryBatchSize);
  }

  function showStatus(message: string): void {
    window.clearTimeout(statusTimerRef.current);
    setError("");
    setStatusMessage(message);
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage("");
    }, 3200);
  }

  function togglePrompt(outputId: string): void {
    setExpandedPrompts((current) => ({
      ...current,
      [outputId]: !current[outputId]
    }));
  }

  function openExportMode(): void {
    setError("");
    setExportMode(true);
  }

  function closeExportMode(): void {
    setExportMode(false);
    setSelectedExportOutputIds([]);
    setError("");
  }

  function toggleExportSelection(item: GalleryImageItem): void {
    setError("");
    setExportMode(true);
    setSelectedExportOutputIds((current) => {
      if (current.includes(item.outputId)) {
        return current.filter((outputId) => outputId !== item.outputId);
      }

      return [...current, item.outputId];
    });
  }

  function selectFilteredExportItems(): void {
    setError("");
    setExportMode(true);
    setSelectedExportOutputIds(filteredItems.map(item => item.outputId));
  }

  function clearExportSelection(): void {
    setError("");
    setSelectedExportOutputIds([]);
  }

  async function exportSelectedItems(): Promise<void> {
    if (selectedExportOutputIds.length === 0) {
      setError(t("galleryExportSelectAtLeastOne"));
      return;
    }

    const request: GalleryExportRequest = {
      outputIds: selectedExportOutputIds
    };

    setIsExporting(true);
    setError("");

    try {
      const response = await fetch("/api/gallery/export", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(request)
      });

      if (!response.ok) {
        throw new Error(await readGalleryError(response, locale, t));
      }

      const archive = await response.blob();
      if (archive.size === 0) {
        throw new Error(t("galleryExportFailed"));
      }

      const archiveUrl = window.URL.createObjectURL(archive);
      const link = document.createElement("a");
      link.href = archiveUrl;
      link.download = contentDispositionFileName(response.headers.get("Content-Disposition")) ?? "gpt-image-canvas-gallery.zip";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => window.URL.revokeObjectURL(archiveUrl), 1000);
      showStatus(t("galleryExportStarted", { count: selectedExportOutputIds.length }));
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : t("galleryExportFailed"));
    } finally {
      setIsExporting(false);
    }
  }

  function requestDeleteSelectedItems(): void {
    if (selectedExportOutputIds.length === 0) {
      setError(t("galleryBulkDeleteSelectAtLeastOne"));
      return;
    }

    setError("");
    openDialog({ kind: "bulkDelete" });
  }

  async function deleteSelectedItems(): Promise<void> {
    if (selectedExportOutputIds.length === 0) {
      setDialog(null);
      setError(t("galleryBulkDeleteSelectAtLeastOne"));
      return;
    }

    const request: GalleryBatchDeleteRequest = {
      outputIds: selectedExportOutputIds
    };

    setIsDeletingSelected(true);
    setError("");

    try {
      const response = await fetch("/api/gallery/batch", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(request)
      });
      if (!response.ok) {
        throw new Error(await readGalleryError(response, locale, t));
      }

      const body = (await response.json().catch(() => undefined)) as { deletedOutputIds?: string[] } | undefined;
      const deletedOutputIds = Array.isArray(body?.deletedOutputIds)
        ? body.deletedOutputIds.filter((outputId): outputId is string => typeof outputId === "string")
        : selectedExportOutputIds;
      const deletedOutputIdSet = new Set(deletedOutputIds);
      setVersionsStale(true);
      setItems((current) => current.filter((galleryItem) => !deletedOutputIdSet.has(galleryItem.outputId)));
      setCopiedOutputId((current) => (current && deletedOutputIdSet.has(current) ? null : current));
      setSelectedExportOutputIds((current) => current.filter((outputId) => !deletedOutputIdSet.has(outputId)));
      setDialog(current => current?.kind === "bulkDelete" ? null : current);
      deletedOutputIds.forEach(onDeleted);
      showStatus(t("galleryBulkDeleted", { count: deletedOutputIds.length }));
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : t("galleryBulkDeleteFailed"));
    } finally {
      setIsDeletingSelected(false);
    }
  }

  async function copyPrompt(item: GalleryImageItem): Promise<void> {
    try {
      await writeClipboardText(item.prompt);
      window.clearTimeout(copiedTimerRef.current);
      setCopiedOutputId(item.outputId);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedOutputId((current) => (current === item.outputId ? null : current));
        copiedTimerRef.current = undefined;
      }, 1800);
      showStatus(t("galleryCopiedPrompt"));
    } catch {
      setError(t("generationCopyFailed"));
    }
  }

  function downloadItem(item: GalleryImageItem): void {
    window.open(assetDownloadUrl(item.asset.id), "_blank", "noopener,noreferrer");
    showStatus(t("galleryOpenDownload"));
  }

  function requestDelete(item: GalleryImageItem): void {
    setError("");
    openDialog({ kind: "delete", item, fromDetail: dialog?.kind === "detail" });
  }

  async function deleteItem(item: GalleryImageItem): Promise<void> {
    setDeletingOutputId(item.outputId);
    setError("");

    try {
      const response = await fetch(`/api/gallery/${encodeURIComponent(item.outputId)}`, {
        method: "DELETE"
      });
      if (!response.ok) {
        throw new Error(await readGalleryError(response, locale, t));
      }

      setVersionsStale(true);
      setItems((current) => current.filter((galleryItem) => galleryItem.outputId !== item.outputId));
      setCopiedOutputId((current) => (current === item.outputId ? null : current));
      setSelectedExportOutputIds((current) => current.filter((outputId) => outputId !== item.outputId));
      setDialog(current => current?.kind === "delete" && current.item.outputId === item.outputId ? null : current);
      onDeleted(item.outputId);
      showStatus(t("galleryDeleted"));
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : t("galleryDeleteFailed"));
    } finally {
      setDeletingOutputId(null);
    }
  }

  return (
    <main className="gallery-page app-view" data-testid="gallery-page">
      <div className="gallery-page__inner" ref={galleryContent}>
        <header className="gallery-header">
          <div className="gallery-header__copy">
            <p className="gallery-kicker">
              <Sparkles className="size-3.5" aria-hidden="true" />
              {t("galleryKicker")}
            </p>
            <h1>{t("galleryTitle")}</h1>
          </div>
          <div className="gallery-header__meta" aria-label={t("galleryHeaderMeta", { count: items.length })}>
            <strong>{items.length}</strong>
            <span>{t("galleryWorkCount")}</span>
            <span>{t("galleryWorkSort")}</span>
          </div>
          <button
            aria-pressed={exportMode}
            className="gallery-export-entry"
            data-active={exportMode}
            type="button"
            onClick={exportMode ? closeExportMode : openExportMode}
          >
            <Archive className="size-4" aria-hidden="true" />
            {exportMode ? t("gallerySelectionExit") : t("gallerySelectionMode")}
          </button>
          <div className="gallery-search" role="search">
            <Search className="size-4" aria-hidden="true" />
            <input
              aria-label={t("gallerySearchAria")}
              className="gallery-search__input"
              data-testid="gallery-search"
              id="gallery-search-input"
              name="gallery-search"
              placeholder={t("gallerySearchPlaceholder")}
              type="search"
              value={filters.query ?? ""}
              onChange={event => changeFilters({ ...filters, query: event.target.value })}
            />
          </div>
        </header>

        <GalleryFilterBar count={filteredItems.length} filters={filters} index={index} onChange={changeFilters} />

        {error ? (
          <div className="gallery-alert gallery-alert--error" data-testid="gallery-error" role="alert">
            <XCircle className="size-4 shrink-0" aria-hidden="true" />
            <p>{error}</p>
          </div>
        ) : null}
        {statusMessage ? (
          <div className="gallery-alert gallery-alert--success" data-testid="gallery-message" role="status">
            <ImageIcon className="size-4 shrink-0" aria-hidden="true" />
            <p>{statusMessage}</p>
          </div>
        ) : null}

        {exportMode ? (
          <GalleryExportBar
            filteredCount={filteredItems.length}
            isExporting={isExporting}
            isDeleting={isDeletingSelected}
            selectedCount={selectedExportOutputIds.length}
            onClear={clearExportSelection}
            onCompare={() => openDialog({ kind: "compare", before: selectedItems[0], after: selectedItems[1] })}
            onDelete={requestDeleteSelectedItems}
            onExport={() => void exportSelectedItems()}
            onSelectFiltered={selectFilteredExportItems}
          />
        ) : null}

        {isLoading ? (
          <div className="gallery-empty-state" data-testid="gallery-loading" role="status">
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            <p>{t("galleryLoading")}</p>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="gallery-empty-state" data-testid="gallery-empty">
            <ImageIcon className="size-7" aria-hidden="true" />
            <div>
              <p>{items.length === 0 ? t("galleryEmpty") : t("galleryNoMatches")}</p>
              {items.length === 0 ? <span>{t("galleryEmptyHint")}</span> : null}
            </div>
          </div>
        ) : (
          <>
            {featuredItem ? (
              <FeaturedGalleryItem
                copied={copiedOutputId === featuredItem.outputId}
                deleting={deletingOutputId === featuredItem.outputId}
                expanded={Boolean(expandedPrompts[featuredItem.outputId])}
                item={featuredItem}
                onOpen={item => openDialog({ kind: "detail", item })}
                onTogglePrompt={togglePrompt}
                selection={selectionHandlers}
                {...actionHandlers}
              />
            ) : null}

            {gridItems.length > 0 ? (
              <div className="gallery-grid" data-testid="gallery-grid">
                {gridItems.map((item) => (
                  <GalleryCard
                    copied={copiedOutputId === item.outputId}
                    deleting={deletingOutputId === item.outputId}
                    expanded={Boolean(expandedPrompts[item.outputId])}
                    item={item}
                    key={item.outputId}
                    onOpen={item => openDialog({ kind: "detail", item })}
                    onTogglePrompt={togglePrompt}
                    selection={selectionHandlers}
                    {...actionHandlers}
                  />
                ))}
              </div>
            ) : null}
            {limit < filteredItems.length ? (
              <button className="secondary-action gallery-load-more" type="button" onClick={() => setLimit(n => n + galleryBatchSize)}>
                <ChevronDown className="size-4" aria-hidden="true" />
                {t("galleryLoadMore", { count: Math.min(filteredItems.length - limit, galleryBatchSize) })}
              </button>
            ) : null}
          </>
        )}
      </div>

      {dialog?.kind === "detail" ? (
        <GalleryDetailDialog
          copied={copiedOutputId === dialog.item.outputId}
          deleting={deletingOutputId === dialog.item.outputId}
          item={dialog.item}
          onClose={closeDialog}
          onCopy={() => void copyPrompt(dialog.item)}
          onDelete={() => requestDelete(dialog.item)}
          onDownload={() => downloadItem(dialog.item)}
          onReuse={() => onReuse(dialog.item)}
          onVersions={() => actionHandlers.onVersions(dialog.item)}
        />
      ) : null}
      {dialog?.kind === "versions" ? (
        <VersionTreeDialog
          assetId={dialog.item.asset.id}
          items={versionsStale ? undefined : items}
          onClose={closeDialog}
          onContinue={onContinue}
          onReuse={onReuse}
        />
      ) : null}
      {dialog?.kind === "compare" ? (
        <ImageCompareDialog
          before={{ src: dialog.before.asset.url, label: promptExcerpt(dialog.before.prompt) }}
          after={{ src: dialog.after.asset.url, label: promptExcerpt(dialog.after.prompt) }}
          onClose={closeDialog}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteGalleryDialog
          deleting={deletingOutputId === dialog.item.outputId}
          item={dialog.item}
          onCancel={closeDialog}
          onConfirm={() => void deleteItem(dialog.item)}
        />
      ) : null}
      {dialog?.kind === "bulkDelete" ? (
        <DeleteGallerySelectionDialog
          count={selectedExportOutputIds.length}
          deleting={isDeletingSelected}
          onCancel={closeDialog}
          onConfirm={() => void deleteSelectedItems()}
        />
      ) : null}
    </main>
  );
}

function GalleryExportBar({
  filteredCount,
  isDeleting,
  isExporting,
  selectedCount,
  onClear,
  onCompare,
  onDelete,
  onExport,
  onSelectFiltered
}: {
  filteredCount: number;
  isDeleting: boolean;
  isExporting: boolean;
  selectedCount: number;
  onClear: () => void;
  onCompare: () => void;
  onDelete: () => void;
  onExport: () => void;
  onSelectFiltered: () => void;
}) {
  const { t } = useI18n();
  const allFilteredSelected = selectedCount === filteredCount;

  return (
    <div className="gallery-export-bar" role="region" aria-label={t("gallerySelectionMode")}>
      <div className="gallery-export-bar__summary" aria-live="polite">
        <span className="gallery-export-bar__mark" aria-hidden="true">
          <Archive className="size-4" />
        </span>
        <strong>{t("galleryExportSelectedCount", { count: selectedCount })}</strong>
      </div>
      <div className="gallery-export-bar__actions">
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={allFilteredSelected || isExporting || isDeleting}
          type="button"
          onClick={onSelectFiltered}
        >
          {t("gallerySelectMatched", { count: filteredCount })}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0 || isExporting || isDeleting}
          type="button"
          onClick={onClear}
        >
          {t("galleryExportClear")}
        </button>
        <button
          className="secondary-action gallery-export-bar__button h-10"
          disabled={selectedCount !== 2 || isExporting || isDeleting}
          type="button"
          onClick={onCompare}
        >
          <Images className="size-4" aria-hidden="true" />
          {t("galleryComparePair")}
        </button>
        <button
          className="danger-action gallery-export-bar__button h-10"
          disabled={selectedCount === 0 || isExporting || isDeleting}
          type="button"
          onClick={onDelete}
        >
          {isDeleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
          {t("galleryBulkDelete", { count: selectedCount })}
        </button>
        <button
          className="gallery-export-bar__primary h-10"
          disabled={selectedCount === 0 || isExporting || isDeleting}
          type="button"
          onClick={onExport}
        >
          {isExporting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Archive className="size-4" aria-hidden="true" />}
          {t("galleryExportZip", { count: selectedCount })}
        </button>
      </div>
    </div>
  );
}

function FeaturedGalleryItem({
  copied,
  deleting,
  expanded,
  item,
  onCopy,
  onDelete,
  onDownload,
  onOpen,
  onReuse,
  onVersions,
  onTogglePrompt,
  selection
}: {
  copied: boolean;
  deleting: boolean;
  expanded: boolean;
  item: GalleryImageItem;
  onOpen: (item: GalleryImageItem) => void;
  onTogglePrompt: (outputId: string) => void;
  selection: GallerySelectionHandlers;
} & GalleryActionHandlers) {
  const { formatDateTime, t } = useI18n();
  const selected = selection.selectedOutputIds.has(item.outputId);

  return (
    <article className="gallery-feature" data-export-mode={selection.exportMode} data-selected={selected} data-testid="gallery-feature">
      <div className="gallery-feature__media">
        {selection.exportMode ? <GallerySelectToggle item={item} selected={selected} onToggle={selection.onToggleSelected} /> : null}
        <button
          aria-label={t("galleryActionOpenLatest", { excerpt: promptExcerpt(item.prompt) })}
          className="gallery-feature__image-button"
          type="button"
          onClick={() => onOpen(item)}
        >
          <img
            alt={item.prompt}
            className="gallery-feature__image"
            height={item.asset.height}
            src={assetPreviewUrl(item.asset.id, 1024)}
            width={item.asset.width}
          />
          <span className="gallery-feature__badge">{t("galleryBadgeLatest")}</span>
          <span className="gallery-card__zoom">
            <Maximize2 className="size-4" aria-hidden="true" />
          </span>
        </button>
      </div>

      <div className="gallery-feature__body">
        <GalleryTags item={item} />
        <div className="gallery-feature__prompt-panel">
          <CollapsiblePrompt
            expanded={expanded}
            label={t("galleryPromptLabel")}
            lines={4}
            text={item.prompt}
            onToggle={() => onTogglePrompt(item.outputId)}
          />
        </div>
        <div className="gallery-feature__footer">
          <div className="gallery-feature__meta">
            <span>
              <Clock3 className="size-3.5" aria-hidden="true" />
              {formatCreatedTime(item.createdAt, formatDateTime)}
            </span>
            <span>{item.outputFormat.toUpperCase()}</span>
            <span>{t("qualityLabel", { quality: item.quality })}</span>
          </div>
          <GalleryIconActions
            copied={copied}
            deleting={deleting}
            item={item}
            onCopy={onCopy}
            onDelete={onDelete}
            onDownload={onDownload}
            onReuse={onReuse}
            onVersions={onVersions}
          />
        </div>
      </div>
    </article>
  );
}

function GalleryCard({
  copied,
  deleting,
  expanded,
  item,
  onCopy,
  onDelete,
  onDownload,
  onOpen,
  onReuse,
  onVersions,
  onTogglePrompt,
  selection
}: {
  copied: boolean;
  deleting: boolean;
  expanded: boolean;
  item: GalleryImageItem;
  onOpen: (item: GalleryImageItem) => void;
  onTogglePrompt: (outputId: string) => void;
  selection: GallerySelectionHandlers;
} & GalleryActionHandlers) {
  const { formatDateTime, t } = useI18n();
  const selected = selection.selectedOutputIds.has(item.outputId);

  return (
    <article className="gallery-card" data-export-mode={selection.exportMode} data-selected={selected} data-testid="gallery-card">
      <div className="gallery-card__media">
        {selection.exportMode ? <GallerySelectToggle item={item} selected={selected} onToggle={selection.onToggleSelected} /> : null}
        <button
          aria-label={t("galleryActionOpenImage", { excerpt: promptExcerpt(item.prompt) })}
          className="gallery-card__image-button"
          type="button"
          onClick={() => onOpen(item)}
        >
          <img
            alt={item.prompt}
            className="gallery-card__image"
            height={item.asset.height}
            loading="lazy"
            src={assetPreviewUrl(item.asset.id, 512)}
            width={item.asset.width}
          />
          <span className="gallery-card__zoom">
            <Maximize2 className="size-4" aria-hidden="true" />
          </span>
        </button>
      </div>

      <div className="gallery-card__body">
        <GalleryTags item={item} compact />
        <CollapsiblePrompt
          expanded={expanded}
          label={t("galleryPromptLabel")}
          lines={2}
          text={item.prompt}
          onToggle={() => onTogglePrompt(item.outputId)}
        />
        <div className="gallery-card__footer">
          <span className="gallery-time-tag">
            <Clock3 className="size-3.5" aria-hidden="true" />
            {formatCreatedTime(item.createdAt, formatDateTime)}
          </span>
          <GalleryIconActions
            copied={copied}
            deleting={deleting}
            item={item}
            onCopy={onCopy}
            onDelete={onDelete}
            onDownload={onDownload}
            onReuse={onReuse}
            onVersions={onVersions}
          />
        </div>
      </div>
    </article>
  );
}

function GallerySelectToggle({
  item,
  selected,
  onToggle
}: {
  item: GalleryImageItem;
  selected: boolean;
  onToggle: (item: GalleryImageItem) => void;
}) {
  const { t } = useI18n();
  const excerpt = promptExcerpt(item.prompt);
  const label = selected ? t("galleryDeselectImage", { excerpt }) : t("gallerySelectImage", { excerpt });

  return (
    <button
      aria-label={label}
      aria-pressed={selected}
      className="gallery-select-toggle"
      data-selected={selected}
      title={label}
      type="button"
      onClick={() => onToggle(item)}
    >
      <span className="gallery-select-toggle__box" aria-hidden="true">
        {selected ? <Check className="size-3.5" /> : null}
      </span>
    </button>
  );
}

function GalleryIconActions({
  copied,
  deleting,
  item,
  onCopy,
  onDelete,
  onDownload,
  onReuse,
  onVersions
}: {
  copied: boolean;
  deleting: boolean;
  item: GalleryImageItem;
} & GalleryActionHandlers) {
  const { t } = useI18n();
  const excerpt = promptExcerpt(item.prompt);

  return (
    <div className="gallery-card__actions">
      <button
        aria-label={`${t("galleryVersionTree")} · ${excerpt}`}
        className="gallery-icon-action"
        title={t("galleryVersionTree")}
        type="button"
        onClick={() => onVersions(item)}
      >
        <GitFork className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={copied ? t("galleryCopiedPrompt") : t("galleryActionCopyPrompt", { excerpt })}
        className="gallery-icon-action"
        data-copied={copied}
        title={copied ? t("galleryCopiedPrompt") : t("galleryPromptLabel")}
        type="button"
        onClick={() => onCopy(item)}
      >
        <span className="gallery-icon-action__icon-stack" aria-hidden="true">
          <Copy className="gallery-icon-action__icon gallery-icon-action__icon--copy size-4" />
          <CheckCircle2 className="gallery-icon-action__icon gallery-icon-action__icon--check size-4" />
        </span>
      </button>
      <button
        aria-label={t("galleryActionDownloadImage", { excerpt })}
        className="gallery-icon-action"
        title={t("galleryDownloadOriginal")}
        type="button"
        onClick={() => onDownload(item)}
      >
        <Download className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={t("galleryActionReusePrompt", { excerpt })}
        className="gallery-icon-action"
        title={t("galleryReuseToCanvas")}
        type="button"
        onClick={() => onReuse(item)}
      >
        <RotateCcw className="size-4" aria-hidden="true" />
      </button>
      <button
        aria-label={t("galleryActionDeleteImage", { excerpt })}
        className="gallery-icon-action gallery-icon-action--danger"
        disabled={deleting}
        title={t("galleryRemovedTitle")}
        type="button"
        onClick={() => onDelete(item)}
      >
        {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );
}

function GalleryTags({ item, compact = false }: { item: GalleryImageItem; compact?: boolean }) {
  const { t } = useI18n();
  const styleLabel = styleTagLabel(item.presetId, t);
  const sizeLabel = sizeTagLabel(item, t);

  return (
    <div className="gallery-tags" data-compact={compact}>
      <span className="gallery-tag gallery-tag--mode">{t("galleryModeLabel", { mode: item.mode })}</span>
      {styleLabel ? (
        <span className="gallery-tag gallery-tag--style">
          <Palette className="size-3.5" aria-hidden="true" />
          {styleLabel}
        </span>
      ) : null}
      <span className="gallery-tag gallery-tag--size">
        <Ruler className="size-3.5" aria-hidden="true" />
        {sizeLabel}
      </span>
    </div>
  );
}

function CollapsiblePrompt({
  expanded,
  label,
  lines,
  text,
  onToggle
}: {
  expanded: boolean;
  label: string;
  lines: 2 | 4 | 8;
  text: string;
  onToggle: () => void;
}) {
  const { t } = useI18n();

  return (
    <section className="gallery-prompt-block">
      <div className="gallery-prompt-heading">
        <h3 className="gallery-prompt-label">{label}</h3>
        <button
          aria-expanded={expanded}
          className="gallery-prompt-toggle"
          data-expanded={expanded}
          type="button"
          onClick={onToggle}
        >
          {expanded ? t("galleryToggleCollapse") : t("galleryToggleExpand")}
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="gallery-prompt-text" data-expanded={expanded} data-lines={lines}>
        {text}
      </p>
    </section>
  );
}

function GalleryDetailDialog({
  copied,
  deleting,
  item,
  onClose,
  onCopy,
  onDelete,
  onDownload,
  onReuse,
  onVersions
}: {
  copied: boolean;
  deleting: boolean;
  item: GalleryImageItem;
  onClose: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onDownload: () => void;
  onReuse: () => void;
  onVersions: () => void;
}) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const { formatDateTime, t } = useI18n();

  return (
    <div className="gallery-modal-backdrop app-modal-backdrop" data-testid="gallery-detail" role="presentation">
      <div aria-labelledby="gallery-detail-title" aria-modal="true" className="gallery-modal app-modal-surface" role="dialog">
        <header className="gallery-modal__header">
          <div className="gallery-modal__title">
            <p>{t("galleryDetailEyebrow")}</p>
            <h2 id="gallery-detail-title">{t("galleryDetailTitle")}</h2>
            <GalleryTags item={item} />
          </div>
          <button autoFocus aria-label={t("commonClose")} className="gallery-icon-action gallery-modal__close" type="button" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="gallery-modal__body">
          <div className="gallery-modal__media">
            <img
              alt={item.prompt}
              className="gallery-modal__image"
              height={item.asset.height}
              src={item.asset.url}
              width={item.asset.width}
            />
          </div>

          <aside className="gallery-modal__copy">
            <div className="gallery-modal__meta">
              <span>
                <Clock3 className="size-3.5" aria-hidden="true" />
                {formatCreatedTime(item.createdAt, formatDateTime)}
              </span>
              <span>{item.outputFormat.toUpperCase()}</span>
              <span>{t("qualityLabel", { quality: item.quality })}</span>
            </div>
            <button className="secondary-action gallery-versions-entry" type="button" onClick={onVersions}>
              <GitFork className="size-4" aria-hidden="true" />
              {t("galleryVersionTree")}
            </button>
            <CollapsiblePrompt
              expanded={promptExpanded}
              label={t("galleryPromptLabel")}
              lines={8}
              text={item.prompt}
              onToggle={() => setPromptExpanded((current) => !current)}
            />
          </aside>
        </div>

        <footer className="gallery-modal__actions">
          <button
            aria-label={copied ? t("galleryCopiedPrompt") : t("commonCopy")}
            className="secondary-action gallery-copy-action h-10"
            data-copied={copied}
            title={copied ? t("galleryCopiedPrompt") : t("commonCopy")}
            type="button"
            onClick={onCopy}
          >
            <span className="gallery-icon-action__icon-stack" aria-hidden="true">
              <Copy className="gallery-icon-action__icon gallery-icon-action__icon--copy size-4" />
              <CheckCircle2 className="gallery-icon-action__icon gallery-icon-action__icon--check size-4" />
            </span>
            {t("commonCopy")}
          </button>
          <button className="secondary-action h-10" type="button" onClick={onDownload}>
            <Download className="size-4" aria-hidden="true" />
            {t("commonDownload")}
          </button>
          <button className="secondary-action h-10" type="button" onClick={onReuse}>
            <RotateCcw className="size-4" aria-hidden="true" />
            {t("commonReuse")}
          </button>
          <button className="secondary-action h-10 text-red-700 hover:text-red-800" disabled={deleting} type="button" onClick={onDelete}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t("commonRemove")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function DeleteGalleryDialog({
  deleting,
  item,
  onCancel,
  onConfirm
}: {
  deleting: boolean;
  item: GalleryImageItem;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-confirm-backdrop app-modal-backdrop" data-testid="gallery-delete-dialog" role="presentation">
      <div
        aria-describedby="gallery-delete-description"
        aria-labelledby="gallery-delete-title"
        aria-modal="true"
        className="gallery-confirm app-modal-surface"
        role="dialog"
      >
        <div className="gallery-confirm__icon">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="gallery-confirm__copy">
          <h2 id="gallery-delete-title">{t("galleryConfirmDeleteTitle")}</h2>
          <p id="gallery-delete-description">
            {t("galleryConfirmDeleteBody", { excerpt: promptExcerpt(item.prompt) })}
          </p>
        </div>
        <div className="gallery-confirm__actions">
          <button autoFocus className="secondary-action h-10" disabled={deleting} type="button" onClick={onCancel}>
            {t("commonCancel")}
          </button>
          <button className="danger-action h-10" disabled={deleting} type="button" onClick={onConfirm}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t("galleryConfirmRemove")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DeleteGallerySelectionDialog({
  count,
  deleting,
  onCancel,
  onConfirm
}: {
  count: number;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="gallery-confirm-backdrop app-modal-backdrop" data-testid="gallery-bulk-delete-dialog" role="presentation">
      <div
        aria-describedby="gallery-bulk-delete-description"
        aria-labelledby="gallery-bulk-delete-title"
        aria-modal="true"
        className="gallery-confirm app-modal-surface"
        role="dialog"
      >
        <div className="gallery-confirm__icon">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="gallery-confirm__copy">
          <h2 id="gallery-bulk-delete-title">{t("galleryConfirmBulkDeleteTitle", { count })}</h2>
          <p id="gallery-bulk-delete-description">{t("galleryConfirmBulkDeleteBody", { count })}</p>
        </div>
        <div className="gallery-confirm__actions">
          <button autoFocus className="secondary-action h-10" disabled={deleting} type="button" onClick={onCancel}>
            {t("commonCancel")}
          </button>
          <button className="danger-action h-10" disabled={deleting || count === 0} type="button" onClick={onConfirm}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
            {t("galleryConfirmBulkRemove", { count })}
          </button>
        </div>
      </div>
    </div>
  );
}

function styleTagLabel(presetId: string, t: Translate): string {
  if (presetId === "none") {
    return "";
  }

  const preset = STYLE_PRESETS.find((item) => item.id === presetId);
  return preset ? t("stylePresetLabel", { presetId: preset.id, fallback: preset.label }) : "";
}

function sizeTagLabel(item: GalleryImageItem, t: Translate): string {
  const preset = SIZE_PRESETS.find((sizePreset) => sizePreset.width === item.asset.width && sizePreset.height === item.asset.height);
  const presetLabel = preset ? t("sizePresetLabel", { presetId: preset.id, fallback: preset.label }) : t("customSize");
  return `${presetLabel} · ${actualSize(item)}`;
}

function promptExcerpt(promptValue: string): string {
  const compact = promptValue.replace(/\s+/gu, " ").trim();
  return compact.length > 48 ? `${compact.slice(0, 48)}...` : compact;
}

function formatCreatedTime(value: string, formatDateTime: (value: string) => string): string {
  return formatDateTime(value);
}

function contentDispositionFileName(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }

  const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(value);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return undefined;
    }
  }

  const quoted = /filename="([^"]+)"/iu.exec(value);
  if (quoted?.[1]) {
    return quoted[1];
  }

  const unquoted = /filename=([^;]+)/iu.exec(value);
  return unquoted?.[1]?.trim();
}

async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textArea = document.createElement("textarea");
  textArea.value = text;
  textArea.readOnly = true;
  textArea.style.position = "fixed";
  textArea.style.left = "-9999px";
  textArea.style.top = "0";
  document.body.append(textArea);
  textArea.select();

  try {
    const copied = document.execCommand("copy");
    if (!copied) {
      throw new Error("Copy command was not accepted.");
    }
  } finally {
    textArea.remove();
  }
}
