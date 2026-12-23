import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import type { Config } from "../config.js";
import type { DatabaseConnection } from "../db.js";
import { sourceRoot } from "../files.js";
import { apiError, contentDisposition } from "../http.js";
import { accessibleProject } from "../projects.js";
import { now } from "./projectShared.js";
import { callZhipuChat, getZhipuConfig, parseZhipuJson } from "../zhipuClient.js";

const execFileAsync = promisify(execFile);

export type PptSourceKind = "project" | "progress" | "literature" | "custom";
export type PptTheme = "academic-light" | "academic-dark" | "minimal-green";
export type PptSkillPreset = "group-meeting" | "paper-talk" | "thesis-defense" | "literature-brief";
export type PptAgentRole = "orchestrator" | "analyst" | "writer" | "builder" | "reviewer";
export type PptDeckStatus = "running" | "completed" | "failed";
export type PptStepPhase = "init" | "read" | "plan" | "tool" | "build" | "verify" | "done" | "error";
export type PptSlideLayout = "cover" | "agenda" | "bullets" | "two-col" | "metrics" | "figure" | "summary";

export interface PptMetricItem {
  label: string;
  value: string;
  note?: string;
}

export interface PptSlide {
  index: number;
  layout: PptSlideLayout;
  title: string;
  subtitle?: string;
  bullets?: string[];
  leftTitle?: string;
  leftPoints?: string[];
  rightTitle?: string;
  rightPoints?: string[];
  metrics?: PptMetricItem[];
  figureFile?: string;
  figureCaption?: string;
  speakerNotes?: string;
  takeaway?: string;
}

export interface PptQaReport {
  score: number;
  summary: string;
  highlights: string[];
  fixes: string[];
}

export interface PptDeckDto {
  id: string;
  title: string;
  subtitle: string;
  sourceKind: PptSourceKind;
  sourceId: string;
  sourceLabel: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  status: PptDeckStatus;
  engine: string;
  slides: PptSlide[];
  slideCount: number;
  figures: string[];
  hasPptx: boolean;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface PptJobStepDto {
  id: string;
  deckId: string;
  seq: number;
  agentRole: PptAgentRole;
  agentLabel: string;
  phase: PptStepPhase;
  toolName: string;
  title: string;
  detail: string;
  status: "running" | "done" | "error";
  durationMs: number;
  createdAt: string;
}

export interface PptRuntimeInfo {
  claudeCliAvailable: boolean;
  claudePath: string;
  model: string;
  pythonPptxAvailable: boolean;
}

interface DeckRow {
  id: string;
  title: string;
  subtitle: string;
  source_kind: string;
  source_id: string;
  source_label: string;
  theme: string;
  skill_preset?: string;
  status: string;
  engine: string;
  slides_json: string;
  pptx_path: string;
  error_message: string;
  created_at: string;
  updated_at: string;
}

interface StepRow {
  id: string;
  deck_id: string;
  seq: number;
  agent_role?: string;
  agent_label?: string;
  phase: string;
  tool_name: string;
  title: string;
  detail: string;
  status: string;
  duration_ms: number;
  created_at: string;
}

interface ActiveJobEntry {
  child?: ChildProcess;
  cancelled: boolean;
}

interface SkillPresetSpec {
  id: PptSkillPreset;
  name: string;
  badge: string;
  summary: string;
  promptRules: string;
}

const AGENT_LABELS: Record<PptAgentRole, string> = {
  orchestrator: "总控编排",
  analyst: "读稿架构师",
  writer: "幻灯片编剧",
  builder: "视觉构建工程师",
  reviewer: "排版审校官"
};

const SKILL_PRESETS: Record<PptSkillPreset, SkillPresetSpec> = {
  "group-meeting": {
    id: "group-meeting",
    name: "组会汇报（xiaobei-skill 科研工作流风）",
    badge: "组会科研汇报 · xiaobei-skill",
    summary: "动机 → 方法拆解 → 实验基线对比 → 下一步计划",
    promptRules: [
      `Skill Preset: **组会汇报（xiaobei-skill 科研工作流风）**`,
      `- Narrative arc: (1) Cover with research topic & stage -> (2) Agenda / 本周汇报脉络 -> (3) Research Motivation & Core Bottleneck -> (4) Method Breakdown (step-by-step modules & formula intuition) -> (5) Real Figure Walkthrough (if figures exist) -> (6) Experimental Comparison vs Baselines (\`metrics\` with exact +/- deltas) -> (7) Challenges & Failure Analysis (\`two-col\`: 当前问题 vs 排查与改进方案) -> (8) Next-Week Roadmap & Action Items (\`summary\`).`,
      `- Style: lab-meeting pragmatic, explicit quantitative delta vs baseline, sharp bottom takeaway on every slide, concrete next actions.`
    ].join("\n")
  },
  "paper-talk": {
    id: "paper-talk",
    name: "顶会/论文精讲（slides_maker 原生图表+备注风）",
    badge: "顶会论文精讲 · slides_maker",
    summary: "完整学术叙事 + 核心指标数据卡 + 演讲逐字备注",
    promptRules: [
      `Skill Preset: **顶会/论文精讲（slides_maker 原生图表+备注风）**`,
      `- Narrative arc: (1) Cover (Paper title, venue/authors positioning) -> (2) Motivation & Gap in Prior Work -> (3) Key Insight & Core Contributions -> (4) Overall Framework (\`figure\` or \`two-col\`) -> (5) Core Technical Innovation & Equations -> (6) Main Quantitative Results (\`metrics\` with exact benchmark numbers from the paper) -> (7) Ablation & Qualitative Analysis (\`figure\` or \`two-col\`) -> (8) Limitations & Takeaway (\`summary\`).`,
      `- Style: top-tier conference oral / spotlight quality. In \`build_pptx.py\`, draw crisp native KPI cards/charts/tables where helpful, format formulas cleanly in Unicode, and write verbatim Chinese \`speakerNotes\` (3-4 full sentences ready to speak aloud) on EVERY slide.`
    ].join("\n")
  },
  "thesis-defense": {
    id: "thesis-defense",
    name: "开题/答辩专用（thesis-defense 答辩版式）",
    badge: "学术开题 / 答辩 · thesis-defense",
    summary: "研究背景 → 创新点 → 技术路线 → 实验验证 → 总结展望",
    promptRules: [
      `Skill Preset: **开题/答辩专用（thesis-defense 答辩版式）**`,
      `- Narrative arc: (1) Formal Defense Cover (题目、研究方向、汇报人/答辩阶段) -> (2) Defense Outline (\`agenda\`: 01 研究背景 / 02 核心创新 / 03 技术路线 / 04 实验验证 / 05 总结展望) -> (3) Background & Significance -> (4) Literature Limitations vs Research Questions (\`two-col\`) -> (5) Core Innovations (3-4 clearly numbered innovations) -> (6) Technical Roadmap & Methodology (\`figure\` or phased \`two-col\`) -> (7) Experimental Validation (\`metrics\`) -> (8) Conclusion, Achievements & Future Work (\`summary\` + 致谢提示).`,
      `- Style: formal academic defense structure with chapter-numbered titles (e.g. "01 研究背景与意义"), authoritative visual hierarchy, and committee Q&A preparation hints inside \`speakerNotes\`.`
    ].join("\n")
  },
  "literature-brief": {
    id: "literature-brief",
    name: "文献/进展速览（frontend-slides 极简汇报风）",
    badge: "文献进展速览 · frontend-slides",
    summary: "多篇文献横向对比 + 进展里程碑 + 极简网页放映",
    promptRules: [
      `Skill Preset: **文献/进展速览（frontend-slides 极简汇报风）**`,
      `- Narrative arc: (1) Cover (Topic & time window) -> (2) Landscape & Taxonomy (\`agenda\`) -> (3) Horizontal Comparison of Representative Works (\`two-col\` contrasting paradigms or baselines vs new methods) -> (4) Key Quantitative Milestones & Trends (\`metrics\`) -> (5) Deep-Dive Highlights on Standout Papers/Progress -> (6) Research Gaps & Takeaways for Our Work (\`summary\`).`,
      `- Style: ultra-minimalist high-contrast brief optimized for both PPTX and interactive web presentation, max 3-4 punchy bullets per slide (<= 30 Chinese chars each).`
    ].join("\n")
  }
};

const ensuredDbs = new WeakSet<DatabaseConnection>();
const activeJobs = new Map<string, ActiveJobEntry>();

const VALID_THEMES: readonly PptTheme[] = ["academic-light", "academic-dark", "minimal-green"];
const VALID_SOURCE_KINDS: readonly PptSourceKind[] = ["project", "progress", "literature", "custom"];
const VALID_SKILL_PRESETS: readonly PptSkillPreset[] = [
  "group-meeting",
  "paper-talk",
  "thesis-defense",
  "literature-brief"
];
const VALID_AGENT_ROLES: readonly PptAgentRole[] = ["orchestrator", "analyst", "writer", "builder", "reviewer"];
const VALID_LAYOUTS: readonly PptSlideLayout[] = [
  "cover",
  "agenda",
  "bullets",
  "two-col",
  "metrics",
  "figure",
  "summary"
];

let cachedRuntime: { checkedAt: number; info: PptRuntimeInfo; pythonPath: string } | null = null;

function buildRuntimePath(): string {
  const dirs = [
    path.dirname(process.execPath),
    "/usr/local/bin",
    "/usr/bin",
    "/bin"
  ];
  const existing = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return Array.from(new Set([...dirs, ...existing])).join(path.delimiter);
}

function findExecutable(name: string, extraCandidates: string[] = []): string {
  const candidates = [
    path.join(path.dirname(process.execPath), name),
    ...extraCandidates,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return "";
}

async function detectRuntime(force = false): Promise<{ info: PptRuntimeInfo; pythonPath: string }> {
  const nowMs = Date.now();
  if (!force && cachedRuntime && nowMs - cachedRuntime.checkedAt < 60_000) {
    return { info: cachedRuntime.info, pythonPath: cachedRuntime.pythonPath };
  }
  const cfg = getZhipuConfig();
  const claudePath = findExecutable("claude");
  const pythonPath = findExecutable("python3", ["/usr/bin/python3"]);
  let pythonPptxAvailable = false;
  if (pythonPath) {
    try {
      await execFileAsync(pythonPath, ["-c", "import pptx, PIL"], {
        timeout: 8000,
        env: { ...process.env, PATH: buildRuntimePath() }
      });
      pythonPptxAvailable = true;
    } catch {
      pythonPptxAvailable = false;
    }
  }
  const info: PptRuntimeInfo = {
    claudeCliAvailable: claudePath.length > 0,
    claudePath,
    model: cfg.model,
    pythonPptxAvailable
  };
  cachedRuntime = { checkedAt: nowMs, info, pythonPath: pythonPath || "python3" };
  return { info, pythonPath: pythonPath || "python3" };
}

export function ensureAutoPptSchema(db: DatabaseConnection): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ppt_decks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL DEFAULT '',
      source_label TEXT NOT NULL DEFAULT '',
      theme TEXT NOT NULL DEFAULT 'academic-dark',
      skill_preset TEXT NOT NULL DEFAULT 'paper-talk',
      status TEXT NOT NULL DEFAULT 'running',
      engine TEXT NOT NULL DEFAULT 'claude-code-multi-agent+glm-5.3-flash',
      slides_json TEXT NOT NULL DEFAULT '[]',
      pptx_path TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ppt_decks_updated ON ppt_decks (updated_at DESC);

    CREATE TABLE IF NOT EXISTS ppt_job_steps (
      id TEXT PRIMARY KEY,
      deck_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      agent_role TEXT NOT NULL DEFAULT 'orchestrator',
      agent_label TEXT NOT NULL DEFAULT '总控编排',
      phase TEXT NOT NULL,
      tool_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'done',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ppt_steps_deck_seq ON ppt_job_steps (deck_id, seq ASC);
  `);

  // Backward-compatible additive migrations for existing DBs
  try {
    const deckCols = db.prepare("PRAGMA table_info(ppt_decks)").all() as Array<{ name: string }>;
    if (!deckCols.some((c) => c.name === "skill_preset")) {
      db.exec("ALTER TABLE ppt_decks ADD COLUMN skill_preset TEXT NOT NULL DEFAULT 'paper-talk'");
    }
  } catch {
    // ignore
  }
  try {
    const stepCols = db.prepare("PRAGMA table_info(ppt_job_steps)").all() as Array<{ name: string }>;
    if (!stepCols.some((c) => c.name === "agent_role")) {
      db.exec("ALTER TABLE ppt_job_steps ADD COLUMN agent_role TEXT NOT NULL DEFAULT 'orchestrator'");
    }
    if (!stepCols.some((c) => c.name === "agent_label")) {
      db.exec("ALTER TABLE ppt_job_steps ADD COLUMN agent_label TEXT NOT NULL DEFAULT '总控编排'");
    }
  } catch {
    // ignore
  }

  // Recover orphaned running jobs after a server restart
  try {
    const staleRows = db
      .prepare("SELECT id FROM ppt_decks WHERE status = 'running'")
      .all() as Array<{ id: string }>;
    const ts = now();
    for (const row of staleRows) {
      if (!activeJobs.has(row.id)) {
        db.prepare(
          "UPDATE ppt_decks SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?"
        ).run("服务重启导致多智能体生成中断，请重新发起任务。", ts, row.id);
      }
    }
  } catch {
    // non-fatal
  }

  ensuredDbs.add(db);
}

function decksBaseDir(config: Config): string {
  return path.join(config.dataDir, "ppt-decks");
}

function isValidDeckId(deckId: string): boolean {
  return /^[a-zA-Z0-9_-]{8,80}$/.test(deckId);
}

function deckWorkspaceDir(config: Config, deckId: string): string {
  return path.join(decksBaseDir(config), deckId);
}

function normalizeTheme(value: unknown): PptTheme {
  const str = String(value ?? "").trim();
  if ((VALID_THEMES as readonly string[]).includes(str)) return str as PptTheme;
  return "academic-dark";
}

function normalizeSourceKind(value: unknown): PptSourceKind {
  const str = String(value ?? "").trim();
  if ((VALID_SOURCE_KINDS as readonly string[]).includes(str)) return str as PptSourceKind;
  return "custom";
}

function normalizeSkillPreset(value: unknown): PptSkillPreset {
  const str = String(value ?? "").trim();
  if ((VALID_SKILL_PRESETS as readonly string[]).includes(str)) return str as PptSkillPreset;
  return "paper-talk";
}

function normalizeAgentRole(value: unknown): PptAgentRole {
  const str = String(value ?? "").trim();
  if ((VALID_AGENT_ROLES as readonly string[]).includes(str)) return str as PptAgentRole;
  return "orchestrator";
}

function normalizeLayout(value: unknown): PptSlideLayout {
  const str = String(value ?? "").trim().toLowerCase();
  if ((VALID_LAYOUTS as readonly string[]).includes(str)) return str as PptSlideLayout;
  if (str.includes("cover") || str.includes("title")) return "cover";
  if (str.includes("agenda") || str.includes("outline") || str.includes("toc")) return "agenda";
  if (str.includes("two") || str.includes("col") || str.includes("compare")) return "two-col";
  if (str.includes("metric") || str.includes("kpi") || str.includes("stat") || str.includes("result")) return "metrics";
  if (str.includes("fig") || str.includes("image") || str.includes("chart")) return "figure";
  if (str.includes("sum") || str.includes("conclu") || str.includes("end") || str.includes("takeaway")) return "summary";
  return "bullets";
}

function cleanStringArray(value: unknown, maxItems = 10, maxLen = 300): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = String(item ?? "").replace(/\s+/g, " ").trim();
    if (s) out.push(s.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeSlides(raw: unknown, availableFigures: Set<string>): PptSlide[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object" && "slides" in raw && Array.isArray((raw as { slides: unknown }).slides)) {
    list = (raw as { slides: unknown[] }).slides;
  }
  const normalized: PptSlide[] = [];
  for (let i = 0; i < list.length && normalized.length < 30; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    let layout = normalizeLayout(obj.layout ?? (i === 0 ? "cover" : "bullets"));
    const title = String(obj.title ?? `Slide ${i + 1}`).replace(/\s+/g, " ").trim().slice(0, 160) || `Slide ${i + 1}`;
    const subtitle = typeof obj.subtitle === "string" ? obj.subtitle.trim().slice(0, 260) : undefined;
    const bullets = cleanStringArray(obj.bullets, 8, 280);
    const leftTitle = typeof obj.leftTitle === "string" ? obj.leftTitle.trim().slice(0, 120) : undefined;
    const leftPoints = cleanStringArray(obj.leftPoints, 8, 240);
    const rightTitle = typeof obj.rightTitle === "string" ? obj.rightTitle.trim().slice(0, 120) : undefined;
    const rightPoints = cleanStringArray(obj.rightPoints, 8, 240);
    const metricsRaw = Array.isArray(obj.metrics) ? obj.metrics : [];
    const metrics: PptMetricItem[] = [];
    for (const m of metricsRaw) {
      if (!m || typeof m !== "object") continue;
      const mo = m as Record<string, unknown>;
      const label = String(mo.label ?? "").trim().slice(0, 80);
      const value = String(mo.value ?? "").trim().slice(0, 60);
      const note = typeof mo.note === "string" ? mo.note.trim().slice(0, 140) : undefined;
      if (label || value) metrics.push({ label: label || "Metric", value: value || "-", note });
      if (metrics.length >= 6) break;
    }

    let figureFile: string | undefined;
    if (typeof obj.figureFile === "string" && obj.figureFile.trim()) {
      const base = path.basename(obj.figureFile.trim());
      if (availableFigures.size === 0 || availableFigures.has(base)) {
        figureFile = base;
      } else {
        const stem = base.replace(/\.[^.]+$/, "").toLowerCase();
        for (const candidate of availableFigures) {
          if (candidate.toLowerCase().includes(stem)) {
            figureFile = candidate;
            break;
          }
        }
      }
    }
    if (layout === "figure" && !figureFile && availableFigures.size === 0) {
      layout = bullets.length > 0 ? "bullets" : "summary";
    }

    const figureCaption = typeof obj.figureCaption === "string" ? obj.figureCaption.trim().slice(0, 280) : undefined;
    const speakerNotes = typeof obj.speakerNotes === "string" ? obj.speakerNotes.trim().slice(0, 1400) : undefined;
    const takeaway = typeof obj.takeaway === "string" ? obj.takeaway.trim().slice(0, 260) : undefined;

    const slide: PptSlide = {
      index: normalized.length + 1,
      layout,
      title
    };
    if (subtitle) slide.subtitle = subtitle;
    if (bullets.length > 0) slide.bullets = bullets;
    if (leftTitle) slide.leftTitle = leftTitle;
    if (leftPoints.length > 0) slide.leftPoints = leftPoints;
    if (rightTitle) slide.rightTitle = rightTitle;
    if (rightPoints.length > 0) slide.rightPoints = rightPoints;
    if (metrics.length > 0) slide.metrics = metrics;
    if (figureFile) slide.figureFile = figureFile;
    if (figureCaption) slide.figureCaption = figureCaption;
    if (speakerNotes) slide.speakerNotes = speakerNotes;
    if (takeaway) slide.takeaway = takeaway;
    normalized.push(slide);
  }
  return normalized;
}

function listDeckFigures(deckDir: string): string[] {
  const figDir = path.join(deckDir, "figures");
  try {
    return fs
      .readdirSync(figDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function readQaReport(deckDir: string): PptQaReport | null {
  const qaPath = path.join(deckDir, "qa_report.json");
  try {
    if (!fs.existsSync(qaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(qaPath, "utf8")) as Record<string, unknown>;
    const scoreNum = Number(raw.score ?? 90);
    return {
      score: Number.isFinite(scoreNum) ? Math.min(100, Math.max(0, Math.round(scoreNum))) : 90,
      summary: String(raw.summary ?? "").trim().slice(0, 400),
      highlights: cleanStringArray(raw.highlights, 6, 160),
      fixes: cleanStringArray(raw.fixes, 6, 160)
    };
  } catch {
    return null;
  }
}

function parseSlidesJson(raw: string): PptSlide[] {
  try {
    const parsed = JSON.parse(raw);
    return normalizeSlides(parsed, new Set());
  } catch {
    return [];
  }
}

function rowToDeckDto(config: Config, row: DeckRow): PptDeckDto {
  const deckDir = deckWorkspaceDir(config, row.id);
  const slides = parseSlidesJson(row.slides_json);
  const figures = listDeckFigures(deckDir);
  const hasPptx = Boolean(row.pptx_path && fs.existsSync(row.pptx_path));
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    sourceKind: normalizeSourceKind(row.source_kind),
    sourceId: row.source_id,
    sourceLabel: row.source_label,
    theme: normalizeTheme(row.theme),
    skillPreset: normalizeSkillPreset(row.skill_preset),
    status: (row.status === "completed" || row.status === "failed" ? row.status : "running") as PptDeckStatus,
    engine: row.engine,
    slides,
    slideCount: slides.length,
    figures,
    hasPptx,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToStepDto(row: StepRow): PptJobStepDto {
  const agentRole = normalizeAgentRole(row.agent_role);
  const agentLabel = (row.agent_label ?? "").trim() || AGENT_LABELS[agentRole];
  return {
    id: row.id,
    deckId: row.deck_id,
    seq: row.seq,
    agentRole,
    agentLabel,
    phase: row.phase as PptStepPhase,
    toolName: row.tool_name,
    title: row.title,
    detail: row.detail,
    status: (row.status === "running" || row.status === "error" ? row.status : "done") as "running" | "done" | "error",
    durationMs: row.duration_ms,
    createdAt: row.created_at
  };
}

function getDeckSteps(db: DatabaseConnection, deckId: string): PptJobStepDto[] {
  const rows = db
    .prepare("SELECT * FROM ppt_job_steps WHERE deck_id = ? ORDER BY seq ASC")
    .all(deckId) as StepRow[];
  return rows.map(rowToStepDto);
}

class StepRecorder {
  private seq = 0;

  constructor(private readonly db: DatabaseConnection, private readonly deckId: string) {
    const row = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM ppt_job_steps WHERE deck_id = ?")
      .get(deckId) as { max_seq: number } | undefined;
    this.seq = row?.max_seq ?? 0;
  }

  add(input: {
    agentRole?: PptAgentRole;
    agentLabel?: string;
    phase: PptStepPhase;
    toolName?: string;
    title: string;
    detail?: string;
    status?: "running" | "done" | "error";
    durationMs?: number;
  }): string {
    this.seq += 1;
    const id = randomUUID();
    const ts = now();
    const role: PptAgentRole = input.agentRole ?? "orchestrator";
    const label = (input.agentLabel ?? AGENT_LABELS[role]).slice(0, 60);
    this.db
      .prepare(
        `INSERT INTO ppt_job_steps (id, deck_id, seq, agent_role, agent_label, phase, tool_name, title, detail, status, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        this.deckId,
        this.seq,
        role,
        label,
        input.phase,
        (input.toolName ?? "").slice(0, 60),
        input.title.slice(0, 220),
        (input.detail ?? "").slice(0, 4000),
        input.status ?? "done",
        Math.max(0, Math.round(input.durationMs ?? 0)),
        ts
      );
    return id;
  }

  update(
    stepId: string,
    patch: { status?: "running" | "done" | "error"; detail?: string; durationMs?: number; title?: string }
  ): void {
    const current = this.db
      .prepare("SELECT title, detail, status, duration_ms FROM ppt_job_steps WHERE id = ?")
      .get(stepId) as { title: string; detail: string; status: string; duration_ms: number } | undefined;
    if (!current) return;
    this.db
      .prepare("UPDATE ppt_job_steps SET title = ?, detail = ?, status = ?, duration_ms = ? WHERE id = ?")
      .run(
        (patch.title ?? current.title).slice(0, 220),
        (patch.detail ?? current.detail).slice(0, 4000),
        patch.status ?? current.status,
        Math.max(0, Math.round(patch.durationMs ?? current.duration_ms)),
        stepId
      );
  }
}

function walkFiles(
  rootDir: string,
  relPrefix = "",
  out: Array<{ rel: string; abs: string; size: number }> = [],
  limit = 400
): Array<{ rel: string; abs: string; size: number }> {
  if (out.length >= limit) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__" || entry.name === "build" || entry.name === "out") {
      continue;
    }
    const abs = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkFiles(abs, rel, out, limit);
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(abs);
        out.push({ rel, abs, size: stat.size });
      } catch {
        // skip
      }
    }
  }
  return out;
}

