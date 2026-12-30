import type { Editor, TLCreateShapePartial, TLPageId, TLShape, TLShapeId } from "tldraw";

export function pageShapes(editor: Editor, pageId: TLPageId) {
  if (pageId === editor.getCurrentPageId()) return editor.getCurrentPageShapes();
  const shapes: TLShape[] = [];
  for (const id of editor.getPageShapeIds(pageId)) {
    const shape = editor.getShape(id);
    if (shape) shapes.push(shape);
  }
  return shapes;
}

export function* workspaceShapes(editor: Editor): Generator<TLShape> {
  const current = editor.getCurrentPageId();
  yield* editor.getCurrentPageShapes();
  for (const page of editor.getPages()) {
    if (page.id !== current) yield* pageShapes(editor, page.id);
  }
}

export function reconcileGalleryDeletions(
  pending: Set<string>, references: { has: (id: string) => boolean }, lost: Iterable<string>, removedPage: boolean
) {
  for (const id of pending) if (references.has(id)) pending.delete(id);
  for (const id of lost) {
    if (removedPage) pending.delete(id);
    else pending.add(id);
  }
}

export function spaceOnPage(editor: Editor, pageId: TLPageId) {
  const used = pageId === editor.getCurrentPageId() ? editor.getCurrentPageShapeIds() : editor.getPageShapeIds(pageId);
  return editor.options.maxShapesPerPage - used.size;
}

export function createWorkspaceShapes<T extends TLShape>(editor: Editor, shapes: TLCreateShapePartial<T>[]) {
  const active = editor.getCurrentPageId();
  if (spaceOnPage(editor, active) >= shapes.length) {
    editor.createShapes(shapes);
    return;
  }
  // tldraw 4.5 checks the visible page's limit even for background replacements.
  // Keep that page and its in-progress interaction untouched.
  if (editor.getIsReadonly()) return;
  for (const shape of shapes) {
    if (!shape.parentId) continue;
    const parent = editor.store.get(shape.parentId);
    const page = parent?.typeName === "page" ? parent.id : parent && editor.getAncestorPageId(parent);
    if (!page || page === active || spaceOnPage(editor, page) < 1) continue;
    const record = editor.store.schema.types.shape.create({
      ...shape,
      parentId: shape.parentId,
      index: shape.index ?? editor.getHighestIndexForParent(shape.parentId),
      props: { ...editor.getShapeUtil(shape.type).getDefaultProps(), ...shape.props }
    });
    editor.store.put([record]);
  }
}

export function focusCanvasShape(editor: Editor, id: TLShapeId): void {
  const page = editor.getAncestorPageId(id);
  if (!page || !editor.getPage(page)) return;
  if (page !== editor.getCurrentPageId()) editor.setCurrentPage(page);
  const bounds = editor.getShapePageBounds(id);
  editor.select(id);
  const animation = { duration: 220 };
  if (bounds) editor.zoomToBounds(bounds, { animation, inset: 96 });
  else editor.zoomToSelection({ animation });
}

export interface CanvasAnchor {
  pageId: TLPageId;
  center: { x: number; y: number };
}

export function canvasAnchor(editor: Editor): CanvasAnchor {
  const { x, y } = editor.getViewportPageBounds().center;
  return { pageId: editor.getCurrentPageId(), center: { x, y } };
}

export function uniqueCanvasName(base: string, names: string[]) {
  const used = new Set(names);
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? "" : " " + index;
    const candidate = base.slice(0, 80 - suffix.length).trimEnd() + suffix;
    if (!used.has(candidate)) return candidate;
  }
}

export function canvasPreviewWidth(width: number, scale: number, dpr: number) {
  const requested = width * scale * dpr;
  return requested <= 256 ? 256 : requested <= 512 ? 512 : 1024;
}
