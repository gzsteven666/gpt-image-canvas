import type { Hono } from "hono";
import { isImageModel } from "../../domain/contracts.js";
import { getProviderConfig, saveProviderConfig, getSourceConfig, isProviderSourceId } from "../../domain/providers/provider-config.js";
import { getModelCatalog } from "../../infrastructure/providers/model-catalog.js";
import { errorResponse, errorToMessage } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { parseProviderConfigPayload } from "../http/validation.js";

export function registerProviderConfigRoutes(app: Hono): void {
  app.get("/api/provider-config", (c) => c.json(getProviderConfig()));

  app.get("/api/provider-config/:sourceId/models", async (c) => {
    const sourceId = c.req.param("sourceId");
    if (!isProviderSourceId(sourceId)) {
      return c.json(errorResponse("invalid_provider", "Unknown image provider."), 400);
    }
    const config = getSourceConfig(sourceId);
    if (!config) return c.json({ models: [], discovered: false });
    const models = new Set([config.model]);
    if (sourceId === "env-openai") {
      for (const model of (process.env.OPENAI_IMAGE_MODELS ?? "").split(",").map((value) => value.trim()).filter(Boolean)) {
        if (isImageModel(model)) models.add(model);
      }
    }
    const { ids: catalog } = await getModelCatalog(config.baseURL, config.apiKey);
    for (const id of catalog ?? []) {
      if (isImageModel(id) && /^(gpt-image-|dall-e-)/i.test(id)) models.add(id);
    }
    return c.json({ models: [...models], discovered: catalog !== undefined });
  });

  app.put("/api/provider-config", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, 400);
    }

    const parsed = parseProviderConfigPayload(payload.value);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json(saveProviderConfig(parsed.value));
    } catch (error) {
      return c.json(errorResponse("provider_config_error", errorToMessage(error)), 400);
    }
  });
}
