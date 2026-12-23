import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireUser } from "./auth.js";
import type { DatabaseConnection } from "./db.js";
import { apiError } from "./http.js";
import { accessibleProject } from "./projects.js";
import { now } from "./routes/projectShared.js";

export type ActivityCategory =
  | "file_edit"
  | "file_create"
  | "file_delete"
  | "file_rename"
  | "annotation_add"
  | "annotation_edit"
  | "annotation_resolve"
  | "annotation_delete"
  | "comment_add"
  | "comment_edit"
  | "comment_resolve"
  | "comment_delete"
  | "comment_reply"
  | "version_upload"
  | "version_create"
  | "version_checkout"
  | "manual_note";

export interface ProjectActivityLogDto {
  id: string;
  projectId: string;
  branchName: string;
  branchLabel: string;
  category: ActivityCategory;
  actor: string;
  target: string;
  summary: string;
  detailText: string;
  createdAt: string;
  updatedAt: string;
}

interface ActivityLogRow {
  id: string;
  project_id: string;
  branch_name: string;
  branch_label: string;
  category: string;
  actor: string;
  target: string;
  summary: string;
  detail_text: string;
  created_at: string;
  updated_at: string;
}

const ensuredDbs = new WeakSet<DatabaseConnection>();
const backfilledProjects = new Set<string>();

// Coalesce continuous web typing on the same file within 30s into one crisp diff entry.
const FILE_COALESCE_WINDOW_MS = 30_000;
const recentFileEdits = new Map<
  string,
  { logId: string; baseContent: string; updatedAtMs: number }
>();

export function ensureProjectActivityLogSchema(db: DatabaseConnection): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_activity_logs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch_name TEXT NOT NULL DEFAULT '',
      branch_label TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      detail_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_activity_logs_proj_time
      ON project_activity_logs (project_id, updated_at DESC);
  `);
  ensuredDbs.add(db);
}

export function activeBranchInfo(
  db: DatabaseConnection,
  projectId: string
): { name: string; label: string } {
  try {
    const row = db
      .prepare("SELECT name, label FROM project_branches WHERE project_id = ? AND is_active = 1 LIMIT 1")
      .get(projectId) as { name?: string; label?: string } | undefined;
    if (row?.name) {
      return { name: row.name, label: row.label ?? "" };
    }
  } catch {
    // project_branches may not exist yet on fresh DBs
  }
  return { name: "main", label: "" };
}

export function resolveActorName(db: DatabaseConnection, userId: string | null | undefined, fallback = "网页用户"): string {
  if (!userId) return fallback;
  try {
    const row = db
      .prepare("SELECT display_name, username FROM users WHERE id = ?")
      .get(userId) as { display_name?: string; username?: string } | undefined;
    const name = (row?.display_name || row?.username || "").trim();
    if (name) return name;
  } catch {
    // ignore
  }
  return fallback;
}

function rowToDto(row: ActivityLogRow): ProjectActivityLogDto {
  return {
    id: row.id,
    projectId: row.project_id,
    branchName: row.branch_name,
    branchLabel: row.branch_label,
    category: row.category as ActivityCategory,
    actor: row.actor,
    target: row.target,
    summary: row.summary,
    detailText: row.detail_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** Build a compact, human-readable line diff summary + up to 10 changed preview lines. */
function buildLineDiffSummary(previous: string, next: string): {
  changed: boolean;
  summary: string;
  detailText: string;
} {
  const oldLines = previous.replace(/\r\n/g, "\n").split("\n");
  const newLines = next.replace(/\r\n/g, "\n").split("\n");

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removedSlice = oldLines.slice(prefix, oldLines.length - suffix);
  const addedSlice = newLines.slice(prefix, newLines.length - suffix);

  if (removedSlice.length === 0 && addedSlice.length === 0) {
    return { changed: false, summary: "", detailText: "" };
  }

  const startLine = prefix + 1;
  const removedCount = removedSlice.length;
  const addedCount = addedSlice.length;
  const parts: string[] = [];
  if (addedCount > 0) parts.push(`+${addedCount} 行`);
  if (removedCount > 0) parts.push(`-${removedCount} 行`);
  const summary = `第 ${startLine} 行起改动（${parts.join(" / ")}）`;

  const preview: string[] = [];
  const maxEach = 5;
  for (let i = 0; i < Math.min(removedSlice.length, maxEach); i++) {
    const lineText = (removedSlice[i] ?? "").trimEnd();
    preview.push(`- L${startLine + i}: ${lineText.slice(0, 180)}`);
  }
  if (removedSlice.length > maxEach) {
    preview.push(`- ... 另有 ${removedSlice.length - maxEach} 行被删除/替换`);
  }
  for (let i = 0; i < Math.min(addedSlice.length, maxEach); i++) {
    const lineText = (addedSlice[i] ?? "").trimEnd();
    preview.push(`+ L${startLine + i}: ${lineText.slice(0, 180)}`);
  }
  if (addedSlice.length > maxEach) {
    preview.push(`+ ... 另有 ${addedSlice.length - maxEach} 行新增`);
  }

  return {
    changed: true,
    summary,
    detailText: preview.join("\n").slice(0, 4000)
  };
}

export function appendProjectActivity(
  db: DatabaseConnection,
  input: {
    projectId: string;
    category: ActivityCategory;
    actor?: string;
    target: string;
    summary: string;
    detailText?: string;
    branchName?: string;
    branchLabel?: string;
  }
): ProjectActivityLogDto {
  ensureProjectActivityLogSchema(db);
  const branch = input.branchName
    ? { name: input.branchName, label: input.branchLabel ?? "" }
    : activeBranchInfo(db, input.projectId);
  const id = randomUUID();
  const ts = now();
  const actor = (input.actor || "网页用户").trim().slice(0, 120);
  const target = input.target.trim().slice(0, 512);
  const summary = input.summary.trim().slice(0, 600);
  const detailText = (input.detailText ?? "").trim().slice(0, 4000);

  db.prepare(`
    INSERT INTO project_activity_logs (
      id, project_id, branch_name, branch_label, category, actor, target, summary, detail_text, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.projectId, branch.name, branch.label, input.category, actor, target, summary, detailText, ts, ts);

  return {
    id,
    projectId: input.projectId,
    branchName: branch.name,
    branchLabel: branch.label,
    category: input.category,
    actor,
    target,
    summary,
    detailText,
    createdAt: ts,
    updatedAt: ts
  };
}

