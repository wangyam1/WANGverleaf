import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseConnection } from "./db.js";
import { extractClientIp } from "./auth.js";
import { apiError } from "./http.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILS_PER_WINDOW = 20;
const GATE_COOKIE_NAME = "wangverleaf_gate";

const ensuredDbs = new WeakSet<DatabaseConnection>();
const failedAttempts = new Map<string, { count: number; resetAt: number }>();

export interface AccessGateSettings {
  enabled: boolean;
  password: string;
  ttlDays: number;
}

export function loadAccessGateSettings(): AccessGateSettings {
  const password = (process.env.TEXLITE_ACCESS_PASSWORD ?? "").trim();
  const rawDays = Number(process.env.TEXLITE_ACCESS_TTL_DAYS ?? "7");
  const ttlDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(rawDays, 3650) : 7;
  return {
    enabled: password.length > 0,
    password,
    ttlDays
  };
}

export function ensureAccessGateSchema(db: DatabaseConnection): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ip_access_grants (
      ip TEXT PRIMARY KEY,
      granted_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ip_access_grants_expires
      ON ip_access_grants (expires_at);
  `);
  ensuredDbs.add(db);
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function passwordMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function signGateExpiry(password: string, expiresAtMs: number): string {
  return createHmac("sha256", password)
    .update(`wangverleaf-gate-v1:${expiresAtMs}`, "utf8")
    .digest("hex");
}

function createGateCookieValue(password: string, ttlDays: number): { value: string; maxAgeSeconds: number } {
  const maxAgeSeconds = Math.max(60, Math.round(ttlDays * 24 * 60 * 60));
  const expiresAtMs = Date.now() + maxAgeSeconds * 1000;
  const sig = signGateExpiry(password, expiresAtMs);
  return { value: `${expiresAtMs}.${sig}`, maxAgeSeconds };
}

function readRawCookie(request: FastifyRequest, name: string): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      const val = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

export function hasValidGateCookie(request: FastifyRequest, password: string): boolean {
  const raw = readRawCookie(request, GATE_COOKIE_NAME);
  if (!raw) return false;
  const dot = raw.indexOf(".");
  if (dot <= 0) return false;
  const expiresStr = raw.slice(0, dot);
  const sigHex = raw.slice(dot + 1);
  if (!/^\d{10,16}$/.test(expiresStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) return false;
  const expiresAtMs = Number(expiresStr);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return false;
  const expectedHex = signGateExpiry(password, expiresAtMs);
  return timingSafeEqual(Buffer.from(sigHex.toLowerCase(), "hex"), Buffer.from(expectedHex, "hex"));
}

function isHttpsRequest(request: FastifyRequest): boolean {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") return true;
  return request.protocol === "https";
}

function appendGateCookie(reply: FastifyReply, request: FastifyRequest, password: string, ttlDays: number): void {
  const { value, maxAgeSeconds } = createGateCookieValue(password, ttlDays);
  const securePart = isHttpsRequest(request) ? "; Secure" : "";
  const cookieHeader = `${GATE_COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${securePart}`;
  const existing = reply.getHeader("Set-Cookie");
  if (!existing) {
    reply.header("Set-Cookie", cookieHeader);
  } else if (Array.isArray(existing)) {
    reply.header("Set-Cookie", [...existing.map(String), cookieHeader]);
  } else {
    reply.header("Set-Cookie", [String(existing), cookieHeader]);
  }
}

export function isIpGranted(db: DatabaseConnection, ip: string, nowIso = new Date().toISOString()): boolean {
  ensureAccessGateSchema(db);
  const row = db.prepare("SELECT expires_at FROM ip_access_grants WHERE ip = ?").get(ip) as { expires_at: string } | undefined;
  return Boolean(row && row.expires_at > nowIso);
}

export function grantIpAccess(db: DatabaseConnection, ip: string, ttlDays: number): { grantedAt: string; expiresAt: string } {
  ensureAccessGateSchema(db);
  const nowMs = Date.now();
  const grantedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + Math.round(ttlDays * DAY_MS)).toISOString();
  db.prepare(`
    INSERT INTO ip_access_grants (ip, granted_at, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(ip) DO UPDATE SET
      granted_at = excluded.granted_at,
      expires_at = excluded.expires_at
  `).run(ip, grantedAt, expiresAt);
  return { grantedAt, expiresAt };
}

export function pruneExpiredAccessGrants(db: DatabaseConnection, asOf = new Date().toISOString()): number {
  ensureAccessGateSchema(db);
  const nowMs = Date.now();
  for (const [ip, rec] of failedAttempts) {
    if (rec.resetAt <= nowMs) failedAttempts.delete(ip);
  }
  return db.prepare("DELETE FROM ip_access_grants WHERE expires_at <= ?").run(asOf).changes;
}

function isRateLimited(ip: string): boolean {
  const nowMs = Date.now();
  const rec = failedAttempts.get(ip);
  if (!rec) return false;
  if (rec.resetAt <= nowMs) {
    failedAttempts.delete(ip);
    return false;
  }
  return rec.count >= MAX_FAILS_PER_WINDOW;
}

function recordFailure(ip: string): void {
  const nowMs = Date.now();
  const rec = failedAttempts.get(ip);
  if (!rec || rec.resetAt <= nowMs) {
    failedAttempts.set(ip, { count: 1, resetAt: nowMs + FAIL_WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Minimal notice page with NO login form or password input.
 * Visitors unlock directly by passing `?pwd=<passphrase>` in the URL.
 */
function renderGateNoticePage(siteName: string, ip: string, ttlDays: number, errorMessage: string): string {
  const safeSite = escapeHtml(siteName);
  const safeIp = escapeHtml(ip);
  const safeError = errorMessage ? `<p class="err" role="alert">${escapeHtml(errorMessage)}</p>` : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeSite}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #101613;
      color: #e7efe9;
    }
    .card {
      width: 100%;
      max-width: 420px;
      padding: 26px 24px;
      border-radius: 14px;
      background: #17201c;
      border: 1px solid #27352e;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 9px;
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #22c55e;
      display: inline-block;
    }
    p {
      margin: 0 0 10px;
      font-size: 13.5px;
      color: #a9bbb0;
      line-height: 1.65;
    }
    .err {
      margin: 12px 0;
      padding: 9px 12px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fca5a5;
      font-size: 13px;
    }
    .meta {
      margin-top: 14px;
      margin-bottom: 0;
      font-size: 12px;
      color: #6f8478;
    }
    code {
      padding: 1px 6px;
      border-radius: 4px;
      background: #223029;
      color: #a7f3d0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1><span class="dot" aria-hidden="true"></span>${safeSite}</h1>
    ${safeError}
    <p>本站点采用链接口令直通模式（无需账号登录），请在网址末尾携带 <code>?pwd=口令</code> 直接进入。</p>
    <p class="meta">当前 IP：<code>${safeIp}</code> · 通过一次后本设备与 IP 在 ${ttlDays} 天内自动免重复携带。</p>
  </main>
</body>
</html>`;
}

export function isRequestAuthorizedByGate(db: DatabaseConnection, request: FastifyRequest, settings: AccessGateSettings): boolean {
  if (!settings.enabled) return true;
  const ip = extractClientIp(request);
  if (hasValidGateCookie(request, settings.password)) {
    // Auto-sync new NAT/mobile IP into SQLite grant when browser holds valid 7-day cookie.
    if (!isIpGranted(db, ip)) {
      grantIpAccess(db, ip, settings.ttlDays);
    }
    return true;
  }
  if (isIpGranted(db, ip)) return true;
  try {
    const parsed = new URL(request.url, "http://localhost");
    const pwd = parsed.searchParams.get("pwd");
    if (pwd !== null && pwd.length > 0 && !isRateLimited(ip) && passwordMatches(pwd, settings.password)) {
      failedAttempts.delete(ip);
      grantIpAccess(db, ip, settings.ttlDays);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function enforceAccessGate(
  request: FastifyRequest,
  reply: FastifyReply,
  db: DatabaseConnection,
  settings: AccessGateSettings,
  siteName: string
): Promise<boolean> {
  if (!settings.enabled) return true;

  const ip = extractClientIp(request);
  let parsed: URL;
  try {
    parsed = new URL(request.url, "http://localhost");
  } catch {
    await apiError(reply, 400, "REQUEST_INVALID");
    return false;
  }

  const pathname = parsed.pathname;
  const isApi = pathname.startsWith("/api/") || pathname === "/api";
  const isUpgrade = Boolean(request.headers.upgrade);
  const pwd = parsed.searchParams.get("pwd");
  const cookieValid = hasValidGateCookie(request, settings.password);
  const ipValid = isIpGranted(db, ip);

  if (pwd !== null) {
    // Already authorized and user visited `/?pwd=` cleanly -> strip empty param and enter directly.
    if (pwd.length === 0 && (cookieValid || ipValid)) {
      if (!ipValid) grantIpAccess(db, ip, settings.ttlDays);
      if (!cookieValid) appendGateCookie(reply, request, settings.password, settings.ttlDays);
      if (request.method === "GET" && !isApi && !isUpgrade) {
        parsed.searchParams.delete("pwd");
        let target = `${parsed.pathname}${parsed.search}`;
        if (!target.startsWith("/") || target.startsWith("//")) target = "/";
        reply.header("Cache-Control", "no-store");
        await reply.redirect(target, 302);
        return false;
      }
      return true;
    }

    if (pwd.length === 0) {
      reply.header("Cache-Control", "no-store");
      if (isApi || isUpgrade) {
        await reply.code(401).send({ error: "ACCESS_LOCKED", message: "请在链接参数中携带 ?pwd=口令 直接访问" });
      } else {
        await reply.code(401).type("text/html; charset=utf-8").send(
          renderGateNoticePage(siteName, ip, settings.ttlDays, "")
        );
      }
      return false;
    }

    if (isRateLimited(ip)) {
      reply.header("Cache-Control", "no-store");
      if (isApi || isUpgrade) {
        await reply.code(429).send({ error: "RATE_LIMITED", message: "口令尝试次数过多，请 5 分钟后再试" });
      } else {
        await reply.code(429).type("text/html; charset=utf-8").send(
          renderGateNoticePage(siteName, ip, settings.ttlDays, "口令尝试次数过多，请 5 分钟后再试。")
        );
      }
      return false;
    }

    if (passwordMatches(pwd, settings.password)) {
      failedAttempts.delete(ip);
      grantIpAccess(db, ip, settings.ttlDays);
      appendGateCookie(reply, request, settings.password, settings.ttlDays);
      if (request.method === "GET" && !isApi && !isUpgrade) {
        parsed.searchParams.delete("pwd");
        let target = `${parsed.pathname}${parsed.search}`;
        if (!target.startsWith("/") || target.startsWith("//")) target = "/";
        reply.header("Cache-Control", "no-store");
        await reply.redirect(target, 302);
        return false;
      }
      return true;
    }

    recordFailure(ip);
    reply.header("Cache-Control", "no-store");
    if (isApi || isUpgrade) {
      await reply.code(401).send({ error: "ACCESS_DENIED", message: "访问口令错误" });
    } else {
      await reply.code(401).type("text/html; charset=utf-8").send(
        renderGateNoticePage(siteName, ip, settings.ttlDays, "访问口令错误，请检查网址中的 ?pwd= 参数。")
      );
    }
    return false;
  }

  if (cookieValid) {
    if (!ipValid) {
      grantIpAccess(db, ip, settings.ttlDays);
    }
    return true;
  }

  if (ipValid) {
    // Seamlessly upgrade previously IP-authorized browsers to cookie-backed persistence.
    if (!isUpgrade) {
      appendGateCookie(reply, request, settings.password, settings.ttlDays);
    }
    return true;
  }

  reply.header("Cache-Control", "no-store");
  if (isApi || isUpgrade) {
    await reply.code(401).send({
      error: "ACCESS_LOCKED",
      message: "当前未授权，请在网址末尾携带 ?pwd=口令 直接进入"
    });
    return false;
  }

  await reply.code(401).type("text/html; charset=utf-8").send(
    renderGateNoticePage(siteName, ip, settings.ttlDays, "")
  );
  return false;
}
