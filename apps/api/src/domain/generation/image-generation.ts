import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import type {
  AssetMetadataResponse,
  GeneratedAsset,
  GenerationRecord,
  GenerationResponse,
  GenerationStatus,
  ImageSize,
  OutputFormat,
  ReferenceImageInput
} from "../contracts.js";
import { db } from "../../infrastructure/database.js";
import {
  ProviderError,
  unsupportedMaskError,
  type EditImageProviderInput,
  type ImageProvider,
  type ImageProviderInput,
  type ProviderImage,
  type ProviderResult
} from "../../infrastructure/providers/image-provider.js";
import {
  CosAssetStorageAdapter,
  LocalAssetStorageAdapter,
  S3CompatibleAssetStorageAdapter,
  buildCloudObjectKey,
  storageErrorMessage,
  type CosAssetLocation,
  type S3AssetLocation
} from "../../infrastructure/storage/asset-storage.js";
import { runtimePaths } from "../../infrastructure/runtime.js";
import { assets, generationMasks, generationOutputs, generationRecords, generationReferenceAssets } from "../../infrastructure/schema.js";
import { getActiveCloudStorageConfig } from "../storage/storage-config.js";
import { closeGenerationQueue, queueShutdown, recoverInterruptedGenerations, requestImage } from "./generation-queue.js";
import { readGenerationRecord, toGeneratedAsset } from "./records.js";

const MAX_REFERENCE_IMAGE_BYTES = 50 * 1024 * 1024;
const SUPPORTED_REFERENCE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);
const INTERRUPTED_GENERATION_ERROR = "Generation was interrupted by an API restart. Rerun it from history.";
const CANCELLED_GENERATION_ERROR = "This generation was cancelled.";
const localAssetStorage = new LocalAssetStorageAdapter();
const active = new Map<string, AbortController>();
const inFlight = new Set<Promise<unknown>>();

function track<T>(work: Promise<T>): Promise<T> {
  inFlight.add(work);
  return work.finally(() => inFlight.delete(work));
}

export interface StoredAssetFile {
  id: string;
  fileName: string;
  filePath: string;
  mimeType: string;
  cloud?: StoredCloudAssetLocation;
}


type StoredCloudAssetLocation =
  | ({
      provider: "cos";
    } & CosAssetLocation)
  | ({
      provider: "s3";
    } & S3AssetLocation);

type GenerationInput = ImageProviderInput | EditImageProviderInput;

const mimeTypes: Record<OutputFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
};

export { readGenerationRecord as getGenerationRecord };

export function createRunningTextToImageGeneration(input: ImageProviderInput): GenerationRecord {
  queueShutdown.throwIfAborted();
  return createGenerationRecord(input, "running");
}

export async function createRunningReferenceImageGeneration(input: EditImageProviderInput) {
  input = await prepareReferences(input);
  queueShutdown.throwIfAborted();
  return { record: createGenerationRecord(input, "running"), input };
}

export async function beginGeneration(input: GenerationInput, provider: ImageProvider, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if ("mask" in input && input.mask && !provider.supportsMask) throw unsupportedMaskError();
  if ("referenceImages" in input) input = await prepareReferences(input);
  queueShutdown.throwIfAborted();
  signal?.throwIfAborted();
  input = { ...input, providerSourceId: provider.providerSourceId, providerLabel: provider.providerLabel };
  const record = createGenerationRecord(input, "pending");
  return { record, completion: track(executeGeneration(record, input, provider, signal)) };
}

async function runGeneration(input: GenerationInput, provider: ImageProvider, signal?: AbortSignal): Promise<GenerationResponse> {
  const task = await beginGeneration(input, provider, signal);
  const record = await task.completion;
  signal?.throwIfAborted();
  if (record.status === "cancelled") throw new DOMException(CANCELLED_GENERATION_ERROR, "AbortError");
  return { record };
}

export { runGeneration as runTextToImageGeneration, runGeneration as runReferenceImageGeneration };
export { finishGeneration as finishTextToImageGeneration, finishGeneration as finishReferenceImageGeneration };

