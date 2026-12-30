import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../infrastructure/database.js";
import { generationOutputs, generationQueueSettings, generationRecords } from "../../infrastructure/schema.js";
import { ProviderError, type ImageProvider, type ProviderResult } from "../../infrastructure/providers/image-provider.js";

interface QueuedImage {
  generationId: string;
  source: string;
  notBefore: number;
  start(): Promise<void>;
}

const retryDelays = [1500, 4000];
const waiting = new Set<QueuedImage>();
const cooldowns = new Map<string, number>();
const shutdown = new AbortController();
export const queueShutdown = shutdown.signal;
let concurrency = db.select().from(generationQueueSettings).get()!.concurrency;
let active = 0;
let wakeup: NodeJS.Timeout | undefined;

export function closeGenerationQueue(): void {
  clearTimeout(wakeup);
  shutdown.abort(new ProviderError("upstream_failure", "Image generation is shutting down.", 503));
}


export function recoverInterruptedGenerations(error: string): void {
  const now = new Date().toISOString();
  db.transaction((tx) => {
    const interrupted = tx.select({
      id: generationRecords.id, count: generationRecords.count, deleted: generationRecords.deletedSlots
    })
      .from(generationRecords).where(inArray(generationRecords.status, ["pending", "running"])).all();
    for (const { id, count, deleted } of interrupted) {
      const outputs = tx.select({ index: generationOutputs.outputIndex, status: generationOutputs.status })
        .from(generationOutputs).where(eq(generationOutputs.generationId, id)).all();
      const occupied = new Set(outputs.map((output) => output.index));
      const missing = [];
      for (let slot = 0; slot < count; slot++) {
        if (!occupied.has(slot) && !(deleted & (1 << slot))) missing.push({
          id: randomUUID(), generationId: id, outputIndex: slot, status: "failed", error, createdAt: now
        });
      }
      if (missing.length) tx.insert(generationOutputs).values(missing).run();
      const success = outputs.some((output) => output.status === "succeeded");
      const complete = count > 0 && !missing.length && outputs.every((output) => output.status === "succeeded");
      tx.update(generationRecords).set({
        status: complete ? "succeeded" : success ? "partial" : "failed",
        error: complete ? null : error,
        completedAt: now
      }).where(eq(generationRecords.id, id)).run();
    }
  }, { behavior: "immediate" });
}

export function getGenerationQueue() {
  return { concurrency };
}

export function setGenerationQueue(value: number) {
  db.update(generationQueueSettings).set({ concurrency: value }).run();
  concurrency = value;
  dispatch();
  return getGenerationQueue();
}

function readyAt(item: QueuedImage): number {
  return Math.max(item.notBefore, cooldowns.get(item.source) ?? 0);
}

export function generationRetryAt(id: string): string | undefined {
  for (const item of waiting) {
    if (item.generationId === id && readyAt(item) > Date.now()) {
      return new Date(readyAt(item)).toISOString();
    }
  }
  return undefined;
}

function dispatch(): void {
  clearTimeout(wakeup);
  if (queueShutdown.aborted) return;
  let next = Infinity;
  const now = Date.now();
  for (const item of waiting) {
    if (active >= concurrency) break;
    const ready = readyAt(item);
    if (ready > now) {
      next = Math.min(next, ready);
      continue;
    }
    waiting.delete(item);
    active++;
    void item.start();
  }
  if (next !== Infinity) {
    wakeup = setTimeout(dispatch, Math.min(next - now, 2_147_483_647));
  }
}

export function requestImage(
  generationId: string,
  provider: ImageProvider,
  signal: AbortSignal,
  operation: () => Promise<ProviderResult>
): Promise<ProviderResult> {
  signal = AbortSignal.any([signal, queueShutdown]);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const source = provider.providerSourceId ?? "default";
    let attempt = 0;
    const abort = () => {
      if (waiting.delete(item) && !waiting.size) clearTimeout(wakeup);
      reject(signal.reason);
    };
    const item: QueuedImage = {
      generationId,
      source,
      notBefore: 0,
      async start() {
        try {
          signal.throwIfAborted();
          resolve(await operation());
        } catch (error) {
          const delay = retryDelays[attempt++];
          if (error instanceof ProviderError && error.retryAt !== undefined) {
            cooldowns.set(source, Math.max(error.retryAt, cooldowns.get(source) ?? 0));
          }
          if (signal.aborted || delay === undefined || !canRetry(provider, error)) {
            reject(error);
          } else {
            item.notBefore = error.retryAt ?? Date.now() + delay;
            waiting.add(item);
          }
        } finally {
          if (!waiting.has(item)) signal.removeEventListener("abort", abort);
          active--;
          dispatch();
        }
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    waiting.add(item);
    dispatch();
  });
}

function canRetry(provider: ImageProvider, error: unknown): error is ProviderError {
  if (!(error instanceof ProviderError)) return false;
  if (error.status === 429) return error.retryAt !== undefined;
  if (provider.retryTransientErrors === false) return false;
  return error.status === 503 || error.status === 504 ||
    (error.status === 502 && /stream disconnected|connection|timeout|temporar|upstream/iu.test(error.message));
}
