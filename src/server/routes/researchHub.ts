import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import type { Config } from "../config.js";
import type { DatabaseConnection } from "../db.js";
import { sourceRoot } from "../files.js";
import { apiError } from "../http.js";
import { accessibleProject } from "../projects.js";
import { appendProjectActivity } from "../projectActivityLog.js";
import { now } from "./projectShared.js";
import {
  callZhipuChat,
  extractArxivId,
  fetchArxivMetadata,
  getZhipuConfig,
  parseZhipuJson
} from "../zhipuClient.js";

export type LiteratureRole = "Baseline" | "Method" | "Survey" | "Dataset" | "Theory" | "Other";

export interface ResearchLiteratureDto {
  id: string;
  title: string;
  authors: string;
  year: string;
  arxivId: string;
  url: string;
  collection: string;
  readPeriod: string;
  roleTag: LiteratureRole;
  userNote: string;
  abstract: string;
  wikiProblem: string;
  wikiMethod: string;
  wikiDataset: string;
  wikiFindings: string;
  concepts: string[];
  linkedProjectIds: string[];
  sourceType: "manual" | "zotero_seed" | "arxiv_import" | "project_auto";
  sourceProjectId: string | null;
  citationKey: string;
  aiStatus: "pending" | "ready" | "failed";
  createdAt: string;
  updatedAt: string;
}

export interface ResearchProgressReportDto {
  id: string;
  scope: string;
  scopeLabel: string;
  windowDays: number;
  fullSummary: string;
  tldrZh: string;
  linkedLiteratureIds: string[];
  linkedProjectIds: string[];
  stats: {
    fileEdits: number;
    annotations: number;
    versions: number;
    newLiterature: number;
    activeProjects: number;
  };
  modelUsed: string;
  createdAt: string;
}

interface LitRow {
  id: string;
  title: string;
  authors: string;
  year: string;
  arxiv_id: string;
  url: string;
  collection: string;
  read_period: string;
  role_tag: string;
  user_note: string;
  abstract: string;
  wiki_problem: string;
  wiki_method: string;
  wiki_dataset: string;
  wiki_findings: string;
  concepts_json: string;
  linked_project_ids_json: string;
  source_type: string;
  source_project_id: string | null;
  citation_key: string;
  ai_status: string;
  created_at: string;
  updated_at: string;
}

interface ReportRow {
  id: string;
  scope: string;
  scope_label: string;
  window_days: number;
  full_summary: string;
  tldr_zh: string;
  linked_literature_ids_json: string;
  linked_project_ids_json: string;
  stats_json: string;
  model_used: string;
  created_at: string;
}

const ensuredDbs = new WeakSet<DatabaseConnection>();

export interface AutoHarvestJobState {
  running: boolean;
  projectId: string | null;
  projectName: string;
  stage: string;
  processedProjects: number;
  totalProjects: number;
  addedCount: number;
  updatedCount: number;
  lastError: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  steps: Array<{ ts: string; status: "running" | "done" | "error"; message: string }>;
}

const harvestState: AutoHarvestJobState = {
  running: false,
  projectId: null,
  projectName: "",
  stage: "idle",
  processedProjects: 0,
  totalProjects: 0,
  addedCount: 0,
  updatedCount: 0,
  lastError: null,
  startedAt: null,
  finishedAt: null,
  steps: []
};

function pushHarvestStep(status: "running" | "done" | "error", message: string): void {
  harvestState.stage = message;
  harvestState.steps.push({ ts: now(), status, message });
  if (harvestState.steps.length > 60) harvestState.steps.shift();
}