async function finishGeneration(id: string, input: GenerationInput, provider: ImageProvider, signal?: AbortSignal): Promise<GenerationRecord> {
  queueShutdown.throwIfAborted();
  const record = readGenerationRecord(id);
  if (!record) throw new Error("Generation record not found.");
  return track(executeGeneration(record, input, provider, signal));
}

async function executeGeneration(
  record: GenerationRecord,
  input: GenerationInput,
  provider: ImageProvider,
  parent?: AbortSignal
): Promise<GenerationRecord> {
  const { id } = record;
  if (active.has(id) || (record.status !== "pending" && record.status !== "running")) return record;

  const controller = new AbortController();
  active.set(id, controller);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const single = { ...input, count: 1 };
  const request = () => requestImage(id, provider, signal, () => {
    if (!record.startedAt) {
      record.status = "running";
      record.startedAt = new Date().toISOString();
      db.update(generationRecords).set({ status: "running", startedAt: record.startedAt })
        .where(and(eq(generationRecords.id, id), eq(generationRecords.status, "pending"))).run();
    }
    return "referenceImages" in single ? provider.edit(single, signal) : provider.generate(single, signal);
  });

  const jobs = Array.from({ length: record.count }, (_, index) =>
    generateOutput(id, index, input.outputFormat, request, signal)
  );
  try {
    const outputs = await Promise.all(jobs);
    signal.throwIfAborted();
    const failures = outputs.filter((output) => !output.assetId).length;
    const status = failures === 0 ? "succeeded" : failures === outputs.length ? "failed" : "partial";
    const model = outputs.find((output) => output.model)?.model ?? input.model;
    return completeRecord(id, status, failures ? `${failures} images failed.` : undefined, model);
  } catch (error) {
    const cancelled = signal.aborted;
    controller.abort();
    await Promise.allSettled(jobs);
    queueShutdown.throwIfAborted();
    if (cancelled) return completeRecord(id, "cancelled", CANCELLED_GENERATION_ERROR);
    return completeRecord(id, "failed", errorToMessage(error));
  } finally {
    active.delete(id);
  }
}

export function cancelGenerationRecord(id: string): GenerationRecord | undefined {
  active.get(id)?.abort();
  return completeRecord(id, "cancelled", CANCELLED_GENERATION_ERROR);
}

export function markInterruptedGenerationRecordsFailed(): void {
  for (const controller of active.values()) controller.abort();
  recoverInterruptedGenerations(INTERRUPTED_GENERATION_ERROR);
}

let draining: Promise<void> | undefined;

export function shutdownGenerationTaskManager(): Promise<void> {
  if (draining) return draining;
  closeGenerationQueue();
  for (const controller of active.values()) controller.abort();
  draining = Promise.allSettled(inFlight).then(markInterruptedGenerationRecordsFailed);
  return draining;
}

async function prepareReferences(input: EditImageProviderInput): Promise<EditImageProviderInput> {
  queueShutdown.throwIfAborted();
  const referenceAssetIds = await Promise.all(
    input.referenceImages.map(async (referenceImage, index) => {
      const existingAssetId = persistedReferenceAssetId(input.referenceAssetIds?.[index]);
      if (existingAssetId) {
        return existingAssetId;
      }

      const savedReferenceAsset = await track(saveReferenceImageInput(referenceImage));
      return savedReferenceAsset.id;
    })
  );
  return { ...input, referenceAssetIds, referenceAssetId: referenceAssetIds[0] };
}

function persistedReferenceAssetId(assetId: string | undefined): string | undefined {
  if (!assetId) {
    return undefined;
  }

  for (const candidateAssetId of persistedReferenceAssetIdCandidates(assetId)) {
    const asset = db.select({ id: assets.id }).from(assets).where(eq(assets.id, candidateAssetId)).get();
    if (asset?.id) {
      return asset.id;
    }
  }

  return undefined;
}

function persistedReferenceAssetIdCandidates(assetId: string): string[] {
  const trimmedAssetId = assetId.trim();
  const candidates = [trimmedAssetId];
  const tldrawAssetMatch = /^asset:(.+)$/u.exec(trimmedAssetId);
  if (tldrawAssetMatch?.[1]) {
    candidates.push(tldrawAssetMatch[1]);
  }

  return candidates.filter((candidate, index, values) => candidate && values.indexOf(candidate) === index);
}

