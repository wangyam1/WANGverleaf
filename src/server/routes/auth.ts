import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import type { DatabaseConnection } from "../db.js";
import { accountUser, requireUser } from "../auth.js";
import type { CollaborationService } from "../collaboration.js";
import type { LoginRateLimiter } from "../security.js";
import { apiError, ValidationError } from "../http.js";

interface AuthRouteContext {
  config: Config;
  db: DatabaseConnection;
  loginLimiter: LoginRateLimiter;
  collaboration: CollaborationService;
}

/** Register session introspection and preferences routes (password auth disabled in IP-auth mode). */
export function registerAuthRoutes(app: FastifyInstance, context: AuthRouteContext): void {
  const { db } = context;

  app.post("/api/auth/login", async (_request, reply) => {
    return apiError(reply, 403, "AUTH_DISABLED");
  });

  app.post("/api/auth/logout", async () => {
    return { ok: true };
  });

  app.get("/api/me", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { user: accountUser(user, db) };
  });

  app.patch("/api/me/preferences", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const showProjectCounts = (request.body as { showProjectCounts?: unknown } | null)?.showProjectCounts;
    if (typeof showProjectCounts !== "boolean") throw new ValidationError();
    db.prepare("UPDATE users SET show_project_counts = ? WHERE id = ?").run(Number(showProjectCounts), user.id);
    return { showProjectCounts };
  });

  app.put("/api/me/password", async (_request, reply) => {
    return apiError(reply, 403, "PASSWORD_CHANGE_DISABLED");
  });
}