export function recordFileEditActivity(
  db: DatabaseConnection,
  input: {
    projectId: string;
    filePath: string;
    previousContent: string;
    nextContent: string;
    actor?: string;
  }
): void {
  try {
    if (input.previousContent === input.nextContent) return;
    ensureProjectActivityLogSchema(db);
    const branch = activeBranchInfo(db, input.projectId);
    const key = `${input.projectId}::${branch.name}::${input.filePath}`;
    const nowMs = Date.now();
    const recent = recentFileEdits.get(key);

    if (recent && nowMs - recent.updatedAtMs <= FILE_COALESCE_WINDOW_MS) {
      const merged = buildLineDiffSummary(recent.baseContent, input.nextContent);
      if (!merged.changed) {
        // User undid back to original within the coalesce window: remove transient log.
        db.prepare("DELETE FROM project_activity_logs WHERE id = ?").run(recent.logId);
        recentFileEdits.delete(key);
        return;
      }
      const ts = now();
      db.prepare(`
        UPDATE project_activity_logs
        SET summary = ?, detail_text = ?, actor = ?, updated_at = ?
        WHERE id = ?
      `).run(merged.summary, merged.detailText, (input.actor || "网页用户").slice(0, 120), ts, recent.logId);
      recent.updatedAtMs = nowMs;
      return;
    }

    const diff = buildLineDiffSummary(input.previousContent, input.nextContent);
    if (!diff.changed) return;

    const created = appendProjectActivity(db, {
      projectId: input.projectId,
      category: "file_edit",
      actor: input.actor || "网页用户",
      target: input.filePath,
      summary: diff.summary,
      detailText: diff.detailText,
      branchName: branch.name,
      branchLabel: branch.label
    });
    recentFileEdits.set(key, {
      logId: created.id,
      baseContent: input.previousContent,
      updatedAtMs: nowMs
    });
    if (recentFileEdits.size > 400) {
      for (const [k, v] of recentFileEdits) {
        if (nowMs - v.updatedAtMs > FILE_COALESCE_WINDOW_MS * 2) recentFileEdits.delete(k);
      }
    }
  } catch {
    // Activity logging must never break file saves
  }
}

