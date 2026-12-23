import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import { availablePdf } from "./compileArtifacts.js";
import { outputRoot } from "./files.js";
import { withBasePath } from "../shared/basePath.js";

const execFileAsync = promisify(execFile);

const MAX_THUMB_PAGES = 5;
const THUMB_HEIGHT_PX = 1024;
const THUMB_JPEG_QUALITY = 92;
const RENDER_TIMEOUT_MS = 20_000;

export interface PdfPageThumbItem {
  page: number;
  url: string;
}

export interface PdfPagesManifest {
  available: boolean;
  totalPages: number;
  renderedPages: number;
  cacheKey: string | null;
  pages: PdfPageThumbItem[];
}

interface StoredThumbMeta {
  totalPages: number;
  renderedPages: number;
  pages: number[];
}

const inflightRenders = new Map<string, Promise<StoredThumbMeta>>();

function sanitizeCacheKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
}

function thumbRootDir(config: Config, projectId: string): string {
  return path.join(outputRoot(config, projectId), ".texlite", "page-thumbs");
}

function readCachedMeta(targetDir: string): StoredThumbMeta | null {
  try {
    const raw = fs.readFileSync(path.join(targetDir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw) as StoredThumbMeta;
    if (!parsed || !Array.isArray(parsed.pages) || parsed.pages.length === 0) return null;
    for (const page of parsed.pages) {
      const file = path.join(targetDir, `page-${page}.jpg`);
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function detectPdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pdfinfo", [pdfPath], {
      timeout: 8_000,
      maxBuffer: 512 * 1024
    });
    const match = /^Pages:\s+(\d+)/m.exec(stdout);
    if (match) {
      const count = Number.parseInt(match[1], 10);
      if (Number.isInteger(count) && count > 0) return count;
    }
  } catch { /* fallback to rendered page count below */ }
  return 0;
}

async function renderThumbnails(pdfPath: string, rootDir: string, cacheKey: string): Promise<StoredThumbMeta> {
  const targetDir = path.join(rootDir, cacheKey);
  const cached = readCachedMeta(targetDir);
  if (cached) return cached;

  fs.mkdirSync(rootDir, { recursive: true });
  const tmpDir = path.join(rootDir, `.tmp-${cacheKey}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const detectedPages = await detectPdfPageCount(pdfPath);
    const limit = detectedPages > 0 ? Math.min(detectedPages, MAX_THUMB_PAGES) : MAX_THUMB_PAGES;
    const prefix = path.join(tmpDir, "raw");

    await execFileAsync(
      "pdftoppm",
      [
        "-jpeg",
        "-jpegopt", `quality=${THUMB_JPEG_QUALITY}`,
        "-scale-to", String(THUMB_HEIGHT_PX),
        "-f", "1",
        "-l", String(limit),
        pdfPath,
        prefix
      ],
      { timeout: RENDER_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
    );

    const generated = fs.readdirSync(tmpDir)
      .map((name) => {
        const match = /^raw-(\d+)\.jpg$/i.exec(name);
        return match ? { name, page: Number.parseInt(match[1], 10) } : null;
      })
      .filter((entry): entry is { name: string; page: number } => entry !== null)
      .sort((a, b) => a.page - b.page);

    const pages: number[] = [];
    for (let i = 0; i < generated.length; i++) {
      const pageNum = i + 1;
      fs.renameSync(path.join(tmpDir, generated[i].name), path.join(tmpDir, `page-${pageNum}.jpg`));
      pages.push(pageNum);
    }

    const totalPages = Math.max(detectedPages, pages.length);
    const meta: StoredThumbMeta = { totalPages, renderedPages: pages.length, pages };
    fs.writeFileSync(path.join(tmpDir, "meta.json"), JSON.stringify(meta));

    if (fs.existsSync(targetDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return readCachedMeta(targetDir) ?? meta;
    }
    fs.renameSync(tmpDir, targetDir);

    // Prune older cache keys for this project so disk footprint stays tiny.
    for (const entry of fs.readdirSync(rootDir)) {
      if (entry === cacheKey || entry.startsWith(".tmp-")) continue;
      fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true });
    }
    return meta;
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

export async function getProjectPdfPages(
  config: Config,
  projectId: string,
  mainFile: string
): Promise<PdfPagesManifest> {
  const pdf = availablePdf(config, projectId, mainFile);
  if (!pdf) {
    return { available: false, totalPages: 0, renderedPages: 0, cacheKey: null, pages: [] };
  }
  const stat = fs.statSync(pdf.path, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    return { available: false, totalPages: 0, renderedPages: 0, cacheKey: null, pages: [] };
  }

  const cacheKey = sanitizeCacheKey(`${pdf.version}-${Math.floor(stat.mtimeMs)}-${stat.size}-v3`);
  const rootDir = thumbRootDir(config, projectId);
  const flightKey = `${projectId}:${cacheKey}`;

  let metaPromise = inflightRenders.get(flightKey);
  if (!metaPromise) {
    metaPromise = renderThumbnails(pdf.path, rootDir, cacheKey).finally(() => {
      inflightRenders.delete(flightKey);
    });
    inflightRenders.set(flightKey, metaPromise);
  }

  const meta = await metaPromise;
  if (meta.pages.length === 0) {
    return { available: false, totalPages: 0, renderedPages: 0, cacheKey: null, pages: [] };
  }

  return {
    available: true,
    totalPages: meta.totalPages,
    renderedPages: meta.renderedPages,
    cacheKey,
    pages: meta.pages.map((page) => ({
      page,
      url: withBasePath(config.basePath, `/api/projects/${projectId}/pdf-pages/${page}?v=${encodeURIComponent(cacheKey)}`)
    }))
  };
}

export async function resolveProjectPdfPageImage(
  config: Config,
  projectId: string,
  mainFile: string,
  pageNumber: number,
  requestedVersion?: string
): Promise<{ filePath: string; cacheKey: string; immutable: boolean } | null> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > MAX_THUMB_PAGES) return null;
  const manifest = await getProjectPdfPages(config, projectId, mainFile);
  if (!manifest.available || !manifest.cacheKey || pageNumber > manifest.renderedPages) return null;
  const filePath = path.join(thumbRootDir(config, projectId), manifest.cacheKey, `page-${pageNumber}.jpg`);
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
  return {
    filePath,
    cacheKey: manifest.cacheKey,
    immutable: Boolean(requestedVersion && requestedVersion === manifest.cacheKey)
  };
}
