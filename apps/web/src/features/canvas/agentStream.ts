import type { AgentServerEvent } from "@gpt-image-canvas/shared";
import type { TLShapeId } from "tldraw";

export type AgentChatMessageRole = "user" | "assistant" | "thinking" | "system" | "error" | "question" | "plan";

export interface AgentChatAssetPreview {
  id: string;
  assetId: string;
  jobId: string;
  outputId?: string;
  planId?: string;
  shapeId?: TLShapeId;
  url: string;
}

export interface AgentChatMessage {
  id: string;
  role: AgentChatMessageRole;
  content: string;
  details?: string;
  timestamp: string;
  runId?: string;
  plan?: unknown;
  previews?: AgentChatAssetPreview[];
}

export function isAgentStreamEventForActiveRun(event: Pick<AgentServerEvent, "runId">, activeRunId: string | null): boolean {
  return Boolean(activeRunId && (!event.runId || event.runId === activeRunId));
}

export function runIdForAgentEvent(event: Pick<AgentServerEvent, "runId">, activeRunId: string | null): string | undefined {
  return event.runId ?? activeRunId ?? undefined;
}

export function appendAgentStreamDelta(
  messages: AgentChatMessage[],
  role: Extract<AgentChatMessageRole, "assistant" | "thinking">,
  delta: string,
  runId: string | undefined,
  createMetadata: () => Pick<AgentChatMessage, "id" | "timestamp">
): AgentChatMessage[] {
  if (!delta) {
    return messages;
  }

  const lastMessage = messages[messages.length - 1];
  if (lastMessage?.role === role && !lastMessage.plan && lastMessage.runId === runId) {
    if (!lastMessage.content && !delta.trim()) {
      return messages;
    }

    return [
      ...messages.slice(0, -1),
      {
        ...lastMessage,
        content: `${lastMessage.content}${delta}`
      }
    ];
  }

  if (!delta.trim()) {
    return messages;
  }

  return [...messages, { ...createMetadata(), role, content: delta, runId }];
}
