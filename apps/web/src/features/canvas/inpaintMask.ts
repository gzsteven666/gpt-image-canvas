export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export type Region = Point & Size;

export function supportedSize({ width, height }: Size) {
  return Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= 4096 && height <= 4096;
}

export function imagePoint(event: { clientX: number; clientY: number }, rect: Size & { left: number; top: number }, size: Size): Point {
  return {
    x: (event.clientX - rect.left) * size.width / rect.width,
    y: (event.clientY - rect.top) * size.height / rect.height
  };
}

export function emptyMask({ width, height }: Size) {
  return { width, height, bits: new Uint8Array(Math.ceil(width * height / 8)), count: 0 };
}

export type Mask = ReturnType<typeof emptyMask>;

// One bit per selected pixel. Only a strip of the canvas needs RGBA storage.
export function readPixels(mask: Mask, region: Region, rgba: Uint8ClampedArray, source: "overlay" | "png") {
  let alpha = 3;
  for (let y = region.y; y < region.y + region.height; y++) {
    let i = y * mask.width + region.x;
    for (let x = 0; x < region.width; x++, i++, alpha += 4) {
      const selected = source === "png" ? rgba[alpha] < 128 : rgba[alpha] >= 128;
      const bit = 1 << (i & 7);
      if (selected !== Boolean(mask.bits[i >> 3] & bit)) {
        mask.bits[i >> 3] ^= bit;
        mask.count += selected ? 1 : -1;
      }
    }
  }
}

export function writePixels(mask: Mask, region: Region, rgba: Uint8ClampedArray, target: "overlay" | "png") {
  const overlay = target === "overlay";
  let offset = 0;
  for (let y = region.y; y < region.y + region.height; y++) {
    let i = y * mask.width + region.x;
    for (let x = 0; x < region.width; x++, i++) {
      const selected = Boolean(mask.bits[i >> 3] & (1 << (i & 7)));
      rgba[offset++] = 255;
      rgba[offset++] = overlay ? 63 : 255;
      rgba[offset++] = overlay ? 105 : 255;
      rgba[offset++] = selected === overlay ? 255 : 0;
    }
  }
}

export function coverage(mask: Mask) {
  if (!mask.count) return "empty";
  return mask.count === mask.width * mask.height ? "full" : "partial";
}

export interface MaskHistory {
  past: Mask[];
  current: Mask;
  future: Mask[];
}

export function commit(history: MaskHistory, next: Mask): MaskHistory {
  const { current, past } = history;
  if (current.count === next.count && current.bits.every((byte, i) => byte === next.bits[i])) return history;
  const limit = Math.min(40, Math.floor(16 * 1024 * 1024 / next.bits.length));
  return { past: [...past, current].slice(-limit), current: next, future: [] };
}

export function step(history: MaskHistory, direction: "undo" | "redo"): MaskHistory {
  const { current, past, future } = history;
  if (direction === "undo") {
    return past.length ? { past: past.slice(0, -1), current: past[past.length - 1], future: [current, ...future] } : history;
  }
  return future.length ? { past: [...past, current], current: future[0], future: future.slice(1) } : history;
}
