import { appendProjectActivity } from "../projectActivityLog.js";
import { scheduleAutoHarvestForProject } from "./researchHub.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { makeDiff } from "@sanity/diff-match-patch";
import { requireUser } from "../auth.js";
import type { CollaborationService } from "../collaboration.js";
import type { Config } from "../config.js";
import type { DatabaseConnection, ProjectRow } from "../db.js";
import { resolveSourcePath, safeRelativePath, sourceRoot } from "../files.js";
import type { HistoryReason } from "../history.js";
import { apiError, httpError } from "../http.js";
import type { LatexCompletionService } from "../latexCompletion.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import type { ProjectOutlineService } from "../projectOutline.js";
import { accessibleProject, canEdit } from "../projects.js";
import { extractArchiveZip, hasDocumentClass, ZipValidationError } from "../zip.js";
import { isTextContent } from "../../shared/fileTypes.js";
import { now, requireEditableProject, touchProject } from "./projectShared.js";

export interface ProjectBranchRow {
  id: string;
  project_id: string;
  version_number: number;
  name: string;
  label: string;
  parent_branch_id: string | null;
  main_file: string;
  created_by: string | null;
  created_by_username?: string | null;
  created_at: string;
  updated_at: string;
  is_active: number;
}

export interface ProjectBranchJson {
  id: string;
  projectId: string;
  versionNumber: number;
  name: string;
  label: string;
  parentBranchId: string | null;
  mainFile: string;
  createdByUsername: string | null;
  createdAt: string;
  updatedAt: string;
  isActive: boolean;
}

export interface BranchChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  addedLines: number;
  deletedLines: number;
}

export interface BranchDiffSummary {
  totalAddedLines: number;
  totalDeletedLines: number;
  changedFiles: BranchChangedFile[];
}

interface ProjectBranchRouteContext {
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  latexCompletions: LatexCompletionService;
  projectOutlines: ProjectOutlineService;
  recordHistory: (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[]) => unknown;
}

const MAX_DIFF_FILE_BYTES = 1024 * 1024; // 1 MB per text file for summary diff

