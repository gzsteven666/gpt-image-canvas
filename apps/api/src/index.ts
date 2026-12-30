import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { closeAllAgentSessions } from "./domain/agent/websocket-session.js";
import { shutdownGenerationTaskManager } from "./domain/generation/generation-tasks.js";
import { closeDatabase } from "./infrastructure/database.js";
import { serverConfig } from "./infrastructure/runtime.js";
import { agentWebSocketServer, app } from "./server/app.js";

export { agentWebSocketServer, app } from "./server/app.js";

function isMainModule(): boolean {
  const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
  return entryUrl === import.meta.url;
}

if (isMainModule()) {
  const server = serve(
    {
      fetch: app.fetch,
      websocket: { server: agentWebSocketServer },
      hostname: serverConfig.host,
      port: serverConfig.port
    },
    (info) => {
      console.log(`API listening at http://${info.address}:${info.port}`);
    }
  );

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    const drained = shutdownGenerationTaskManager();
    closeAllAgentSessions("server_shutdown");
    agentWebSocketServer.close();
    await Promise.all([stopped, drained]);
    closeDatabase();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
