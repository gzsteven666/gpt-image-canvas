import type { GenerationPlan, GenerationRecord, ImageSize, ProviderSourceId, ProviderSourceView } from "@gpt-image-canvas/shared";

export interface ImageTarget {
  providerSourceId?: ProviderSourceId;
  model?: string;
}

export const maxTargets = 4;
const maxBatch = 16;

export function resolveTargets(targets: ImageTarget[], sources: ProviderSourceView[], count: number) {
  if (targets.length > maxTargets || count * targets.length > maxBatch) return { error: "compareLimit" } as const;
  const seen = new Set<string>();
  const jobs: ImageTarget[] = [];
  for (const target of targets) {
    const source = sources.find((row) => row.id === target.providerSourceId);
    if (!source?.available) return { error: "compareUnavailable" } as const;
    const model = target.model || source.details.model;
    const key = source.id + "/" + (model ?? "");
    if (seen.has(key)) return { error: "compareDuplicate" } as const;
    seen.add(key);
    jobs.push({ providerSourceId: source.id, model });
  }
  return { jobs };
}

export function bindAgentTarget(plan: GenerationPlan, target?: ImageTarget): GenerationPlan {
  if (plan.defaults.providerSourceId !== undefined || !target?.providerSourceId) return plan;
  return {
    ...plan,
    defaults: { ...plan.defaults, providerSourceId: target.providerSourceId, model: target.model }
  };
}

export function retryProvider(sources: ProviderSourceView[], original?: string, selected?: string) {
  return sources.find((source) => source.available && source.id === (selected || original));
}

export function retrySlots(record: GenerationRecord) {
  const indices = record.outputs.flatMap((output, index) =>
    output.status === "failed" ? [output.outputIndex ?? index] : []
  );
  if (!indices.length && record.status === "failed" && !record.outputs.length) {
    for (let i = 0; i < record.count; i++) indices.push(i);
  }
  return indices;
}

export function keepRecentTasks(records: GenerationRecord[]) {
  let completed = 0;
  return records.filter(({ status }) => status === "pending" || status === "running" || ++completed <= 20);
}

type CanvasBounds = { x: number; y: number; w: number; h: number };

export function needsCameraRecovery(content: CanvasBounds | null | undefined, view: CanvasBounds): boolean {
  return !!content && view.w > 0 && view.h > 0 &&
    [content.x, content.y, content.w, content.h, view.x, view.y, view.w, view.h].every(Number.isFinite) &&
    (content.x >= view.x + view.w || content.x + content.w <= view.x ||
     content.y >= view.y + view.h || content.y + content.h <= view.y);
}

export function generationGrid(
  total: number, targetCount: number, cell: ImageSize, center: { x: number; y: number },
  references: CanvasBounds[] = []
) {
  const columns = targetCount > 1 ? targetCount : total >= 8 ? 4 : total === 1 ? 1 : 2;
  const rows = Math.ceil(total / columns);
  const gap = 48;
  const dx = cell.width + gap;
  const rowGap = targetCount > 1 ? 80 : gap;
  const dy = cell.height + rowGap;
  const x = references.length
    ? Math.max(...references.map((r) => r.x + r.w)) + gap
    : center.x - (columns * dx - gap) / 2;
  const y = (references.length
    ? (Math.min(...references.map((r) => r.y)) + Math.max(...references.map((r) => r.y + r.h))) / 2
    : center.y) - (rows * dy - rowGap) / 2;
  return Array.from({ length: total }, (_, index) => ({
    x: x + (index % columns) * dx,
    y: y + Math.floor(index / columns) * dy
  }));
}

export function freeRetryPosition(start: { x: number; y: number }, cell: ImageSize, occupied: CanvasBounds[]) {
  const { y } = start;
  let x = start.x;
  const row = occupied.filter((box) => box.y < y + cell.height + 80 && box.y + box.h + 80 > y);
  for (const box of row.sort((a, b) => a.x - b.x)) {
    if (x + cell.width + 48 <= box.x) break;
    x = Math.max(x, box.x + box.w + 48);
  }
  return { x, y };
}

export function outputForSlot(outputs: GenerationRecord["outputs"], slot: number) {
  return outputs.find((output, index) => (output.outputIndex ?? index) === slot);
}
