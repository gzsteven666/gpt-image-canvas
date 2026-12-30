import { crc32 } from "node:zlib";
import sharp from "sharp";
import type { ReferenceImageInput } from "../../domain/contracts.js";
import { readStoredAsset } from "../../domain/generation/image-generation.js";
import { errorResponse, type ParseResult } from "./errors.js";

const MAX_MASK_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_SIDE = 8192;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_PNG_CHUNKS = 65_536;
const decodeOptions = { limitInputPixels: 16_777_216, failOn: "warning" } as const;

function invalid(message: string): ParseResult<never> {
  return { ok: false, error: errorResponse("invalid_mask", message) };
}

// Decoders may tolerate CRC errors or a truncated IEND. Bound work even for empty chunks.
function validPngChunks(bytes: Buffer): boolean {
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  let offset = PNG_SIGNATURE.length;
  for (let i = 0; i < MAX_PNG_CHUNKS && offset + 12 <= bytes.length; i++) {
    const length = bytes.readUInt32BE(offset);
    const crcOffset = offset + 8 + length;
    if (crcOffset + 4 > bytes.length) return false;
    if (crc32(bytes.subarray(offset + 4, crcOffset)) !== bytes.readUInt32BE(crcOffset)) return false;
    if (bytes.toString("latin1", offset + 4, offset + 8) === "IEND") {
      return length === 0 && crcOffset + 4 === bytes.length;
    }
    offset = crcOffset + 4;
  }
  return false;
}

function decode(dataUrl: string, limit: number) {
  const header = /^data:image\/(png|jpe?g|webp);base64,/iu.exec(dataUrl);
  if (!header || dataUrl.length - header[0].length > 4 * Math.ceil(limit / 3)) return;
  const encoded = dataUrl.slice(header[0].length);
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== encoded) return;
  const format = header[1].toLowerCase().replace("jpg", "jpeg");
  if (format === "png" && !validPngChunks(bytes)) return;
  return { bytes, format };
}

export async function parseEditMask(
  mask: unknown, reference: ReferenceImageInput, suppliedAssetId?: string
): Promise<ParseResult<{ mask: Buffer; orientedReference?: ReferenceImageInput }>> {
  const png = mask && typeof mask === "object" && "dataUrl" in mask && typeof mask.dataUrl === "string"
    ? decode(mask.dataUrl, MAX_MASK_BYTES - 1) : undefined;
  if (png?.format !== "png") return invalid("蒙版必须是小于 4 MiB 的 PNG 图片。");
  const source = decode(reference.dataUrl, MAX_SOURCE_BYTES);
  if (!source) return invalid("原图必须是 50 MiB 以内的 PNG、JPEG 或 WebP 图片。");

  let orientedReference: ReferenceImageInput | undefined;
  try {
    const layer = sharp(png.bytes, decodeOptions);
    const info = await layer.metadata();
    if (info.format !== "png" || !info.hasAlpha || (info.pages ?? 1) !== 1) {
      return invalid("蒙版必须是带透明通道的单帧 PNG 图片。");
    }
    if (info.width > MAX_SIDE || info.height > MAX_SIDE) return invalid("蒙版宽高不能超过 8192 像素。");
    const image = sharp(source.bytes, decodeOptions);
    const original = await image.metadata();
    if (original.format !== source.format || (original.pages ?? 1) !== 1) {
      return invalid("重绘需要一张有效的静态原图。");
    }
    if (info.width !== original.autoOrient.width || info.height !== original.autoOrient.height) {
      return invalid("蒙版尺寸必须与原图一致。");
    }
    // Check native channel values so a nonzero 16-bit alpha never rounds to zero.
    const alpha = (await layer.stats()).channels.at(-1);
    if (alpha?.min !== 0) return invalid("请在蒙版上标出需要重绘的全透明区域。");
    if (alpha.max === 0) return invalid("蒙版不能覆盖整张原图，请保留部分区域。");
    if (original.orientation && original.orientation > 1 && original.orientation <= 8) {
      const bytes = await image.autoOrient().toBuffer();
      if (bytes.length > MAX_SOURCE_BYTES) return invalid("调整方向后的原图不能超过 50 MiB。");
      orientedReference = { ...reference, dataUrl: `data:image/${source.format};base64,${bytes.toString("base64")}` };
    } else {
      // Reading metadata alone accepts images with truncated pixel data.
      await image.resize(1, 1, { fit: "fill" }).raw().toBuffer();
    }
  } catch {
    return invalid("原图或蒙版无法解码，或超过 16,777,216 像素。");
  }

  if (suppliedAssetId) {
    const stored = await readStoredAsset(suppliedAssetId);
    if (!stored?.bytes.equals(source.bytes)) return invalid("提交的原图与已保存的参考图像不一致。");
  }
  return { ok: true, value: { mask: png.bytes, orientedReference } };
}