export function ensureResearchHubSchema(db: DatabaseConnection): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS research_literature (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      authors TEXT NOT NULL DEFAULT '',
      year TEXT NOT NULL DEFAULT '',
      arxiv_id TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      collection TEXT NOT NULL DEFAULT '未分类',
      read_period TEXT NOT NULL DEFAULT '',
      role_tag TEXT NOT NULL DEFAULT 'Other',
      user_note TEXT NOT NULL DEFAULT '',
      abstract TEXT NOT NULL DEFAULT '',
      wiki_problem TEXT NOT NULL DEFAULT '',
      wiki_method TEXT NOT NULL DEFAULT '',
      wiki_dataset TEXT NOT NULL DEFAULT '',
      wiki_findings TEXT NOT NULL DEFAULT '',
      concepts_json TEXT NOT NULL DEFAULT '[]',
      linked_project_ids_json TEXT NOT NULL DEFAULT '[]',
      source_type TEXT NOT NULL DEFAULT 'manual',
      source_project_id TEXT,
      citation_key TEXT NOT NULL DEFAULT '',
      ai_status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_research_lit_updated ON research_literature (updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_research_lit_arxiv ON research_literature (arxiv_id);

    CREATE TABLE IF NOT EXISTS research_progress_reports (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'all',
      scope_label TEXT NOT NULL DEFAULT '全部科研项目',
      window_days INTEGER NOT NULL DEFAULT 7,
      full_summary TEXT NOT NULL,
      tldr_zh TEXT NOT NULL,
      linked_literature_ids_json TEXT NOT NULL DEFAULT '[]',
      linked_project_ids_json TEXT NOT NULL DEFAULT '[]',
      stats_json TEXT NOT NULL DEFAULT '{}',
      model_used TEXT NOT NULL DEFAULT 'glm-5.3-flash',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_research_reports_created ON research_progress_reports (created_at DESC);
  `);
  ensuredDbs.add(db);
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function normalizeRole(raw: unknown): LiteratureRole {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s.includes("base")) return "Baseline";
  if (s.includes("method") || s.includes("方法")) return "Method";
  if (s.includes("survey") || s.includes("综述")) return "Survey";
  if (s.includes("data") || s.includes("bench") || s.includes("数据")) return "Dataset";
  if (s.includes("theory") || s.includes("理论")) return "Theory";
  return "Other";
}

function rowToLit(row: LitRow): ResearchLiteratureDto {
  return {
    id: row.id,
    title: row.title,
    authors: row.authors,
    year: row.year,
    arxivId: row.arxiv_id,
    url: row.url,
    collection: row.collection,
    readPeriod: row.read_period,
    roleTag: normalizeRole(row.role_tag),
    userNote: row.user_note,
    abstract: row.abstract,
    wikiProblem: row.wiki_problem,
    wikiMethod: row.wiki_method,
    wikiDataset: row.wiki_dataset,
    wikiFindings: row.wiki_findings,
    concepts: parseJsonArray(row.concepts_json),
    linkedProjectIds: parseJsonArray(row.linked_project_ids_json),
    sourceType: (row.source_type as ResearchLiteratureDto["sourceType"]) || "manual",
    sourceProjectId: row.source_project_id,
    citationKey: row.citation_key,
    aiStatus: (row.ai_status as ResearchLiteratureDto["aiStatus"]) || "pending",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToReport(row: ReportRow): ResearchProgressReportDto {
  let stats = { fileEdits: 0, annotations: 0, versions: 0, newLiterature: 0, activeProjects: 0 };
  try {
    stats = { ...stats, ...(JSON.parse(row.stats_json) as Partial<typeof stats>) };
  } catch { /* ignore */ }
  return {
    id: row.id,
    scope: row.scope,
    scopeLabel: row.scope_label,
    windowDays: row.window_days,
    fullSummary: row.full_summary,
    tldrZh: row.tldr_zh,
    linkedLiteratureIds: parseJsonArray(row.linked_literature_ids_json),
    linkedProjectIds: parseJsonArray(row.linked_project_ids_json),
    stats,
    modelUsed: row.model_used,
    createdAt: row.created_at
  };
}

function normalizeTitleKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
}

function listAllProjectsBrief(db: DatabaseConnection): Array<{ id: string; name: string; projectGroup: string }> {
  const rows = db
    .prepare("SELECT id, name, COALESCE(project_group, '') AS project_group FROM projects ORDER BY updated_at DESC")
    .all() as Array<{ id: string; name: string; project_group: string }>;
  return rows.map((r) => ({ id: r.id, name: r.name, projectGroup: r.project_group }));
}

function findExistingLiterature(db: DatabaseConnection, title: string, arxivId: string): LitRow | undefined {
  if (arxivId) {
    const byArxiv = db.prepare("SELECT * FROM research_literature WHERE arxiv_id = ? LIMIT 1").get(arxivId) as LitRow | undefined;
    if (byArxiv) return byArxiv;
  }
  const key = normalizeTitleKey(title);
  if (!key || key.length < 6) return undefined;
  const all = db.prepare("SELECT * FROM research_literature").all() as LitRow[];
  return all.find((r) => normalizeTitleKey(r.title) === key);
}

/** Use glm-5.3-flash to compile an EmpiricalWiki-style structured entity card for one literature item. */
export async function enrichLiteratureWithZhipu(db: DatabaseConnection, litId: string): Promise<ResearchLiteratureDto | null> {
  const row = db.prepare("SELECT * FROM research_literature WHERE id = ?").get(litId) as LitRow | undefined;
  if (!row) return null;

  let title = row.title;
  let authors = row.authors;
  let year = row.year;
  let abstract = row.abstract;
  let url = row.url;
  const arxivId = row.arxiv_id || extractArxivId(row.url) || "";

  if (arxivId && (!abstract || /^arXiv[:\s]?\d/i.test(title))) {
    const meta = await fetchArxivMetadata(arxivId);
    if (meta) {
      if (/^arXiv[:\s]?\d/i.test(title) || !title.trim()) title = meta.title;
      if (!authors) authors = meta.authors;
      if (!year) year = meta.year;
      if (!abstract) abstract = meta.abstract;
      if (!url) url = meta.url;
    }
  }

  const projects = listAllProjectsBrief(db);
  const projectListText = projects.map((p) => `- ${p.id}: ${p.name}${p.projectGroup ? ` (分组:${p.projectGroup})` : ""}`).join("\n");

  const prompt = `你是科研知识库（EmpiricalWiki）的文献结构化整理助手。请严格基于下面给出的论文信息，提炼一张简洁、高信息密度的中文结构化知识卡片，并判断它与当前在研论文项目的关联关系。

论文信息：
- 标题：${title}
- 作者：${authors || "未知"}
- 年份：${year || "未知"}
- arXiv ID：${arxivId || "无"}
- 分类文件夹：${row.collection}
- 用户备注：${row.user_note || "无"}
- 摘要：${abstract || "（未抓取到摘要，请结合标题与用户备注做谨慎、不编造具体数字的概括）"}

当前系统中的在研论文项目列表：
${projectListText || "（暂无）"}

请严格输出合法 JSON（不要 markdown 说明，不要编造未给出的实验数字）：
{
  "roleTag": "Baseline | Method | Survey | Dataset | Theory | Other",
  "wikiProblem": "一句话说清该论文解决的核心研究问题（40-90字中文）",
  "wikiMethod": "核心方法/架构/机制要点（60-140字中文）",
  "wikiDataset": "涉及的数据集、基准或实验设定（30-80字中文，未知则写基于标题/上下文的适用场景）",
  "wikiFindings": "核心结论及对我们科研项目的直接借鉴/对比价值（50-120字中文）",
  "concepts": ["概念标签1", "概念标签2", "概念标签3", "概念标签4"],
  "linkedProjectIds": ["与该论文高度相关的项目ID，可为空数组"]
}`;

  try {
    const res = await callZhipuChat({
      messages: [
        { role: "system", content: "你是严谨的科研文献知识图谱专家，只输出严格 JSON。" },
        { role: "user", content: prompt }
      ],
      maxTokens: 1200,
      temperature: 0.2,
      disableThinking: true
    });

    const parsed = parseZhipuJson<{
      roleTag?: string;
      wikiProblem?: string;
      wikiMethod?: string;
      wikiDataset?: string;
      wikiFindings?: string;
      concepts?: string[];
      linkedProjectIds?: string[];
    }>(res.content);

    const validProjIds = new Set(projects.map((p) => p.id));
    const existingLinked = parseJsonArray(row.linked_project_ids_json);
    const aiLinked = (parsed.linkedProjectIds ?? []).filter((id) => validProjIds.has(id));
    const mergedLinked = Array.from(new Set([...existingLinked, ...aiLinked]));
    const concepts = Array.isArray(parsed.concepts)
      ? parsed.concepts.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
      : parseJsonArray(row.concepts_json);

    const nextRole = row.role_tag && row.role_tag !== "Other"
      ? normalizeRole(row.role_tag)
      : normalizeRole(parsed.roleTag);

    const ts = now();
    db.prepare(`
      UPDATE research_literature
      SET title = ?, authors = ?, year = ?, arxiv_id = ?, url = ?, abstract = ?,
          role_tag = ?, wiki_problem = ?, wiki_method = ?, wiki_dataset = ?, wiki_findings = ?,
          concepts_json = ?, linked_project_ids_json = ?, ai_status = 'ready', updated_at = ?
      WHERE id = ?
    `).run(
      title,
      authors,
      year,
      arxivId,
      url,
      abstract,
      nextRole,
      (parsed.wikiProblem ?? "").slice(0, 600),
      (parsed.wikiMethod ?? "").slice(0, 800),
      (parsed.wikiDataset ?? "").slice(0, 600),
      (parsed.wikiFindings ?? "").slice(0, 800),
      JSON.stringify(concepts),
      JSON.stringify(mergedLinked),
      ts,
      litId
    );
  } catch (err) {
    db.prepare("UPDATE research_literature SET title = ?, authors = ?, year = ?, abstract = ?, url = ?, ai_status = 'failed', updated_at = ? WHERE id = ?")
      .run(title, authors, year, abstract, url, now(), litId);
    throw err;
  }

  const updated = db.prepare("SELECT * FROM research_literature WHERE id = ?").get(litId) as LitRow | undefined;
  return updated ? rowToLit(updated) : null;
}

/** Parse BibTeX entries cleanly into a map keyed by lowercase citation key. */
function parseBibEntries(bibText: string): Map<string, { key: string; title: string; author: string; year: string; url: string; arxivId: string; raw: string }> {
  const out = new Map<string, { key: string; title: string; author: string; year: string; url: string; arxivId: string; raw: string }>();
  const entryRegex = /@\w+\s*\{\s*([^,\s]+)\s*,([\s\S]*?)(?=\n@|\s*$)/g;
  let m: RegExpExecArray | null;
  while ((m = entryRegex.exec(bibText)) !== null) {
    const key = m[1]!.trim();
    const body = m[2]!;
    const extractField = (name: string): string => {
      const re = new RegExp(`(?:^|[,\\n])\\s*${name}\\s*=\\s*(?:\\{((?:[^{}]|\\{[^{}]*\\})*)\\}|"([^"]*)"|(\\d{4}))`, "i");
      const fm = re.exec(body);
      const val = fm ? (fm[1] ?? fm[2] ?? fm[3] ?? "") : "";
      return val.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
    };
    const title = extractField("title");
    if (!title) continue;
    const author = extractField("author");
    const year = extractField("year");
    const url = extractField("url");
    const eprint = extractField("eprint");
    const note = extractField("note");
    const journal = extractField("journal");
    const arxivId = extractArxivId(`${eprint} ${url} ${note} ${journal}`) ?? "";
    const resolvedUrl = url || (arxivId ? `https://arxiv.org/abs/${arxivId}` : "");
    out.set(key.toLowerCase(), {
      key,
      title,
      author,
      year,
      url: resolvedUrl,
      arxivId,
      raw: `${key}: "${title}" (${author.slice(0, 80)}, ${year}${arxivId ? `, arXiv:${arxivId}` : ""})`
    });
  }
  return out;
}