export async function saveReferenceImageInput(input: ReferenceImageInput): Promise<GeneratedAsset> {
  const parsed = referenceDataUrlToBytes(input);
  const imageSize = await readImageSize(parsed.bytes);
  if (!imageSize) {
    throw new ProviderError("unsupported_provider_behavior", "Reference image dimensions could not be read.", 400);
  }

  const assetId = stableUploadedAssetId(parsed.bytes);
  const existingAsset = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (existingAsset) {
    return toGeneratedAsset(existingAsset)!;
  }

  const extension = extensionForMimeType(parsed.mimeType);
  const fileName = `${assetId}.${extension}`;
  const relativePath = `assets/${fileName}`;
  const filePath = resolve(runtimePaths.dataDir, relativePath);
  const createdAt = new Date().toISOString();

  await localAssetStorage.putObject({ filePath, bytes: parsed.bytes });
  db.insert(assets)
    .values({
      id: assetId,
      fileName,
      relativePath,
      mimeType: parsed.mimeType,
      width: imageSize.width,
      height: imageSize.height,
      createdAt
    })
    .onConflictDoNothing({ target: assets.id })
    .run();

  return {
    id: assetId,
    url: `/api/assets/${assetId}`,
    fileName,
    mimeType: parsed.mimeType,
    width: imageSize.width,
    height: imageSize.height
  };
}

function stableUploadedAssetId(bytes: Buffer): string {
  return `uploaded-${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}`;
}

function referenceDataUrlToBytes(input: ReferenceImageInput): { bytes: Buffer; mimeType: string } {
  const match = /^data:([^;,]+);base64,(.+)$/u.exec(input.dataUrl);
  if (!match) {
    throw new ProviderError("unsupported_provider_behavior", "参考图像格式不受支持。", 400);
  }

  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_REFERENCE_MIME_TYPES.has(mimeType)) {
    throw new ProviderError("unsupported_provider_behavior", "参考图像必须是 PNG、JPEG 或 WebP 格式。", 400);
  }

  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > MAX_REFERENCE_IMAGE_BYTES) {
    throw new ProviderError("unsupported_provider_behavior", "参考图像不能超过 50MB。", 400);
  }

  return {
    bytes,
    mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType
  };
}

function extensionForMimeType(mimeType: string): string {
  return mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1] || "png";
}

export function getStoredAssetFile(assetId: string): StoredAssetFile | undefined {
  const asset = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (!asset) {
    return undefined;
  }

  const filePath = resolve(runtimePaths.dataDir, asset.relativePath);
  if (!isInsideDirectory(filePath, runtimePaths.assetsDir)) {
    return undefined;
  }

  return {
    id: asset.id,
    fileName: asset.fileName,
    filePath,
    mimeType: asset.mimeType,
    cloud: toCloudAssetLocation(asset)
  };
}

export async function readStoredAsset(assetId: string): Promise<{ file: StoredAssetFile; bytes: Buffer } | undefined> {
  const file = getStoredAssetFile(assetId);
  if (!file) {
    return undefined;
  }

  try {
    return {
      file,
      bytes: await localAssetStorage.getObject({ filePath: file.filePath })
    };
  } catch {
    const bytes = await readCloudAsset(file.cloud);
    if (!bytes) {
      return undefined;
    }

    const current = getStoredAssetFile(assetId);
    if (!current || current.filePath !== file.filePath || current.cloud?.key !== file.cloud?.key) return undefined;
    try {
      await localAssetStorage.restoreObject({ filePath: file.filePath, bytes });
    } catch {
      const newer = await localAssetStorage.getObject({ filePath: file.filePath }).catch(() => undefined);
      if (newer) return { file: current, bytes: newer };
    }
    return { file, bytes };
  }
}

