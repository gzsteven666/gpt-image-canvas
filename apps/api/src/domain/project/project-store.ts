import { createHash } from "node:crypto";
import { readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { and, desc, eq, inArray } from "drizzle-orm";
import type {
  GalleryImageItem,
  GalleryResponse,
  GenerationRecord as ApiGenerationRecord,
  ImageMode,
  ImageQuality,
  OutputFormat,
  ProjectState
} from "../contracts.js";
import { cleanupAssets } from "../assets/asset-cleanup.js";
import { readGenerationHistory, toGeneratedAsset } from "../generation/records.js";
import { db } from "../../infrastructure/database.js";
import { runtimePaths } from "../../infrastructure/runtime.js";
import { assets, generationOutputs, generationRecords, generationReferenceAssets, projects, referenceOrigins } from "../../infrastructure/schema.js";

export const DEFAULT_PROJECT_ID = "default";
const DEFAULT_PROJECT_NAME = "Default Project";
const PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT = readPositiveIntegerEnv("PROJECT_SNAPSHOT_BACKUP_MAX_COUNT", 20);
const PROJECT_SNAPSHOT_BACKUP_TOTAL_BYTES_LIMIT = readPositiveIntegerEnv(
  "PROJECT_SNAPSHOT_BACKUP_MAX_BYTES",
  256 * 1024 * 1024
);
const PROJECT_SNAPSHOT_BACKUP_MIN_COUNT = Math.min(
  readPositiveIntegerEnv("PROJECT_SNAPSHOT_BACKUP_MIN_COUNT", 3),
  PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT
);
const PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS = readPositiveIntegerEnv(
  "PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS",
  5 * 60 * 1000
);
const LARGE_PROJECT_SNAPSHOT_BYTES = 1024 * 1024;
const EMPTY_PROJECT_OVERWRITE_BYTES = 16 * 1024;
const fallbackWarnings = new Set<string>();

interface ProjectSnapshotInput {
  expectedVersion?: string;
  name?: string;
  snapshotJson: string;
}

export interface GalleryExportAsset {
  outputId: string;
  assetId: string;
  fileName: string;
  mimeType: string;
}

export interface DeleteUnreferencedAssetResult {
  deleted: boolean;
  reason?: "not_found" | "canvas_reference" | "database_reference";
}

export interface GalleryAssetPurgeResult {
  deletedAssetIds: string[];
  deletedFileCount: number;
}

export class ProjectStoreUnavailableError extends Error {
  readonly code = "project_unavailable";
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ProjectStoreUnavailableError";
    this.cause = cause;
  }
}

export class ProjectConflictError extends Error {}

export class ProjectSnapshotOverwriteRejectedError extends Error {
  readonly code = "project_snapshot_overwrite_rejected";
}