function collectFilesRecursive(dir: string, exts: string[], relBase = ""): Array<{ relPath: string; fullPath: string }> {
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ relPath: string; fullPath: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath, exts, relPath));
    } else if (exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      results.push({ relPath, fullPath });
    }
  }
  return results;
}

/**
 * Automatically harvest experiment & baseline literature from a project's .tex + .bib files
 * using Zhipu glm-5.3-flash!
 */
export async function harvestProjectLiteratureWithZhipu(
  config: Config,
  db: DatabaseConnection,
  projectId: string,
  actor = "5.3-Flash 自动提取"
): Promise<{ added: number; updated: number; projectName: string }> {
  ensureResearchHubSchema(db);
  const proj = db.prepare("SELECT id, name, COALESCE(project_group, '') AS project_group FROM projects WHERE id = ?").get(projectId) as
    | { id: string; name: string; project_group: string }
    | undefined;
  if (!proj) return { added: 0, updated: 0, projectName: "" };

  const root = sourceRoot(config, projectId);
  const texFiles = collectFilesRecursive(root, [".tex"]);
  const bibFiles = collectFilesRecursive(root, [".bib"]);

  // Build full BibTeX dictionary
  const bibMap = new Map<string, { key: string; title: string; author: string; year: string; url: string; arxivId: string; raw: string }>();
  for (const bf of bibFiles) {
    try {
      const content = fs.readFileSync(bf.fullPath, "utf8");
      for (const [k, v] of parseBibEntries(content)) {
        bibMap.set(k, v);
      }
    } catch { /* ignore */ }
  }

  // Prioritize experiments, evaluation, baseline, tables, method, related work .tex files
  const priorityScore = (p: string): number => {
    const low = p.toLowerCase();
    if (/(exp|eval|baseline|ablat|result|table)/.test(low)) return 100;
    if (/(method|approach|framework|model)/.test(low)) return 70;
    if (/(related|intro)/.test(low)) return 50;
    if (low === "main.tex" || low === "paper.tex") return 40;
    return 20;
  };
  texFiles.sort((a, b) => priorityScore(b.relPath) - priorityScore(a.relPath));

  // Extract experiment/baseline excerpts & cited keys
  const citedKeysInExp = new Set<string>();
  const allCitedKeys = new Set<string>();
  const expSnippets: string[] = [];
  let snippetBudget = 11_000;

  for (const tf of texFiles) {
    let text = "";
    try {
      text = fs.readFileSync(tf.fullPath, "utf8");
    } catch { continue; }

    const citeRe = /\\(?:cite|citep|citet|citealp|citeauthor|parencite|textcite)\*?(?:\[[^\]]*\])*\{([^}]+)\}/g;
    let cm: RegExpExecArray | null;
    const isExpFile = /(exp|eval|baseline|ablat|result|table|method)/i.test(tf.relPath);
    while ((cm = citeRe.exec(text)) !== null) {
      for (const rawKey of cm[1]!.split(",")) {
        const k = rawKey.trim().toLowerCase();
        if (!k) continue;
        allCitedKeys.add(k);
        if (isExpFile) citedKeysInExp.add(k);
      }
    }

    // Also inspect lines mentioning baseline / benchmark / compared / table
    if (snippetBudget > 0 && (isExpFile || /baseline|experiment|benchmark|comparison|ablation|对比|基线|实验/i.test(text))) {
      const cleaned = text.replace(/%.*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
      const slice = cleaned.slice(0, Math.min(3500, snippetBudget));
      if (slice) {
        expSnippets.push(`=== FILE: ${tf.relPath} ===\n${slice}`);
        snippetBudget -= slice.length;
      }
    }
  }

  // Gather candidate bib entries (prioritizing those cited in experiments/baselines)
  const prioritizedKeys = [...citedKeysInExp, ...[...allCitedKeys].filter((k) => !citedKeysInExp.has(k))];
  const candidateBibs: string[] = [];
  for (const k of prioritizedKeys) {
    const entry = bibMap.get(k);
    if (entry) candidateBibs.push(entry.raw);
    if (candidateBibs.length >= 65) break;
  }
  if (candidateBibs.length === 0 && bibMap.size > 0) {
    for (const entry of bibMap.values()) {
      candidateBibs.push(entry.raw);
      if (candidateBibs.length >= 50) break;
    }
  }

  if (expSnippets.length === 0 && candidateBibs.length === 0) {
    return { added: 0, updated: 0, projectName: proj.name };
  }

  const prompt = `你是 WANGverleaf 的科研文献自动提取引擎（由 glm-5.3-flash 驱动）。
请分析论文项目「${proj.name}」的实验/方法片段和 BibTeX 参考文献表，精准提取该项目在 **实验部分（Experiments）、对比基线（Baselines）、核心评测基准（Benchmarks/Datasets）与直接借鉴的方法（Methods）** 中最重要的代表性论文（最多提取 12 篇，优先提取实验表格里真正作为 Baseline 对比或核心依托的文献，避免无关泛泛引用）。

【论文实验与方法片段】：
${expSnippets.join("\n\n").slice(0, 10000)}

【候选 BibTeX 条目】：
${candidateBibs.join("\n").slice(0, 9000)}

请严格输出合法 JSON（不要 markdown 解释，所有标题/作者/年份优先严格对齐候选 BibTeX，切勿编造不存在的 arXiv ID）：
{
  "papers": [
    {
      "citationKey": "对应bib中的key，没有则空字符串",
      "title": "论文完整英文或中文标题",
      "authors": "作者（如 Xue et al.）",
      "year": "四位年份如 2025",
      "arxivId": "如有则填如 1706.03762，不确定则留空",
      "url": "如有则填链接，否则留空",
      "roleTag": "Baseline | Method | Dataset | Survey | Theory",
      "userNote": "说明这篇论文在项目「${proj.name}」实验/Baseline中的具体角色（20-60字中文）",
      "wikiProblem": "该论文解决的核心问题（30-70字中文）",
      "wikiMethod": "核心方法要点（40-100字中文）",
      "wikiDataset": "涉及的数据集或评测设定（20-60字中文）",
      "wikiFindings": "在「${proj.name}」中对比或借鉴的关键启示（30-80字中文）",
      "concepts": ["概念1", "概念2", "概念3"]
    }
  ]
}`;

  const res = await callZhipuChat({
    messages: [
      { role: "system", content: "你是严谨的学术论文实验与 Baseline 文献自动提取器，只输出合法 JSON。" },
      { role: "user", content: prompt }
    ],
    maxTokens: 3800,
    temperature: 0.2,
    disableThinking: true,
    timeoutMs: 95_000
  });

  const parsed = parseZhipuJson<{ papers?: Array<Record<string, unknown>> }>(res.content);
  const papers = Array.isArray(parsed.papers) ? parsed.papers : [];

  let added = 0;
  let updated = 0;
  const ts = now();
  const newlyAddedTitles: string[] = [];

  for (const p of papers.slice(0, 15)) {
    const citationKey = String(p.citationKey ?? "").trim();
    const bibMatch = citationKey ? bibMap.get(citationKey.toLowerCase()) : undefined;
    const title = (bibMatch?.title || String(p.title ?? "")).trim();
    if (!title || title.length < 4) continue;
    const authors = (bibMatch?.author || String(p.authors ?? "")).trim().slice(0, 240);
    const year = (bibMatch?.year || String(p.year ?? "")).trim().slice(0, 10);
    const arxivId = bibMatch?.arxivId || extractArxivId(String(p.arxivId ?? "") + " " + String(p.url ?? "")) || "";
    const url = bibMatch?.url || String(p.url ?? "").trim() || (arxivId ? `https://arxiv.org/abs/${arxivId}` : "");
    const roleTag = normalizeRole(p.roleTag);
    const userNote = String(p.userNote ?? "").trim().slice(0, 500);
    const wikiProblem = String(p.wikiProblem ?? "").trim().slice(0, 600);
    const wikiMethod = String(p.wikiMethod ?? "").trim().slice(0, 800);
    const wikiDataset = String(p.wikiDataset ?? "").trim().slice(0, 600);
    const wikiFindings = String(p.wikiFindings ?? "").trim().slice(0, 800);
    const concepts = Array.isArray(p.concepts)
      ? p.concepts.map((c) => String(c).trim()).filter(Boolean).slice(0, 6)
      : [];

    const existing = findExistingLiterature(db, title, arxivId);
    if (existing) {
      const mergedProjects = Array.from(new Set([...parseJsonArray(existing.linked_project_ids_json), projectId]));
      const mergedConcepts = Array.from(new Set([...parseJsonArray(existing.concepts_json), ...concepts])).slice(0, 8);
      const nextNote = existing.user_note
        ? (existing.user_note.includes(proj.name) ? existing.user_note : `${existing.user_note}；[${proj.name}] ${userNote}`.slice(0, 800))
        : `[${proj.name}] ${userNote}`;
      db.prepare(`
        UPDATE research_literature
        SET authors = CASE WHEN authors = '' THEN ? ELSE authors END,
            year = CASE WHEN year = '' THEN ? ELSE year END,
            arxiv_id = CASE WHEN arxiv_id = '' THEN ? ELSE arxiv_id END,
            url = CASE WHEN url = '' THEN ? ELSE url END,
            user_note = ?,
            wiki_problem = CASE WHEN wiki_problem = '' THEN ? ELSE wiki_problem END,
            wiki_method = CASE WHEN wiki_method = '' THEN ? ELSE wiki_method END,
            wiki_dataset = CASE WHEN wiki_dataset = '' THEN ? ELSE wiki_dataset END,
            wiki_findings = CASE WHEN wiki_findings = '' THEN ? ELSE wiki_findings END,
            concepts_json = ?,
            linked_project_ids_json = ?,
            ai_status = 'ready',
            updated_at = ?
        WHERE id = ?
      `).run(
        authors, year, arxivId, url, nextNote,
        wikiProblem, wikiMethod, wikiDataset, wikiFindings,
        JSON.stringify(mergedConcepts), JSON.stringify(mergedProjects), ts, existing.id
      );
      updated++;
    } else {
      const litId = randomUUID();
      db.prepare(`
        INSERT INTO research_literature (
          id, title, authors, year, arxiv_id, url, collection, read_period, role_tag, user_note,
          abstract, wiki_problem, wiki_method, wiki_dataset, wiki_findings,
          concepts_json, linked_project_ids_json, source_type, source_project_id, citation_key, ai_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 'project_auto', ?, ?, 'ready', ?, ?)
      `).run(
        litId,
        title,
        authors,
        year,
        arxivId,
        url,
        `项目Baseline · ${proj.name}`,
        `自动提取 (${ts.slice(0, 10)})`,
        roleTag,
        userNote || `自动从项目「${proj.name}」实验/Baseline 提取`,
        wikiProblem,
        wikiMethod,
        wikiDataset,
        wikiFindings,
        JSON.stringify(concepts),
        JSON.stringify([projectId]),
        projectId,
        citationKey,
        ts,
        ts
      );
      added++;
      newlyAddedTitles.push(title);
    }
  }

  if (added > 0) {
    appendProjectActivity(db, {
      projectId,
      category: "manual_note",
      actor,
      target: "文献收集库",
      summary: `5.3-Flash 自动提取实验/Baseline 文献：新增 ${added} 篇，关联更新 ${updated} 篇`,
      detailText: newlyAddedTitles.slice(0, 10).map((t, i) => `${i + 1}. ${t}`).join("\n")
    });
  }

  return { added, updated, projectName: proj.name };
}

