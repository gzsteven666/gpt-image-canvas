import { desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { GeneratedAsset, GenerationRecord, GenerationOutput } from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import { assets, generationMasks, generationOutputs, generationRecords, generationReferenceAssets } from "../../infrastructure/schema.js";

export function readGenerationMask(id: string): Buffer | undefined {
  return db.select({ png: generationMasks.png }).from(generationMasks).where(eq(generationMasks.generationId, id)).get()?.png;
}

export function readGenerationRecord(id: string): GenerationRecord | undefined {
  return hydrate(db.select().from(generationRecords).where(eq(generationRecords.id, id)).all())[0];
}

export function readGenerationHistory(): GenerationRecord[] {
  const newest = [desc(generationRecords.createdAt), sql`rowid desc`];
  const active = ["pending", "running"];
  const recent = db.select({ id: generationRecords.id }).from(generationRecords)
    .where(notInArray(generationRecords.status, active)).orderBy(...newest).limit(20);
  return hydrate(db.select().from(generationRecords).where(or(
    inArray(generationRecords.id, recent), inArray(generationRecords.status, active)
  )).orderBy(...newest).all());
}

function hydrate(records: (typeof generationRecords.$inferSelect)[]): GenerationRecord[] {
  if (!records.length) return [];
  const ids = records.map((record) => record.id);
  const outputs = db.select({ output: generationOutputs, asset: assets }).from(generationOutputs)
    .leftJoin(assets, eq(assets.id, generationOutputs.assetId))
    .where(inArray(generationOutputs.generationId, ids))
    .orderBy(generationOutputs.outputIndex, sql`generation_outputs.rowid`).all();
  const references = db.select().from(generationReferenceAssets)
    .where(inArray(generationReferenceAssets.generationId, ids))
    .orderBy(generationReferenceAssets.position).all();
  const masked = new Set(db.select({ id: generationMasks.generationId }).from(generationMasks)
    .where(inArray(generationMasks.generationId, ids)).all().map((row) => row.id));
  const outputsById = Map.groupBy(outputs, ({ output }) => output.generationId);
  const referencesById = Map.groupBy(references, (reference) => reference.generationId);

  return records.map((row) => {
    const referenceAssetIds = referencesById.get(row.id)?.map((ref) => ref.assetId)
      ?? (row.referenceAssetId ? [row.referenceAssetId] : undefined);
    return {
      id: row.id,
      mode: row.mode as GenerationRecord["mode"],
      prompt: row.prompt,
      effectivePrompt: row.effectivePrompt,
      presetId: row.presetId,
      size: { width: row.width, height: row.height },
      quality: row.quality as GenerationRecord["quality"],
      model: row.model ?? undefined,
      providerSourceId: row.providerSourceId ?? undefined,
      providerLabel: row.providerLabel ?? undefined,
      outputFormat: row.outputFormat as GenerationRecord["outputFormat"],
      count: row.count,
      status: row.status as GenerationRecord["status"],
      error: row.error ?? undefined,
      referenceAssetIds,
      referenceAssetId: referenceAssetIds?.[0],
      hasMask: masked.has(row.id) || undefined,
      createdAt: row.createdAt,
      startedAt: row.startedAt ?? undefined,
      completedAt: row.completedAt ?? undefined,
      outputs: (outputsById.get(row.id) ?? []).map(({ output, asset }, index) => ({
        id: output.id,
        outputIndex: output.outputIndex ?? index,
        status: output.status as GenerationOutput["status"],
        asset: toGeneratedAsset(asset ?? undefined),
        error: output.error ?? undefined
      }))
    };
  });
}

export function toGeneratedAsset(asset: (typeof assets.$inferSelect) | undefined): GeneratedAsset | undefined {
  if (!asset) {
    return undefined;
  }

  return {
    id: asset.id,
    url: `/api/assets/${asset.id}`,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    cloud:
      (asset.cloudProvider === "cos" || asset.cloudProvider === "s3") && (asset.cloudStatus === "uploaded" || asset.cloudStatus === "failed")
        ? {
            provider: asset.cloudProvider,
            status: asset.cloudStatus,
            lastError: asset.cloudError ?? undefined,
            uploadedAt: asset.cloudUploadedAt ?? undefined
          }
        : undefined
  };
}
