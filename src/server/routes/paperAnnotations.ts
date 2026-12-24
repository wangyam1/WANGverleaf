import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import type { DatabaseConnection } from "../db.js";
import { apiError } from "../http.js";
import { accessibleProject } from "../projects.js";
import { now } from "./projectShared.js";
import { appendProjectActivity } from "../projectActivityLog.js";

export interface AnnotationRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaperAnnotationDto {
  id: string;
  projectId: string;
  branchId: string;
  branchName: string;
  authorId: string;
  authorName: string;
  sourceKind: "pdf" | "editor";
  pageNumber: number | null;
  rects: AnnotationRect[];
  filePath: string | null;
  startOffset: number | null;
  endOffset: number | null;
  startLine: number | null;
  endLine: number | null;
  quoteText: string;
  noteText: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

interface PaperAnnotationRow {
  id: string;
  project_id: string;
  branch_id: string;
  branch_name: string;
  author_id: string;
  author_name: string;
  source_kind: string;
  page_number: number | null;
  rects_json: string | null;
  file_path: string | null;
  start_offset: number | null;
  end_offset: number | null;
  start_line: number | null;
  end_line: number | null;
  quote_text: string;
  note_text: string;
  resolved: number;
  created_at: string;
  updated_at: string;
}

const ensuredDbs = new WeakSet<DatabaseConnection>();

function resolveProjectBranch(
  db: DatabaseConnection,
  projectId: string,
  requestedBranchId?: string
): { id: string; name: string } {
  try {
    if (requestedBranchId) {
      const exact = db
        .prepare("SELECT id, name FROM project_branches WHERE project_id = ? AND id = ? LIMIT 1")
        .get(projectId, requestedBranchId) as { id?: string; name?: string } | undefined;
      if (exact?.id) return { id: exact.id, name: exact.name ?? "" };
    }
    const active = db
      .prepare("SELECT id, name FROM project_branches WHERE project_id = ? AND is_active = 1 LIMIT 1")
      .get(projectId) as { id?: string; name?: string } | undefined;
    if (active?.id) return { id: active.id, name: active.name ?? "" };
  } catch {
    // project_branches may not exist yet on fresh DBs
  }
  return { id: "", name: "" };
}

function backfillLegacyAnnotationBranches(db: DatabaseConnection): void {
  try {
    const missing = db
      .prepare("SELECT id, project_id, created_at FROM paper_annotations WHERE branch_id = '' OR branch_name = ''")
      .all() as Array<{ id: string; project_id: string; created_at: string }>;
    if (missing.length === 0) return;

    const updateStmt = db.prepare("UPDATE paper_annotations SET branch_id = ?, branch_name = ? WHERE id = ?");
    for (const row of missing) {
      const branches = db
        .prepare("SELECT id, name, created_at FROM project_branches WHERE project_id = ? ORDER BY created_at ASC")
        .all(row.project_id) as Array<{ id: string; name: string; created_at: string }>;
      if (branches.length === 0) continue;

      let matched: { id: string; name: string } | undefined;

      // 1. Prefer exact branch_name logged when this annotation was created (if activity log exists).
      try {
        const logRow = db
          .prepare(`
            SELECT branch_name FROM project_activity_logs
            WHERE project_id = ? AND category = 'annotation_add'
              AND branch_name <> ''
              AND ABS((julianday(created_at) - julianday(?)) * 86400) <= 15
            ORDER BY ABS(julianday(created_at) - julianday(?)) ASC
            LIMIT 1
          `)
          .get(row.project_id, row.created_at, row.created_at) as { branch_name?: string } | undefined;
        if (logRow?.branch_name) {
          matched = branches.find((b) => b.name === logRow.branch_name);
        }
      } catch {
        // project_activity_logs may not exist yet
      }

      // 2. Fallback to the latest branch created on or before this annotation's timestamp.
      if (!matched) {
        for (const b of branches) {
          if (b.created_at <= row.created_at) matched = b;
        }
      }
      if (!matched) matched = branches[0];

      if (matched) {
        updateStmt.run(matched.id, matched.name, row.id);
      }
    }
  } catch {
    // project_branches table may not exist yet
  }
}

export function ensurePaperAnnotationsSchema(db: DatabaseConnection): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_annotations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch_id TEXT NOT NULL DEFAULT '',
      branch_name TEXT NOT NULL DEFAULT '',
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      page_number INTEGER,
      rects_json TEXT,
      file_path TEXT,
      start_offset INTEGER,
      end_offset INTEGER,
      start_line INTEGER,
      end_line INTEGER,
      quote_text TEXT NOT NULL,
      note_text TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_paper_annotations_project
      ON paper_annotations (project_id, created_at DESC);
  `);
  const cols = db.prepare("PRAGMA table_info(paper_annotations)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  if (!colSet.has("branch_id")) {
    db.exec("ALTER TABLE paper_annotations ADD COLUMN branch_id TEXT NOT NULL DEFAULT ''");
  }
  if (!colSet.has("branch_name")) {
    db.exec("ALTER TABLE paper_annotations ADD COLUMN branch_name TEXT NOT NULL DEFAULT ''");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_paper_annotations_project_branch ON paper_annotations (project_id, branch_id, created_at DESC)");
  backfillLegacyAnnotationBranches(db);
  ensuredDbs.add(db);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function parseRects(input: unknown): AnnotationRect[] {
  if (!Array.isArray(input)) return [];
  const out: AnnotationRect[] = [];
  for (const item of input.slice(0, 80)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const x = clamp01(Number(rec.x));
    const y = clamp01(Number(rec.y));
    const w = clamp01(Number(rec.w));
    const h = clamp01(Number(rec.h));
    if (w > 0.001 && h > 0.001) {
      out.push({ x, y, w, h });
    }
  }
  return out;
}

function rowToDto(row: PaperAnnotationRow): PaperAnnotationDto {
  let rects: AnnotationRect[] = [];
  if (row.rects_json) {
    try {
      rects = parseRects(JSON.parse(row.rects_json));
    } catch {
      rects = [];
    }
  }
  return {
    id: row.id,
    projectId: row.project_id,
    branchId: row.branch_id ?? "",
    branchName: row.branch_name ?? "",
    authorId: row.author_id,
    authorName: row.author_name,
    sourceKind: row.source_kind === "editor" ? "editor" : "pdf",
    pageNumber: row.page_number,
    rects,
    filePath: row.file_path,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    startLine: row.start_line,
    endLine: row.end_line,
    quoteText: row.quote_text,
    noteText: row.note_text,
    resolved: Boolean(row.resolved),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function sanitizeOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

export function registerPaperAnnotationRoutes(
  app: FastifyInstance,
  context: { db: DatabaseConnection }
): void {
  const { db } = context;
  ensurePaperAnnotationsSchema(db);

  app.get("/api/projects/:id/annotations", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = (request.query ?? {}) as { branchId?: string };
    const branchId = typeof query.branchId === "string" ? query.branchId.trim() : "";
    const rows = branchId
      ? (db
          .prepare("SELECT * FROM paper_annotations WHERE project_id = ? AND branch_id = ? ORDER BY created_at DESC")
          .all(id, branchId) as PaperAnnotationRow[])
      : (db
          .prepare("SELECT * FROM paper_annotations WHERE project_id = ? ORDER BY created_at DESC")
          .all(id) as PaperAnnotationRow[]);
    return { annotations: rows.map(rowToDto) };
  });

  app.post("/api/projects/:id/annotations", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    const body = (request.body ?? {}) as Record<string, unknown>;
    const sourceKind = body.sourceKind === "editor" ? "editor" : body.sourceKind === "pdf" ? "pdf" : null;
    if (!sourceKind) return apiError(reply, 400, "REQUEST_INVALID");

    const quoteText = typeof body.quoteText === "string" ? body.quoteText.trim().slice(0, 4000) : "";
    const noteText = typeof body.noteText === "string" ? body.noteText.trim().slice(0, 5000) : "";
    if (!quoteText || !noteText) return apiError(reply, 400, "REQUEST_INVALID");

    const pageNumber = sourceKind === "pdf" ? sanitizeOptionalInt(body.pageNumber) : null;
    const rects = sourceKind === "pdf" ? parseRects(body.rects) : [];
    const filePath = typeof body.filePath === "string" && body.filePath.trim()
      ? body.filePath.trim().slice(0, 512)
      : null;
    const startOffset = sourceKind === "editor" ? sanitizeOptionalInt(body.startOffset) : null;
    const endOffset = sourceKind === "editor" ? sanitizeOptionalInt(body.endOffset) : null;
    const startLine = sourceKind === "editor" ? sanitizeOptionalInt(body.startLine) : null;
    const endLine = sourceKind === "editor" ? sanitizeOptionalInt(body.endLine) : null;

    if (sourceKind === "pdf" && (!pageNumber || pageNumber < 1 || rects.length === 0)) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    if (sourceKind === "editor" && (!filePath || startOffset === null || endOffset === null || endOffset <= startOffset)) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }

    const annotationId = randomUUID();
    const createdAt = now();
    const authorName = (user.display_name || user.username || "User").trim();
    const requestedBranchId = typeof body.branchId === "string" ? body.branchId.trim() : "";
    const branch = resolveProjectBranch(db, id, requestedBranchId || undefined);

    db.prepare(`
      INSERT INTO paper_annotations (
        id, project_id, branch_id, branch_name, author_id, author_name, source_kind,
        page_number, rects_json, file_path, start_offset, end_offset, start_line, end_line,
        quote_text, note_text, resolved, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      annotationId,
      id,
      branch.id,
      branch.name,
      user.id,
      authorName,
      sourceKind,
      pageNumber,
      rects.length > 0 ? JSON.stringify(rects) : null,
      filePath,
      startOffset,
      endOffset,
      startLine,
      endLine,
      quoteText,
      noteText,
      createdAt,
      createdAt
    );

