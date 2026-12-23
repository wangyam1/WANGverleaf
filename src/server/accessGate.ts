import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseConnection } from "./db.js";
import { extractClientIp } from "./auth.js";
import { apiError } from "./http.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILS_PER_WINDOW = 20;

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

function renderGatePage(siteName: string, ip: string, ttlDays: number, errorMessage: string, targetPath: string): string {
  const safeSite = escapeHtml(siteName);
  const safeIp = escapeHtml(ip);
  const safeError = errorMessage ? `<p class="err" role="alert">${escapeHtml(errorMessage)}</p>` : "";
  const safeAction = escapeHtml(targetPath);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeSite} · 访问验证</title>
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
    @media (prefers-color-scheme: dark) {
      body { background: #101613; color: #e7efe9; }
      .card { background: #17201c !important; border-color: #27352e !important; box-shadow: 0 12px 32px rgba(0,0,0,0.4) !important; }
      input { background: #0f1613 !important; color: #e7efe9 !important; border-color: #2f4037 !important; }
      .meta { color: #9eb0a5 !important; }
      code { background: #223029 !important; color: #a7f3d0 !important; }
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: #17201c;
      border: 1px solid #27352e;
      border-radius: 14px;
      padding: 28px 26px;
      box-shadow: 0 10px 30px rgba(17, 36, 26, 0.08);
    }
    h1 { margin: 0 0 8px; font-size: 21px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .dot { width: 10px; height: 10px; border-radius: 999px; background: #1b8a57; display: inline-block; }
    .meta { margin: 0 0 18px; font-size: 13px; color: #9eb0a5; line-height: 1.55; }
    form { display: flex; flex-direction: column; gap: 12px; }
    input {
      width: 100%;
      padding: 11px 13px;
      border: 1px solid #2f4037;
      background: #0f1613;
      color: #e7efe9;
      border-radius: 9px;
      font-size: 15px;
      outline: none;
    }
    input:focus { border-color: #1b8a57; box-shadow: 0 0 0 3px rgba(27, 138, 87, 0.16); }
    button {
      padding: 11px 14px;
      border: 0;
      border-radius: 9px;
      background: #1b8a57;
      color: #ffffff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #157348; }
    .err {
      margin: 0 0 12px;
      padding: 9px 12px;
      border-radius: 8px;
      background: rgba(220, 38, 38, 0.1);
      border: 1px solid rgba(220, 38, 38, 0.3);
      color: #dc2626;
      font-size: 13px;
    }
    .hint { margin: 14px 0 0; font-size: 12px; color: #64776d; line-height: 1.5; }
    code { padding: 1px 5px; border-radius: 4px; background: #223029; color: #a7f3d0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <main class="card">
    <h1><span class="dot" aria-hidden="true"></span>${safeSite} 访问验证</h1>
    <p class="meta">当前 IP：<code>${safeIp}</code><br />验证通过后，当前 IP 在 <strong>${ttlDays} 天</strong>内可直接免密协作编辑。</p>
    ${safeError}
    <form method="GET" action="${safeAction}">
      <input type="password" name="pwd" placeholder="请输入访问密码" autocomplete="current-password" autofocus required />
      <button type="submit">验证并进入</button>
    </form>
    <p class="hint">也可以直接在链接后携带参数访问，例如 <code>?pwd=密码</code>。</p>
  </main>
</body>
</html>`;
}

export function isRequestAuthorizedByGate(db: DatabaseConnection, request: FastifyRequest, settings: AccessGateSettings): boolean {
  if (!settings.enabled) return true;
  const ip = extractClientIp(request);
  if (isIpGranted(db, ip)) return true;
  try {
    const parsed = new URL(request.url, "http://localhost");
    const pwd = parsed.searchParams.get("pwd");
    if (pwd !== null && !isRateLimited(ip) && passwordMatches(pwd, settings.password)) {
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

  if (pwd !== null) {
    if (isRateLimited(ip)) {
      reply.header("Cache-Control", "no-store");
      if (isApi || isUpgrade) {
        await reply.code(429).send({ error: "RATE_LIMITED", message: "密码尝试次数过多，请稍后再试" });
      } else {
        await reply.code(429).type("text/html; charset=utf-8").send(
          renderGatePage(siteName, ip, settings.ttlDays, "密码尝试次数过多，请 5 分钟后再试。", pathname)
        );
      }
      return false;
    }

    if (passwordMatches(pwd, settings.password)) {
      failedAttempts.delete(ip);
      grantIpAccess(db, ip, settings.ttlDays);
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
      await reply.code(401).send({ error: "ACCESS_DENIED", message: "访问密码错误" });
    } else {
      await reply.code(401).type("text/html; charset=utf-8").send(
        renderGatePage(siteName, ip, settings.ttlDays, "访问密码错误，请重新输入。", pathname)
      );
    }
    return false;
  }

  if (isIpGranted(db, ip)) {
    return true;
  }

  reply.header("Cache-Control", "no-store");
  if (isApi || isUpgrade) {
    await reply.code(401).send({
      error: "ACCESS_LOCKED",
      message: "当前 IP 尚未授权，请先携带 ?pwd=密码 访问以开通 7 天访问权限"
    });
    return false;
  }

  await reply.code(401).type("text/html; charset=utf-8").send(
    renderGatePage(siteName, ip, settings.ttlDays, "", pathname)
  );
  return false;
}