function sanitizeFileStem(input: string): string {
  return input
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "figure";
}

function extractIncludedGraphicPaths(texContents: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const tex of texContents) {
    const figEnvRe = /\\begin\{figure\*?\}([\s\S]*?)\\end\{figure\*?\}/g;
    let m: RegExpExecArray | null;
    while ((m = figEnvRe.exec(tex)) !== null) {
      const body = m[1] ?? "";
      const capMatch = /\\caption(?:\[[^\]]*\])?\{([\s\S]*?)\}/.exec(body);
      const caption = capMatch
        ? capMatch[1]!.replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?/g, " ").replace(/[{}]/g, "").replace(/\s+/g, " ").trim().slice(0, 180)
        : "";
      const incRe = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g;
      let im: RegExpExecArray | null;
      while ((im = incRe.exec(body)) !== null) {
        const ref = im[1]!.trim().replace(/^\.\//, "");
        if (ref) map.set(ref, caption);
      }
    }
    const standaloneRe = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let sm: RegExpExecArray | null;
    while ((sm = standaloneRe.exec(tex)) !== null) {
      const ref = sm[1]!.trim().replace(/^\.\//, "");
      if (ref && !map.has(ref)) map.set(ref, "");
    }
  }
  return map;
}

async function prepareContextWorkspace(options: {
  config: Config;
  db: DatabaseConnection;
  deckDir: string;
  sourceKind: PptSourceKind;
  sourceId: string;
  sourceLabel: string;
  title: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  slideCount: number;
  customPrompt: string;
}): Promise<{
  summary: string;
  copiedTexCount: number;
  figureList: Array<{ file: string; original: string; caption: string }>;
  contextBundleText: string;
}> {
  const contextDir = path.join(options.deckDir, "context");
  const figuresDir = path.join(options.deckDir, "figures");
  fs.mkdirSync(contextDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(figuresDir, { recursive: true, mode: 0o755 });

  const skillSpec = SKILL_PRESETS[options.skillPreset];
  let copiedTexCount = 0;
  const figureList: Array<{ file: string; original: string; caption: string }> = [];
  const bundleChunks: string[] = [];

  if (options.sourceKind === "project" && options.sourceId) {
    const srcDir = sourceRoot(options.config, options.sourceId);
    const allFiles = walkFiles(srcDir);
    const textExts = new Set([".tex", ".bib", ".md", ".txt"]);
    const texContents: string[] = [];
    const copiedTextFiles: string[] = [];

    const textFiles = allFiles
      .filter((f) => textExts.has(path.extname(f.rel).toLowerCase()) && f.size <= 512 * 1024)
      .sort((a, b) => {
        const aScore = a.rel.toLowerCase().includes("main") ? 0 : a.rel.endsWith(".tex") ? 1 : 2;
        const bScore = b.rel.toLowerCase().includes("main") ? 0 : b.rel.endsWith(".tex") ? 1 : 2;
        return aScore - bScore || a.rel.localeCompare(b.rel);
      })
      .slice(0, 40);

    for (const file of textFiles) {
      const dest = path.join(contextDir, "source", file.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        const content = fs.readFileSync(file.abs, "utf8");
        fs.writeFileSync(dest, content, "utf8");
        copiedTexCount += 1;
        copiedTextFiles.push(`context/source/${file.rel}`);
        if (file.rel.endsWith(".tex")) texContents.push(content);
        if (bundleChunks.join("\n").length < 28_000) {
          bundleChunks.push(`### File: ${file.rel}\n${content.slice(0, 6000)}`);
        }
      } catch {
        // skip
      }
    }

    const graphicHints = extractIncludedGraphicPaths(texContents);
    const imageCandidates: Array<{ abs: string; rel: string; ext: string; caption: string; priority: number }> = [];
    const seenAbs = new Set<string>();

    for (const file of allFiles) {
      const ext = path.extname(file.rel).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp", ".pdf"].includes(ext)) continue;
      if (file.size > 12 * 1024 * 1024) continue;
      const relNoExt = file.rel.replace(/\.[^.]+$/, "");
      const baseNoExt = path.basename(relNoExt);
      let matchedCaption: string | null = null;
      for (const [ref, cap] of graphicHints.entries()) {
        const refNoExt = ref.replace(/\.[^.]+$/, "");
        if (
          file.rel === ref ||
          relNoExt === refNoExt ||
          path.basename(file.rel) === path.basename(ref) ||
          baseNoExt === path.basename(refNoExt)
        ) {
          matchedCaption = cap;
          break;
        }
      }
      if (ext === ".pdf" && matchedCaption === null) {
        const lowerRel = file.rel.toLowerCase();
        const inFigDir = /(^|\/)(fig|figs|figure|figures|img|imgs|image|images|plot|plots|chart|charts|pic|pics|diagram|diagrams)\//.test(lowerRel);
        if (!inFigDir || lowerRel.includes("main.pdf") || lowerRel.includes("paper.pdf") || lowerRel.includes("manuscript")) {
          continue;
        }
      }
      if (!seenAbs.has(file.abs)) {
        seenAbs.add(file.abs);
        imageCandidates.push({
          abs: file.abs,
          rel: file.rel,
          ext,
          caption: matchedCaption ?? "",
          priority: matchedCaption !== null ? 0 : ext === ".pdf" ? 2 : 1
        });
      }
    }

    imageCandidates.sort((a, b) => a.priority - b.priority || a.rel.localeCompare(b.rel));
    const selectedImages = imageCandidates.slice(0, 14);
    const pdftoppmPath = findExecutable("pdftoppm", ["/usr/bin/pdftoppm"]);

    let figIdx = 0;
    for (const img of selectedImages) {
      figIdx += 1;
      const stem = `fig_${String(figIdx).padStart(2, "0")}_${sanitizeFileStem(path.basename(img.rel))}`;
      if (img.ext === ".pdf") {
        if (!pdftoppmPath) continue;
        const outBase = path.join(figuresDir, stem);
        try {
          await execFileAsync(pdftoppmPath, ["-png", "-r", "150", "-f", "1", "-l", "1", "-singlefile", img.abs, outBase], {
            timeout: 15_000
          });
          const pngFile = `${stem}.png`;
          if (fs.existsSync(path.join(figuresDir, pngFile))) {
            figureList.push({ file: pngFile, original: img.rel, caption: img.caption });
          }
        } catch {
          // skip
        }
      } else {
        const destName = `${stem}${img.ext === ".jpeg" ? ".jpg" : img.ext}`;
        try {
          fs.copyFileSync(img.abs, path.join(figuresDir, destName));
          figureList.push({ file: destName, original: img.rel, caption: img.caption });
        } catch {
          // skip
        }
      }
    }

    const manifest = [
      `# Auto-PPT 素材清单 (LaTeX 论文项目)`,
      `- 项目名称: ${options.sourceLabel}`,
      `- 预期标题: ${options.title}`,
      `- Skill 模式: ${skillSpec.name}`,
      `- 目标主题: ${options.theme}`,
      `- 目标页数: ${options.slideCount} 页`,
      options.customPrompt ? `- 用户补充要求: ${options.customPrompt}` : "",
      "",
      `## 已提取的源文档 (${copiedTextFiles.length} 个)`,
      ...copiedTextFiles.map((f) => `- \`${f}\``),
      "",
      `## 已转换并可直接嵌入 PPTX 的真实图表 (${figureList.length} 张，位于 figures/ 目录)`,
      ...(figureList.length > 0
        ? figureList.map(
            (f) => `- \`figures/${f.file}\` (原路径: \`${f.original}\`)${f.caption ? ` — 图注参考: ${f.caption}` : ""}`
          )
        : ["- (本项目未检测到可嵌入的图表文件)"])
    ]
      .filter((line) => line !== "")
      .join("\n");
    fs.writeFileSync(path.join(contextDir, "MANIFEST.md"), manifest, "utf8");

    return {
      summary: `已提取 ${copiedTexCount} 个源文档与 ${figureList.length} 张真实图表（Skill: ${skillSpec.name}）`,
      copiedTexCount,
      figureList,
      contextBundleText: `${manifest}\n\n${bundleChunks.join("\n\n").slice(0, 26_000)}`
    };
  }

  if (options.sourceKind === "progress") {
    let reportText = "";
    let logsText = "";
    try {
      const report = options.sourceId
        ? (options.db
            .prepare("SELECT * FROM research_progress_reports WHERE id = ?")
            .get(options.sourceId) as Record<string, unknown> | undefined)
        : (options.db
            .prepare("SELECT * FROM research_progress_reports ORDER BY created_at DESC LIMIT 1")
            .get() as Record<string, unknown> | undefined);
      if (report) {
        reportText = [
          `# 科研进展报告: ${String(report.scope_label ?? "")}`,
          `- 时间范围: 近 ${String(report.window_days ?? 7)} 天`,
          `- 生成时间: ${String(report.created_at ?? "")}`,
          "",
          "## 一句话总结 (TL;DR)",
          String(report.tldr_zh ?? ""),
          "",
          "## 完整进展报告",
          String(report.full_summary ?? "")
        ].join("\n");
      }
    } catch {
      // table may not exist yet
    }

    try {
      const logs = options.db
        .prepare(
          "SELECT project_id, category, actor, target, summary, detail_text, created_at FROM project_activity_logs ORDER BY created_at DESC LIMIT 40"
        )
        .all() as Array<Record<string, unknown>>;
      if (logs.length > 0) {
        logsText =
          "# 最近科研活动记录\n" +
          logs
            .map(
              (l) =>
                `- [${String(l.created_at ?? "").slice(0, 16)}] (${String(l.category ?? "")}) ${String(l.summary ?? "")} ${
                  l.target ? `[${String(l.target)}]` : ""
                }`
            )
            .join("\n");
      }
    } catch {
      // ignore
    }

    const content = [
      reportText || "# 科研进展素材\n（暂无已保存的进展报告，请结合下方活动记录与用户要求撰写汇报 PPT）",
      logsText,
      options.customPrompt ? `# 用户额外要求\n${options.customPrompt}` : ""
    ]
      .filter(Boolean)
      .join("\n\n");
    fs.writeFileSync(path.join(contextDir, "progress_report.md"), content, "utf8");
    const manifest = [
      `# Auto-PPT 素材清单 (科研进展汇报)`,
      `- 来源: ${options.sourceLabel}`,
      `- Skill 模式: ${skillSpec.name}`,
      `- 预期标题: ${options.title}`,
      `- 目标主题: ${options.theme}`,
      `- 目标页数: ${options.slideCount} 页`,
      `- 主素材文件: \`context/progress_report.md\``,
      options.customPrompt ? `- 用户补充要求: ${options.customPrompt}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    fs.writeFileSync(path.join(contextDir, "MANIFEST.md"), manifest, "utf8");

    return {
      summary: `已导出科研进展报告与近期活动记录 (${content.length} 字符，Skill: ${skillSpec.name})`,
      copiedTexCount: 1,
      figureList,
      contextBundleText: `${manifest}\n\n${content.slice(0, 26_000)}`
    };
  }

  if (options.sourceKind === "literature") {
    let litRows: Array<Record<string, unknown>> = [];
    try {
      if (options.sourceId && options.sourceId !== "__all__") {
        const byId = options.db
          .prepare("SELECT * FROM research_literature WHERE id = ?")
          .all(options.sourceId) as Array<Record<string, unknown>>;
        if (byId.length > 0) {
          litRows = byId;
        } else {
          litRows = options.db
            .prepare("SELECT * FROM research_literature WHERE collection = ? ORDER BY updated_at DESC LIMIT 30")
            .all(options.sourceId) as Array<Record<string, unknown>>;
        }
      }
      if (litRows.length === 0) {
        litRows = options.db
          .prepare("SELECT * FROM research_literature ORDER BY updated_at DESC LIMIT 30")
          .all() as Array<Record<string, unknown>>;
      }
    } catch {
      // table may not exist yet
    }

    const litMd =
      `# 文献综述知识卡片 (${litRows.length} 篇)\n\n` +
      litRows
        .map((r, idx) =>
          [
            `## ${idx + 1}. ${String(r.title ?? "Untitled")} (${String(r.year ?? "")})`,
            `- 作者: ${String(r.authors ?? "")}`,
            `- 角色/分类: ${String(r.role_tag ?? "Other")} / ${String(r.collection ?? "")}`,
            r.arxiv_id ? `- arXiv: ${String(r.arxiv_id)}` : "",
            r.wiki_problem ? `- 研究问题: ${String(r.wiki_problem)}` : "",
            r.wiki_method ? `- 核心方法: ${String(r.wiki_method)}` : "",
            r.wiki_dataset ? `- 数据集/实验: ${String(r.wiki_dataset)}` : "",
            r.wiki_findings ? `- 主要结论: ${String(r.wiki_findings)}` : "",
            r.user_note ? `- 个人笔记: ${String(r.user_note)}` : "",
            r.abstract ? `- 摘要: ${String(r.abstract).slice(0, 500)}` : ""
          ]
            .filter(Boolean)
            .join("\n")
        )
        .join("\n\n");

    fs.writeFileSync(path.join(contextDir, "literature_wiki.md"), litMd, "utf8");
    const manifest = [
      `# Auto-PPT 素材清单 (文献综述与调研)`,
      `- 来源: ${options.sourceLabel} (共 ${litRows.length} 篇文献卡片)`,
      `- Skill 模式: ${skillSpec.name}`,
      `- 预期标题: ${options.title}`,
      `- 目标主题: ${options.theme}`,
      `- 目标页数: ${options.slideCount} 页`,
      `- 主素材文件: \`context/literature_wiki.md\``,
      options.customPrompt ? `- 用户补充要求: ${options.customPrompt}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    fs.writeFileSync(path.join(contextDir, "MANIFEST.md"), manifest, "utf8");

    return {
      summary: `已整理 ${litRows.length} 篇文献 Wiki 卡片进入工作区（Skill: ${skillSpec.name}）`,
      copiedTexCount: 1,
      figureList,
      contextBundleText: `${manifest}\n\n${litMd.slice(0, 26_000)}`
    };
  }

  const briefMd = [
    `# 自定义演示文稿需求`,
    `- 标题: ${options.title}`,
    `- Skill 模式: ${skillSpec.name}`,
    `- 风格主题: ${options.theme}`,
    `- 目标页数: ${options.slideCount} 页`,
    "",
    "## 主题与核心要求",
    options.customPrompt || options.title
  ].join("\n");
  fs.writeFileSync(path.join(contextDir, "user_brief.md"), briefMd, "utf8");
  fs.writeFileSync(path.join(contextDir, "MANIFEST.md"), briefMd, "utf8");

  return {
    summary: `已生成自定义创作简报 (${briefMd.length} 字符，Skill: ${skillSpec.name})`,
    copiedTexCount: 1,
    figureList,
    contextBundleText: briefMd
  };
}

/**
 * Built-in publication-grade python-pptx renderer.
 * Supports all 3 themes + 4 Skill Presets + 7 layouts + real aspect-ratio-preserving image embedding + speaker notes.
 */
const BUILTIN_RENDER_SCRIPT = String.raw`#!/usr/bin/env python3
import json
import os
import re
import sys
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE
from PIL import Image

THEMES = {
    "academic-dark": {
        "bg": (11, 18, 32),
        "card": (19, 31, 53),
        "card_alt": (26, 42, 70),
        "border": (40, 58, 92),
        "accent": (56, 189, 248),
        "accent2": (52, 211, 153),
        "highlight": (245, 158, 11),
        "title": (248, 250, 252),
        "text": (203, 213, 225),
        "muted": (148, 163, 184),
        "badge_fg": (11, 18, 32),
    },
    "academic-light": {
        "bg": (248, 250, 252),
        "card": (255, 255, 255),
        "card_alt": (239, 246, 255),
        "border": (203, 213, 225),
        "accent": (29, 78, 216),
        "accent2": (15, 118, 110),
        "highlight": (217, 119, 6),
        "title": (15, 23, 42),
        "text": (51, 65, 85),
        "muted": (100, 116, 139),
        "badge_fg": (255, 255, 255),
    },
    "minimal-green": {
        "bg": (245, 248, 246),
        "card": (255, 255, 255),
        "card_alt": (232, 243, 237),
        "border": (203, 224, 210),
        "accent": (25, 107, 75),
        "accent2": (14, 116, 144),
        "highlight": (180, 83, 9),
        "title": (20, 38, 30),
        "text": (44, 62, 53),
        "muted": (90, 110, 99),
        "badge_fg": (255, 255, 255),
    },
}

SKILL_BADGES = {
    "group-meeting": "组会科研汇报 · xiaobei-skill",
    "paper-talk": "顶会论文精讲 · slides_maker",
    "thesis-defense": "开题 / 学位答辩 · thesis-defense",
    "literature-brief": "文献与进展速览 · frontend-slides",
}

FONT_MAIN = "WenQuanYi Zen Hei"


def rgb(tup):
    return RGBColor(tup[0], tup[1], tup[2])


def set_bg(slide, color_tup):
    bg = slide.background
    fill = bg.fill
    fill.solid()
    fill.fore_color.rgb = rgb(color_tup)


def add_rect(slide, left, top, width, height, fill_tup, line_tup=None, rounded=False):
    shape_type = MSO_SHAPE.ROUNDED_RECTANGLE if rounded else MSO_SHAPE.RECTANGLE
    shp = slide.shapes.add_shape(shape_type, Inches(left), Inches(top), Inches(width), Inches(height))
    shp.fill.solid()
    shp.fill.fore_color.rgb = rgb(fill_tup)
    if line_tup:
        shp.line.color.rgb = rgb(line_tup)
        shp.line.width = Pt(1.0)
    else:
        shp.line.fill.background()
    if rounded:
        try:
            shp.adjustments[0] = 0.06
        except Exception:
            pass
    return shp


def add_textbox(slide, left, top, width, height, text, font_size=16, color_tup=(255, 255, 255), bold=False, align=PP_ALIGN.LEFT):
    tb = slide.shapes.add_textbox(Inches(left), Inches(top), Inches(width), Inches(height))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.margin_left = Inches(0.06)
    tf.margin_right = Inches(0.06)
    tf.margin_top = Inches(0.04)
    tf.margin_bottom = Inches(0.04)
    p = tf.paragraphs[0]
    p.alignment = align
    run = p.add_run()
    run.text = str(text or "")
    run.font.name = FONT_MAIN
    run.font.size = Pt(font_size)
    run.font.bold = bold
    run.font.color.rgb = rgb(color_tup)
    return tb


def add_bullets(slide, left, top, width, height, items, palette, font_size=16):
    tb = slide.shapes.add_textbox(Inches(left), Inches(top), Inches(width), Inches(height))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.margin_left = Inches(0.08)
    tf.margin_right = Inches(0.08)
    tf.margin_top = Inches(0.04)
    tf.margin_bottom = Inches(0.04)
    for idx, item in enumerate(items or []):
        p = tf.paragraphs[0] if idx == 0 else tf.add_paragraph()
        p.space_after = Pt(10)
        p.line_spacing = 1.25
        marker = p.add_run()
        marker.text = "▸  "
        marker.font.name = FONT_MAIN
        marker.font.size = Pt(font_size)
        marker.font.bold = True
        marker.font.color.rgb = rgb(palette["accent"])
        run = p.add_run()
        run.text = str(item)
        run.font.name = FONT_MAIN
        run.font.size = Pt(font_size)
        run.font.color.rgb = rgb(palette["text"])
    return tb


def add_header_and_footer(slide, deck_title, slide_data, idx, total, palette, skill_preset):
    add_rect(slide, 0, 0, 13.333, 0.08, palette["border"])
    progress_w = max(0.6, 13.333 * (idx / max(1, total)))
    add_rect(slide, 0, 0, progress_w, 0.08, palette["accent"])

    badge = add_rect(slide, 0.65, 0.36, 0.56, 0.36, palette["accent"], rounded=True)
    badge.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
    bp = badge.text_frame.paragraphs[0]
    bp.alignment = PP_ALIGN.CENTER
    br = bp.add_run()
    br.text = f"{idx:02d}"
    br.font.name = FONT_MAIN
    br.font.size = Pt(12)
    br.font.bold = True
    br.font.color.rgb = rgb(palette["badge_fg"])

    add_textbox(slide, 1.35, 0.28, 11.3, 0.56, slide_data.get("title", ""), font_size=26, color_tup=palette["title"], bold=True)
    subtitle = slide_data.get("subtitle") or ""
    if subtitle:
        add_textbox(slide, 1.35, 0.84, 11.3, 0.36, subtitle, font_size=13, color_tup=palette["muted"])

    add_rect(slide, 0.65, 1.24, 12.03, 0.02, palette["border"])

    skill_label = SKILL_BADGES.get(skill_preset, "")
    footer_left = f"{deck_title}  ·  {skill_label}" if skill_label else deck_title
    add_textbox(slide, 0.65, 7.06, 9.8, 0.3, footer_left, font_size=10, color_tup=palette["muted"])
    add_textbox(slide, 11.2, 7.06, 1.48, 0.3, f"{idx} / {total}", font_size=10, color_tup=palette["muted"], align=PP_ALIGN.RIGHT)


def add_takeaway(slide, takeaway, palette):
    if not takeaway:
        return
    add_rect(slide, 0.65, 6.26, 12.03, 0.62, palette["card_alt"], line_tup=palette["accent"], rounded=True)
    add_rect(slide, 0.65, 6.26, 0.1, 0.62, palette["accent"])
    add_textbox(slide, 0.9, 6.36, 11.6, 0.44, f"核心结论：{takeaway}", font_size=14, color_tup=palette["title"], bold=True)


def add_image_fit(slide, img_path, box_left, box_top, box_w, box_h):
    with Image.open(img_path) as im:
        iw, ih = im.size
    if iw <= 0 or ih <= 0:
        return
    img_ratio = iw / ih
    box_ratio = box_w / box_h
    if img_ratio > box_ratio:
        w = box_w
        h = box_w / img_ratio
    else:
        h = box_h
        w = box_h * img_ratio
    left = box_left + (box_w - w) / 2.0
    top = box_top + (box_h - h) / 2.0
    slide.shapes.add_picture(img_path, Inches(left), Inches(top), width=Inches(w), height=Inches(h))


def extract_percent_ratio(val_str):
    m = re.search(r"(\d+(?:\.\d+)?)\s*%", str(val_str or ""))
    if not m:
        return None
    v = float(m.group(1))
    if 0.0 <= v <= 100.0:
        return max(0.08, v / 100.0)
    return None


def build_deck(slides_json_path, output_pptx_path, theme_name, deck_title, deck_subtitle, figures_dir, skill_preset="paper-talk"):
    with open(slides_json_path, "r", encoding="utf-8") as f:
        slides_data = json.load(f)
    if isinstance(slides_data, dict) and "slides" in slides_data:
        slides_data = slides_data["slides"]
    if not isinstance(slides_data, list):
        raise ValueError("slides.json must be a list")

    palette = THEMES.get(theme_name, THEMES["academic-dark"])
    skill_badge = SKILL_BADGES.get(skill_preset, "WANGverleaf Auto-PPT")
    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank_layout = prs.slide_layouts[6]
    total = len(slides_data)

    for i, sdata in enumerate(slides_data, start=1):
        slide = prs.slides.add_slide(blank_layout)
        set_bg(slide, palette["bg"])
        layout = str(sdata.get("layout") or ("cover" if i == 1 else "bullets")).lower()
        takeaway = sdata.get("takeaway") or ""

        if layout == "cover":
            add_rect(slide, 0, 0, 0.36, 7.5, palette["accent"])
            add_rect(slide, 0.36, 0, 0.1, 7.5, palette["accent2"])
            if skill_preset == "thesis-defense":
                add_rect(slide, 0.46, 0, 12.873, 0.16, palette["card_alt"])
            add_rect(slide, 1.0, 1.25, 4.4, 0.4, palette["card_alt"], line_tup=palette["accent"], rounded=True)
            add_textbox(slide, 1.16, 1.31, 4.1, 0.28, skill_badge, font_size=11, color_tup=palette["accent"], bold=True)
            add_textbox(slide, 1.0, 1.95, 11.2, 1.9, sdata.get("title") or deck_title, font_size=38, color_tup=palette["title"], bold=True)
            sub = sdata.get("subtitle") or deck_subtitle or ""
            if sub:
                add_textbox(slide, 1.0, 3.95, 10.8, 1.0, sub, font_size=20, color_tup=palette["text"])
            bullets = sdata.get("bullets") or []
            if bullets:
                add_textbox(slide, 1.0, 5.2, 10.8, 0.9, "  ·  ".join(str(b) for b in bullets[:4]), font_size=14, color_tup=palette["muted"])
            add_rect(slide, 1.0, 6.45, 11.3, 0.03, palette["border"])
            add_textbox(slide, 1.0, 6.62, 11.3, 0.4, takeaway or "WANGverleaf Auto-PPT · Claude Code Multi-Agent × glm-5.3-flash", font_size=12, color_tup=palette["muted"])

        elif layout == "agenda":
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            items = sdata.get("bullets") or []
            cols = 2 if len(items) > 4 else 1
            max_y = 6.0 if takeaway else 6.65
            avail_h = max_y - 1.55
            rows = max(1, (len(items) + cols - 1) // cols)
            card_h = min(1.25, (avail_h - (rows - 1) * 0.2) / rows)
            card_w = (12.03 - (cols - 1) * 0.35) / cols
            for idx_item, item in enumerate(items[:8]):
                r = idx_item // cols
                c = idx_item % cols
                x = 0.65 + c * (card_w + 0.35)
                y = 1.55 + r * (card_h + 0.2)
                add_rect(slide, x, y, card_w, card_h, palette["card"], line_tup=palette["border"], rounded=True)
                add_rect(slide, x + 0.2, y + 0.22, 0.46, 0.46, palette["accent"], rounded=True)
                add_textbox(slide, x + 0.2, y + 0.28, 0.46, 0.36, f"{idx_item + 1:02d}", font_size=13, color_tup=palette["badge_fg"], bold=True, align=PP_ALIGN.CENTER)
                add_textbox(slide, x + 0.82, y + 0.2, card_w - 1.0, card_h - 0.34, str(item), font_size=16, color_tup=palette["title"], bold=False)
            add_takeaway(slide, takeaway, palette)

        elif layout == "two-col":
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            card_h = 4.55 if takeaway else 5.25
            add_rect(slide, 0.65, 1.5, 5.84, card_h, palette["card"], line_tup=palette["border"], rounded=True)
            add_rect(slide, 0.65, 1.5, 5.84, 0.56, palette["card_alt"], rounded=False)
            add_textbox(slide, 0.88, 1.58, 5.4, 0.4, sdata.get("leftTitle") or "核心要点 A", font_size=17, color_tup=palette["accent"], bold=True)
            add_bullets(slide, 0.85, 2.2, 5.44, card_h - 0.85, sdata.get("leftPoints") or [], palette, font_size=15)

            add_rect(slide, 6.84, 1.5, 5.84, card_h, palette["card"], line_tup=palette["border"], rounded=True)
            add_rect(slide, 6.84, 1.5, 5.84, 0.56, palette["card_alt"], rounded=False)
            add_textbox(slide, 7.07, 1.58, 5.4, 0.4, sdata.get("rightTitle") or "核心要点 B", font_size=17, color_tup=palette["accent2"], bold=True)
            add_bullets(slide, 7.04, 2.2, 5.44, card_h - 0.85, sdata.get("rightPoints") or [], palette, font_size=15)
            add_takeaway(slide, takeaway, palette)

        elif layout == "metrics":
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            metrics = (sdata.get("metrics") or [])[:4]
            n = max(1, len(metrics))
            gap = 0.28
            card_w = (12.03 - gap * (n - 1)) / n
            for mi, m in enumerate(metrics):
                x = 0.65 + mi * (card_w + gap)
                bar_color = palette["accent"] if mi % 2 == 0 else palette["accent2"]
                add_rect(slide, x, 1.52, card_w, 2.34, palette["card"], line_tup=palette["border"], rounded=True)
                add_rect(slide, x, 1.52, card_w, 0.08, bar_color)
                add_textbox(slide, x + 0.22, 1.72, card_w - 0.44, 0.4, m.get("label", ""), font_size=13, color_tup=palette["muted"], bold=True)
                add_textbox(slide, x + 0.22, 2.12, card_w - 0.44, 0.72, m.get("value", ""), font_size=28, color_tup=bar_color, bold=True)
                pct = extract_percent_ratio(m.get("value", ""))
                if pct is not None:
                    track_w = card_w - 0.44
                    add_rect(slide, x + 0.22, 2.9, track_w, 0.1, palette["border"], rounded=True)
                    add_rect(slide, x + 0.22, 2.9, track_w * pct, 0.1, bar_color, rounded=True)
                if m.get("note"):
                    add_textbox(slide, x + 0.22, 3.08, card_w - 0.44, 0.64, m.get("note", ""), font_size=12, color_tup=palette["text"])
            bullets = sdata.get("bullets") or []
            if bullets:
                bh = 2.0 if takeaway else 2.7
                add_rect(slide, 0.65, 4.06, 12.03, bh, palette["card"], line_tup=palette["border"], rounded=True)
                add_bullets(slide, 0.88, 4.22, 11.55, bh - 0.25, bullets[:4], palette, font_size=15)
            add_takeaway(slide, takeaway, palette)

        elif layout == "figure":
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            fig_file = os.path.basename(str(sdata.get("figureFile") or ""))
            fig_path = os.path.join(figures_dir, fig_file) if fig_file else ""
            panel_h = 4.55 if takeaway else 5.25
            if fig_file and os.path.isfile(fig_path):
                add_rect(slide, 0.65, 1.5, 7.25, panel_h, (255, 255, 255), line_tup=palette["border"], rounded=True)
                try:
                    add_image_fit(slide, fig_path, 0.8, 1.65, 6.95, panel_h - 0.62)
                except Exception:
                    add_textbox(slide, 0.9, 3.2, 6.7, 0.6, f"[Image: {fig_file}]", font_size=14, color_tup=(100, 116, 139), align=PP_ALIGN.CENTER)
                cap = sdata.get("figureCaption") or fig_file
                add_textbox(slide, 0.8, 1.5 + panel_h - 0.44, 6.95, 0.36, cap, font_size=11, color_tup=(71, 85, 105), align=PP_ALIGN.CENTER)

                add_rect(slide, 8.15, 1.5, 4.53, panel_h, palette["card"], line_tup=palette["border"], rounded=True)
                add_textbox(slide, 8.38, 1.68, 4.1, 0.4, "图表解读与发现", font_size=16, color_tup=palette["accent"], bold=True)
                add_bullets(slide, 8.35, 2.2, 4.15, panel_h - 0.85, sdata.get("bullets") or [cap], palette, font_size=14)
            else:
                add_rect(slide, 0.65, 1.5, 12.03, panel_h, palette["card"], line_tup=palette["border"], rounded=True)
                add_bullets(slide, 0.92, 1.75, 11.5, panel_h - 0.4, sdata.get("bullets") or [], palette, font_size=16)
            add_takeaway(slide, takeaway, palette)

        elif layout == "summary":
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            card_h = 4.45 if takeaway else 5.2
            add_rect(slide, 0.65, 1.52, 12.03, card_h, palette["card"], line_tup=palette["accent"], rounded=True)
            add_bullets(slide, 0.95, 1.82, 11.4, card_h - 0.45, sdata.get("bullets") or [], palette, font_size=17)
            add_takeaway(slide, takeaway, palette)

        else:
            add_header_and_footer(slide, deck_title, sdata, i, total, palette, skill_preset)
            card_h = 4.55 if takeaway else 5.25
            add_rect(slide, 0.65, 1.5, 12.03, card_h, palette["card"], line_tup=palette["border"], rounded=True)
            add_bullets(slide, 0.92, 1.76, 11.48, card_h - 0.42, sdata.get("bullets") or [], palette, font_size=16)
            add_takeaway(slide, takeaway, palette)

        notes = sdata.get("speakerNotes") or ""
        if notes:
            notes_slide = slide.notes_slide
            notes_slide.notes_text_frame.text = str(notes)

    os.makedirs(os.path.dirname(os.path.abspath(output_pptx_path)), exist_ok=True)
    prs.save(output_pptx_path)
    print(f"BUILT_PPTX_OK slides={total} skill={skill_preset} path={output_pptx_path}")


if __name__ == "__main__":
    if len(sys.argv) < 7:
        print("Usage: render_deck.py <slides.json> <output.pptx> <theme> <title> <subtitle> <figures_dir> [skill_preset]", file=sys.stderr)
        sys.exit(2)
    skill = sys.argv[7] if len(sys.argv) >= 8 else "paper-talk"
    build_deck(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], skill)
`;

async function runBuiltinPptxBuilder(options: {
  pythonPath: string;
  deckDir: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  title: string;
  subtitle: string;
}): Promise<{ stdout: string; pptxPath: string }> {
  const scriptPath = path.join(options.deckDir, "_builtin_render.py");
  const slidesJsonPath = path.join(options.deckDir, "slides.json");
  const pptxPath = path.join(options.deckDir, "deck.pptx");
  const figuresDir = path.join(options.deckDir, "figures");
  fs.writeFileSync(scriptPath, BUILTIN_RENDER_SCRIPT, "utf8");
  const { stdout } = await execFileAsync(
    options.pythonPath,
    [scriptPath, slidesJsonPath, pptxPath, options.theme, options.title, options.subtitle, figuresDir, options.skillPreset],
    {
      cwd: options.deckDir,
      timeout: 45_000,
      env: { ...process.env, PATH: buildRuntimePath() }
    }
  );
  return { stdout: stdout.trim(), pptxPath };
}

function summarizeToolCall(
  name: string,
  input: Record<string, unknown>,
  deckDir: string,
  agentRole: PptAgentRole
): { phase: PptStepPhase; title: string; detail: string } {
  const rel = (p: unknown): string => {
    const str = String(p ?? "").trim();
    if (!str) return "";
    if (str.startsWith(deckDir)) {
      return str.slice(deckDir.length).replace(/^\/+/, "") || ".";
    }
    return str;
  };

  switch (name) {
    case "Read": {
      const target = rel(input.file_path ?? input.path);
      return {
        phase: agentRole === "reviewer" ? "verify" : "read",
        title: `读取文件 · ${path.basename(target || "文件")}`,
        detail: `路径: ${target}`
      };
    }
    case "Glob": {
      const pattern = String(input.pattern ?? "*");
      return {
        phase: "read",
        title: `扫描素材目录 · ${pattern}`,
        detail: `模式: ${pattern}${input.path ? ` | 目录: ${rel(input.path)}` : ""}`
      };
    }
    case "Grep": {
      const pattern = String(input.pattern ?? "");
      return {
        phase: "read",
        title: `检索关键信息 · ${pattern.slice(0, 40)}`,
        detail: `正则: ${pattern}${input.path ? ` | 路径: ${rel(input.path)}` : ""}`
      };
    }
    case "Write": {
      const target = rel(input.file_path ?? input.path);
      const base = path.basename(target || "file");
      const content = String(input.content ?? "");
      const lines = content ? content.split("\n").length : 0;
      const isOutline = base === "outline.json";
      const isSlides = base === "slides.json";
      const isQa = base === "qa_report.json";
      const isScript = base.endsWith(".py");
      const phase: PptStepPhase = isQa ? "verify" : isOutline || isSlides ? "plan" : isScript ? "build" : "tool";
      const title = isOutline
        ? "产出结构化分析大纲 · outline.json"
        : isSlides
          ? "撰写完整幻灯片分镜与口播稿 · slides.json"
          : isQa
            ? "输出排版质量审校报告 · qa_report.json"
            : isScript
              ? `编写 PPTX 渲染脚本 · ${base}`
              : `写入文件 · ${base}`;
      return {
        phase,
        title,
        detail: `路径: ${target} (${lines} 行, ${content.length} 字符)\n\n${content.slice(0, 1200)}${content.length > 1200 ? "\n...(已截断)" : ""}`
      };
    }
    case "Edit": {
      const target = rel(input.file_path ?? input.path);
      const base = path.basename(target || "file");
      const newStr = String(input.new_string ?? "").slice(0, 600);
      return {
        phase: agentRole === "reviewer" ? "verify" : base === "slides.json" ? "plan" : "build",
        title: `精细修订 · ${base}`,
        detail: `路径: ${target}\n修改片段:\n${newStr}`
      };
    }
    case "Bash": {
      const cmd = String(input.command ?? "").trim();
      const desc = String(input.description ?? "").trim();
      const isVerify =
        agentRole === "reviewer" ||
        cmd.includes("len(prs.slides)") ||
        cmd.includes("verify") ||
        (cmd.includes("Presentation(") && !cmd.includes("build_pptx.py"));
      const phase: PptStepPhase = isVerify ? "verify" : "build";
      const title = desc
        ? `执行命令 · ${desc.slice(0, 56)}`
        : isVerify
          ? "运行 Python 质检 deck.pptx 结构"
          : cmd.includes("build_pptx")
            ? "运行 Python 渲染 16:9 deck.pptx"
            : `执行终端命令 · ${cmd.slice(0, 48)}`;
      return {
        phase,
        title,
        detail: `$ ${cmd}`
      };
    }
    default:
      return {
        phase: "tool",
        title: `调用工具 · ${name}`,
        detail: JSON.stringify(input).slice(0, 1000)
      };
  }
}

interface ClaudeAgentStageOptions {
  claudePath: string;
  deckDir: string;
  deckId: string;
  agentRole: PptAgentRole;
  agentLabel: string;
  systemPrompt: string;
  userPrompt: string;
  tools: string;
  maxTurns: number;
  timeoutMs: number;
  recorder: StepRecorder;
  model: string;
  apiKey: string;
}

async function runClaudeCodeAgentStage(
  options: ClaudeAgentStageOptions
): Promise<{ ok: boolean; exitCode: number | null; stderr: string; turns: number; durationMs: number }> {
  const stageStartedAt = Date.now();
  return new Promise((resolve) => {
    const args = [
      "-p",
      options.userPrompt,
      "--append-system-prompt",
      options.systemPrompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      options.tools,
      "--allowedTools",
      options.tools,
      "--permission-mode",
      "acceptEdits",
      "--no-session-persistence",
      "--effort",
      "low",
      "--max-turns",
      String(options.maxTurns)
    ];

    const child = spawn(options.claudePath, args, {
      cwd: options.deckDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: buildRuntimePath(),
        ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: options.apiKey,
        ANTHROPIC_MODEL: options.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: options.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: options.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: options.model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        MAX_THINKING_TOKENS: "1024"
      }
    });

    const jobEntry = activeJobs.get(options.deckId);
    if (jobEntry) jobEntry.child = child;

    const pendingTools = new Map<string, { stepId: string; startedAt: number; baseDetail: string }>();
    let stdoutBuffer = "";
    let stderrText = "";
    let turns = 0;
    let settled = false;

    const timeoutHandle = setTimeout(() => {
      if (!settled) {
        options.recorder.add({
          agentRole: options.agentRole,
          agentLabel: options.agentLabel,
          phase: "error",
          toolName: "ClaudeCode",
          title: `${options.agentLabel} 达到阶段超时上限（${Math.round(options.timeoutMs / 1000)}s），转入下一环节`,
          status: "error"
        });
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }, options.timeoutMs);

    const defaultPhaseForAgent = (role: PptAgentRole): PptStepPhase => {
      if (role === "analyst") return "read";
      if (role === "writer") return "plan";
      if (role === "builder") return "build";
      if (role === "reviewer") return "verify";
      return "init";
    };

    const handleJsonLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const evType = String(ev.type ?? "");

      if (evType === "system" && ev.subtype === "init") {
        const ver = String(ev.claude_code_version ?? "");
        const modelUsed = String(ev.model ?? options.model);
        options.recorder.add({
          agentRole: options.agentRole,
          agentLabel: options.agentLabel,
          phase: defaultPhaseForAgent(options.agentRole),
          toolName: "ClaudeCode",
          title: `唤醒定制子智能体「${options.agentLabel}」· ${modelUsed}${ver ? ` (CLI v${ver})` : ""}`,
          detail: `角色: ${options.agentRole} (${options.agentLabel})\n专属工具集: ${options.tools}\n最大轮次: ${options.maxTurns} | 超时保护: ${Math.round(options.timeoutMs / 1000)}s`,
          status: "done"
        });
        return;
      }

      if (evType === "assistant") {
        const msg = ev.message as { content?: Array<Record<string, unknown>> } | undefined;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        for (const block of blocks) {
          const bType = String(block.type ?? "");
          if (bType === "thinking") {
            const thinkingText = String(block.thinking ?? "").trim();
            if (thinkingText) {
              options.recorder.add({
                agentRole: options.agentRole,
                agentLabel: options.agentLabel,
                phase: defaultPhaseForAgent(options.agentRole),
                toolName: "Thinking",
                title: `${options.agentLabel} 深度思考推演`,
                detail: thinkingText.slice(0, 1600),
                status: "done"
              });
            }
          } else if (bType === "text") {
            const txt = String(block.text ?? "").trim();
            if (!txt) continue;
            const firstLine = txt.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "阶段说明";
            options.recorder.add({
              agentRole: options.agentRole,
              agentLabel: options.agentLabel,
              phase: defaultPhaseForAgent(options.agentRole),
              toolName: options.model,
              title: firstLine.replace(/^[#*\-\s]+/, "").slice(0, 72) || `${options.agentLabel} 阶段思考`,
              detail: txt.slice(0, 2000),
              status: "done"
            });
          } else if (bType === "tool_use") {
            const toolId = String(block.id ?? randomUUID());
            const toolName = String(block.name ?? "Tool");
            const input = (block.input && typeof block.input === "object" ? block.input : {}) as Record<string, unknown>;
            const summary = summarizeToolCall(toolName, input, options.deckDir, options.agentRole);
            const stepId = options.recorder.add({
              agentRole: options.agentRole,
              agentLabel: options.agentLabel,
              phase: summary.phase,
              toolName,
              title: summary.title,
              detail: summary.detail,
              status: "running"
            });
            pendingTools.set(toolId, { stepId, startedAt: Date.now(), baseDetail: summary.detail });
          }
        }
        return;
      }

      if (evType === "user") {
        const msg = ev.message as { content?: Array<Record<string, unknown>> } | undefined;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        const toolUseResult = ev.tool_use_result as Record<string, unknown> | undefined;
        for (const block of blocks) {
          if (block.type !== "tool_result") continue;
          const toolUseId = String(block.tool_use_id ?? "");
          const tracked = pendingTools.get(toolUseId);
          if (!tracked) continue;
          pendingTools.delete(toolUseId);
          const isErr = Boolean(block.is_error);
          const durationMs = Date.now() - tracked.startedAt;
          let outputSnippet = "";
          if (typeof block.content === "string") {
            outputSnippet = block.content;
          } else if (Array.isArray(block.content)) {
            outputSnippet = block.content
              .map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : ""))
              .join("\n");
          }
          if (!outputSnippet && toolUseResult) {
            const stdout = String(toolUseResult.stdout ?? "").trim();
            const stderr = String(toolUseResult.stderr ?? "").trim();
            outputSnippet = [stdout, stderr ? `[stderr] ${stderr}` : ""].filter(Boolean).join("\n");
          }
          const cleanedOut = outputSnippet.trim().slice(0, 1400);
          const mergedDetail = cleanedOut
            ? `${tracked.baseDetail}\n\n--- 执行输出 ---\n${cleanedOut}${outputSnippet.length > 1400 ? "\n...(已截断)" : ""}`
            : tracked.baseDetail;
          options.recorder.update(tracked.stepId, {
            status: isErr ? "error" : "done",
            durationMs,
            detail: mergedDetail
          });
        }
        return;
      }

      if (evType === "result") {
        turns = Number(ev.num_turns ?? 0);
        const durationMs = Number(ev.duration_ms ?? 0);
        const isErr = Boolean(ev.is_error);
        const usage = (ev.usage ?? {}) as Record<string, unknown>;
        const inTok = Number(usage.input_tokens ?? 0);
        const outTok = Number(usage.output_tokens ?? 0);
        options.recorder.add({
          agentRole: options.agentRole,
          agentLabel: options.agentLabel,
          phase: isErr ? "error" : defaultPhaseForAgent(options.agentRole),
          toolName: "ClaudeCode",
          title: isErr
            ? `${options.agentLabel} 返回异常状态`
            : `${options.agentLabel} 完成本阶段交付（${turns} 轮交互）`,
          detail: [
            `阶段耗时: ${(durationMs / 1000).toFixed(1)}s`,
            inTok || outTok ? `Token 用量: input=${inTok}, output=${outTok}` : "",
            typeof ev.result === "string" && ev.result.trim() ? `\n交接摘要:\n${ev.result.trim().slice(0, 1000)}` : ""
          ]
            .filter(Boolean)
            .join("\n"),
          status: isErr ? "error" : "done",
          durationMs
        });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) handleJsonLine(line);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
    });

    child.on("error", (err) => {
      clearTimeout(timeoutHandle);
      if (settled) return;
      settled = true;
      resolve({ ok: false, exitCode: -1, stderr: String(err), turns, durationMs: Date.now() - stageStartedAt });
    });

    child.on("close", (code) => {
      clearTimeout(timeoutHandle);
      if (stdoutBuffer.trim()) handleJsonLine(stdoutBuffer);
      for (const [, tracked] of pendingTools.entries()) {
        options.recorder.update(tracked.stepId, {
          status: code === 0 ? "done" : "error",
          durationMs: Date.now() - tracked.startedAt
        });
      }
      pendingTools.clear();
      if (settled) return;
      settled = true;
      resolve({ ok: code === 0, exitCode: code, stderr: stderrText.trim(), turns, durationMs: Date.now() - stageStartedAt });
    });
  });
}

function buildMultiAgentSpecs(options: {
  title: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  slideCount: number;
  customPrompt: string;
  figures: Array<{ file: string; original: string; caption: string }>;
}): {
  analyst: { systemPrompt: string; userPrompt: string };
  writer: { systemPrompt: string; userPrompt: string };
  builder: { systemPrompt: string; userPrompt: string };
  reviewer: { systemPrompt: string; userPrompt: string };
} {
  const skill = SKILL_PRESETS[options.skillPreset];
  const figHint =
    options.figures.length > 0
      ? `Workspace has ${options.figures.length} real images in \`figures/\`: ${options.figures
          .map((f) => `${f.file} (${f.caption || f.original})`)
          .join("; ")}. Bind 1 to ${Math.min(4, options.figures.length)} key figures using exact filenames.`
      : `No external figure images exist in \`figures/\`; use cover/agenda/bullets/two-col/metrics/summary layouts.`;

  const analyst = {
    systemPrompt: [
      `You are Agent 1/4: 读稿架构师 (Research Analyst) inside WANGverleaf's customized Claude Code Multi-Agent PPT Pipeline.`,
      `Your sole responsibility is fast, accurate reading of \`context/\`, extracting real scientific contributions, metrics, methodology, and figures, and authoring \`outline.json\`.`,
      `Never invent fake numbers or citations. Do NOT write Python or slides.json; hand off cleanly via \`outline.json\`.`
    ].join("\n"),
    userPrompt: [
      `Read \`context/MANIFEST.md\` first, then read the most relevant source files in \`context/\`.`,
      `Apply the selected Skill Mode:\n${skill.promptRules}`,
      `Target title hint: "${options.title}", theme: "${options.theme}", target slides: ${options.slideCount}.`,
      options.customPrompt ? `Extra user requirement: ${options.customPrompt}` : "",
      figHint,
      `Use \`Write\` to save \`outline.json\` with JSON structure:`,
      `{ "deckTitle": "...", "deckSubtitle": "...", "coreThesis": "...", "keyMetrics": [{"label":"...","value":"...","note":"..."}], "selectedFigures": [{"file":"...","usage":"..."}], "slidePlan": [{"index":1,"layout":"cover|agenda|bullets|two-col|metrics|figure|summary","headline":"...","goal":"...","figureFile":"optional"}] }`,
      `Produce exactly ${options.slideCount} entries in \`slidePlan\` and end with a 2-sentence Chinese handoff note for Agent 2 (幻灯片编剧).`
    ]
      .filter(Boolean)
      .join("\n")
  };

  const writer = {
    systemPrompt: [
      `You are Agent 2/4: 幻灯片编剧 (Academic Slide Writer) inside WANGverleaf's customized Claude Code Multi-Agent PPT Pipeline.`,
      `Your responsibility is turning \`outline.json\` and key facts from \`context/\` into publication-grade Chinese slides in \`slides.json\` (preserving English technical terms and exact numbers).`,
      `Keep bullets crisp (<= 38 Chinese chars each) and write informative \`speakerNotes\` on every slide. Do NOT write Python scripts.`
    ].join("\n"),
    userPrompt: [
      `Read \`outline.json\` (and \`context/MANIFEST.md\` if needed).`,
      `Follow Skill Mode strictly:\n${skill.promptRules}`,
      `${figHint}`,
      options.customPrompt ? `Extra user requirement: ${options.customPrompt}` : "",
      `Use \`Write\` to create \`slides.json\` as a valid JSON array of ${options.slideCount} objects matching this EXACT schema:`,
      `[{"index":1,"layout":"cover"|"agenda"|"bullets"|"two-col"|"metrics"|"figure"|"summary","title":"...","subtitle":"...","bullets":["..."],"leftTitle":"...","leftPoints":["..."],"rightTitle":"...","rightPoints":["..."],"metrics":[{"label":"...","value":"...","note":"..."}],"figureFile":"exact_filename_in_figures_dir","figureCaption":"...","takeaway":"一句话核心结论","speakerNotes":"2-4句中文演讲口播备注"}]`,
      `Slide 1 must be \`cover\`, Slide 2 \`agenda\`, final slide \`summary\`, mixing \`bullets\`, \`two-col\`, \`metrics\`, \`figure\` cleanly. End with a brief handoff note for Agent 3 (视觉构建工程师).`
    ]
      .filter(Boolean)
      .join("\n")
  };

  const builder = {
    systemPrompt: [
      `You are Agent 3/4: 视觉构建工程师 (Visual PPTX Engineer) inside WANGverleaf's customized Claude Code Multi-Agent PPT Pipeline.`,
      `Your responsibility is reading \`slides.json\`, authoring a clean, zero-overlap \`build_pptx.py\` using \`python-pptx\` + \`PIL.Image\`, and running \`python3 build_pptx.py\` via Bash to produce 16:9 widescreen \`deck.pptx\`.`
    ].join("\n"),
    userPrompt: [
      `Read \`slides.json\` and inspect available images in \`figures/\` if referenced.`,
      `Write \`build_pptx.py\` using \`python-pptx\` + \`PIL.Image\`:`,
      `- Widescreen 16:9 (13.333 x 7.5 inches), font \`WenQuanYi Zen Hei\`, theme \`${options.theme}\`, Skill Preset \`${options.skillPreset}\` (${skill.badge}).`,
      `- Clean card hierarchy, subtle progress header strip, zero text overlap, KPI progress bars / structured cards for \`metrics\`, aspect-ratio-preserving \`PIL.Image\` embedding for \`figure\` slides from \`figures/<figureFile>\`, and \`speakerNotes\` written into every slide's notes_slide.`,
      `Run \`python3 build_pptx.py\` with \`Bash\` to create \`deck.pptx\` and verify it exits 0 and writes a non-empty \`deck.pptx\`. End with a brief handoff note for Agent 4 (排版审校官).`
    ].join("\n")
  };

  const reviewer = {
    systemPrompt: [
      `You are Agent 4/4: 排版审校官 (Presentation QA Reviewer) inside WANGverleaf's customized Claude Code Multi-Agent PPT Pipeline.`,
      `Your responsibility is inspecting \`slides.json\` and \`deck.pptx\`, fixing any broken figure bindings, missing speakerNotes, overly verbose bullets, or slide-count mismatches, rebuilding \`deck.pptx\` if modified, and writing \`qa_report.json\`.`
    ].join("\n"),
    userPrompt: [
      `1. Use \`Read\` on \`slides.json\` and run a quick \`Bash\` check with \`python3 -c "from pptx import Presentation; prs=Presentation('deck.pptx'); print('slides=', len(prs.slides))"\` to inspect \`deck.pptx\`.`,
      `2. Verify: (a) slide count matches \`slides.json\`, (b) every \`figureFile\` exists in \`figures/\`, (c) bullets are concise and readable without overflow, (d) every slide has \`speakerNotes\` and a sharp \`takeaway\`. If you fix anything in \`slides.json\` or \`build_pptx.py\`, re-run \`python3 build_pptx.py\`.`,
      `3. Use \`Write\` to save \`qa_report.json\` with exact JSON format:`,
      `{ "score": 94, "summary": "一句话总体评价", "highlights": ["亮点1", "亮点2", "亮点3"], "fixes": ["自动修复/优化项（若无则写 经校验排版与数据一致，无需返工）"] }`,
      `End with a concise Chinese QA sign-off.`
    ].join("\n")
  };

  return { analyst, writer, builder, reviewer };
}

async function generateSlidesFallbackViaZhipu(options: {
  title: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  slideCount: number;
  customPrompt: string;
  contextBundleText: string;
  figures: Array<{ file: string; original: string; caption: string }>;
}): Promise<PptSlide[]> {
  const skill = SKILL_PRESETS[options.skillPreset];
  const figHint =
    options.figures.length > 0
      ? `可用真实图表文件（挑选 1-${Math.min(3, options.figures.length)} 张放入 layout="figure" 的 figureFile 字段，严格使用以下文件名）：\n${options.figures
          .map((f) => `- ${f.file}: ${f.caption || f.original}`)
          .join("\n")}`
      : "当前无图表文件，请使用 cover/agenda/bullets/two-col/metrics/summary 版式。";

  const systemPrompt = `你是顶会学术演示文稿设计专家。请严格遵循所选 PPT Skill 模式，根据给定科研素材，只输出一个 JSON 数组（不要输出多余解释），包含 ${options.slideCount} 页中文学术 PPT（保留英文专业术语与精确实验指标）。
${skill.promptRules}

每页 JSON 结构：
{
  "index": 1,
  "layout": "cover" | "agenda" | "bullets" | "two-col" | "metrics" | "figure" | "summary",
  "title": "简明标题",
  "subtitle": "副标题(可选)",
  "bullets": ["精炼要点(<=38字)"],
  "leftTitle": "左栏标题(two-col)",
  "leftPoints": ["..."],
  "rightTitle": "右栏标题(two-col)",
  "rightPoints": ["..."],
  "metrics": [{"label":"指标名","value":"数值","note":"对比说明"}],
  "figureFile": "图表文件名(figure)",
  "figureCaption": "图注说明",
  "takeaway": "页底一句话核心结论",
  "speakerNotes": "2-4句演讲者口播备注"
}`;

  const userPrompt = [
    `演示文稿标题参考：${options.title}`,
    `目标主题：${options.theme}，Skill 预设：${skill.name}，目标页数：${options.slideCount}`,
    options.customPrompt ? `额外要求：${options.customPrompt}` : "",
    figHint,
    "",
    "=== 科研素材内容 ===",
    options.contextBundleText.slice(0, 22_000)
  ]
    .filter(Boolean)
    .join("\n");

  const res = await callZhipuChat({
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ],
    temperature: 0.3,
    maxTokens: 6144,
    timeoutMs: 120_000
  });

  const parsed = parseZhipuJson<unknown>(res.content);
  return normalizeSlides(parsed, new Set(options.figures.map((f) => f.file)));
}

