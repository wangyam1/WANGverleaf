import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseConnection, UserRow } from "./db.js";
import { apiError } from "./http.js";
import { digestToken } from "./security.js";

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  avatarStyle: string | null;
  role: "admin" | "user";
  disabled: boolean;
  mustChangePassword: boolean;
  canCreateProjects: boolean;
  createdAt: string;
}

export interface ResolvedIpAuth {
  user: UserRow;
  sessionId: string;
  ip: string;
}

export function publicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    avatarStyle: user.avatar_style ?? null,
    role: user.role,
    disabled: Boolean(user.disabled),
    mustChangePassword: Boolean(user.must_change_password),
    canCreateProjects: Boolean(user.can_create_projects) || user.role === "admin",
    createdAt: user.created_at
  };
}

/** Account preferences belong to the signed-in user, not the user directory. */
export function accountUser(user: UserRow, db: DatabaseConnection): PublicUser & { showProjectCounts: boolean; githubTokenConfigured: boolean } {
  const githubTokenConfigured = Boolean(db.prepare(
    "SELECT 1 FROM user_github_settings WHERE user_id = ? AND token_ciphertext IS NOT NULL"
  ).get(user.id));
  return { ...publicUser(user), showProjectCounts: user.show_project_counts !== 0, githubTokenConfigured };
}

const IP_SESSION_EXPIRES_AT = "2099-12-31T23:59:59.000Z";
const requestAuthCache = new WeakMap<FastifyRequest, ResolvedIpAuth>();
const ensuredSessionsByDb = new WeakMap<DatabaseConnection, Set<string>>();

function isLoopbackIp(raw: string): boolean {
  const normalized = raw.trim().replace(/^::ffff:/i, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function normalizeIp(raw: string): string {
  let ip = raw.trim();
  if (ip.startsWith("[") && ip.includes("]")) {
    ip = ip.slice(1, ip.indexOf("]"));
  }
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  ip = ip.replace(/^::ffff:/i, "");
  return ip || "unknown";
}

/** Extract real client IP; only trust X-Forwarded-For when direct peer is loopback. */
export function extractClientIp(request: FastifyRequest): string {
  const socketIp = request.socket?.remoteAddress || request.ip || "127.0.0.1";
  if (isLoopbackIp(socketIp)) {
    const forwarded = request.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof first === "string" && first.trim()) {
      const candidate = first.split(",")[0]?.trim();
      if (candidate) return normalizeIp(candidate);
    }
  }
  return normalizeIp(socketIp);
}

/** Convert an IP address into a valid TexLite username (IPv4 stays verbatim, IPv6 uses hyphens). */
export function ipToUsername(ip: string): string {
  let cleaned = ip.replace(/:/g, "-").replace(/[^A-Za-z0-9._-]/g, "-");
  cleaned = cleaned.replace(/\.+$/, "");
  if (!cleaned) cleaned = "guest";
  return cleaned.slice(0, 64);
}

function selectUserByUsername(db: DatabaseConnection, username: string): UserRow | undefined {
  return db.prepare(`
    SELECT id, username, display_name, avatar_style, password_hash,
      role, disabled, must_change_password, can_create_projects, show_project_counts, created_at
    FROM users
    WHERE username = ? COLLATE NOCASE
  `).get(username) as UserRow | undefined;
}

/** Resolve or auto-provision the user and persistent session corresponding to the request IP. */
export function resolveIpAuth(request: FastifyRequest, db: DatabaseConnection, refresh = false): ResolvedIpAuth {
  if (!refresh && requestAuthCache.has(request)) {
    return requestAuthCache.get(request)!;
  }
  const ip = extractClientIp(request);
  const username = ipToUsername(ip);
  let user = selectUserByUsername(db, username);
  if (!user) {
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO users (
        id, username, display_name, password_hash, role, disabled, must_change_password, can_create_projects, created_at
      ) VALUES (?, ?, ?, ?, 'user', 0, 0, 1, ?)
    `).run(randomUUID(), username, ip, "!ip-auth-disabled", createdAt);
    user = selectUserByUsername(db, username);
  }
  if (!user) {
    throw new Error(`Failed to provision IP user for ${ip}`);
  }
  const sessionId = digestToken(`ip-session:${user.id}`);
  let ensured = ensuredSessionsByDb.get(db);
  if (!ensured) {
    ensured = new Set<string>();
    ensuredSessionsByDb.set(db, ensured);
  }
  if (refresh || !ensured.has(sessionId)) {
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO sessions (id, user_id, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionId, user.id, IP_SESSION_EXPIRES_AT, createdAt);
    ensured.add(sessionId);
  }
  const resolved: ResolvedIpAuth = { user, sessionId, ip };
  requestAuthCache.set(request, resolved);
  return resolved;
}

/** Refresh after a long operation when authorization may have changed meanwhile. */
export function currentUser(request: FastifyRequest, db: DatabaseConnection, refresh = false): UserRow | null {
  const { user } = resolveIpAuth(request, db, refresh);
  if (user.disabled) return null;
  return user;
}

export function requireUser(
  request: FastifyRequest,
  reply: FastifyReply,
  db: DatabaseConnection
): UserRow | null {
  const user = currentUser(request, db);
  if (!user) {
    void apiError(reply, 401, "AUTH_REQUIRED");
    return null;
  }
  return user;
}

export function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  db: DatabaseConnection
): UserRow | null {
  const user = requireUser(request, reply, db);
  if (!user) return null;
  if (user.role !== "admin") {
    void apiError(reply, 403, "ADMIN_REQUIRED");
    return null;
  }
  return user;
}
