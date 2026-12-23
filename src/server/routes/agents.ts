import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import type { DatabaseConnection } from "../db.js";
import type { AgentService } from "../agents/sessions.js";
import { apiError } from "../http.js";

/** Coding agents and host terminals are disabled in public zero-login IP mode. */
export function registerAgentRoutes(app: FastifyInstance, { db }: { db: DatabaseConnection; agents: AgentService }): void {
  app.get("/api/agents/access", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { visible: false, activeCount: 0, enabled: false };
  });
  app.get("/api/agents", async (request, reply) => {
    if (!requireUser(request, reply, db)) return;
    return { agents: [], allowed: [], available: false };
  });
  app.all("/api/admin/agents*", async (_request, reply) => apiError(reply, 403, "AGENTS_DISABLED"));
  app.all("/api/admin/agent-tasks*", async (_request, reply) => apiError(reply, 403, "AGENTS_DISABLED"));
  app.all("/api/agent-tasks*", async (_request, reply) => apiError(reply, 403, "AGENTS_DISABLED"));
  app.post("/api/projects/:id/agent-tasks", async (_request, reply) => apiError(reply, 403, "AGENTS_DISABLED"));
  app.get("/api/agent-tasks/:taskId/terminal", { websocket: true }, (socket) => {
    socket.close(1008, "Agents disabled");
  });
}