interface ProjectSnapshotBackupFile {
  filePath: string;
  fileName: string;
  mtimeMs: number;
  size: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseSnapshot(snapshotJson: string): unknown | null {
  try {
    return JSON.parse(snapshotJson) as unknown;
  } catch (error) {
    throw new ProjectStoreUnavailableError("Saved project snapshot could not be parsed.", error);
  }
}


function ensureDefaultProjectRow(): typeof projects.$inferSelect {
  const current = getDefaultProjectRow();
  if (current) return current;
  const createdAt = nowIso();
  const row = {
    id: DEFAULT_PROJECT_ID,
    name: DEFAULT_PROJECT_NAME,
    snapshotJson: "null",
    createdAt,
    updatedAt: createdAt
  };
  db.insert(projects).values(row).onConflictDoNothing().run();
  return getDefaultProjectRow() ?? row;
}

export function saveProjectSnapshot(input: ProjectSnapshotInput, minimal: true): string;
export function saveProjectSnapshot(input: ProjectSnapshotInput): ProjectState;
export function saveProjectSnapshot(input: ProjectSnapshotInput, minimal = false): ProjectState | string {
  const current = ensureDefaultProjectRow();
  const name = input.name ?? current.name;
  if (minimal && current.snapshotJson === input.snapshotJson && current.name === name) return current.updatedAt;
  if (input.expectedVersion !== undefined && input.expectedVersion !== current.updatedAt) throw new ProjectConflictError();
  const updatedAt = new Date(Math.max(Date.now(), (Date.parse(current.updatedAt) || 0) + 1)).toISOString();
  if (shouldRejectDestructiveSnapshotSave(current.snapshotJson, input.snapshotJson)) {
    throw new ProjectSnapshotOverwriteRejectedError(
      "Refusing to overwrite a non-empty saved canvas with an empty snapshot."
    );
  }

  const result = db.update(projects).set({ name, snapshotJson: input.snapshotJson, updatedAt })
    .where(and(eq(projects.id, DEFAULT_PROJECT_ID), eq(projects.updatedAt, current.updatedAt))).run();
  if (!result.changes) throw new ProjectConflictError();
  tryWriteProjectSnapshotBackup(input.snapshotJson, updatedAt);
  if (minimal) return updatedAt;
  return { id: current.id, name, snapshot: parseSnapshot(input.snapshotJson), history: getGenerationHistory(), updatedAt };
}

export function getProjectState(): ProjectState {
  const { id, name, snapshotJson, updatedAt } = ensureDefaultProjectRow();
  tryWriteProjectSnapshotBackup(snapshotJson, updatedAt);
  return { id, name, snapshot: parseSnapshot(snapshotJson), history: getGenerationHistory(), updatedAt };
}

export function getGalleryImages(): GalleryResponse {
  const rows = db
    .select({
      output: generationOutputs,
      generation: generationRecords,
      asset: assets
    })
    .from(generationOutputs)
    .innerJoin(generationRecords, eq(generationOutputs.generationId, generationRecords.id))
    .innerJoin(assets, eq(generationOutputs.assetId, assets.id))
    .where(eq(generationOutputs.status, "succeeded"))
    .orderBy(desc(generationOutputs.createdAt))
    .all();

  const references = db
    .select({ generationId: generationReferenceAssets.generationId, assetId: generationReferenceAssets.assetId })
    .from(generationReferenceAssets)
    .orderBy(generationReferenceAssets.position)
    .all();
  const byGeneration = Map.groupBy(references, (reference) => reference.generationId);
  function inputs(generation: { id: string; referenceAssetId: string | null }) {
    return byGeneration.get(generation.id)?.map((reference) => reference.assetId)
      ?? (generation.referenceAssetId ? [generation.referenceAssetId] : undefined);
  }

  const origins = db.select({
    assetId: referenceOrigins.assetId,
    id: generationRecords.id,
    referenceAssetId: generationRecords.referenceAssetId
  }).from(referenceOrigins)
    .innerJoin(generationRecords, eq(referenceOrigins.generationId, generationRecords.id)).all();
  const removed = new Map(origins.map(origin => [origin.assetId, inputs(origin)]));
  const live = new Map(rows.map(({ asset, generation }) => [asset.id, inputs(generation)]));

  function lineage(referenceAssetIds?: string[]) {
    if (!referenceAssetIds) return {};
    const ancestry: NonNullable<GalleryImageItem["ancestry"]> = [];
    // The gallery filters deleted items locally. Include direct parents before deletion too.
    const pending = new Set(referenceAssetIds);
    for (const assetId of pending) {
      const parents = live.has(assetId) ? live.get(assetId) : removed.get(assetId);
      if (!parents) continue;
      ancestry.push({ assetId, referenceAssetIds: parents });
      for (const parent of parents) if (!live.has(parent)) pending.add(parent);
    }
    return { referenceAssetIds, ancestry: ancestry.length ? ancestry : undefined };
  }

  return {
    items: rows.map(({ output, generation, asset }) => ({
      outputId: output.id,
      generationId: generation.id,
      ...lineage(inputs(generation)),
      mode: generation.mode as ImageMode,
      prompt: generation.prompt,
      effectivePrompt: generation.effectivePrompt,
      presetId: generation.presetId,
      size: {
        width: generation.width,
        height: generation.height
      },
      quality: generation.quality as ImageQuality,
      model: generation.model ?? undefined,
      providerSourceId: generation.providerSourceId ?? undefined,
      providerLabel: generation.providerLabel ?? undefined,
      outputFormat: generation.outputFormat as OutputFormat,
      createdAt: output.createdAt,
      asset: toGeneratedAsset(asset)
    })).filter((item): item is typeof item & GalleryImageItem => Boolean(item.asset))
  };
}

export function deleteGalleryOutput(outputId: string): boolean {
  return deleteGalleryOutputs([outputId]).length > 0;
}

export function deleteGalleryOutputs(outputIds: string[]): string[] {
  const ids = [...new Set(outputIds)];
  const deleted = new Set(cleanupAssets({ kind: "gallery", ids }).deletedOutputIds);
  return ids.filter((id) => deleted.has(id));
}

export function deleteGalleryOutputsByAssetIds(assetIds: string[]): string[] {
  return cleanupAssets({ kind: "canvas", ids: assetIds }).deletedOutputIds;
}

export function deleteUnreferencedAsset(
  assetId: string,
  options: { canvasAssetIds?: string[] } = {}
): DeleteUnreferencedAssetResult {
  const { deletedAssetIds, reason } = cleanupAssets({ kind: "orphan", id: assetId.trim(), canvasIds: options.canvasAssetIds });
  return deletedAssetIds.length ? { deleted: true } : { deleted: false, reason };
}

export function purgeAssetsOutsideGallery(): GalleryAssetPurgeResult {
  const { deletedAssetIds, deletedFileCount } = cleanupAssets({ kind: "purge" });
  return { deletedAssetIds, deletedFileCount };
}

export function getGalleryExportAssets(outputIds: string[]): GalleryExportAsset[] {
  if (outputIds.length === 0) {
    return [];
  }

  const rows = db
    .select({
      outputId: generationOutputs.id,
      assetId: assets.id,
      fileName: assets.fileName,
      mimeType: assets.mimeType
    })
    .from(generationOutputs)
    .innerJoin(assets, eq(generationOutputs.assetId, assets.id))
    .where(and(inArray(generationOutputs.id, outputIds), eq(generationOutputs.status, "succeeded")))
    .all();

  const rowByOutputId = new Map(rows.map((row) => [row.outputId, row]));
  return outputIds.flatMap((outputId) => {
    const row = rowByOutputId.get(outputId);
    return row ? [row] : [];
  });
}

function getDefaultProjectRow(): (typeof projects.$inferSelect) | undefined {
  try {
    return db.select().from(projects).where(eq(projects.id, DEFAULT_PROJECT_ID)).get();
  } catch (error) {
    throw new ProjectStoreUnavailableError("Saved project row could not be read.", error);
  }
}

function getGenerationHistory(): ApiGenerationRecord[] {
  try {
    return readGenerationHistory();
  } catch (error) {
    warnOnce(
      "history-read-fallback",
      `Generation history could not be read; returning an empty history. ${formatErrorSummary(error)}`
    );
    return [];
  }
}

function warnOnce(key: string, message: string): void {
  if (fallbackWarnings.has(key)) {
    return;
  }

  fallbackWarnings.add(key);
  console.warn(message);
}

function formatErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const codeValue = (error as { code?: unknown }).code;
    const code = typeof codeValue === "string" ? `${codeValue}: ` : "";
    return `${code}${error.message}`;
  }

  return String(error);
}

