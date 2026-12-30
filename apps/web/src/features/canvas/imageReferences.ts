import type { Editor, RecordsDiff, TLAssetId, TLImageShape, TLRecord, TLShapeId } from "tldraw";

const isImage = (record: TLRecord) => record.typeName === "shape" && record.type === "image";
const isAsset = (record: TLRecord) => record.typeName === "asset";

export function createImageReferenceIndex(editor: Editor, resolve: (shape: TLImageShape) => string | undefined) {
  const byShape = new Map<TLShapeId, string>();
  const counts = new Map<string, number>();
  const byAsset = new Map<TLAssetId, Map<TLShapeId, TLImageShape>>();

  function trackShape(record: TLRecord, remove = false) {
    if (!isImage(record) || !record.props.assetId) return;
    const asset = record.props.assetId;
    let users = byAsset.get(asset);
    if (remove) {
      users?.delete(record.id);
      if (users?.size === 0) byAsset.delete(asset);
    } else {
      if (!users) byAsset.set(asset, users = new Map());
      users.set(record.id, record);
    }
  }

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
    byAsset.clear();
    for (const record of editor.store.allRecords()) {
      trackShape(record);
      update(record, lost);
    }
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
        trackShape(before, true);
        upserts.push(after);
      }

      // An asset-only notification can arrive after its shapes are already in the store.
      if (upserts.length === 1 && isAsset(upserts[0]) && !removed.length && !byAsset.has(upserts[0].id)) return rebuild();

      const lost = new Set<string>();
      for (const record of removed) {
        trackShape(record, true);
        update(record, lost, true);
      }
      for (const record of upserts) {
        trackShape(record);
        update(record, lost);
      }
      for (const record of [...removed, ...upserts]) {
        if (!isAsset(record)) continue;
        const users = byAsset.get(record.id);
        if (users) for (const shape of users.values()) update(shape, lost);
      }
      return lost;
    }
  };
}
