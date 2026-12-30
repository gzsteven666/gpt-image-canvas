import type { GalleryImageItem } from "@gpt-image-canvas/shared";

export interface VersionNode {
  id: string;
  item?: GalleryImageItem;
  parents: string[];
  children: string[];
  depth: number;
  number: number;
}

export function buildVersionTree(items: GalleryImageItem[], assetId: string) {
  const graph = new Map<string, VersionNode>();
  function node(id: string) {
    let value = graph.get(id);
    if (!value) {
      value = { id, parents: [], children: [], depth: 0, number: 0 };
      graph.set(id, value);
    }
    return value;
  }

  function connect(current: VersionNode, parents?: string[]) {
    current.parents = [...new Set(parents?.filter(Boolean))];
    for (const parent of current.parents) node(parent).children.push(current.id);
  }

  // Gallery is newest first. Visit older siblings first, including branches off uploaded originals.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const current = node(item.asset.id);
    if (current.item) continue;
    current.item = item;
    connect(current, item.referenceAssetIds);
  }
  for (const item of items) {
    for (const edge of item.ancestry ?? []) {
      const current = node(edge.assetId);
      if (!current.item && !current.parents.length) connect(current, edge.referenceAssetIds);
    }
  }

  const connected = new Set([node(assetId)]);
  for (const current of connected) {
    for (const id of current.parents) connected.add(node(id));
    for (const id of current.children) connected.add(node(id));
  }

  // Topological order keeps every parent before its edits. Cyclic leftovers stay navigable.
  const nodes: VersionNode[] = [];
  const remaining = new Map<VersionNode, number>();
  for (const current of graph.values()) {
    if (!connected.has(current)) continue;
    if (current.parents.length === 0) nodes.push(current);
    else remaining.set(current, current.parents.length);
  }
  for (const current of nodes) {
    for (const id of current.children) {
      const child = node(id);
      child.depth = Math.max(child.depth, current.depth + 1);
      const pending = remaining.get(child)! - 1;
      if (pending === 0) {
        remaining.delete(child);
        nodes.push(child);
      } else {
        remaining.set(child, pending);
      }
    }
  }
  for (const current of remaining.keys()) nodes.push(current);
  const byId = new Map<string, VersionNode>();
  nodes.forEach((current, index) => {
    current.number = index + 1;
    byId.set(current.id, current);
  });
  return { nodes, byId, hasCycle: remaining.size > 0 };
}
