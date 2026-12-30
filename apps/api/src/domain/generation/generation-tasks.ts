import type { GenerationRecord } from "../contracts.js";
import { createConfiguredImageProvider } from "../providers/image-provider-selection.js";
import { unsupportedMaskError, type EditImageProviderInput, type ImageProviderInput } from "../../infrastructure/providers/image-provider.js";
import { beginGeneration, markInterruptedGenerationRecordsFailed } from "./image-generation.js";
import { generationRetryAt, queueShutdown } from "./generation-queue.js";
import { readGenerationRecord } from "./records.js";

export {
  cancelGenerationRecord as cancelGenerationTask,
  shutdownGenerationTaskManager
} from "./image-generation.js";

let initialized = false;

export function initializeGenerationTaskManager(): void {
  if (initialized) return;
  markInterruptedGenerationRecordsFailed();
  initialized = true;
}

async function startGenerationTask(input: ImageProviderInput | EditImageProviderInput): Promise<GenerationRecord> {
  queueShutdown.throwIfAborted();
  if (input.clientRequestId) {
    const existing = readGenerationTaskRecord(input.clientRequestId);
    if (existing) return existing;
  }

  if ("mask" in input && input.mask && input.providerSourceId === "codex") throw unsupportedMaskError();
  const provider = await createConfiguredImageProvider(queueShutdown, input.providerSourceId);
  const { record, completion } = await beginGeneration(input, provider);
  void completion.catch((error) => {
    if (error !== queueShutdown.reason) console.error("Failed to persist image generation status.");
  });
  record.retryAt = generationRetryAt(record.id);
  return record;
}

export { startGenerationTask as startTextToImageGenerationTask, startGenerationTask as startReferenceImageGenerationTask };

export function readGenerationTaskRecord(id: string): GenerationRecord | undefined {
  const record = readGenerationRecord(id);
  if (record?.status === "pending" || record?.status === "running") record.retryAt = generationRetryAt(id);
  return record;
}