    const row = db
      .prepare("SELECT * FROM paper_annotations WHERE id = ?")
      .get(annotationId) as PaperAnnotationRow;
    const targetLabel = sourceKind === "pdf" && pageNumber
      ? `PDF 第 ${pageNumber} 页`
      : `${filePath || "源码"}${startLine ? ` L${startLine}` : ""}`;
    appendProjectActivity(db, {
      projectId: id,
      category: "annotation_add",
      actor: authorName,
      target: targetLabel,
      summary: noteText.slice(0, 140),
      detailText: `原文：「${quoteText.slice(0, 320)}」\n批注：${noteText}`
    });
    return reply.code(201).send({ annotation: rowToDto(row) });
  });

  app.patch("/api/projects/:id/annotations/:annotationId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, annotationId } = request.params as { id: string; annotationId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    const existing = db
      .prepare("SELECT * FROM paper_annotations WHERE id = ? AND project_id = ?")
      .get(annotationId, id) as PaperAnnotationRow | undefined;
    if (!existing) return apiError(reply, 404, "COMMENT_NOT_FOUND");

    const body = (request.body ?? {}) as Record<string, unknown>;
    const nextNote = typeof body.noteText === "string"
      ? body.noteText.trim().slice(0, 5000)
      : existing.note_text;
    if (!nextNote) return apiError(reply, 400, "REQUEST_INVALID");
    const nextResolved = typeof body.resolved === "boolean"
      ? (body.resolved ? 1 : 0)
      : existing.resolved;
    const updatedAt = now();

    db.prepare(`
      UPDATE paper_annotations
      SET note_text = ?, resolved = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(nextNote, nextResolved, updatedAt, annotationId, id);

    const updated = db
      .prepare("SELECT * FROM paper_annotations WHERE id = ?")
      .get(annotationId) as PaperAnnotationRow;
    const actorName = (user.display_name || user.username || "网页用户").trim();
    const targetLabel = existing.source_kind === "pdf" && existing.page_number
      ? `PDF 第 ${existing.page_number} 页`
      : `${existing.file_path || "源码"}${existing.start_line ? ` L${existing.start_line}` : ""}`;
    if (nextNote !== existing.note_text) {
      appendProjectActivity(db, {
        projectId: id,
        category: "annotation_edit",
        actor: actorName,
        target: targetLabel,
        summary: `修改批注：${nextNote.slice(0, 120)}`,
        detailText: `原文：「${existing.quote_text.slice(0, 260)}」\n原批注：${existing.note_text}\n新批注：${nextNote}`
      });
    }
    if (nextResolved !== existing.resolved) {
      appendProjectActivity(db, {
        projectId: id,
        category: "annotation_resolve",
        actor: actorName,
        target: targetLabel,
        summary: nextResolved ? `标记已改：${nextNote.slice(0, 110)}` : `恢复待改：${nextNote.slice(0, 110)}`,
        detailText: `原文：「${existing.quote_text.slice(0, 260)}」\n批注：${nextNote}`
      });
    }
    return { annotation: rowToDto(updated) };
  });

  app.delete("/api/projects/:id/annotations/:annotationId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, annotationId } = request.params as { id: string; annotationId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    const beforeDel = db
      .prepare("SELECT * FROM paper_annotations WHERE id = ? AND project_id = ?")
      .get(annotationId, id) as PaperAnnotationRow | undefined;
    if (!beforeDel) return apiError(reply, 404, "COMMENT_NOT_FOUND");
    db.prepare("DELETE FROM paper_annotations WHERE id = ? AND project_id = ?").run(annotationId, id);
    const targetLabel = beforeDel.source_kind === "pdf" && beforeDel.page_number
      ? `PDF 第 ${beforeDel.page_number} 页`
      : `${beforeDel.file_path || "源码"}${beforeDel.start_line ? ` L${beforeDel.start_line}` : ""}`;
    appendProjectActivity(db, {
      projectId: id,
      category: "annotation_delete",
      actor: (user.display_name || user.username || "网页用户").trim(),
      target: targetLabel,
      summary: `删除批注：${beforeDel.note_text.slice(0, 120)}`,
      detailText: `原文：「${beforeDel.quote_text.slice(0, 260)}」\n已删批注：${beforeDel.note_text}`
    });
    return { ok: true };
  });
}