function shouldRejectDestructiveSnapshotSave(currentSnapshotJson: string, nextSnapshotJson: string): boolean {
  return Buffer.byteLength(nextSnapshotJson) <= EMPTY_PROJECT_OVERWRITE_BYTES &&
    Buffer.byteLength(currentSnapshotJson) >= LARGE_PROJECT_SNAPSHOT_BYTES &&
    !hasCanvasContent(nextSnapshotJson);
}

function hasCanvasContent(snapshotJson: string): boolean {
  if (Buffer.byteLength(snapshotJson) >= LARGE_PROJECT_SNAPSHOT_BYTES) return true;
  const store = snapshotStore(parseSnapshot(snapshotJson));
  return !!store && Object.keys(store).some((key) => key.startsWith("shape:") || key.startsWith("asset:"));
}

function snapshotStore(snapshot: unknown): Record<string, unknown> | undefined {
  if (!isRecord(snapshot)) {
    return undefined;
  }

  const document = snapshot.document;
  if (isRecord(document) && isRecord(document.store)) {
    return document.store;
  }

  return isRecord(snapshot.store) ? snapshot.store : undefined;
}

function tryWriteProjectSnapshotBackup(snapshotJson: string, updatedAt: string): void {
  try {
    writeProjectSnapshotBackup(snapshotJson, updatedAt);
  } catch (error) {
    warnOnce("project-snapshot-backup-write-failed", `Project snapshot backup write failed. ${formatErrorSummary(error)}`);
  }

  try {
    pruneProjectSnapshotBackups();
  } catch (error) {
    warnOnce("project-snapshot-backup-prune-failed", `Project snapshot backup prune failed. ${formatErrorSummary(error)}`);
  }
}

