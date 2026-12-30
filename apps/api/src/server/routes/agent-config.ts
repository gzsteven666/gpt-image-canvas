import type { Hono } from "hono";
import { getAgentLlmConfig, getUsableAgentLlmConfig, saveAgentLlmConfig } from "../../domain/agent/config.js";
import { getModelCatalog } from "../../infrastructure/providers/model-catalog.js";
import { errorResponse, errorToMessage } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { parseAgentLlmConfigPayload } from "../http/validation.js";

// Compatible APIs do not consistently publish capabilities. Keep custom chat aliases selectable.
const visualModel = /(?:^|-)(?:images?\d*|imagen\d*|imagine|dall-?e|stable-?diffusion\d*|flux\d*|midjourney|nano-?banana|videos?|veo\d*|sora\d*)(?:$|-)/i;
const utilityModel = /(?:^|-)(?:embeddings?|rerank(?:er)?|moderation|transcribe|tts|whisper|realtime|audio)(?:$|-)/i;

function isChatCandidate(id: string): boolean {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/.test(id)) return false;
  const normalized = id.replace(/[._:/@+]+/g, "-");
  return !visualModel.test(normalized) && !utilityModel.test(normalized);
}

export function registerAgentConfigRoutes(app: Hono): void {
  app.get("/api/agent-config", (c) => c.json(getAgentLlmConfig()));

  app.get("/api/agent-config/models", async (c) => {
    c.header("Cache-Control", "no-store");
    const config = getUsableAgentLlmConfig();
    if (!config) return c.json({ models: [], discovered: false });
    const { ids, unauthorized } = await getModelCatalog(config.baseUrl, config.apiKey);
    const chatModels = (ids ?? []).filter(isChatCandidate);
    return c.json({ models: [...new Set([config.model, ...chatModels])], discovered: chatModels.length > 0, unauthorized });
  });

  app.put("/api/agent-config", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, 400);
    }

    const parsed = parseAgentLlmConfigPayload(payload.value);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json(saveAgentLlmConfig(parsed.value));
    } catch (error) {
      return c.json(errorResponse("agent_config_error", errorToMessage(error)), 400);
    }
  });
}
