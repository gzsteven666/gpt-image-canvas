import type { Hono } from "hono";
import { getGenerationQueue, queueShutdown, setGenerationQueue } from "../../domain/generation/generation-queue.js";
import {
  cancelGenerationTask,
  initializeGenerationTaskManager,
  readGenerationTaskRecord,
  startReferenceImageGenerationTask,
  startTextToImageGenerationTask
} from "../../domain/generation/generation-tasks.js";
import { readGenerationMask } from "../../domain/generation/records.js";
import { ProviderError } from "../../infrastructure/providers/image-provider.js";
import { errorResponse, providerErrorJson } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { parseBaseImagePayload, parseEditPayload, parseGeneratePayload } from "../http/validation.js";

export function registerImageRoutes(app: Hono): void {
  initializeGenerationTaskManager();

  app.use("/api/images/*", async (c, next) => {
    if (queueShutdown.aborted) return providerErrorJson(c, queueShutdown.reason);
    await next();
  });

  app.get("/api/generation-queue", (c) => c.json(getGenerationQueue()));

  app.put("/api/generation-queue", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) return c.json(payload.error, 400);
    const body = payload.value;
    const concurrency = body && typeof body === "object" && "concurrency" in body ? body.concurrency : undefined;
    if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      return c.json(errorResponse("invalid_request", "Concurrency must be an integer from 1 to 4."), 400);
    }
    return c.json(setGenerationQueue(concurrency));
  });

  app.post("/api/images/generate", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, 400);
    }

    const parsed = parseGeneratePayload(payload.value);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json({ record: await startTextToImageGenerationTask(parsed.value) });
    } catch (error) {
      if (error instanceof ProviderError) {
        return providerErrorJson(c, error);
      }

      throw error;
    }
  });

  app.post("/api/images/edit", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      return c.json(payload.error, 400);
    }

    const base = parseBaseImagePayload(payload.value);
    if (!base.ok) return c.json(base.error, 400);
    if (base.value.clientRequestId) {
      const record = readGenerationTaskRecord(base.value.clientRequestId);
      if (record) return c.json({ record });
    }
    const parsed = await parseEditPayload(payload.value, base);
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }

    try {
      return c.json({ record: await startReferenceImageGenerationTask(parsed.value) });
    } catch (error) {
      if (error instanceof ProviderError) {
        return providerErrorJson(c, error);
      }

      throw error;
    }
  });

  app.get("/api/generations/:id", (c) => {
    const generationId = c.req.param("id").trim();
    const record = generationId ? readGenerationTaskRecord(generationId) : undefined;
    if (!record) {
      return c.json(errorResponse("not_found", "Generation record not found."), 404);
    }

    return c.json({ record });
  });

  app.get("/api/generations/:id/mask", (c) => {
    const png = readGenerationMask(c.req.param("id").trim());
    if (!png) return c.json(errorResponse("not_found", "Generation mask not found."), 404);
    return c.body(new Uint8Array(png), 200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
  });

  app.post("/api/generations/:id/cancel", (c) => {
    const generationId = c.req.param("id").trim();
    const record = generationId ? cancelGenerationTask(generationId) : undefined;
    if (!record) {
      return c.json(errorResponse("not_found", "Generation record not found."), 404);
    }

    return c.json({ record });
  });
}
