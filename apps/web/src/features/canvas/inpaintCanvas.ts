import { readPixels, writePixels, type Mask, type Point, type Region } from "./inpaintMask";

type Context = CanvasRenderingContext2D;

// Read back only the stroke bounds. Threshold antialiased edges so preview and PNG agree.
export function syncCanvas(ctx: Context, mask: Mask, action: "restore" | "import" | "stroke" | "export", bounds?: Region) {
  const { x, y, width, height } = bounds ?? { x: 0, y: 0, width: mask.width, height: mask.height };
  const read = action === "import" || action === "stroke";
  const buffer = read ? undefined : ctx.createImageData(width, Math.min(64, height));
  for (let top = y; top < y + height; top += 64) {
    const rows = Math.min(64, y + height - top);
    const region = { x, y: top, width, height: rows };
    const strip = buffer ?? ctx.getImageData(x, top, width, rows);
    if (read) readPixels(mask, region, strip.data, action === "import" ? "png" : "overlay");
    writePixels(mask, region, strip.data, action === "export" ? "png" : "overlay");
    ctx.putImageData(strip, x, top, 0, 0, width, rows);
  }
}

export function beginStroke(ctx: Context, start: Point, diameter: number, erase: boolean) {
  let last = start;
  let left = start.x, right = start.x, top = start.y, bottom = start.y;
  const radius = diameter / 2;
  ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
  ctx.fillStyle = ctx.strokeStyle = "#ff3f69";
  ctx.lineWidth = diameter;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(start.x, start.y, radius, 0, 2 * Math.PI);
  ctx.fill();

  return {
    move(point: Point) {
      if (last.x === point.x && last.y === point.y) return;
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(point.x, point.y);
      ctx.stroke();
      last = point;
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
    },
    finish(mask: Mask) {
      const x = Math.max(0, Math.floor(left - radius));
      const y = Math.max(0, Math.floor(top - radius));
      const width = Math.min(mask.width, Math.ceil(right + radius)) - x;
      const height = Math.min(mask.height, Math.ceil(bottom + radius)) - y;
      const next = { ...mask, bits: mask.bits.slice() };
      syncCanvas(ctx, next, "stroke", { x, y, width, height });
      return next;
    }
  };
}

export function exportMask(ctx: Context, mask: Mask) {
  // toBlob snapshots synchronously. Restore the overlay before the next paint.
  return new Promise<string>((resolve, reject) => {
    try {
      syncCanvas(ctx, mask, "export");
      ctx.canvas.toBlob(blob => {
        if (!blob) return reject(new Error());
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      }, "image/png");
    } finally {
      syncCanvas(ctx, mask, "restore");
    }
  });
}
