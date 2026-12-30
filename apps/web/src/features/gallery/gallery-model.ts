import type { GalleryImageItem } from "@gpt-image-canvas/shared";

export interface GalleryFilters {
  query?: string;
  model?: string;
  provider?: string;
  size?: string;
  from?: string;
  to?: string;
}

export const galleryBatchSize = 24;

export function actualSize({ asset }: GalleryImageItem): string {
  return `${asset.width} x ${asset.height}`;
}

function normalize(value: string) {
  return value.replace(/\s+/gu, " ").trim().toLowerCase();
}

function localDay(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

export function indexGallery(items: GalleryImageItem[]) {
  const models = new Set<string>();
  const providers = new Map<string, string>();
  const sizes = new Set<string>();
  const entries = items.map(item => {
    const model = item.model?.trim() ?? "";
    const provider = item.providerSourceId?.trim() || item.providerLabel?.trim() || "";
    const size = actualSize(item);
    models.add(model);
    if (!providers.has(provider)) providers.set(provider, item.providerLabel?.trim() || provider);
    sizes.add(size);
    const text = normalize(item.prompt);
    const effective = item.effectivePrompt && item.effectivePrompt !== item.prompt ? normalize(item.effectivePrompt) : "";
    return { item, model, provider, size, text, effective, day: localDay(item.createdAt) };
  });
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const label of providers.values()) {
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
  }
  for (const [id, label] of providers) {
    if (duplicates.has(label)) providers.set(id, `${label} (${id})`);
  }
  return { entries, models: [...models].sort(), providers, sizes: [...sizes].sort() };
}

export function filterGallery(index: ReturnType<typeof indexGallery>, filters: GalleryFilters) {
  const query = normalize(filters.query ?? "");
  return index.entries.filter(row =>
    (filters.model === undefined || row.model === filters.model) &&
    (filters.provider === undefined || row.provider === filters.provider) &&
    (!filters.size || row.size === filters.size) &&
    (!filters.from || row.day >= filters.from) &&
    (!filters.to || (row.day && row.day <= filters.to)) &&
    (!query || row.text.includes(query) || row.effective.includes(query))
  ).map(row => row.item);
}

export function matchSelection(matches: GalleryImageItem[], outputIds: string[]) {
  if (!outputIds.length) return [];
  const byId = new Map(matches.map(item => [item.outputId, item]));
  return [...new Set(outputIds)].flatMap(id => byId.get(id) ?? []);
}