export function ensureBranchTable(db: DatabaseConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_branches (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      name TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      parent_branch_id TEXT REFERENCES project_branches(id) ON DELETE SET NULL,
      main_file TEXT NOT NULL DEFAULT 'main.tex',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      UNIQUE(project_id, version_number),
      UNIQUE(project_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_project_branches_project ON project_branches(project_id, version_number);
  `);
}

function branchesRoot(config: Config, projectId: string): string {
  return path.join(config.projectsDir, projectId, "branches");
}

function branchDir(config: Config, projectId: string, branchId: string): string {
  return path.join(branchesRoot(config, projectId), branchId);
}

function branchToJson(row: ProjectBranchRow): ProjectBranchJson {
  return {
    id: row.id,
    projectId: row.project_id,
    versionNumber: row.version_number,
    name: row.name,
    label: row.label,
    parentBranchId: row.parent_branch_id,
    mainFile: row.main_file,
    createdByUsername: row.created_by_username ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isActive: Boolean(row.is_active)
  };
}

function copyTreeClean(src: string, dst: string): void {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(src)) return;
  const walk = (currentSrc: string, currentDst: string): void => {
    for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name.startsWith(".texlite-")) continue;
      if (entry.isSymbolicLink()) continue;
      const from = path.join(currentSrc, entry.name);
      const to = path.join(currentDst, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, to);
      } else if (entry.isFile()) {
        fs.copyFileSync(from, to);
      }
    }
  };
  walk(src, dst);
}

function replaceSourceTree(targetSourceDir: string, fromDir: string): void {
  fs.mkdirSync(targetSourceDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(targetSourceDir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    fs.rmSync(path.join(targetSourceDir, entry.name), { recursive: true, force: true });
  }
  if (!fs.existsSync(fromDir)) return;
  const walk = (currentSrc: string, currentDst: string): void => {
    for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name.startsWith(".texlite-")) continue;
      if (entry.isSymbolicLink()) continue;
      const from = path.join(currentSrc, entry.name);
      const to = path.join(currentDst, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, to);
      } else if (entry.isFile()) {
        fs.copyFileSync(from, to);
      }
    }
  };
  walk(fromDir, targetSourceDir);
}

function collectFilesMap(rootDir: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(rootDir)) return result;
  const walk = (currentDir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name.startsWith(".texlite-")) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(currentDir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        result.set(rel, full);
      }
    }
  };
  walk(rootDir, "");
  return result;
}

function countLines(text: string): number {
  if (!text) return 0;
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

function countLineDiff(before: string, after: string): { added: number; deleted: number } {
  if (before === after) return { added: 0, deleted: 0 };
  const lineMap = new Map<string, string>();
  const lines: string[] = [""];
  const encode = (src: string): string => {
    const out: string[] = [];
    for (let start = 0; start < src.length;) {
      const nl = src.indexOf("\n", start);
      const end = nl < 0 ? src.length : nl + 1;
      const line = src.slice(start, end);
      let tok = lineMap.get(line);
      if (tok === undefined) {
        if (lines.length >= 0xd7ff) {
          out.push(String.fromCharCode(0xd7ff));
          break;
        }
        const id = lines.length;
        tok = String.fromCharCode(id);
        lines.push(line);
        lineMap.set(line, tok);
      }
      out.push(tok);
      start = end;
    }
    return out.join("");
  };
  const diffs = makeDiff(encode(before), encode(after), { checkLines: false, timeout: 0.5 });
  let added = 0;
  let deleted = 0;
  for (const [op, chunk] of diffs) {
    if (op === 1) added += chunk.length;
    else if (op === -1) deleted += chunk.length;
  }
  return { added, deleted };
}

function readComparableFile(filePath: string): { isText: boolean; text: string; buffer: Buffer } {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_DIFF_FILE_BYTES) {
    return { isText: false, text: "", buffer: Buffer.alloc(0) };
  }
  const buffer = fs.readFileSync(filePath);
  if (isTextContent(buffer)) {
    return { isText: true, text: buffer.toString("utf8"), buffer };
  }
  return { isText: false, text: "", buffer };
}

function computeDiffSummary(baseDir: string, currentDir: string): BranchDiffSummary {
  const baseFiles = collectFilesMap(baseDir);
  const currentFiles = collectFilesMap(currentDir);
  const allPaths = Array.from(new Set([...baseFiles.keys(), ...currentFiles.keys()])).sort();
  const changedFiles: BranchChangedFile[] = [];
  let totalAddedLines = 0;
  let totalDeletedLines = 0;

  for (const rel of allPaths) {
    const baseAbs = baseFiles.get(rel);
    const currAbs = currentFiles.get(rel);
    if (!baseAbs && currAbs) {
      const curr = readComparableFile(currAbs);
      const added = curr.isText ? countLines(curr.text) : 0;
      totalAddedLines += added;
      changedFiles.push({ path: rel, status: "added", addedLines: added, deletedLines: 0 });
    } else if (baseAbs && !currAbs) {
      const base = readComparableFile(baseAbs);
      const deleted = base.isText ? countLines(base.text) : 0;
      totalDeletedLines += deleted;
      changedFiles.push({ path: rel, status: "deleted", addedLines: 0, deletedLines: deleted });
    } else if (baseAbs && currAbs) {
      const baseStat = fs.statSync(baseAbs);
      const currStat = fs.statSync(currAbs);
      if (baseStat.size > MAX_DIFF_FILE_BYTES || currStat.size > MAX_DIFF_FILE_BYTES) {
        if (baseStat.size !== currStat.size) {
          changedFiles.push({ path: rel, status: "modified", addedLines: 0, deletedLines: 0 });
        }
        continue;
      }
      const base = readComparableFile(baseAbs);
      const curr = readComparableFile(currAbs);
      if (base.isText && curr.isText) {
        if (base.text !== curr.text) {
          const { added, deleted } = countLineDiff(base.text, curr.text);
          totalAddedLines += added;
          totalDeletedLines += deleted;
          changedFiles.push({ path: rel, status: "modified", addedLines: added, deletedLines: deleted });
        }
      } else if (!base.buffer.equals(curr.buffer)) {
        changedFiles.push({ path: rel, status: "modified", addedLines: 0, deletedLines: 0 });
      }
    }
  }

  return { totalAddedLines, totalDeletedLines, changedFiles };
}

function listProjectBranches(db: DatabaseConnection, projectId: string): ProjectBranchRow[] {
  return db.prepare(`
    SELECT b.*, u.username AS created_by_username
    FROM project_branches b
    LEFT JOIN users u ON u.id = b.created_by
    WHERE b.project_id = ?
    ORDER BY b.version_number ASC
  `).all(projectId) as ProjectBranchRow[];
}

function ensureInitialBranch(config: Config, db: DatabaseConnection, project: ProjectRow): ProjectBranchRow[] {
  let rows = listProjectBranches(db, project.id);
  if (rows.length > 0) return rows;
  const id = randomUUID();
  const ts = project.created_at || now();
  db.prepare(`
    INSERT OR IGNORE INTO project_branches
      (id, project_id, version_number, name, label, parent_branch_id, main_file, created_by, created_at, updated_at, is_active)
    VALUES (?, ?, 1, 'v1', '初始版本', NULL, ?, ?, ?, ?, 1)
  `).run(id, project.id, project.main_file, project.owner_id, ts, ts);
  rows = listProjectBranches(db, project.id);
  const v1 = rows[0];
  if (v1) {
    const dir = branchDir(config, project.id, v1.id);
    if (!fs.existsSync(dir)) {
      copyTreeClean(sourceRoot(config, project.id), dir);
    }
  }
  return rows;
}

function resolveBaseBranch(rows: ProjectBranchRow[], active: ProjectBranchRow | undefined): ProjectBranchRow | null {
  if (!active) return null;
  if (active.parent_branch_id) {
    const parent = rows.find((r) => r.id === active.parent_branch_id);
    if (parent) return parent;
  }
  const earlier = rows.filter((r) => r.version_number < active.version_number);
  return earlier.length > 0 ? earlier[earlier.length - 1] : null;
}

async function detectMainTex(dir: string, files: string[], fallbackMain: string): Promise<string> {
  if (files.includes(fallbackMain)) return fallbackMain;
  const texFiles = files.filter((f) => f.toLowerCase().endsWith(".tex"));
  if (texFiles.length === 1) return texFiles[0];
  for (const file of texFiles) {
    try {
      const text = await fs.promises.readFile(path.join(dir, file), "utf8");
      if (hasDocumentClass(text)) return file;
    } catch { /* ignore */ }
  }
  return texFiles[0] ?? fallbackMain;
}

function buildBranchStatePayload(config: Config, db: DatabaseConnection, project: ProjectRow, requestedBaseId?: string) {
  const rows = ensureInitialBranch(config, db, project);
  const active = rows.find((r) => r.is_active) ?? rows[rows.length - 1];
  const base = requestedBaseId
    ? rows.find((r) => r.id === requestedBaseId && r.id !== active?.id) ?? resolveBaseBranch(rows, active)
    : resolveBaseBranch(rows, active);
  const diffSummary: BranchDiffSummary = base
    ? computeDiffSummary(branchDir(config, project.id, base.id), sourceRoot(config, project.id))
    : { totalAddedLines: 0, totalDeletedLines: 0, changedFiles: [] };
  return {
    branches: rows.map(branchToJson),
    activeBranchId: active?.id ?? null,
    baseBranchId: base?.id ?? null,
    diffSummary
  };
}

/** Register project version/branch evolution endpoints (v1, v2, v3... + multi-ZIP upload + previous-version diff). */
export function registerProjectBranchRoutes(app: FastifyInstance, context: ProjectBranchRouteContext): void {
  const { config, db, collaboration, projectMutations, latexCompletions, projectOutlines, recordHistory } = context;
  ensureBranchTable(db);

  app.get("/api/projects/:id/branches", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const { baseBranchId } = request.query as { baseBranchId?: string };
    try { await Promise.resolve(collaboration.flushProject(id)); } catch { /* ignore */ }
    return buildBranchStatePayload(config, db, project, baseBranchId);
  });

  app.get("/api/projects/:id/branches/base-file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const { path: rawPath, baseBranchId } = request.query as { path?: string; baseBranchId?: string };
    if (!rawPath || typeof rawPath !== "string") return apiError(reply, 400, "REQUEST_INVALID");
    const relative = safeRelativePath(rawPath);
    const rows = ensureInitialBranch(config, db, project);
    const active = rows.find((r) => r.is_active) ?? rows[rows.length - 1];
    const base = baseBranchId
      ? rows.find((r) => r.id === baseBranchId && r.id !== active?.id) ?? resolveBaseBranch(rows, active)
      : resolveBaseBranch(rows, active);
    if (!base) {
      return { exists: false, isText: true, content: null, baseBranch: null };
    }
    const baseRoot = path.resolve(branchDir(config, id, base.id));
    const target = path.resolve(baseRoot, relative);
    if (target !== baseRoot && !target.startsWith(`${baseRoot}${path.sep}`)) {
      return apiError(reply, 400, "PATH_INVALID");
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return { exists: false, isText: true, content: "", baseBranch: branchToJson(base) };
    }
    const stat = fs.statSync(target);
    if (stat.size > MAX_DIFF_FILE_BYTES) {
      return { exists: true, isText: false, content: null, baseBranch: branchToJson(base) };
    }
    const bytes = fs.readFileSync(target);
    if (!isTextContent(bytes)) {
      return { exists: true, isText: false, content: null, baseBranch: branchToJson(base) };
    }
    return {
      exists: true,
      isText: true,
      content: bytes.toString("utf8"),
      baseBranch: branchToJson(base)
    };
  });

  app.post("/api/projects/:id/branches", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = (request.body ?? {}) as { label?: unknown };
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 120) : "";

    return await projectMutations.runWrite(id, () => {
      const currentProject = requireEditableProject(db, id, user);
      const rows = ensureInitialBranch(config, db, currentProject);
      const oldActive = rows.find((r) => r.is_active) ?? rows[rows.length - 1];
      const srcDir = sourceRoot(config, id);
      if (oldActive) {
        copyTreeClean(srcDir, branchDir(config, id, oldActive.id));
        db.prepare("UPDATE project_branches SET main_file = ?, updated_at = ?, is_active = 0 WHERE id = ?")
          .run(currentProject.main_file, now(), oldActive.id);
      }
      const nextNum = rows.reduce((max, r) => Math.max(max, r.version_number), 0) + 1;
      const newId = randomUUID();
      const name = `v${nextNum}`;
      const ts = now();
      copyTreeClean(srcDir, branchDir(config, id, newId));
      db.prepare(`
        INSERT INTO project_branches
          (id, project_id, version_number, name, label, parent_branch_id, main_file, created_by, created_at, updated_at, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(newId, id, nextNum, name, label || `基于 ${oldActive?.name ?? "v1"} 新建`, oldActive?.id ?? null, currentProject.main_file, user.id, ts, ts);
      touchProject(db, id, user.id);
      recordHistory(id, user.id, "file", []);
      const payload = buildBranchStatePayload(config, db, currentProject);
      const branch = payload.branches.find((b) => b.id === newId) ?? null;
      appendProjectActivity(db, {
        projectId: id,
        category: "version_create",
        actor: (user.display_name || user.username || "网页用户").trim(),
        target: name,
        summary: `新建版本快照 ${name}${label ? ` · ${label}` : ""}`,
        branchName: name,
        branchLabel: label
      });
      return reply.code(201).send({ branch, ...payload });
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.post("/api/projects/:id/branches/upload-zip", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");

    const part = await request.file();
    if (!part) return apiError(reply, 400, "UPLOAD_EMPTY");
    const { label: rawLabel } = request.query as { label?: string };
    const uploadName = part.filename || "archive.zip";
    const label = typeof rawLabel === "string" && rawLabel.trim()
      ? rawLabel.trim().slice(0, 120)
      : uploadName.slice(0, 120);

    const uploadLimit = config.maxUploadBytes;
    const tmpDir = path.join(config.dataDir, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const tmpZip = path.join(tmpDir, `branch-zip-${randomUUID()}.zip`);
    const stagingDir = path.join(tmpDir, `branch-stage-${randomUUID()}`);
    let byteLength = 0;

    try {
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          byteLength += chunk.length;
          if (byteLength > uploadLimit) callback(new Error("FILE_TOO_LARGE"));
          else callback(null, chunk);
        }
      });
      await pipeline(part.file, limiter, fs.createWriteStream(tmpZip, { mode: 0o600 }));
      const zipBuffer = fs.readFileSync(tmpZip);
      let extractedFiles: string[];
      try {
        extractedFiles = await extractArchiveZip(zipBuffer, stagingDir, config.maxUploadBytes);
      } catch (error) {
        if (error instanceof ZipValidationError) return apiError(reply, 400, error.code, error.details);
        throw error;
      }

      return await projectMutations.runExclusive(id, "upload version zip", async () => {
        const currentProject = requireEditableProject(db, id, user);
        const rows = ensureInitialBranch(config, db, currentProject);
        const oldActive = rows.find((r) => r.is_active) ?? rows[rows.length - 1];
        const srcDir = sourceRoot(config, id);
        if (oldActive) {
          copyTreeClean(srcDir, branchDir(config, id, oldActive.id));
          db.prepare("UPDATE project_branches SET main_file = ?, updated_at = ?, is_active = 0 WHERE id = ?")
            .run(currentProject.main_file, now(), oldActive.id);
        }
        const nextNum = rows.reduce((max, r) => Math.max(max, r.version_number), 0) + 1;
        const newId = randomUUID();
        const name = `v${nextNum}`;
        const ts = now();
        const newMainFile = await detectMainTex(stagingDir, extractedFiles, currentProject.main_file);
        copyTreeClean(stagingDir, branchDir(config, id, newId));
        replaceSourceTree(srcDir, stagingDir);

        db.prepare(`
          INSERT INTO project_branches
            (id, project_id, version_number, name, label, parent_branch_id, main_file, created_by, created_at, updated_at, is_active)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(newId, id, nextNum, name, label, oldActive?.id ?? null, newMainFile, user.id, ts, ts);
        db.prepare("UPDATE projects SET main_file = ?, updated_at = ?, last_modified_by = ? WHERE id = ?")
          .run(newMainFile, ts, user.id, id);

        latexCompletions.invalidate(id);
        projectOutlines.invalidate(id);
        recordHistory(id, user.id, "file", extractedFiles);
        const updatedProject = accessibleProject(db, id, user)!;
        const payload = buildBranchStatePayload(config, db, updatedProject);
        const branch = payload.branches.find((b) => b.id === newId) ?? null;
        appendProjectActivity(db, {
          projectId: id,
          category: "version_upload",
          actor: (user.display_name || user.username || "网页用户").trim(),
          target: name,
          summary: `上传新版 ZIP ${name}（${extractedFiles.length} 个文件）${label ? ` · ${label}` : ""}`,
          branchName: name,
          branchLabel: label
        });
        scheduleAutoHarvestForProject(config, db, id);
        return reply.code(201).send({ branch, mainFile: newMainFile, extractedCount: extractedFiles.length, ...payload });
      }, { preflight: () => { requireEditableProject(db, id, user); } });
    } catch (error) {
      if (error instanceof Error && error.message === "FILE_TOO_LARGE") {
        return apiError(reply, 413, "FILE_TOO_LARGE", { path: uploadName, size: Math.floor(uploadLimit / 1024 / 1024) });
      }
      throw error;
    } finally {
      fs.rmSync(tmpZip, { force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  });

  app.post("/api/projects/:id/branches/:branchId/checkout", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, branchId } = request.params as { id: string; branchId: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");

    return await projectMutations.runExclusive(id, "switch version", () => {
      const currentProject = requireEditableProject(db, id, user);
      const rows = ensureInitialBranch(config, db, currentProject);
      const target = rows.find((r) => r.id === branchId);
      if (!target) throw httpError(404, "PATH_NOT_FOUND");
      const oldActive = rows.find((r) => r.is_active);
      const srcDir = sourceRoot(config, id);
      if (oldActive && oldActive.id !== target.id) {
        copyTreeClean(srcDir, branchDir(config, id, oldActive.id));
        db.prepare("UPDATE project_branches SET main_file = ?, updated_at = ?, is_active = 0 WHERE id = ?")
          .run(currentProject.main_file, now(), oldActive.id);
        const targetDir = branchDir(config, id, target.id);
        replaceSourceTree(srcDir, targetDir);
        const ts = now();
        db.prepare("UPDATE project_branches SET is_active = 1, updated_at = ? WHERE id = ?").run(ts, target.id);
        let nextMain = target.main_file;
        try {
          const absMain = resolveSourcePath(config, id, nextMain);
          if (!fs.existsSync(absMain)) {
            const firstTex = Array.from(collectFilesMap(srcDir).keys()).find((f) => f.toLowerCase().endsWith(".tex"));
            if (firstTex) nextMain = firstTex;
          }
        } catch { /* keep target.main_file */ }
        db.prepare("UPDATE projects SET main_file = ?, updated_at = ?, last_modified_by = ? WHERE id = ?")
          .run(nextMain, ts, user.id, id);
        latexCompletions.invalidate(id);
        projectOutlines.invalidate(id);
      }
      const updatedProject = accessibleProject(db, id, user)!;
      const payload = buildBranchStatePayload(config, db, updatedProject);
      const branch = payload.branches.find((b) => b.id === target.id) ?? null;
      if (branch) {
        appendProjectActivity(db, {
          projectId: id,
          category: "version_checkout",
          actor: (user.display_name || user.username || "网页用户").trim(),
          target: branch.name,
          summary: `切换到版本 ${branch.name}${branch.label ? ` · ${branch.label}` : ""}`,
          branchName: branch.name,
          branchLabel: branch.label
        });
      }
      return { branch, mainFile: updatedProject.main_file, ...payload };
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.patch("/api/projects/:id/branches/:branchId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, branchId } = request.params as { id: string; branchId: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = (request.body ?? {}) as { label?: unknown };
    if (typeof body.label !== "string" || body.label.trim().length > 120) return apiError(reply, 400, "REQUEST_INVALID");
    const updated = db.prepare("UPDATE project_branches SET label = ?, updated_at = ? WHERE id = ? AND project_id = ?")
      .run(body.label.trim(), now(), branchId, id);
    if (updated.changes === 0) return apiError(reply, 404, "PATH_NOT_FOUND");
    return buildBranchStatePayload(config, db, project);
  });

  app.delete("/api/projects/:id/branches/:branchId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, branchId } = request.params as { id: string; branchId: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const rows = ensureInitialBranch(config, db, project);
    const target = rows.find((r) => r.id === branchId);
    if (!target) return apiError(reply, 404, "PATH_NOT_FOUND");
    if (target.is_active) return apiError(reply, 400, "REQUEST_INVALID");
    db.prepare("DELETE FROM project_branches WHERE id = ? AND project_id = ?").run(branchId, id);
    fs.rmSync(branchDir(config, id, branchId), { recursive: true, force: true });
    return buildBranchStatePayload(config, db, project);
  });
}