/** Fire-and-forget trigger called when a new version ZIP is uploaded to a project. */
export function scheduleAutoHarvestForProject(config: Config, db: DatabaseConnection, projectId: string): void {
  if (!getZhipuConfig().configured) return;
  if (harvestState.running) return;
  setTimeout(() => {
    void harvestProjectLiteratureWithZhipu(config, db, projectId, "5.3-Flash 上传自动同步").catch(() => {});
  }, 1500);
}

/** Build EmpiricalWiki-style unified Knowledge Graph linking Projects <-> Papers <-> Concepts. */
function buildKnowledgeGraph(db: DatabaseConnection) {
  const projects = listAllProjectsBrief(db);
  const litRows = db.prepare("SELECT * FROM research_literature ORDER BY updated_at DESC").all() as LitRow[];
  const papers = litRows.map(rowToLit);

  const nodes: Array<{
    id: string;
    kind: "project" | "paper" | "concept";
    label: string;
    sublabel: string;
    role?: string;
    refId?: string;
    degree: number;
  }> = [];
  const edges: Array<{ source: string; target: string; kind: "links" | "concept" }> = [];

  const degreeMap = new Map<string, number>();
  const bump = (id: string) => degreeMap.set(id, (degreeMap.get(id) ?? 0) + 1);

  for (const p of projects) {
    nodes.push({
      id: `proj:${p.id}`,
      kind: "project",
      label: p.name,
      sublabel: p.projectGroup || "在研论文项目",
      refId: p.id,
      degree: 0
    });
  }

  const conceptCounts = new Map<string, number>();
  for (const paper of papers) {
    for (const c of paper.concepts) {
      const k = c.trim();
      if (k) conceptCounts.set(k, (conceptCounts.get(k) ?? 0) + 1);
    }
  }
  const topConcepts = [...conceptCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([name]) => name);
  const topConceptSet = new Set(topConcepts);

  for (const c of topConcepts) {
    nodes.push({
      id: `concept:${c}`,
      kind: "concept",
      label: c,
      sublabel: `${conceptCounts.get(c)} 篇文献`,
      degree: 0
    });
  }

  for (const paper of papers) {
    const pid = `paper:${paper.id}`;
    nodes.push({
      id: pid,
      kind: "paper",
      label: paper.title.length > 42 ? `${paper.title.slice(0, 42)}…` : paper.title,
      sublabel: `${paper.roleTag} · ${paper.collection}`,
      role: paper.roleTag,
      refId: paper.id,
      degree: 0
    });
    for (const linkedProjId of paper.linkedProjectIds) {
      if (projects.some((p) => p.id === linkedProjId)) {
        edges.push({ source: pid, target: `proj:${linkedProjId}`, kind: "links" });
        bump(pid);
        bump(`proj:${linkedProjId}`);
      }
    }
    for (const c of paper.concepts) {
      if (topConceptSet.has(c)) {
        edges.push({ source: pid, target: `concept:${c}`, kind: "concept" });
        bump(pid);
        bump(`concept:${c}`);
      }
    }
  }

  for (const n of nodes) {
    n.degree = degreeMap.get(n.id) ?? 0;
  }

  return { nodes, edges };
}