export async function readStoredAssetMetadata(assetId: string): Promise<AssetMetadataResponse | undefined> {
  const asset = await readStoredAsset(assetId);
  if (!asset) {
    return undefined;
  }

  const size = await readImageSize(asset.bytes);
  if (!size) {
    return undefined;
  }

  const generation = db.select({ id: generationRecords.id, model: generationRecords.model }).from(generationOutputs)
    .innerJoin(generationRecords, eq(generationRecords.id, generationOutputs.generationId))
    .where(eq(generationOutputs.assetId, assetId)).get();
  return {
    id: asset.file.id,
    generationId: generation?.id,
    model: generation?.model ?? null,
    width: size.width,
    height: size.height
  };
}

async function generateOutput(
  generationId: string,
  outputIndex: number,
  format: OutputFormat,
  request: () => Promise<ProviderResult>,
  signal: AbortSignal
) {
  let saved: Awaited<ReturnType<typeof saveProviderImage>> | undefined;
  let model: string | undefined;
  let error: string | undefined;
  try {
    const result = await request();
    signal.throwIfAborted();
    const image = result.images[0];
    if (!image) throw new ProviderError("unsupported_provider_behavior", "上游图像服务没有返回图像结果。", 502);
    saved = await saveProviderImage(image, format, signal);
    model = result.model;
  } catch (cause) {
    signal.throwIfAborted();
    error = errorToMessage(cause);
  }

  const asset = saved?.asset;
  try {
    signal.throwIfAborted();
    db.transaction((tx) => {
      if (asset) tx.insert(assets).values(asset).run();
      tx.insert(generationOutputs).values({
        id: randomUUID(), generationId, outputIndex,
        status: asset ? "succeeded" : "failed",
        assetId: asset?.id, error, createdAt: new Date().toISOString()
      }).run();
    });
  } catch (cause) {
    if (saved) await localAssetStorage.deleteObject({ filePath: saved.filePath });
    throw cause;
  }
  if (saved?.cloud && asset?.cloudObjectKey) {
    const location = { key: asset.cloudObjectKey, bytes: saved.bytes, mimeType: asset.mimeType };
    let fields: Partial<typeof assets.$inferInsert>;
    try {
      const storage = saved.cloud.provider === "cos"
        ? new CosAssetStorageAdapter(saved.cloud.config)
        : new S3CompatibleAssetStorageAdapter(saved.cloud.config);
      const result = await storage.putObject(location);
      fields = { cloudStatus: "uploaded", cloudUploadedAt: new Date().toISOString(), cloudEtag: result.etag, cloudRequestId: result.requestId };
    } catch (cause) {
      fields = { cloudStatus: "failed", cloudError: storageErrorMessage(cause) };
    }
    db.update(assets).set(fields).where(eq(assets.id, asset.id)).run();
  }
  return { assetId: asset?.id, model };
}

async function saveProviderImage(image: ProviderImage, format: OutputFormat, signal: AbortSignal) {
  const id = randomUUID();
  const fileName = `${id}.${format === "jpeg" ? "jpg" : format}`;
  const relativePath = `assets/${fileName}`;
  const filePath = resolve(runtimePaths.dataDir, relativePath);
  const bytes = Buffer.from(image.b64Json, "base64");
  const size = await readImageSize(bytes);
  if (!size) throw new ProviderError("unsupported_provider_behavior", "Generated image dimensions could not be read.", 502);

  signal.throwIfAborted();
  const createdAt = new Date().toISOString();
  const cloud = getActiveCloudStorageConfig();
  const asset = {
    id, fileName, relativePath, mimeType: mimeTypes[format], createdAt, ...size,
    cloudProvider: cloud?.provider, cloudBucket: cloud?.config.bucket, cloudRegion: cloud?.config.region,
    cloudObjectKey: cloud && buildCloudObjectKey(cloud.config.keyPrefix, fileName, createdAt),
    cloudStatus: cloud && "pending",
    cloudEndpoint: cloud?.provider === "s3" ? cloud.config.endpoint : undefined,
    cloudForcePathStyle: cloud?.provider === "s3" ? Number(cloud.config.forcePathStyle) : null
  };
  await localAssetStorage.putObject({ filePath, bytes });
  return { asset, cloud, bytes, filePath };
}

async function readImageSize(bytes: Buffer): Promise<ImageSize | undefined> {
  try {
    const metadata = await sharp(bytes).metadata();
    if (!metadata.width || !metadata.height) {
      return undefined;
    }

    return {
      width: metadata.width,
      height: metadata.height
    };
  } catch {
    return undefined;
  }
}