function writeProjectSnapshotBackup(snapshotJson: string, updatedAt: string): void {
  if (shouldDelayProjectSnapshotBackup() || !hasCanvasContent(snapshotJson)) return;
  const hash = createHash("sha256").update(snapshotJson).digest("hex");
  if (backupExists(hash)) return;

  const timestamp = safeTimestamp(updatedAt);
  const hashPrefix = hash.slice(0, 16);
  const fileName = `${timestamp}-${hashPrefix}.json.gz`;
  const tempFileName = `.${fileName}.${process.pid}.tmp`;
  const finalPath = join(runtimePaths.projectSnapshotBackupsDir, fileName);
  const tempPath = join(runtimePaths.projectSnapshotBackupsDir, tempFileName);

  writeFileSync(tempPath, gzipSync(snapshotJson));
  renameSync(tempPath, finalPath);
}

function backupExists(hash: string): boolean {
  const hashPrefix = hash.slice(0, 16);
  return readdirSync(runtimePaths.projectSnapshotBackupsDir).some((fileName) =>
    fileName.endsWith(`${hashPrefix}.json.gz`)
  );
}

function shouldDelayProjectSnapshotBackup(): boolean {
  const latestBackup = readProjectSnapshotBackups()[0];
  if (!latestBackup) {
    return false;
  }

  return Date.now() - latestBackup.mtimeMs < PROJECT_SNAPSHOT_BACKUP_MIN_INTERVAL_MS;
}

function pruneProjectSnapshotBackups(): void {
  const backups = readProjectSnapshotBackups();
  let keptCount = 0;
  let keptBytes = 0;

  for (const backup of backups) {
    const keepForRecoveryFloor = keptCount < PROJECT_SNAPSHOT_BACKUP_MIN_COUNT;
    const keepWithinCountLimit = keptCount < PROJECT_SNAPSHOT_BACKUP_COUNT_LIMIT;
    const keepWithinBytesLimit = keptBytes + backup.size <= PROJECT_SNAPSHOT_BACKUP_TOTAL_BYTES_LIMIT;

    if (keepForRecoveryFloor || (keepWithinCountLimit && keepWithinBytesLimit)) {
      keptCount += 1;
      keptBytes += backup.size;
      continue;
    }

    rmSync(backup.filePath, { force: true });
  }
}

function readProjectSnapshotBackups(): ProjectSnapshotBackupFile[] {
  return readdirSync(runtimePaths.projectSnapshotBackupsDir)
    .flatMap((fileName): ProjectSnapshotBackupFile[] => {
      if (!fileName.endsWith(".json.gz")) {
        return [];
      }

      const filePath = join(runtimePaths.projectSnapshotBackupsDir, fileName);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(filePath);
      } catch {
        return [];
      }
      if (!stats.isFile()) {
        return [];
      }

      return [
        {
          filePath,
          fileName,
          mtimeMs: stats.mtimeMs,
          size: stats.size
        }
      ];
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.fileName.localeCompare(left.fileName));
}

function safeTimestamp(value: string): string {
  const date = new Date(value);
  const iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();

  return iso.replace(/[:.]/gu, "-");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
