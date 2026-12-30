import type { Editor, RecordsDiff, TLImageShape, TLRecord, TLShapeId } from "tldraw";

const isImage = (record: TLRecord) => record.typeName === "shape" && record.type === "image";
const isAsset = (record: TLRecord) => record.typeName === "asset";

export function createImageReferenceIndex(editor: Editor, resolve: (shape: TLImageShape) => string | undefined) {
  const byShape = new Map<TLShapeId, string>();
  const counts = new Map<string, number>();

  function update(record: TLRecord, lost: Set<string>, removed = false) {
    if (record.typeName !== "shape") return;
    const previous = byShape.get(record.id);
    const next = !removed && record.type === "image" ? resolve(record) : undefined;
    if (previous === next) return;

    if (previous) {
      const remaining = counts.get(previous)! - 1;
      if (remaining) counts.set(previous, remaining);
      else {
        counts.delete(previous);
        lost.add(previous);
      }
    }
    if (next) {
      byShape.set(record.id, next);
      counts.set(next, (counts.get(next) ?? 0) + 1);
      lost.delete(next);
    } else {
      byShape.delete(record.id);
    }
  }

  function rebuild() {
    const lost = new Set(counts.keys());
    byShape.clear();
    counts.clear();
    for (const record of editor.store.allRecords()) update(record, lost);
    return lost;
  }

  rebuild();
  return {
    has: (id: string) => counts.has(id),
    apply(changes: RecordsDiff<TLRecord>): Iterable<string> {
      const upserts = Object.values(changes.added);
      const removed = Object.values(changes.removed);
      for (const [before, after] of Object.values(changes.updated)) {
        if (isImage(before) && isImage(after) &&
          before.props.assetId === after.props.assetId && before.props.url === after.props.url) continue;
        upserts.push(after);
      }

      if (upserts.some(isAsset) || removed.some(isAsset)) return rebuild();

      const lost = new Set<string>();
      for (const record of removed) update(record, lost, true);
      for (const record of upserts) update(record, lost);
      return lost;
    }
  };
}