function createGenerationRecord(input: GenerationInput, status: "pending" | "running"): GenerationRecord {
  const id = input.clientRequestId ?? randomUUID();
  const createdAt = new Date().toISOString();
  const references = "referenceImages" in input ? input.referenceAssetIds ?? [] : [];
  db.transaction((tx) => {
    const inserted = tx.insert(generationRecords).values({
      id,
      mode: "referenceImages" in input ? "edit" : "generate",
      prompt: input.originalPrompt,
      effectivePrompt: input.prompt,
      presetId: input.presetId,
      width: input.size.width,
      height: input.size.height,
      quality: input.quality,
      model: input.model,
      providerSourceId: input.providerSourceId,
      providerLabel: input.providerLabel,
      outputFormat: input.outputFormat,
      count: input.count,
      status,
      referenceAssetId: references[0],
      createdAt,
      startedAt: status === "running" ? createdAt : null
    }).onConflictDoNothing({ target: generationRecords.id }).run();
    if (inserted.changes && "mask" in input && input.mask) {
      tx.insert(generationMasks).values({ generationId: id, png: input.mask }).run();
    }
    if (inserted.changes && references.length) {
      tx.insert(generationReferenceAssets).values(
        references.map((assetId, position) => ({ generationId: id, assetId, position, createdAt }))
      ).run();
    }
  });
  return readGenerationRecord(id)!;
}

function completeRecord(
  id: string,
  status: Exclude<GenerationStatus, "pending" | "running">,
  error?: string,
  model?: string
): GenerationRecord {
  db.update(generationRecords)
    .set({ status, error: error ?? null, model, completedAt: new Date().toISOString() })
    .where(and(eq(generationRecords.id, id), inArray(generationRecords.status, ["pending", "running"])))
    .run();
  return readGenerationRecord(id)!;
}


async function readCloudAsset(location: StoredCloudAssetLocation | undefined): Promise<Buffer | undefined> {
  const active = getActiveCloudStorageConfig();
  if (!location || !active || location.provider !== active.provider) {
    return undefined;
  }

  try {
    if (active.provider === "cos" && location.provider === "cos") {
      return await new CosAssetStorageAdapter(active.config).getObject(location);
    }

    if (active.provider !== "s3" || location.provider !== "s3") {
      return undefined;
    }

    return await new S3CompatibleAssetStorageAdapter({
      ...active.config,
      bucket: location.bucket,
      region: location.region,
      endpoint: location.endpoint,
      forcePathStyle: location.forcePathStyle
    }).getObject(location);
  } catch {
    return undefined;
  }
}

function toCloudAssetLocation(asset: typeof assets.$inferSelect): StoredCloudAssetLocation | undefined {
  if (
    (asset.cloudProvider !== "cos" && asset.cloudProvider !== "s3") ||
    asset.cloudStatus !== "uploaded" ||
    !asset.cloudBucket ||
    !asset.cloudRegion ||
    !asset.cloudObjectKey
  ) {
    return undefined;
  }

  if (asset.cloudProvider === "cos") {
    return {
      provider: "cos",
      bucket: asset.cloudBucket,
      region: asset.cloudRegion,
      key: asset.cloudObjectKey
    };
  }

  if (!asset.cloudEndpoint) {
    return undefined;
  }

  return {
    provider: "s3",
    bucket: asset.cloudBucket,
    region: asset.cloudRegion,
    key: asset.cloudObjectKey,
    endpoint: asset.cloudEndpoint,
    forcePathStyle: asset.cloudForcePathStyle === 1
  };
}

function errorToMessage(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return "图像生成失败，请重试。";
  return error.message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/giu, "sk-[redacted]")
    .replace(/(\b(?:api[-_ ]?key|access[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/giu, "$1[redacted]")
    .trim()
    .slice(0, 1200);
}

function isInsideDirectory(filePath: string, directory: string): boolean {
  const localPath = relative(directory, filePath);
  return Boolean(localPath) && !localPath.startsWith("..") && !isAbsolute(localPath);
}
