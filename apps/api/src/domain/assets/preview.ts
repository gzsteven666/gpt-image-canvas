import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import sharp from "sharp";
import { getStoredAssetFile, readStoredAsset, type StoredAssetFile } from "../generation/image-generation.js";
import { runtimePaths } from "../../infrastructure/runtime.js";

const PREVIEW_WIDTHS = [256, 512, 1024];
const MAX_PREVIEW_WIDTH = PREVIEW_WIDTHS[PREVIEW_WIDTHS.length - 1];

export type PreviewWidthResult =
  | {
      ok: true;
      width: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export interface StoredAssetPreview {
  bytes: Buffer;
  width: number;
  etag: string;
}

const inFlight = new Map<string, Promise<StoredAssetPreview | undefined>>();

export function parsePreviewWidth(value: string | undefined): PreviewWidthResult {
  const requestedWidth = value && /^\d+$/u.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(requestedWidth)) {
    return {
      ok: false,
      code: "invalid_width",
      message: "Preview width must be an integer."
    };
  }

  if (requestedWidth < 1 || requestedWidth > MAX_PREVIEW_WIDTH) {
    return {
      ok: false,
      code: "invalid_width",
      message: `Preview width must be between 1 and ${MAX_PREVIEW_WIDTH}.`
    };
  }

  return {
    ok: true,
    width: PREVIEW_WIDTHS.find((width) => width >= requestedWidth) ?? MAX_PREVIEW_WIDTH
  };
}

export async function readStoredAssetPreview(assetId: string, width: number): Promise<StoredAssetPreview | undefined> {
  const file = getStoredAssetFile(assetId);
  if (!file || !PREVIEW_WIDTHS.includes(width)) {
    return undefined;
  }

  const [local, cacheable] = await Promise.all([
    isLocalDirectory(dirname(file.filePath)),
    isLocalDirectory(runtimePaths.assetPreviewsDir)
  ]);
  if (!local) {
    return undefined;
  }

  const source = await statSource(file.filePath);
  if (source && !source.isFile()) {
    return undefined;
  }

  if (!source || !cacheable) {
    return loadPreview(file, width, source);
  }

  const path = previewPath(file.id, file.filePath, source, width);
  const pending = inFlight.get(path);
  if (pending) {
    return pending;
  }
  const task = loadPreview(file, width, source, path).finally(() => {
    inFlight.delete(path);
  });
  inFlight.set(path, task);
  return task;
}

function statSource(path: string) {
  return lstat(path, { bigint: true }).catch(() => undefined);
}

async function loadPreview(
  file: StoredAssetFile,
  width: number,
  source: BigIntStats | undefined,
  path?: string
): Promise<StoredAssetPreview | undefined> {
  let bytes = path ? await readCachedPreview(path) : undefined;
  if (!bytes) {
    const asset = await readStoredAsset(file.id);
    if (!asset || asset.file.filePath !== file.filePath) {
      return undefined;
    }
    bytes = await sharp(asset.bytes)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ effort: 4, quality: 78 })
      .toBuffer();
    if (path) {
      await cachePreview(path, bytes);
    }
  }

  const current = await statSource(file.filePath);
  const version = current && fileVersion(current);
  const changed = source && version !== fileVersion(source);
  if (changed || getStoredAssetFile(file.id)?.filePath !== file.filePath) {
    if (path) {
      await rm(path, { force: true });
    }
    return undefined;
  }
  const digest = createHash("sha256")
    .update(`${width}:${version ?? ""}\0`)
    .update(bytes)
    .digest("base64url");
  return { bytes, width, etag: `"${digest}"` };
}

async function isLocalDirectory(path: string): Promise<boolean> {
  try {
    if (dirname(path) === runtimePaths.dataDir) {
      return (await lstat(path)).isDirectory();
    }
    return !relative(path, await realpath(path));
  } catch {
    return false;
  }
}

function fileVersion({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

function previewPath(id: string, path: string, stat: BigIntStats, width: number): string {
  const version = createHash("sha256").update([id, path, fileVersion(stat)].join("\0")).digest("hex");
  const prefix = id.replace(/[^a-zA-Z0-9_-]/gu, "_");
  return join(runtimePaths.assetPreviewsDir, `${prefix}-${width}-${version}.webp`);
}

async function readCachedPreview(path: string): Promise<Buffer | undefined> {
  try {
    if (!(await lstat(path)).isFile()) {
      return undefined;
    }
    const bytes = await readFile(path);
    if (
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP" &&
      bytes.readUInt32LE(4) + 8 === bytes.length &&
      (await sharp(bytes).metadata()).format === "webp"
    ) {
      return bytes;
    }
  } catch {
    return undefined;
  }
}

async function cachePreview(path: string, bytes: Buffer): Promise<void> {
  const temp = join(runtimePaths.assetPreviewsDir, randomUUID());
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    if (!(await readCachedPreview(path))?.equals(bytes)) {
      throw error;
    }
  }
}