export function registerResearchHubRoutes(
  app: FastifyInstance,
  context: { config: Config; db: DatabaseConnection }
): void {
  const { config, db } = context;
  ensureResearchHubSchema(db);

  // ---------------- LITERATURE COLLECTION ----------------
  app.get("/api/research/literature", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;

    const rows = db.prepare("SELECT * FROM research_literature ORDER BY updated_at DESC").all() as LitRow[];
    const items = rows.map(rowToLit);
    const projects = listAllProjectsBrief(db);
    const zhipu = getZhipuConfig();

    return {
      items,
      projects,
      harvestState,
      zhipu: { configured: zhipu.configured, model: zhipu.model }
    };
  });

  app.post("/api/research/literature", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const actor = (user.display_name || user.username || "网页用户").trim();

    // Support batch lines (URLs/arXiv links + inline notes) OR single structured paper
    const rawBatch = typeof body.batchText === "string" ? body.batchText.trim() : "";
    const autoEnrich = body.autoEnrich !== false;
    const defaultCollection = typeof body.collection === "string" && body.collection.trim()
      ? body.collection.trim().slice(0, 80)
      : "日常收集";
    const defaultPeriod = typeof body.readPeriod === "string" && body.readPeriod.trim()
      ? body.readPeriod.trim().slice(0, 40)
      : now().slice(0, 10);
    const defaultLinked = Array.isArray(body.linkedProjectIds)
      ? body.linkedProjectIds.filter((x): x is string => typeof x === "string")
      : [];

    const createdItems: ResearchLiteratureDto[] = [];

    if (rawBatch) {
      const lines = rawBatch.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines.slice(0, 25)) {
        const arxivId = extractArxivId(line) ?? "";
        let url = "";
        const urlMatch = /(https?:\/\/\S+)/i.exec(line);
        if (urlMatch) url = urlMatch[1]!;
        else if (arxivId) url = `https://arxiv.org/abs/${arxivId}`;

        const restText = line.replace(/(https?:\/\/\S+)/gi, "").trim();
        let title = "";
        let authors = "";
        let year = "";
        let abstract = "";
        let userNote = "";

        if (arxivId) {
          userNote = restText;
          const meta = await fetchArxivMetadata(arxivId);
          if (meta) {
            title = meta.title;
            authors = meta.authors;
            year = meta.year;
            abstract = meta.abstract;
            url = meta.url;
          } else {
            title = `arXiv:${arxivId}`;
          }
        } else {
          title = restText || line;
        }

        if (!title) continue;
        const roleTag: LiteratureRole = /baseline/i.test(userNote)
          ? "Baseline"
          : /method|方法/i.test(userNote)
            ? "Method"
            : /survey|综述/i.test(title + " " + userNote)
              ? "Survey"
              : "Other";

        const existing = findExistingLiterature(db, title, arxivId);
        if (existing) {
          createdItems.push(rowToLit(existing));
          continue;
        }

        const id = randomUUID();
        const ts = now();
        db.prepare(`
          INSERT INTO research_literature (
            id, title, authors, year, arxiv_id, url, collection, read_period, role_tag, user_note,
            abstract, concepts_json, linked_project_ids_json, source_type, ai_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'pending', ?, ?)
        `).run(
          id, title, authors, year, arxivId, url, defaultCollection, defaultPeriod, roleTag, userNote,
          abstract, JSON.stringify(defaultLinked), arxivId ? "arxiv_import" : "manual", ts, ts
        );

        let finalItem = rowToLit(db.prepare("SELECT * FROM research_literature WHERE id = ?").get(id) as LitRow);
        if (autoEnrich && getZhipuConfig().configured) {
          try {
            const enriched = await enrichLiteratureWithZhipu(db, id);
            if (enriched) finalItem = enriched;
          } catch { /* keep raw record */ }
        }
        createdItems.push(finalItem);

        // Log into linked project(s) so 科研进展 sees it immediately
        for (const pid of finalItem.linkedProjectIds.slice(0, 3)) {
          appendProjectActivity(db, {
            projectId: pid,
            category: "manual_note",
            actor,
            target: "文献收集库",
            summary: `新增关联文献：${finalItem.title.slice(0, 100)}`,
            detailText: finalItem.userNote ? `备注：${finalItem.userNote}` : finalItem.wikiFindings
          });
        }
      }
      return reply.code(201).send({ items: createdItems });
    }

    // Single structured creation
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    const arxivId = extractArxivId(String(body.arxivId ?? "") + " " + rawUrl) ?? "";
    let title = typeof body.title === "string" ? body.title.trim() : "";
    let authors = typeof body.authors === "string" ? body.authors.trim() : "";
    let year = typeof body.year === "string" ? body.year.trim() : "";
    let abstract = typeof body.abstract === "string" ? body.abstract.trim() : "";
    let url = rawUrl || (arxivId ? `https://arxiv.org/abs/${arxivId}` : "");
    const userNote = typeof body.userNote === "string" ? body.userNote.trim() : "";
    const roleTag = normalizeRole(body.roleTag);

    if (arxivId && (!title || !abstract)) {
      const meta = await fetchArxivMetadata(arxivId);
      if (meta) {
        if (!title) title = meta.title;
        if (!authors) authors = meta.authors;
        if (!year) year = meta.year;
        if (!abstract) abstract = meta.abstract;
        if (!url) url = meta.url;
      }
    }
    if (!title) {
      if (arxivId) title = `arXiv:${arxivId}`;
      else return apiError(reply, 400, "REQUEST_INVALID");
    }

    const id = randomUUID();
    const ts = now();
    db.prepare(`
      INSERT INTO research_literature (
        id, title, authors, year, arxiv_id, url, collection, read_period, role_tag, user_note,
        abstract, concepts_json, linked_project_ids_json, source_type, ai_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'pending', ?, ?)
    `).run(
      id, title, authors, year, arxivId, url, defaultCollection, defaultPeriod, roleTag, userNote,
      abstract, JSON.stringify(defaultLinked), arxivId ? "arxiv_import" : "manual", ts, ts
    );

    let item = rowToLit(db.prepare("SELECT * FROM research_literature WHERE id = ?").get(id) as LitRow);
    if (autoEnrich && getZhipuConfig().configured) {
      try {
        const enriched = await enrichLiteratureWithZhipu(db, id);
        if (enriched) item = enriched;
      } catch { /* keep raw record */ }
    }

    for (const pid of item.linkedProjectIds.slice(0, 3)) {
      appendProjectActivity(db, {
        projectId: pid,
        category: "manual_note",
        actor,
        target: "文献收集库",
        summary: `新增关联文献：${item.title.slice(0, 100)}`,
        detailText: item.userNote || item.wikiFindings
      });
    }

    return reply.code(201).send({ item });
  });

  app.patch("/api/research/literature/:litId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { litId } = request.params as { litId: string };
    const existing = db.prepare("SELECT * FROM research_literature WHERE id = ?").get(litId) as LitRow | undefined;
    if (!existing) return apiError(reply, 404, "NOT_FOUND");

    const body = (request.body ?? {}) as Record<string, unknown>;
    const ts = now();
    db.prepare(`
      UPDATE research_literature
      SET title = ?, authors = ?, year = ?, url = ?, collection = ?, read_period = ?,
          role_tag = ?, user_note = ?, wiki_problem = ?, wiki_method = ?, wiki_dataset = ?, wiki_findings = ?,
          concepts_json = ?, linked_project_ids_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      typeof body.title === "string" && body.title.trim() ? body.title.trim() : existing.title,
      typeof body.authors === "string" ? body.authors.trim() : existing.authors,
      typeof body.year === "string" ? body.year.trim() : existing.year,
      typeof body.url === "string" ? body.url.trim() : existing.url,
      typeof body.collection === "string" && body.collection.trim() ? body.collection.trim() : existing.collection,
      typeof body.readPeriod === "string" ? body.readPeriod.trim() : existing.read_period,
      body.roleTag !== undefined ? normalizeRole(body.roleTag) : existing.role_tag,
      typeof body.userNote === "string" ? body.userNote.trim() : existing.user_note,
      typeof body.wikiProblem === "string" ? body.wikiProblem.trim() : existing.wiki_problem,
      typeof body.wikiMethod === "string" ? body.wikiMethod.trim() : existing.wiki_method,
      typeof body.wikiDataset === "string" ? body.wikiDataset.trim() : existing.wiki_dataset,
      typeof body.wikiFindings === "string" ? body.wikiFindings.trim() : existing.wiki_findings,
      Array.isArray(body.concepts) ? JSON.stringify(body.concepts.map((x) => String(x).trim()).filter(Boolean)) : existing.concepts_json,
      Array.isArray(body.linkedProjectIds) ? JSON.stringify(body.linkedProjectIds.filter((x): x is string => typeof x === "string")) : existing.linked_project_ids_json,
      ts,
      litId
    );
    const updated = db.prepare("SELECT * FROM research_literature WHERE id = ?").get(litId) as LitRow;
    return { item: rowToLit(updated) };
  });

  app.delete("/api/research/literature/:litId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { litId } = request.params as { litId: string };
    db.prepare("DELETE FROM research_literature WHERE id = ?").run(litId);
    return { ok: true };
  });

  app.post("/api/research/literature/:litId/enrich", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { litId } = request.params as { litId: string };
    try {
      const item = await enrichLiteratureWithZhipu(db, litId);
      if (!item) return apiError(reply, 404, "NOT_FOUND");
      return { item };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : "Enrichment failed" });
    }
  });

  app.post("/api/research/literature/enrich-pending", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const pending = db.prepare("SELECT id, title FROM research_literature WHERE ai_status != 'ready' ORDER BY updated_at DESC LIMIT 20").all() as Array<{ id: string; title: string }>;
    if (pending.length === 0) return { started: false, count: 0 };

    void (async () => {
      for (const row of pending) {
        try {
          await enrichLiteratureWithZhipu(db, row.id);
        } catch { /* continue next */ }
      }
    })();
    return { started: true, count: pending.length };
  });

  // Automated experiment/baseline harvesting via glm-5.3-flash (with live step trace!)
  app.get("/api/research/literature/auto-harvest/status", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { harvestState };
  });

  app.post("/api/research/literature/auto-harvest", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = (request.body ?? {}) as { projectId?: string };

    if (harvestState.running) {
      return { started: false, alreadyRunning: true, harvestState };
    }

    const targets = body.projectId
      ? (() => {
          const p = accessibleProject(db, body.projectId, user);
          return p ? [{ id: p.id, name: p.name }] : [];
        })()
      : listAllProjectsBrief(db).map((p) => ({ id: p.id, name: p.name }));

    if (targets.length === 0) return apiError(reply, 404, "PROJECT_NOT_FOUND");

    harvestState.running = true;
    harvestState.projectId = body.projectId ?? null;
    harvestState.projectName = body.projectId ? targets[0]!.name : "全部在研项目";
    harvestState.processedProjects = 0;
    harvestState.totalProjects = targets.length;
    harvestState.addedCount = 0;
    harvestState.updatedCount = 0;
    harvestState.lastError = null;
    harvestState.startedAt = now();
    harvestState.finishedAt = null;
    harvestState.steps = [];
    pushHarvestStep("running", `启动 glm-5.3-flash 自动文献扫描（共 ${targets.length} 个项目）`);

    void (async () => {
      try {
        for (const target of targets) {
          pushHarvestStep("running", `正在扫描项目「${target.name}」的实验 / Baseline 章节与 .bib 参考文献...`);
          try {
            const r = await harvestProjectLiteratureWithZhipu(config, db, target.id);
            harvestState.addedCount += r.added;
            harvestState.updatedCount += r.updated;
            pushHarvestStep("done", `「${target.name}」完成：新增 ${r.added} 篇，关联更新 ${r.updated} 篇`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            harvestState.lastError = msg;
            pushHarvestStep("error", `「${target.name}」提取异常：${msg.slice(0, 140)}`);
          }
          harvestState.processedProjects++;
        }
        pushHarvestStep("done", `全部扫描完毕：累计新增 ${harvestState.addedCount} 篇、更新关联 ${harvestState.updatedCount} 篇`);
      } finally {
        harvestState.running = false;
        harvestState.finishedAt = now();
      }
    })();

    return reply.code(202).send({ started: true, harvestState });
  });

  // ---------------- KNOWLEDGE GRAPH (EmpiricalWiki-style) ----------------
  app.get("/api/research/graph", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return buildKnowledgeGraph(db);
  });

  // ---------------- RESEARCH PROGRESS & 5.3-FLASH DUAL SUMMARIZER ----------------
  app.get("/api/research/progress", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const query = request.query as { windowDays?: string; projectId?: string };
    const windowDays = Number.parseInt(query.windowDays ?? "7", 10);
    const days = Number.isFinite(windowDays) && windowDays >= 0 ? windowDays : 7;
    const cutoffIso = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : "1970-01-01T00:00:00.000Z";

    const projects = listAllProjectsBrief(db);
    const projNameMap = new Map(projects.map((p) => [p.id, p.name]));

    const logWhere = query.projectId && query.projectId !== "all"
      ? "WHERE project_id = ? AND updated_at >= ?"
      : "WHERE updated_at >= ?";
    const logParams = query.projectId && query.projectId !== "all" ? [query.projectId, cutoffIso] : [cutoffIso];

    let recentLogs: Array<Record<string, unknown>> = [];
    try {
      const rows = db
        .prepare(`SELECT * FROM project_activity_logs ${logWhere} ORDER BY updated_at DESC LIMIT 120`)
        .all(...logParams) as Array<{
          id: string; project_id: string; branch_name: string; category: string;
          actor: string; target: string; summary: string; detail_text: string; updated_at: string;
        }>;
      recentLogs = rows.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        projectName: projNameMap.get(r.project_id) ?? "项目",
        branchName: r.branch_name,
        category: r.category,
        actor: r.actor,
        target: r.target,
        summary: r.summary,
        detailText: r.detail_text,
        updatedAt: r.updated_at
      }));
    } catch { /* table may not exist yet */ }

    const litRows = db
      .prepare("SELECT * FROM research_literature WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 60")
      .all(cutoffIso) as LitRow[];
    const recentLiterature = litRows
      .map(rowToLit)
      .filter((item) => !query.projectId || query.projectId === "all" || item.linkedProjectIds.includes(query.projectId));

    // Recent version branches across projects
    let recentBranches: Array<{ projectId: string; projectName: string; name: string; label: string; createdAt: string }> = [];
    try {
      const bWhere = query.projectId && query.projectId !== "all"
        ? "WHERE project_id = ? AND created_at >= ?"
        : "WHERE created_at >= ?";
      const bRows = db
        .prepare(`SELECT project_id, name, label, created_at FROM project_branches ${bWhere} ORDER BY created_at DESC LIMIT 40`)
        .all(...logParams) as Array<{ project_id: string; name: string; label: string; created_at: string }>;
      recentBranches = bRows.map((b) => ({
        projectId: b.project_id,
        projectName: projNameMap.get(b.project_id) ?? "项目",
        name: b.name,
        label: b.label,
        createdAt: b.created_at
      }));
    } catch { /* ignore */ }

    const reports = (
      db.prepare("SELECT * FROM research_progress_reports ORDER BY created_at DESC LIMIT 30").all() as ReportRow[]
    ).map(rowToReport);

    return {
      projects,
      recentLogs,
      recentLiterature,
      recentBranches,
      reports,
      zhipu: { configured: getZhipuConfig().configured, model: getZhipuConfig().model }
    };
  });

  app.post("/api/research/progress/generate", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = (request.body ?? {}) as { windowDays?: number; projectId?: string; focusPrompt?: string };
    const windowDays = typeof body.windowDays === "number" && body.windowDays >= 0 ? body.windowDays : 7;
    const scope = body.projectId && body.projectId !== "all" ? body.projectId : "all";
    const cutoffIso = windowDays > 0 ? new Date(Date.now() - windowDays * 86_400_000).toISOString() : "1970-01-01T00:00:00.000Z";

    const projects = listAllProjectsBrief(db);
    const projNameMap = new Map(projects.map((p) => [p.id, p.name]));
    const scopeLabel = scope === "all" ? "全部科研项目" : (projNameMap.get(scope) ?? scope);

    const logWhere = scope !== "all" ? "WHERE project_id = ? AND updated_at >= ?" : "WHERE updated_at >= ?";
    const logParams = scope !== "all" ? [scope, cutoffIso] : [cutoffIso];

    let logs: Array<{ project_id: string; branch_name: string; category: string; target: string; summary: string; detail_text: string; updated_at: string }> = [];
    try {
      logs = db.prepare(`SELECT project_id, branch_name, category, target, summary, detail_text, updated_at FROM project_activity_logs ${logWhere} ORDER BY updated_at DESC LIMIT 120`)
        .all(...logParams) as typeof logs;
    } catch { /* ignore */ }

    let branches: Array<{ project_id: string; name: string; label: string; created_at: string }> = [];
    try {
      branches = db.prepare(`SELECT project_id, name, label, created_at FROM project_branches ${logWhere.replace("updated_at", "created_at")} ORDER BY created_at DESC LIMIT 50`)
        .all(...logParams) as typeof branches;
    } catch { /* ignore */ }

    let annotations: Array<{ project_id: string; quote_text: string; note_text: string; resolved: number; updated_at: string }> = [];
    try {
      annotations = db.prepare(`SELECT project_id, quote_text, note_text, resolved, updated_at FROM paper_annotations ${logWhere} ORDER BY updated_at DESC LIMIT 50`)
        .all(...logParams) as typeof annotations;
    } catch { /* ignore */ }

    const allLit = (db.prepare("SELECT * FROM research_literature ORDER BY updated_at DESC").all() as LitRow[]).map(rowToLit);
    const recentLit = allLit
      .filter((l) => l.updatedAt >= cutoffIso)
      .filter((l) => scope === "all" || l.linkedProjectIds.includes(scope));

    const stats = {
      fileEdits: logs.filter((l) => l.category.startsWith("file_")).length,
      annotations: logs.filter((l) => l.category.includes("annotation") || l.category.includes("comment")).length + annotations.length,
      versions: branches.length,
      newLiterature: recentLit.length,
      activeProjects: new Set([...logs.map((l) => l.project_id), ...branches.map((b) => b.project_id)]).size || projects.length
    };

    const projectContext = projects
      .filter((p) => scope === "all" || p.id === scope)
      .map((p) => `- ${p.name}${p.projectGroup ? `（分组：${p.projectGroup}）` : ""}`)
      .join("\n");

    const branchContext = branches
      .slice(0, 35)
      .map((b) => `- [${projNameMap.get(b.project_id) ?? b.project_id}] ${b.name} (${b.created_at.slice(0, 16)}): ${b.label || "版本快照"}`)
      .join("\n");

    const logContext = logs
      .slice(0, 60)
      .map((l) => `- [${projNameMap.get(l.project_id) ?? l.project_id} ${l.branch_name}] (${l.category}) ${l.target}: ${l.summary}${l.detail_text ? ` | 细节: ${l.detail_text.slice(0, 180).replace(/\n/g, " ")}` : ""}`)
      .join("\n");

    const annoContext = annotations
      .slice(0, 25)
      .map((a) => `- [${projNameMap.get(a.project_id) ?? a.project_id}] (${a.resolved ? "已改" : "待改"}) 批注: ${a.note_text.slice(0, 120)}`)
      .join("\n");

    const litContext = (recentLit.length > 0 ? recentLit : allLit.slice(0, 20))
      .slice(0, 30)
      .map((l) => {
        const linkedNames = l.linkedProjectIds.map((pid) => projNameMap.get(pid)).filter(Boolean).join(", ");
        return `- 《${l.title}》 (${l.year || l.readPeriod}, 角色:${l.roleTag}, 分类:${l.collection}${linkedNames ? `, 关联项目:${linkedNames}` : ""})\n  备注:${l.userNote || "无"}${l.wikiMethod ? ` | 方法:${l.wikiMethod}` : ""}${l.wikiFindings ? ` | 启示:${l.wikiFindings}` : ""}`;
      })
      .join("\n");

    const windowText = windowDays === 0 ? "全部历史" : windowDays === 1 ? "近 24 小时" : `近 ${windowDays} 天`;
    const prompt = `你是科研团队的「科研进展总览与文献联动分析师」（glm-5.3-flash）。
请基于以下 WANGverleaf 系统内的真实项目日志、版本演进、批注记录与文献收集库，生成两份相互配合的中文总结：
1) **fullSummary（不限字数深度科研进展总结）**：使用清晰 Markdown 结构，分板块详尽梳理：
   - ① 核心研究项目推进（逐项目列出版本演进、源码/实验/图表实质变动、关键批注进展）；
   - ② 文献库新增与知识沉淀（重点说明新增了哪些文献、属于 Baseline 还是 Method、各自解决了什么问题）；
   - ③ 文献库 × 在研项目的打通关联（指出新读/自动提取的文献如何支撑当前各篇论文的动机、Baseline 对比或方法设计）；
   - ④ 待办风险与下一步推进建议。
2) **tldrZh（Too Long; Didn't Read 100字汉语极简总结）**：严格控制在 **80～105 个汉字**，一段话不换行，高度凝练地说清本阶段最重要的项目产出、新增文献与核心进展！

