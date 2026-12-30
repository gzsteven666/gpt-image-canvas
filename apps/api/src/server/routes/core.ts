import type { Hono } from "hono";
import { GENERATION_COUNTS, IMAGE_MODELS, IMAGE_QUALITIES, OUTPUT_FORMATS, SIZE_PRESETS, STYLE_PRESETS, type AppConfig } from "../../domain/contracts.js";
import { getConfiguredImageModel } from "../../infrastructure/providers/image-provider.js";
import { readGenerationStats } from "../../domain/generation/stats.js";
import { errorResponse } from "../http/errors.js";

export function registerCoreRoutes(app: Hono): void {
  app.get("/api/health", (c) =>
    c.json({
      status: "ok"
    })
  );

  app.get("/api/generation-stats", (c) => {
    const stats = readGenerationStats(c.req.query());
    if (!stats) return c.json(errorResponse("invalid_request", "Invalid generation statistics filters."), 400);
    return c.json(stats);
  });

  app.get("/api/config", (c) => {
    const configuredModel = getConfiguredImageModel();
    const config: AppConfig = {
      model: configuredModel,
      models: Array.from(new Set([configuredModel, ...IMAGE_MODELS])),
      sizePresets: SIZE_PRESETS,
      stylePresets: STYLE_PRESETS,
      qualities: IMAGE_QUALITIES,
      outputFormats: OUTPUT_FORMATS,
      counts: GENERATION_COUNTS
    };

    return c.json(config);
  });
}