async function verifyPptxFile(pythonPath: string, pptxPath: string): Promise<{ ok: boolean; slideCount: number; bytes: number }> {
  try {
    const stat = fs.statSync(pptxPath);
    if (!stat.isFile() || stat.size < 2048) return { ok: false, slideCount: 0, bytes: stat.size };
    const { stdout } = await execFileAsync(
      pythonPath,
      ["-c", "import sys; from pptx import Presentation; prs = Presentation(sys.argv[1]); print(len(prs.slides))", pptxPath],
      { timeout: 10_000, env: { ...process.env, PATH: buildRuntimePath() } }
    );
    const count = Number.parseInt(stdout.trim(), 10);
    return { ok: Number.isFinite(count) && count > 0, slideCount: Number.isFinite(count) ? count : 0, bytes: stat.size };
  } catch {
    return { ok: false, slideCount: 0, bytes: 0 };
  }
}

function tryLoadSlidesFile(slidesPath: string, availableFigureSet: Set<string>): PptSlide[] {
  if (!fs.existsSync(slidesPath)) return [];
  try {
    const raw = fs.readFileSync(slidesPath, "utf8");
    return normalizeSlides(JSON.parse(raw), availableFigureSet);
  } catch {
    return [];
  }
}

async function runAutoPptPipeline(options: {
  config: Config;
  db: DatabaseConnection;
  deckId: string;
  sourceKind: PptSourceKind;
  sourceId: string;
  sourceLabel: string;
  title: string;
  theme: PptTheme;
  skillPreset: PptSkillPreset;
  slideCount: number;
  customPrompt: string;
}): Promise<void> {
  const { config, db, deckId } = options;
  const deckDir = deckWorkspaceDir(config, deckId);
  const recorder = new StepRecorder(db, deckId);
  const jobEntry: ActiveJobEntry = { cancelled: false };
  activeJobs.set(deckId, jobEntry);

  try {
    const t0 = Date.now();
    const skillSpec = SKILL_PRESETS[options.skillPreset];
    const prepStepId = recorder.add({
      agentRole: "orchestrator",
      agentLabel: AGENT_LABELS.orchestrator,
      phase: "init",
      toolName: "Workspace",
      title: `初始化多智能体工作区 · 注入 Skill「${skillSpec.badge}」`,
      detail: `来源: ${options.sourceKind} (${options.sourceLabel})\nSkill 预设: ${skillSpec.name}\n协作编排: ① 读稿架构师 → ② 幻灯片编剧 → ③ 视觉构建工程师 → ④ 排版审校官\n目标页数: ${options.slideCount} 页 | 主题: ${options.theme}`,
      status: "running"
    });

    const ctx = await prepareContextWorkspace({
      config,
      db,
      deckDir,
      sourceKind: options.sourceKind,
      sourceId: options.sourceId,
      sourceLabel: options.sourceLabel,
      title: options.title,
      theme: options.theme,
      skillPreset: options.skillPreset,
      slideCount: options.slideCount,
      customPrompt: options.customPrompt
    });

    recorder.update(prepStepId, {
      status: "done",
      durationMs: Date.now() - t0,
      detail: [
        ctx.summary,
        ctx.figureList.length > 0
          ? `已转换真实图表 (${ctx.figureList.length} 张):\n${ctx.figureList.map((f) => `- ${f.file} ← ${f.original}`).join("\n")}`
          : "未提取到外部图表，将采用信息卡片、双栏对比与核心指标版式。"
      ].join("\n\n")
    });

    if (jobEntry.cancelled) return;

    const { info: runtime, pythonPath } = await detectRuntime();
    const cfg = getZhipuConfig();
    const availableFigureSet = new Set(ctx.figureList.map((f) => f.file));
    const slidesPath = path.join(deckDir, "slides.json");
    const pptxPath = path.join(deckDir, "deck.pptx");
    let slides: PptSlide[] = [];
    let engineUsed = `claude-code-multi-agent+${cfg.model}`;

    if (runtime.claudeCliAvailable && cfg.configured) {
      const specs = buildMultiAgentSpecs({
        title: options.title,
        theme: options.theme,
        skillPreset: options.skillPreset,
        slideCount: options.slideCount,
        customPrompt: options.customPrompt,
        figures: ctx.figureList
      });

      // === AGENT 1: 读稿架构师 (analyst) ===
      await runClaudeCodeAgentStage({
        claudePath: runtime.claudePath,
        deckDir,
        deckId,
        agentRole: "analyst",
        agentLabel: AGENT_LABELS.analyst,
        systemPrompt: specs.analyst.systemPrompt,
        userPrompt: specs.analyst.userPrompt,
        tools: "Read,Glob,Grep,Write",
        maxTurns: 7,
        timeoutMs: 135_000,
        recorder,
        model: cfg.model,
        apiKey: cfg.apiKey
      });
      if (jobEntry.cancelled) return;

      // Ensure outline.json exists even if analyst timed out, so writer always has a clean handoff
      const outlinePath = path.join(deckDir, "outline.json");
      if (!fs.existsSync(outlinePath)) {
        fs.writeFileSync(
          outlinePath,
          JSON.stringify(
            {
              deckTitle: options.title,
              skillPreset: options.skillPreset,
              note: "Analyst stage did not emit outline.json; read context/MANIFEST.md and context/ directly.",
              figures: ctx.figureList
            },
            null,
            2
          ),
          "utf8"
        );
      }

      // === AGENT 2: 幻灯片编剧 (writer) ===
      await runClaudeCodeAgentStage({
        claudePath: runtime.claudePath,
        deckDir,
        deckId,
        agentRole: "writer",
        agentLabel: AGENT_LABELS.writer,
        systemPrompt: specs.writer.systemPrompt,
        userPrompt: specs.writer.userPrompt,
        tools: "Read,Write,Edit",
        maxTurns: 7,
        timeoutMs: 135_000,
        recorder,
        model: cfg.model,
        apiKey: cfg.apiKey
      });
      if (jobEntry.cancelled) return;

      slides = tryLoadSlidesFile(slidesPath, availableFigureSet);
      if (slides.length === 0) {
        const fbStart = Date.now();
        const fbStep = recorder.add({
          agentRole: "writer",
          agentLabel: AGENT_LABELS.writer,
          phase: "plan",
          toolName: cfg.model,
          title: `幻灯片编剧启用 ${cfg.model} 兜底补全 slides.json`,
          detail: `检测到 slides.json 尚未落盘，自动调用 ${cfg.model} 按「${skillSpec.name}」生成 ${options.slideCount} 页完整分镜。`,
          status: "running"
        });
        slides = await generateSlidesFallbackViaZhipu({
          title: options.title,
          theme: options.theme,
          skillPreset: options.skillPreset,
          slideCount: options.slideCount,
          customPrompt: options.customPrompt,
          contextBundleText: ctx.contextBundleText,
          figures: ctx.figureList
        });
        if (slides.length === 0) throw new Error("未能生成有效的 slides.json 结构。");
        fs.writeFileSync(slidesPath, JSON.stringify(slides, null, 2), "utf8");
        recorder.update(fbStep, {
          status: "done",
          durationMs: Date.now() - fbStart,
          detail: `已补全 ${slides.length} 页结构化幻灯片并写入 slides.json，移交视觉构建工程师。`
        });
      } else {
        fs.writeFileSync(slidesPath, JSON.stringify(slides, null, 2), "utf8");
      }

      if (jobEntry.cancelled) return;

      // === AGENT 3: 视觉构建工程师 (builder) ===
      await runClaudeCodeAgentStage({
        claudePath: runtime.claudePath,
        deckDir,
        deckId,
        agentRole: "builder",
        agentLabel: AGENT_LABELS.builder,
        systemPrompt: specs.builder.systemPrompt,
        userPrompt: specs.builder.userPrompt,
        tools: "Read,Write,Edit,Bash",
        maxTurns: 8,
        timeoutMs: 145_000,
        recorder,
        model: cfg.model,
        apiKey: cfg.apiKey
      });
      if (jobEntry.cancelled) return;

      // Guarantee valid deck.pptx before Agent 4 inspects it
      let preQaCheck = await verifyPptxFile(pythonPath, pptxPath);
      if (!preQaCheck.ok || preQaCheck.slideCount < Math.max(1, slides.length - 1)) {
        const bStart = Date.now();
        const bStep = recorder.add({
          agentRole: "builder",
          agentLabel: AGENT_LABELS.builder,
          phase: "build",
          toolName: "Python-PPTX",
          title: `视觉构建工程师启用内置高清排版引擎渲染 deck.pptx (${slides.length} 页)`,
          detail: `主题: ${options.theme} | Skill: ${skillSpec.badge}`,
          status: "running"
        });
        const cover = slides[0];
        const buildOut = await runBuiltinPptxBuilder({
          pythonPath,
          deckDir,
          theme: options.theme,
          skillPreset: options.skillPreset,
          title: options.title !== "未命名演示文稿" ? options.title : cover?.title || options.sourceLabel,
          subtitle: cover?.subtitle || ""
        });
        preQaCheck = await verifyPptxFile(pythonPath, pptxPath);
        recorder.update(bStep, {
          status: preQaCheck.ok ? "done" : "error",
          durationMs: Date.now() - bStart,
          detail: `${buildOut.stdout}\n大小: ${(preQaCheck.bytes / 1024).toFixed(1)} KB | 页数: ${preQaCheck.slideCount}`
        });
      }

      if (jobEntry.cancelled) return;

      // === AGENT 4: 排版审校官 (reviewer) ===
      await runClaudeCodeAgentStage({
        claudePath: runtime.claudePath,
        deckDir,
        deckId,
        agentRole: "reviewer",
        agentLabel: AGENT_LABELS.reviewer,
        systemPrompt: specs.reviewer.systemPrompt,
        userPrompt: specs.reviewer.userPrompt,
        tools: "Read,Edit,Bash,Write",
        maxTurns: 6,
        timeoutMs: 115_000,
        recorder,
        model: cfg.model,
        apiKey: cfg.apiKey
      });
      if (jobEntry.cancelled) return;

      // Re-read slides.json in case Agent 4 refined bullets/notes/figures
      const revisedSlides = tryLoadSlidesFile(slidesPath, availableFigureSet);
      if (revisedSlides.length > 0) {
        slides = revisedSlides;
        fs.writeFileSync(slidesPath, JSON.stringify(slides, null, 2), "utf8");
      }
    } else {
      engineUsed = `zhipu-direct+${cfg.model}`;
      recorder.add({
        agentRole: "orchestrator",
        agentLabel: AGENT_LABELS.orchestrator,
        phase: "init",
        toolName: "Runtime",
        title: "检测到 Claude Code CLI 不可用，自动切换 Zhipu 直连渲染模式",
        detail: `claudeCliAvailable=${runtime.claudeCliAvailable}, zhipuConfigured=${cfg.configured}`,
        status: "done"
      });
      const fbStart = Date.now();
      const fbStep = recorder.add({
        agentRole: "writer",
        agentLabel: AGENT_LABELS.writer,
        phase: "plan",
        toolName: cfg.model,
        title: `调用 ${cfg.model} 生成 ${options.slideCount} 页演示文稿结构`,
        status: "running"
      });
      slides = await generateSlidesFallbackViaZhipu({
        title: options.title,
        theme: options.theme,
        skillPreset: options.skillPreset,
        slideCount: options.slideCount,
        customPrompt: options.customPrompt,
        contextBundleText: ctx.contextBundleText,
        figures: ctx.figureList
      });
      if (slides.length === 0) throw new Error("未能生成有效的幻灯片结构，请检查素材或重试。");
      fs.writeFileSync(slidesPath, JSON.stringify(slides, null, 2), "utf8");
      recorder.update(fbStep, {
        status: "done",
        durationMs: Date.now() - fbStart,
        detail: `已生成 ${slides.length} 页结构化幻灯片并写入 slides.json。`
      });
    }

    if (jobEntry.cancelled) return;

    const coverSlide = slides[0];
    const finalTitle =
      options.title && options.title !== "未命名演示文稿"
        ? options.title
        : coverSlide?.title || options.sourceLabel || "自动生成演示文稿";
    const finalSubtitle = coverSlide?.subtitle || "";

    // Final orchestration integrity verification on deck.pptx
    const verifyStart = Date.now();
    const verifyStepId = recorder.add({
      agentRole: "orchestrator",
      agentLabel: AGENT_LABELS.orchestrator,
      phase: "verify",
      toolName: "Python-PPTX",
      title: "总控终检 deck.pptx 完整性与幻灯片一致性",
      detail: `校验文件: ${pptxPath}`,
      status: "running"
    });

    let verified = await verifyPptxFile(pythonPath, pptxPath);
    if (!verified.ok || verified.slideCount !== slides.length) {
      const rebuildStart = Date.now();
      const buildOut = await runBuiltinPptxBuilder({
        pythonPath,
        deckDir,
        theme: options.theme,
        skillPreset: options.skillPreset,
        title: finalTitle,
        subtitle: finalSubtitle
      });
      verified = await verifyPptxFile(pythonPath, pptxPath);
      recorder.update(verifyStepId, {
        status: verified.ok ? "done" : "error",
        durationMs: Date.now() - rebuildStart,
        detail: `已使用统一排版引擎同步重建 deck.pptx 以确保 100% 匹配修订后的 slides.json。\n${buildOut.stdout}\n大小: ${(verified.bytes / 1024).toFixed(1)} KB | 页数: ${verified.slideCount}`
      });
    } else {
      recorder.update(verifyStepId, {
        status: "done",
        durationMs: Date.now() - verifyStart,
        detail: `终检通过！deck.pptx 共 ${verified.slideCount} 页，文件大小 ${(verified.bytes / 1024).toFixed(1)} KB。`
      });
    }

    if (jobEntry.cancelled) return;

    const qa = readQaReport(deckDir);
    const finishedAt = now();
    db.prepare(
      `UPDATE ppt_decks
       SET title = ?, subtitle = ?, status = 'completed', engine = ?, slides_json = ?, pptx_path = ?, error_message = '', updated_at = ?
       WHERE id = ?`
    ).run(
      finalTitle,
      finalSubtitle,
      engineUsed,
      JSON.stringify(slides),
      verified.ok ? pptxPath : "",
      finishedAt,
      deckId
    );

    recorder.add({
      agentRole: "orchestrator",
      agentLabel: AGENT_LABELS.orchestrator,
      phase: "done",
      toolName: "AutoPPT",
      title: `4 智能体协同制作完成 · 共 ${slides.length} 页${qa ? ` · 审校评分 ${qa.score}/100` : ""}`,
      detail: [
        `标题: ${finalTitle}`,
        `Skill 预设: ${skillSpec.name}`,
        `执行引擎: ${engineUsed}`,
        `PPTX 文件: ${(verified.bytes / 1024).toFixed(1)} KB`,
        qa?.summary ? `审校官评语: ${qa.summary}` : ""
      ]
        .filter(Boolean)
        .join("\n"),
      status: "done"
    });
  } catch (err) {
    if (jobEntry.cancelled) return;
    const message = err instanceof Error ? err.message : String(err);
    recorder.add({
      agentRole: "orchestrator",
      agentLabel: AGENT_LABELS.orchestrator,
      phase: "error",
      toolName: "AutoPPT",
      title: "多智能体流水线执行异常",
      detail: message.slice(0, 2000),
      status: "error"
    });
    db.prepare("UPDATE ppt_decks SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?").run(
      message.slice(0, 500),
      now(),
      deckId
    );
  } finally {
    activeJobs.delete(deckId);
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildStandaloneHtmlExport(deck: PptDeckDto, deckDir: string): string {
  const figureDataUris: Record<string, string> = {};
  const figDir = path.join(deckDir, "figures");
  for (const fig of deck.figures) {
    try {
      const buf = fs.readFileSync(path.join(figDir, fig));
      const ext = path.extname(fig).toLowerCase();
      const mime =
        ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/png";
      figureDataUris[fig] = `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      // skip
    }
  }

  const themePalettes: Record<
    PptTheme,
    { bg: string; card: string; cardAlt: string; border: string; accent: string; accent2: string; title: string; text: string; muted: string }
  > = {
    "academic-dark": {
      bg: "#0b1220",
      card: "#131f35",
      cardAlt: "#1a2a46",
      border: "#283a5c",
      accent: "#38bdf8",
      accent2: "#34d399",
      title: "#f8fafc",
      text: "#cbd5e1",
      muted: "#94a3b8"
    },
    "academic-light": {
      bg: "#f8fafc",
      card: "#ffffff",
      cardAlt: "#eff6ff",
      border: "#cbd5e1",
      accent: "#1d4ed8",
      accent2: "#0f766e",
      title: "#0f172a",
      text: "#334155",
      muted: "#64748b"
    },
    "minimal-green": {
      bg: "#f5f8f6",
      card: "#ffffff",
      cardAlt: "#e8f3ed",
      border: "#cbe0d2",
      accent: "#196b4b",
      accent2: "#0e7490",
      title: "#14261e",
      text: "#2c3e35",
      muted: "#5a6e63"
    }
  };
  const pal = themePalettes[deck.theme];
  const skillBadge = SKILL_PRESETS[deck.skillPreset]?.badge ?? "WANGverleaf Auto-PPT";
  const slidesJsonSafe = JSON.stringify(deck.slides).replace(/</g, "\\u003c");
  const figsJsonSafe = JSON.stringify(figureDataUris).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(deck.title)} — WANGverleaf Auto-PPT</title>
<style>
  :root {
    --bg: ${pal.bg}; --card: ${pal.card}; --card-alt: ${pal.cardAlt}; --border: ${pal.border};
    --accent: ${pal.accent}; --accent2: ${pal.accent2};
    --title: ${pal.title}; --text: ${pal.text}; --muted: ${pal.muted};
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #05080f; color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "WenQuanYi Zen Hei", sans-serif; overflow: hidden; }
  .viewport { width: 100vw; height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 18px 24px 68px; }
  .stage { width: min(calc(100vw - 48px), calc((100vh - 96px) * 16 / 9)); aspect-ratio: 16 / 9; background: var(--bg); border-radius: 14px; border: 1px solid var(--border); box-shadow: 0 28px 80px rgba(0,0,0,.55); position: relative; overflow: hidden; display: flex; flex-direction: column; }
  .top-bar { height: 5px; background: linear-gradient(90deg, var(--accent), var(--accent2)); flex: none; }
  .slide-head { display: flex; align-items: center; gap: 14px; padding: 20px 36px 12px; border-bottom: 1px solid var(--border); }
  .slide-num { background: var(--accent); color: ${deck.theme === "academic-dark" ? "#0b1220" : "#ffffff"}; font-weight: 700; font-size: 13px; padding: 4px 10px; border-radius: 7px; }
  .slide-title { font-size: clamp(20px, 2.2vw, 30px); font-weight: 750; color: var(--title); margin: 0; }
  .slide-sub { font-size: 14px; color: var(--muted); margin: 3px 0 0; }
  .slide-body { flex: 1; padding: 20px 36px 16px; display: flex; flex-direction: column; gap: 14px; overflow: hidden; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px 22px; flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .bullets { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 12px; font-size: clamp(14px, 1.35vw, 19px); line-height: 1.5; }
  .bullets li { display: flex; gap: 10px; }
  .bullets li::before { content: "▸"; color: var(--accent); font-weight: 800; flex: none; }
  .cover { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: 42px 56px; border-left: 16px solid var(--accent); }
  .cover .pill { display: inline-block; width: fit-content; padding: 5px 12px; border-radius: 999px; background: var(--card-alt); border: 1px solid var(--accent); color: var(--accent); font-size: 12px; font-weight: 700; margin-bottom: 20px; }
  .cover h1 { margin: 0 0 16px; font-size: clamp(28px, 3.6vw, 48px); color: var(--title); line-height: 1.2; }
  .cover p { margin: 0 0 22px; font-size: clamp(16px, 1.6vw, 22px); color: var(--text); }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; flex: 1; }
  .col-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; }
  .col-head { background: var(--card-alt); padding: 12px 18px; font-weight: 700; font-size: 16px; color: var(--accent); border-bottom: 1px solid var(--border); }
  .col-card:nth-child(2) .col-head { color: var(--accent2); }
  .col-body { padding: 16px 18px; flex: 1; }
  .agenda-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; flex: 1; align-content: center; }
  .agenda-item { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; display: flex; align-items: center; gap: 12px; font-size: 16px; color: var(--title); }
  .agenda-idx { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); color: ${deck.theme === "academic-dark" ? "#0b1220" : "#fff"}; display: grid; place-items: center; font-weight: 800; font-size: 13px; flex: none; }
  .metrics-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; }
  .metric-card { background: var(--card); border: 1px solid var(--border); border-top: 4px solid var(--accent); border-radius: 12px; padding: 16px 18px; }
  .metric-card:nth-child(even) { border-top-color: var(--accent2); }
  .metric-label { font-size: 13px; color: var(--muted); font-weight: 600; }
  .metric-val { font-size: clamp(22px, 2.5vw, 34px); font-weight: 800; color: var(--accent); margin: 6px 0; }
  .metric-card:nth-child(even) .metric-val { color: var(--accent2); }
  .metric-note { font-size: 12px; color: var(--text); }
  .fig-grid { display: grid; grid-template-columns: 1.45fr 1fr; gap: 18px; flex: 1; min-height: 0; }
  .fig-box { background: #ffffff; border: 1px solid var(--border); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 0; }
  .fig-box img { max-width: 100%; max-height: 86%; object-fit: contain; }
  .fig-cap { font-size: 12px; color: #475569; margin-top: 8px; text-align: center; }
  .takeaway { background: var(--card-alt); border: 1px solid var(--accent); border-left: 5px solid var(--accent); border-radius: 8px; padding: 10px 16px; font-size: 14px; font-weight: 650; color: var(--title); flex: none; }
  .slide-foot { display: flex; justify-content: space-between; padding: 8px 36px 12px; font-size: 12px; color: var(--muted); }
  .controls { position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; background: rgba(15,23,42,.88); border: 1px solid rgba(255,255,255,.14); padding: 8px 14px; border-radius: 999px; backdrop-filter: blur(8px); }
  .controls button { background: rgba(255,255,255,.1); color: #f8fafc; border: 0; border-radius: 999px; padding: 6px 14px; font-size: 13px; cursor: pointer; }
  .controls button:hover { background: rgba(255,255,255,.22); }
  .controls span { color: #cbd5e1; font-size: 13px; min-width: 68px; text-align: center; font-variant-numeric: tabular-nums; }
  .notes-drawer { position: fixed; bottom: 68px; left: 50%; transform: translateX(-50%); width: min(760px, 90vw); background: rgba(15,23,42,.95); color: #e2e8f0; border: 1px solid rgba(255,255,255,.18); border-radius: 12px; padding: 14px 18px; font-size: 14px; line-height: 1.6; display: none; }
  .notes-drawer.open { display: block; }
</style>
</head>
<body>
<div class="viewport">
  <div id="stage" class="stage"></div>
</div>
<div id="notes" class="notes-drawer"></div>
<div class="controls">
  <button id="prev">← 上一页</button>
  <span id="counter">1 / 1</span>
  <button id="next">下一页 →</button>
  <button id="toggleNotes">演讲备注 (N)</button>
  <button id="fullscreen">全屏 (F)</button>
</div>
<script>
const DECK_TITLE = ${JSON.stringify(deck.title)};
const SKILL_BADGE = ${JSON.stringify(skillBadge)};
const SLIDES = ${slidesJsonSafe};
const FIGURES = ${figsJsonSafe};
let idx = 0;
let notesOpen = false;
const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
function renderBullets(list) {
  return '<ul class="bullets">' + (list || []).map((b) => '<li><span>' + esc(b) + '</span></li>').join('') + '</ul>';
}
function render() {
  const s = SLIDES[idx] || { title: DECK_TITLE, layout: "bullets", bullets: [] };
  const total = SLIDES.length || 1;
  document.getElementById("counter").textContent = (idx + 1) + " / " + total;
  const notesEl = document.getElementById("notes");
  notesEl.innerHTML = '<strong>演讲者备注：</strong>' + esc(s.speakerNotes || "（本页暂无备注）");
  notesEl.classList.toggle("open", notesOpen);

  let html = '<div class="top-bar"></div>';
  if (s.layout === "cover") {
    html += '<div class="cover"><span class="pill">' + esc(SKILL_BADGE) + '</span><h1>' + esc(s.title) + '</h1>' +
      (s.subtitle ? '<p>' + esc(s.subtitle) + '</p>' : '') +
      (s.bullets && s.bullets.length ? '<div style="color:var(--muted);font-size:15px;">' + s.bullets.map(esc).join(' &nbsp;·&nbsp; ') + '</div>' : '') +
      (s.takeaway ? '<div style="margin-top:28px;color:var(--muted);font-size:13px;">' + esc(s.takeaway) + '</div>' : '') +
      '</div>';
  } else {
    html += '<div class="slide-head"><span class="slide-num">' + String(idx + 1).padStart(2, "0") + '</span><div><h2 class="slide-title">' + esc(s.title) + '</h2>' +
      (s.subtitle ? '<p class="slide-sub">' + esc(s.subtitle) + '</p>' : '') + '</div></div><div class="slide-body">';
    if (s.layout === "agenda") {
      html += '<div class="agenda-grid">' + (s.bullets || []).map((b, i) => '<div class="agenda-item"><span class="agenda-idx">' + String(i + 1).padStart(2, "0") + '</span><span>' + esc(b) + '</span></div>').join('') + '</div>';
    } else if (s.layout === "two-col") {
      html += '<div class="grid-2"><div class="col-card"><div class="col-head">' + esc(s.leftTitle || "核心要点 A") + '</div><div class="col-body">' + renderBullets(s.leftPoints) + '</div></div>' +
        '<div class="col-card"><div class="col-head">' + esc(s.rightTitle || "核心要点 B") + '</div><div class="col-body">' + renderBullets(s.rightPoints) + '</div></div></div>';
    } else if (s.layout === "metrics") {
      html += '<div class="metrics-row">' + (s.metrics || []).map((m) => '<div class="metric-card"><div class="metric-label">' + esc(m.label) + '</div><div class="metric-val">' + esc(m.value) + '</div>' + (m.note ? '<div class="metric-note">' + esc(m.note) + '</div>' : '') + '</div>').join('') + '</div>';
      if (s.bullets && s.bullets.length) html += '<div class="card">' + renderBullets(s.bullets) + '</div>';
    } else if (s.layout === "figure" && s.figureFile && FIGURES[s.figureFile]) {
      html += '<div class="fig-grid"><div class="fig-box"><img src="' + FIGURES[s.figureFile] + '" alt="" /><div class="fig-cap">' + esc(s.figureCaption || s.figureFile) + '</div></div>' +
        '<div class="card">' + renderBullets(s.bullets && s.bullets.length ? s.bullets : [s.figureCaption || ""]) + '</div></div>';
    } else {
      html += '<div class="card">' + renderBullets(s.bullets) + '</div>';
    }
    if (s.takeaway) html += '<div class="takeaway">核心结论：' + esc(s.takeaway) + '</div>';
    html += '</div><div class="slide-foot"><span>' + esc(DECK_TITLE) + ' · ' + esc(SKILL_BADGE) + '</span><span>' + (idx + 1) + ' / ' + total + '</span></div>';
  }
  document.getElementById("stage").innerHTML = html;
}
document.getElementById("prev").onclick = () => { if (idx > 0) { idx--; render(); } };
document.getElementById("next").onclick = () => { if (idx < SLIDES.length - 1) { idx++; render(); } };
document.getElementById("toggleNotes").onclick = () => { notesOpen = !notesOpen; render(); };
document.getElementById("fullscreen").onclick = () => { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.(); else document.exitFullscreen?.(); };
window.addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") { e.preventDefault(); if (idx < SLIDES.length - 1) { idx++; render(); } }
  else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); if (idx > 0) { idx--; render(); } }
  else if (e.key === "n" || e.key === "N") { notesOpen = !notesOpen; render(); }
  else if (e.key === "f" || e.key === "F") { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.(); else document.exitFullscreen?.(); }
});
render();
</script>
</body>
</html>`;
}

export function registerAutoPptRoutes(
  app: FastifyInstance,
  context: { config: Config; db: DatabaseConnection }
): void {
  const { config, db } = context;
  ensureAutoPptSchema(db);

  app.get("/api/ppt/decks", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);

    const deckRows = db
      .prepare("SELECT * FROM ppt_decks ORDER BY updated_at DESC LIMIT 60")
      .all() as DeckRow[];
    const decks = deckRows.map((row) => rowToDeckDto(config, row));

    let projects: Array<{ id: string; name: string; mainFile: string; projectGroup: string; updatedAt: string }> = [];
    try {
      const projRows = db
        .prepare("SELECT id, name, main_file, COALESCE(project_group, '') AS project_group, updated_at FROM projects ORDER BY updated_at DESC")
        .all() as Array<{ id: string; name: string; main_file: string; project_group: string; updated_at: string }>;
      projects = projRows.map((p) => ({
        id: p.id,
        name: p.name,
        mainFile: p.main_file,
        projectGroup: p.project_group,
        updatedAt: p.updated_at
      }));
    } catch {
      projects = [];
    }

    let reports: Array<{ id: string; scopeLabel: string; windowDays: number; tldrZh: string; createdAt: string }> = [];
    try {
      const repRows = db
        .prepare("SELECT id, scope_label, window_days, tldr_zh, created_at FROM research_progress_reports ORDER BY created_at DESC LIMIT 30")
        .all() as Array<{ id: string; scope_label: string; window_days: number; tldr_zh: string; created_at: string }>;
      reports = repRows.map((r) => ({
        id: r.id,
        scopeLabel: r.scope_label,
        windowDays: r.window_days,
        tldrZh: r.tldr_zh,
        createdAt: r.created_at
      }));
    } catch {
      reports = [];
    }

    let literatureCount = 0;
    let literatureCollections: Array<{ name: string; count: number }> = [];
    try {
      const cntRow = db.prepare("SELECT COUNT(*) AS cnt FROM research_literature").get() as { cnt: number } | undefined;
      literatureCount = cntRow?.cnt ?? 0;
      const colRows = db
        .prepare("SELECT collection AS name, COUNT(*) AS count FROM research_literature GROUP BY collection ORDER BY count DESC")
        .all() as Array<{ name: string; count: number }>;
      literatureCollections = colRows;
    } catch {
      literatureCount = 0;
      literatureCollections = [];
    }

    const { info: runtime } = await detectRuntime();
    return {
      decks,
      projects,
      reports,
      literatureCount,
      literatureCollections,
      skillPresets: Object.values(SKILL_PRESETS).map(({ id, name, badge, summary }) => ({ id, name, badge, summary })),
      runtime
    };
  });

  app.get<{ Params: { deckId: string } }>("/api/ppt/decks/:deckId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);
    const { deckId } = request.params;
    if (!isValidDeckId(deckId)) {
      return apiError(reply, 400, "INVALID_INPUT", { error: "无效的演示文稿 ID。" });
    }
    const row = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow | undefined;
    if (!row) {
      return apiError(reply, 404, "NOT_FOUND", { error: "未找到对应的演示文稿。" });
    }
    const deckDir = deckWorkspaceDir(config, deckId);
    return {
      deck: rowToDeckDto(config, row),
      steps: getDeckSteps(db, deckId),
      qaReport: readQaReport(deckDir)
    };
  });

  app.post("/api/ppt/decks/generate", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);

    const body = (request.body ?? {}) as Record<string, unknown>;
    const sourceKind = normalizeSourceKind(body.sourceKind);
    const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : "";
    const theme = normalizeTheme(body.theme);
    const skillPreset = normalizeSkillPreset(body.skillPreset);
    const slideCountRaw = Number(body.slideCount ?? 10);
    const slideCount = Number.isFinite(slideCountRaw) ? Math.min(20, Math.max(5, Math.round(slideCountRaw))) : 10;
    const customPrompt = typeof body.customPrompt === "string" ? body.customPrompt.trim().slice(0, 4000) : "";
    const rawTitle = typeof body.title === "string" ? body.title.trim().slice(0, 140) : "";

    let sourceLabel = "自定义主题";
    if (sourceKind === "project") {
      if (!sourceId) {
        return apiError(reply, 400, "INVALID_INPUT", { error: "请选择一个论文项目。" });
      }
      const proj = accessibleProject(db, sourceId, user);
      if (!proj) {
        return apiError(reply, 404, "NOT_FOUND", { error: "未找到对应的论文项目或无权访问。" });
      }
      sourceLabel = proj.name;
    } else if (sourceKind === "progress") {
      sourceLabel = "科研进展汇总";
      if (sourceId) {
        try {
          const rep = db
            .prepare("SELECT scope_label, window_days FROM research_progress_reports WHERE id = ?")
            .get(sourceId) as { scope_label: string; window_days: number } | undefined;
          if (rep) sourceLabel = `${rep.scope_label}（近 ${rep.window_days} 天）`;
        } catch {
          // ignore
        }
      }
    } else if (sourceKind === "literature") {
      sourceLabel = sourceId && sourceId !== "__all__" ? `文献集合 · ${sourceId}` : "全部文献知识库";
    } else {
      if (!customPrompt && !rawTitle) {
        return apiError(reply, 400, "INVALID_INPUT", { error: "请输入自定义主题或演示大纲要求。" });
      }
      sourceLabel = rawTitle || customPrompt.slice(0, 36);
    }

    const deckId = `ppt_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const title = rawTitle || `${sourceLabel} — 学术汇报`;
    const cfg = getZhipuConfig();
    const engine = `claude-code-multi-agent+${cfg.model}`;
    const ts = now();

    fs.mkdirSync(deckWorkspaceDir(config, deckId), { recursive: true, mode: 0o755 });

    db.prepare(
      `INSERT INTO ppt_decks (
         id, title, subtitle, source_kind, source_id, source_label, theme, skill_preset, status,
         engine, slides_json, pptx_path, error_message, created_at, updated_at
       ) VALUES (?, ?, '', ?, ?, ?, ?, ?, 'running', ?, '[]', '', '', ?, ?)`
    ).run(deckId, title, sourceKind, sourceId, sourceLabel, theme, skillPreset, engine, ts, ts);

    const row = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow;
    const deck = rowToDeckDto(config, row);

    void runAutoPptPipeline({
      config,
      db,
      deckId,
      sourceKind,
      sourceId,
      sourceLabel,
      title,
      theme,
      skillPreset,
      slideCount,
      customPrompt
    });

    return reply.code(202).send({ deck });
  });

  app.patch<{ Params: { deckId: string } }>("/api/ppt/decks/:deckId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);
    const { deckId } = request.params;
    if (!isValidDeckId(deckId)) {
      return apiError(reply, 400, "INVALID_INPUT", { error: "无效的演示文稿 ID。" });
    }
    const existing = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow | undefined;
    if (!existing) {
      return apiError(reply, 404, "NOT_FOUND", { error: "未找到对应的演示文稿。" });
    }
    if (existing.status === "running") {
      return apiError(reply, 409, "CONFLICT", { error: "演示文稿正在生成中，请稍后再编辑。" });
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const deckDir = deckWorkspaceDir(config, deckId);
    fs.mkdirSync(deckDir, { recursive: true, mode: 0o755 });

    const nextTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 140) : existing.title;
    const nextSubtitle = typeof body.subtitle === "string" ? body.subtitle.trim().slice(0, 260) : existing.subtitle;
    const nextTheme = body.theme !== undefined ? normalizeTheme(body.theme) : normalizeTheme(existing.theme);
    const nextSkillPreset =
      body.skillPreset !== undefined ? normalizeSkillPreset(body.skillPreset) : normalizeSkillPreset(existing.skill_preset);
    const availableFigs = new Set(listDeckFigures(deckDir));
    const nextSlides =
      body.slides !== undefined
        ? normalizeSlides(body.slides, availableFigs)
        : parseSlidesJson(existing.slides_json);

    fs.writeFileSync(path.join(deckDir, "slides.json"), JSON.stringify(nextSlides, null, 2), "utf8");

    let pptxPath = existing.pptx_path;
    const { info: runtime, pythonPath } = await detectRuntime();
    if (runtime.pythonPptxAvailable && nextSlides.length > 0) {
      try {
        const rebuilt = await runBuiltinPptxBuilder({
          pythonPath,
          deckDir,
          theme: nextTheme,
          skillPreset: nextSkillPreset,
          title: nextTitle,
          subtitle: nextSubtitle
        });
        pptxPath = rebuilt.pptxPath;
      } catch (err) {
        return apiError(reply, 500, "INTERNAL_ERROR", { error: `重建 .pptx 失败: ${String(err)}` });
      }
    }

    db.prepare(
      "UPDATE ppt_decks SET title = ?, subtitle = ?, theme = ?, skill_preset = ?, slides_json = ?, pptx_path = ?, updated_at = ? WHERE id = ?"
    ).run(nextTitle, nextSubtitle, nextTheme, nextSkillPreset, JSON.stringify(nextSlides), pptxPath, now(), deckId);

    const updated = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow;
    return {
      deck: rowToDeckDto(config, updated),
      steps: getDeckSteps(db, deckId),
      qaReport: readQaReport(deckDir)
    };
  });

  app.delete<{ Params: { deckId: string } }>("/api/ppt/decks/:deckId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);
    const { deckId } = request.params;
    if (!isValidDeckId(deckId)) {
      return apiError(reply, 400, "INVALID_INPUT", { error: "无效的演示文稿 ID。" });
    }

    const active = activeJobs.get(deckId);
    if (active) {
      active.cancelled = true;
      try {
        active.child?.kill("SIGTERM");
      } catch {
        // ignore
      }
      activeJobs.delete(deckId);
    }

    db.prepare("DELETE FROM ppt_job_steps WHERE deck_id = ?").run(deckId);
    db.prepare("DELETE FROM ppt_decks WHERE id = ?").run(deckId);

    const deckDir = deckWorkspaceDir(config, deckId);
    try {
      fs.rmSync(deckDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    return { ok: true };
  });

  app.get<{ Params: { deckId: string; filename: string } }>(
    "/api/ppt/decks/:deckId/figure/:filename",
    async (request, reply) => {
      const user = requireUser(request, reply, db);
      if (!user) return;
      const { deckId, filename } = request.params;
      if (!isValidDeckId(deckId)) {
        return apiError(reply, 400, "INVALID_INPUT", { error: "Invalid deck id." });
      }
      const cleanName = path.basename(filename);
      if (
        !cleanName ||
        cleanName !== filename ||
        cleanName.includes("..") ||
        cleanName.includes("\0") ||
        !/\.(png|jpe?g|webp|gif)$/i.test(cleanName)
      ) {
        return apiError(reply, 400, "INVALID_PATH", { error: "Invalid figure filename." });
      }
      const figuresDir = path.resolve(deckWorkspaceDir(config, deckId), "figures");
      const target = path.resolve(figuresDir, cleanName);
      if (!target.startsWith(figuresDir + path.sep) || !fs.existsSync(target)) {
        return apiError(reply, 404, "NOT_FOUND", { error: "Figure not found." });
      }
      const ext = path.extname(cleanName).toLowerCase();
      const mime =
        ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/png";
      reply.header("Content-Type", mime);
      reply.header("Cache-Control", "private, max-age=300");
      return reply.send(fs.createReadStream(target));
    }
  );

  app.get<{ Params: { deckId: string } }>("/api/ppt/decks/:deckId/download.pptx", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    ensureAutoPptSchema(db);
    const { deckId } = request.params;
    if (!isValidDeckId(deckId)) {
      return apiError(reply, 400, "INVALID_INPUT", { error: "Invalid deck id." });
    }
    const row = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow | undefined;
    if (!row) {
      return apiError(reply, 404, "NOT_FOUND", { error: "PPT deck not found." });
    }
    const deckDir = deckWorkspaceDir(config, deckId);
    let pptxPath = row.pptx_path || path.join(deckDir, "deck.pptx");
    if (!fs.existsSync(pptxPath)) {
      const slides = parseSlidesJson(row.slides_json);
      if (slides.length === 0) {
        return apiError(reply, 404, "NOT_FOUND", { error: "PPTX file is not ready yet." });
      }
      fs.mkdirSync(deckDir, { recursive: true, mode: 0o755 });
      fs.writeFileSync(path.join(deckDir, "slides.json"), JSON.stringify(slides, null, 2), "utf8");
      const { pythonPath } = await detectRuntime();
      const built = await runBuiltinPptxBuilder({
        pythonPath,
        deckDir,
        theme: normalizeTheme(row.theme),
        skillPreset: normalizeSkillPreset(row.skill_preset),
        title: row.title,
        subtitle: row.subtitle
      });
      pptxPath = built.pptxPath;
      db.prepare("UPDATE ppt_decks SET pptx_path = ? WHERE id = ?").run(pptxPath, deckId);
    }

    const safeName = (row.title || "presentation").replace(/[/\\:*?"<>|]+/g, "_").slice(0, 80) + ".pptx";
    reply.header("Content-Type", "application/vnd.openxmlformats-officedocument.presentationml.presentation");
    reply.header("Content-Disposition", contentDisposition(safeName, "attachment"));
    return reply.send(fs.createReadStream(pptxPath));
  });

  app.get<{ Params: { deckId: string }; Querystring: { preview?: string } }>(
    "/api/ppt/decks/:deckId/export.html",
    async (request, reply) => {
      const user = requireUser(request, reply, db);
      if (!user) return;
      ensureAutoPptSchema(db);
      const { deckId } = request.params;
      if (!isValidDeckId(deckId)) {
        return apiError(reply, 400, "INVALID_INPUT", { error: "Invalid deck id." });
      }
      const row = db.prepare("SELECT * FROM ppt_decks WHERE id = ?").get(deckId) as DeckRow | undefined;
      if (!row) {
        return apiError(reply, 404, "NOT_FOUND", { error: "PPT deck not found." });
      }
      const deck = rowToDeckDto(config, row);
      const html = buildStandaloneHtmlExport(deck, deckWorkspaceDir(config, deckId));
      const safeName = (deck.title || "presentation").replace(/[/\\:*?"<>|]+/g, "_").slice(0, 80) + ".html";
      const mode = request.query?.preview === "1" ? "inline" : "attachment";
      reply.header("Content-Type", "text/html; charset=utf-8");
      reply.header("Content-Disposition", contentDisposition(safeName, mode));
      return reply.send(html);
    }
  );
}