function backfillExistingAnnotationsOnce(db: DatabaseConnection, projectId: string): void {
  if (backfilledProjects.has(projectId)) return;
  backfilledProjects.add(projectId);
  try {
    const existingCount = (
      db.prepare("SELECT COUNT(*) AS cnt FROM project_activity_logs WHERE project_id = ?").get(projectId) as { cnt: number }
    ).cnt;
    if (existingCount > 0) return;

    const branch = activeBranchInfo(db, projectId);
    const insert = db.prepare(`
      INSERT INTO project_activity_logs (
        id, project_id, branch_name, branch_label, category, actor, target, summary, detail_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const hasPaperAnnos = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='paper_annotations'")
      .get();
    if (hasPaperAnnos) {
      const annos = db
        .prepare("SELECT * FROM paper_annotations WHERE project_id = ? ORDER BY created_at ASC")
        .all(projectId) as Array<{
        author_name: string;
        source_kind: string;
        page_number: number | null;
        file_path: string | null;
        start_line: number | null;
        quote_text: string;
        note_text: string;
        created_at: string;
        updated_at: string;
      }>;
      for (const a of annos) {
        const target =
          a.source_kind === "pdf" && a.page_number
            ? `PDF 第 ${a.page_number} 页`
            : `${a.file_path || "源码"}${a.start_line ? ` L${a.start_line}` : ""}`;
        const detail = `原文：「${a.quote_text.slice(0, 300)}」\n批注：${a.note_text}`;
        insert.run(
          randomUUID(),
          projectId,
          branch.name,
          branch.label,
          "annotation_add",
          a.author_name || "网页用户",
          target,
          a.note_text.slice(0, 140),
          detail,
          a.created_at,
          a.updated_at
        );
      }
    }

    const comments = db
      .prepare(`
        SELECT c.file_path, c.start_line, c.selected_text, c.content, c.created_at, c.updated_at,
               COALESCE(u.display_name, u.username, '网页用户') AS actor
        FROM comments c LEFT JOIN users u ON u.id = c.author_id
        WHERE c.project_id = ?
        ORDER BY c.created_at ASC
      `)
      .all(projectId) as Array<{
      file_path: string;
      start_line: number;
      selected_text: string;
      content: string;
      created_at: string;
      updated_at: string;
      actor: string;
    }>;
    for (const c of comments) {
      const target = `${c.file_path} L${c.start_line}`;
      const detail = c.selected_text
        ? `原文：「${c.selected_text.slice(0, 300)}」\n批注：${c.content}`
        : `批注：${c.content}`;
      insert.run(
        randomUUID(),
        projectId,
        branch.name,
        branch.label,
        "comment_add",
        c.actor,
        target,
        c.content.slice(0, 140),
        detail,
        c.created_at,
        c.updated_at
      );
    }
  } catch {
    // ignore backfill issues
  }
}

export function registerProjectActivityLogRoutes(
  app: FastifyInstance,
  context: { db: DatabaseConnection }
): void {
  const { db } = context;
  ensureProjectActivityLogSchema(db);

  app.get("/api/projects/:id/activity-logs", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    backfillExistingAnnotationsOnce(db, id);

    const query = request.query as { limit?: string; branch?: string; group?: string };
    const rawLimit = Number.parseInt(query.limit ?? "200", 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 200;

    const conditions = ["project_id = ?"];
    const params: unknown[] = [id];

    if (query.branch && query.branch !== "all") {
      conditions.push("branch_name = ?");
      params.push(query.branch);
    }
    if (query.group === "files") {
      conditions.push("category IN ('file_edit','file_create','file_delete','file_rename')");
    } else if (query.group === "annotations") {
      conditions.push(
        "category IN ('annotation_add','annotation_edit','annotation_resolve','annotation_delete','comment_add','comment_edit','comment_resolve','comment_delete','comment_reply')"
      );
    } else if (query.group === "versions") {
      conditions.push("category IN ('version_upload','version_create','version_checkout')");
    }

    const where = conditions.join(" AND ");
    const rows = db
      .prepare(`SELECT * FROM project_activity_logs WHERE ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as ActivityLogRow[];

    const total = (
      db.prepare("SELECT COUNT(*) AS cnt FROM project_activity_logs WHERE project_id = ?").get(id) as { cnt: number }
    ).cnt;

    const branchRows = db
      .prepare("SELECT DISTINCT branch_name FROM project_activity_logs WHERE project_id = ? AND branch_name != '' ORDER BY branch_name DESC")
      .all(id) as Array<{ branch_name: string }>;

    return {
      logs: rows.map(rowToDto),
      total,
      branches: branchRows.map((r) => r.branch_name)
    };
  });

  app.post("/api/projects/:id/activity-logs", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    const body = (request.body ?? {}) as Record<string, unknown>;
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    const detailText = typeof body.detailText === "string" ? body.detailText.trim() : "";
    const target = typeof body.target === "string" && body.target.trim() ? body.target.trim() : "项目备忘";
    if (!summary) return apiError(reply, 400, "REQUEST_INVALID");

    const log = appendProjectActivity(db, {
      projectId: id,
      category: "manual_note",
      actor: (user.display_name || user.username || "网页用户").trim(),
      target,
      summary,
      detailText
    });
    return reply.code(201).send({ log });
  });

  app.delete("/api/projects/:id/activity-logs/:logId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, logId } = request.params as { id: string; logId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare("DELETE FROM project_activity_logs WHERE id = ? AND project_id = ?").run(logId, id);
    return { ok: true };
  });
}