统计范围：${scopeLabel} · ${windowText}
${body.focusPrompt ? `用户特别关注：${body.focusPrompt}\n` : ""}
【在研论文项目】：
${projectContext || "暂无"}

【版本演进记录 (${branches.length} 条)】：
${branchContext || "暂无"}

【项目修改与批注日志 (${logs.length} 条)】：
${logContext || "暂无"}

【论文批注记录 (${annotations.length} 条)】：
${annoContext || "暂无"}

【文献收集库 (${recentLit.length} 篇新增 / 总计 ${allLit.length} 篇)】：
${litContext || "暂无"}

请严格输出合法 JSON（不要在 JSON 外写任何多余文字）：
{
  "tldrZh": "80-105字汉语极简总结",
  "fullSummary": "不限字数的 Markdown 详细科研进展总结"
}`;

    try {
      const res = await callZhipuChat({
        messages: [
          { role: "system", content: "你是顶尖科研团队的学术进展总结助手，严禁编造不存在的数据或论文，只输出合法 JSON。" },
          { role: "user", content: prompt }
        ],
        maxTokens: 4096,
        temperature: 0.35,
        disableThinking: true,
        timeoutMs: 95_000
      });

      const parsed = parseZhipuJson<{ tldrZh?: string; fullSummary?: string }>(res.content);
      const tldrZh = (parsed.tldrZh ?? "").trim() || "本阶段多篇论文持续迭代并同步沉淀相关文献。";
      const fullSummary = (parsed.fullSummary ?? "").trim() || res.content;

      const reportId = randomUUID();
      const createdAt = now();
      const linkedLitIds = recentLit.map((l) => l.id);
      const linkedProjIds = Array.from(new Set([...logs.map((l) => l.project_id), ...branches.map((b) => b.project_id)]));

      db.prepare(`
        INSERT INTO research_progress_reports (
          id, scope, scope_label, window_days, full_summary, tldr_zh,
          linked_literature_ids_json, linked_project_ids_json, stats_json, model_used, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reportId,
        scope,
        scopeLabel,
        windowDays,
        fullSummary,
        tldrZh,
        JSON.stringify(linkedLitIds),
        JSON.stringify(linkedProjIds),
        JSON.stringify(stats),
        res.model,
        createdAt
      );

      const saved = db.prepare("SELECT * FROM research_progress_reports WHERE id = ?").get(reportId) as ReportRow;
      return reply.code(201).send({ report: rowToReport(saved) });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : "Failed to call glm-5.3-flash" });
    }
  });

  app.delete("/api/research/progress/:reportId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { reportId } = request.params as { reportId: string };
    db.prepare("DELETE FROM research_progress_reports WHERE id = ?").run(reportId);
    return { ok: true };
  });
}
