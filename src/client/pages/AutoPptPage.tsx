import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Award,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Cpu,
  Download,
  Edit3,
  Eye,
  FileCode2,
  FileSearch,
  FileText,
  GraduationCap,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Loader2,
  Maximize2,
  Minimize2,
  PenTool,
  Plus,
  Presentation,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Terminal,
  Trash2,
  TrendingUp,
  Users,
  Wrench,
  X
} from "lucide-react";
import { api } from "../api";
import { appPath } from "../basePath";
import "./autoPpt.css";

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

interface PptRuntimeInfo {
  claudeCliAvailable: boolean;
  claudePath: string;
  model: string;
  pythonPptxAvailable: boolean;
}

interface ProjectOption {
  id: string;
  name: string;
  mainFile: string;
  projectGroup: string;
  updatedAt: string;
}

interface ReportOption {
  id: string;
  scopeLabel: string;
  windowDays: number;
  tldrZh: string;
  createdAt: string;
}

interface LiteratureCollectionOption {
  name: string;
  count: number;
}

interface DecksListResponse {
  decks: PptDeckDto[];
  projects: ProjectOption[];
  reports: ReportOption[];
  literatureCount: number;
  literatureCollections?: LiteratureCollectionOption[];
  runtime: PptRuntimeInfo;
}

interface DeckDetailResponse {
  deck: PptDeckDto;
  steps: PptJobStepDto[];
  qaReport?: PptQaReport | null;
}

export interface AutoPptPageProps {
  onOpenProject?: (projectId: string) => void;
  initialProjectId?: string;
  initialProgressId?: string;
  onBack?: () => void;
}

const THEME_OPTIONS: Array<{
  id: PptTheme;
  label: string;
  desc: string;
  bg: string;
  accent: string;
  card: string;
}> = [
  { id: "academic-dark", label: "暗夜极客", desc: "深海蓝 + 霓虹青", bg: "#0b1220", accent: "#38bdf8", card: "#16243d" },
  { id: "academic-light", label: "学术亮白", desc: "纯净白 + 皇室蓝", bg: "#f8fafc", accent: "#1d4ed8", card: "#ffffff" },
  { id: "minimal-green", label: "科研翠绿", desc: "浅玉白 + 森林绿", bg: "#f5f8f6", accent: "#196b4b", card: "#ffffff" }
];

const SKILL_PRESET_OPTIONS: Array<{
  id: PptSkillPreset;
  label: string;
  sourceTag: string;
  desc: string;
  placeholder: string;
}> = [
  {
    id: "group-meeting",
    label: "组会汇报",
    sourceTag: "xiaobei-skill",
    desc: "动机 → 方法拆解 → 实验基线对比 → 下一步计划",
    placeholder: "例如：突出本周实验相比 Baseline 的提升、消融分析，以及下周准备推进的 2 个方向"
  },
  {
    id: "paper-talk",
    label: "顶会 / 论文精讲",
    sourceTag: "slides_maker",
    desc: "完整学术叙事 + 核心指标数据卡 + 逐页演讲备注",
    placeholder: "例如：面向 12 分钟 Oral 汇报，重点突出核心方法架构图、主实验数据与每页逐字口播稿"
  },
  {
    id: "thesis-defense",
    label: "开题 / 答辩专用",
    sourceTag: "thesis-defense",
    desc: "研究背景 → 创新点 → 技术路线 → 实验验证 → 总结展望",
    placeholder: "例如：开题/毕业答辩风格，章节编号清晰，并在备注中补充评委提问应答要点"
  },
  {
    id: "literature-brief",
    label: "文献 / 进展速览",
    sourceTag: "frontend-slides",
    desc: "多篇文献横向对比 + 进展里程碑 + 极简网页放映",
    placeholder: "例如：把近期的多篇代表工作按技术路线分类对比，总结现有局限及对本课题的启发"
  }
];

const AGENT_PIPELINE: Array<{
  role: Exclude<PptAgentRole, "orchestrator">;
  num: string;
  label: string;
  tools: string;
  artifact: string;
}> = [
  { role: "analyst", num: "①", label: "读稿架构师", tools: "Read · Glob · Grep · Write", artifact: "outline.json" },
  { role: "writer", num: "②", label: "幻灯片编剧", tools: "Read · Write · Edit", artifact: "slides.json" },
  { role: "builder", num: "③", label: "视觉构建工程师", tools: "Read · Write · Edit · Bash", artifact: "deck.pptx" },
  { role: "reviewer", num: "④", label: "排版审校官", tools: "Read · Edit · Bash · Write", artifact: "qa_report.json" }
];

const AGENT_ROLE_LABELS: Record<PptAgentRole, string> = {
  orchestrator: "总控编排",
  analyst: "读稿架构师",
  writer: "幻灯片编剧",
  builder: "视觉构建工程师",
  reviewer: "排版审校官"
};

const LAYOUT_LABELS: Record<PptSlideLayout, string> = {
  cover: "封面页",
  agenda: "目录脉络",
  bullets: "要点阐述",
  "two-col": "双栏对比",
  metrics: "核心指标卡",
  figure: "真实图表解读",
  summary: "总结与结论"
};

const SOURCE_LABELS: Record<PptSourceKind, string> = {
  project: "论文项目",
  progress: "科研进展",
  literature: "文献收集",
  custom: "自定义"
};

const SLIDE_COUNTS = [8, 10, 12, 15];

function formatTimeShort(iso: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return iso.slice(0, 16);
  }
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function skillBadgeLabel(preset: PptSkillPreset): string {
  const found = SKILL_PRESET_OPTIONS.find((s) => s.id === preset);
  return found ? `${found.label} · ${found.sourceTag}` : "学术演示";
}

function phaseBadgeText(phase: PptStepPhase): string {
  switch (phase) {
    case "init":
      return "初始化";
    case "read":
      return "读稿";
    case "plan":
      return "编剧";
    case "tool":
      return "工具";
    case "build":
      return "构建";
    case "verify":
      return "审校";
    case "done":
      return "交付";
    case "error":
      return "异常";
  }
}

interface AgentCardState {
  status: "pending" | "working" | "done" | "error";
  stepCount: number;
  durationMs: number;
  latestTool: string;
}

function computeAgentStates(
  steps: PptJobStepDto[],
  deckStatus: PptDeckStatus
): Record<Exclude<PptAgentRole, "orchestrator">, AgentCardState> {
  const result: Record<Exclude<PptAgentRole, "orchestrator">, AgentCardState> = {
    analyst: { status: "pending", stepCount: 0, durationMs: 0, latestTool: "" },
    writer: { status: "pending", stepCount: 0, durationMs: 0, latestTool: "" },
    builder: { status: "pending", stepCount: 0, durationMs: 0, latestTool: "" },
    reviewer: { status: "pending", stepCount: 0, durationMs: 0, latestTool: "" }
  };

  let highestTouchedIdx = -1;
  AGENT_PIPELINE.forEach((agent, idx) => {
    const agentSteps = steps.filter((s) => s.agentRole === agent.role);
    if (agentSteps.length === 0) return;
    highestTouchedIdx = Math.max(highestTouchedIdx, idx);
    const totalDur = agentSteps.reduce((acc, s) => acc + (s.durationMs || 0), 0);
    const latest = agentSteps[agentSteps.length - 1]!;
    const hasRunning = agentSteps.some((s) => s.status === "running");
    const hasHardError = agentSteps.some((s) => s.status === "error" && s.toolName === "ClaudeCode");
    const hasCompletedMarker = agentSteps.some((s) => s.title.includes("完成本阶段交付") || s.title.includes("兜底补全"));

    let st: AgentCardState["status"] = "done";
    if (hasRunning) {
      st = "working";
    } else if (hasHardError && !hasCompletedMarker && deckStatus === "failed") {
      st = "error";
    } else if (deckStatus === "running" && !hasCompletedMarker) {
      st = "working";
    } else {
      st = "done";
    }

    result[agent.role] = {
      status: st,
      stepCount: agentSteps.length,
      durationMs: totalDur,
      latestTool: latest.toolName || ""
    };
  });

  // Earlier agents before highestTouchedIdx that are still marked working should be marked done
  AGENT_PIPELINE.forEach((agent, idx) => {
    if (idx < highestTouchedIdx && result[agent.role].status === "working") {
      result[agent.role].status = "done";
    }
    if (deckStatus === "completed" && result[agent.role].stepCount > 0 && result[agent.role].status === "working") {
      result[agent.role].status = "done";
    }
  });

  return result;
}

function SkillIcon({ id }: { id: PptSkillPreset }) {
  switch (id) {
    case "group-meeting":
      return <Users size={15} />;
    case "paper-talk":
      return <Presentation size={15} />;
    case "thesis-defense":
      return <GraduationCap size={15} />;
    case "literature-brief":
      return <ListChecks size={15} />;
  }
}

function AgentRoleIcon({ role }: { role: PptAgentRole }) {
  switch (role) {
    case "analyst":
      return <FileSearch size={15} />;
    case "writer":
      return <PenTool size={15} />;
    case "builder":
      return <Wrench size={15} />;
    case "reviewer":
      return <ShieldCheck size={15} />;
    default:
      return <Bot size={15} />;
  }
}

function StepToolIcon({ step }: { step: PptJobStepDto }) {
  if (step.status === "running") return <Loader2 size={15} className="autoppt-spin" />;
  if (step.status === "error" || step.phase === "error") return <AlertCircle size={15} />;
  if (step.phase === "done") return <CheckCircle2 size={15} />;
  const tool = step.toolName.toLowerCase();
  if (tool.includes("read") || tool.includes("glob") || tool.includes("grep")) return <FileText size={15} />;
  if (tool.includes("bash") || tool.includes("python")) return <Terminal size={15} />;
  if (tool.includes("write") || tool.includes("edit")) return <Wrench size={15} />;
  if (tool.includes("think") || tool.includes("glm")) return <Sparkles size={15} />;
  if (tool.includes("claude")) return <Cpu size={15} />;
  return <Layers size={15} />;
}

interface SlideStageProps {
  deck: PptDeckDto;
  slide: PptSlide;
  slideIdx: number;
  totalSlides: number;
  compact?: boolean;
}

function SlideStageCanvas({ deck, slide, slideIdx, totalSlides, compact = false }: SlideStageProps) {
  const figUrl = slide.figureFile
    ? appPath(`/api/ppt/decks/${encodeURIComponent(deck.id)}/figure/${encodeURIComponent(slide.figureFile)}`)
    : null;
  const skillLabel = skillBadgeLabel(deck.skillPreset);

  return (
    <div className={`autoppt-slide-canvas ${compact ? "is-compact" : ""}`} data-ppt-theme={deck.theme}>
      <div className="autoppt-slide-topbar">
        <div
          className="autoppt-slide-topbar-fill"
          style={{ width: `${Math.max(8, ((slideIdx + 1) / Math.max(1, totalSlides)) * 100)}%` }}
        />
      </div>

      {slide.layout === "cover" ? (
        <div className="autoppt-slide-cover">
          <span className="autoppt-slide-cover-pill">{skillLabel}</span>
          <h2 className="autoppt-slide-cover-title">{slide.title || deck.title}</h2>
          {(slide.subtitle || deck.subtitle) && (
            <p className="autoppt-slide-cover-sub">{slide.subtitle || deck.subtitle}</p>
          )}
          {slide.bullets && slide.bullets.length > 0 && (
            <div className="autoppt-slide-cover-meta">{slide.bullets.slice(0, 4).join("  ·  ")}</div>
          )}
          <div className="autoppt-slide-cover-foot">
            {slide.takeaway || `WANGverleaf Auto-PPT · ${deck.engine}`}
          </div>
        </div>
      ) : (
        <>
          <div className="autoppt-slide-header">
            <span className="autoppt-slide-num-badge">{String(slideIdx + 1).padStart(2, "0")}</span>
            <div className="autoppt-slide-header-titles">
              <h3 className="autoppt-slide-headline">{slide.title}</h3>
              {slide.subtitle && <p className="autoppt-slide-subline">{slide.subtitle}</p>}
            </div>
          </div>

          <div className="autoppt-slide-body">
            {slide.layout === "agenda" ? (
              <div className="autoppt-layout-agenda">
                {(slide.bullets ?? []).slice(0, 8).map((item, i) => (
                  <div key={i} className="autoppt-agenda-card">
                    <span className="autoppt-agenda-idx">{String(i + 1).padStart(2, "0")}</span>
                    <span className="autoppt-agenda-text">{item}</span>
                  </div>
                ))}
              </div>
            ) : slide.layout === "two-col" ? (
              <div className="autoppt-layout-twocol">
                <div className="autoppt-col-card">
                  <div className="autoppt-col-head is-left">{slide.leftTitle || "核心维度 A"}</div>
                  <ul className="autoppt-bullet-list">
                    {(slide.leftPoints ?? []).map((pt, i) => (
                      <li key={i}>{pt}</li>
                    ))}
                  </ul>
                </div>
                <div className="autoppt-col-card">
                  <div className="autoppt-col-head is-right">{slide.rightTitle || "核心维度 B"}</div>
                  <ul className="autoppt-bullet-list">
                    {(slide.rightPoints ?? []).map((pt, i) => (
                      <li key={i}>{pt}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : slide.layout === "metrics" ? (
              <div className="autoppt-layout-metrics">
                <div className="autoppt-metrics-grid">
                  {(slide.metrics ?? []).slice(0, 4).map((m, i) => (
                    <div key={i} className={`autoppt-metric-card ${i % 2 === 1 ? "is-alt" : ""}`}>
                      <div className="autoppt-metric-label">{m.label}</div>
                      <div className="autoppt-metric-value">{m.value}</div>
                      {m.note && <div className="autoppt-metric-note">{m.note}</div>}
                    </div>
                  ))}
                </div>
                {slide.bullets && slide.bullets.length > 0 && (
                  <div className="autoppt-slide-card">
                    <ul className="autoppt-bullet-list">
                      {slide.bullets.slice(0, 4).map((b, i) => (
                        <li key={i}>{b}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : slide.layout === "figure" && figUrl ? (
              <div className="autoppt-layout-figure">
                <div className="autoppt-figure-frame">
                  <img src={figUrl} alt={slide.figureCaption || slide.title} />
                  <div className="autoppt-figure-caption">{slide.figureCaption || slide.figureFile}</div>
                </div>
                <div className="autoppt-slide-card">
                  <div className="autoppt-figure-side-title">图表解读与发现</div>
                  <ul className="autoppt-bullet-list">
                    {(slide.bullets && slide.bullets.length > 0
                      ? slide.bullets
                      : [slide.figureCaption || "结合真实论文图表分析核心结果"]
                    ).map((b, i) => (
                      <li key={i}>{b}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <div className={`autoppt-slide-card ${slide.layout === "summary" ? "is-summary" : ""}`}>
                <ul className="autoppt-bullet-list">
                  {(slide.bullets ?? []).map((b, i) => (
                    <li key={i}>{b}</li>
                  ))}
                </ul>
              </div>
            )}

            {slide.takeaway && (
              <div className="autoppt-slide-takeaway">
                <strong>核心结论：</strong>
                <span>{slide.takeaway}</span>
              </div>
            )}
          </div>

          <div className="autoppt-slide-footer">
            <span>
              {deck.title} · {skillLabel}
            </span>
            <span>
              {slideIdx + 1} / {totalSlides}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export function AutoPptPage({
  initialProjectId,
  initialProgressId,
  onOpenProject,
  onBack
}: AutoPptPageProps = {}) {
  const [loadingList, setLoadingList] = useState(true);
  const [decks, setDecks] = useState<PptDeckDto[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [reports, setReports] = useState<ReportOption[]>([]);
  const [literatureCount, setLiteratureCount] = useState(0);
  const [literatureCollections, setLiteratureCollections] = useState<LiteratureCollectionOption[]>([]);
  const [runtime, setRuntime] = useState<PptRuntimeInfo | null>(null);

  // Creation form state
  const [sourceKind, setSourceKind] = useState<PptSourceKind>(() =>
    initialProgressId ? "progress" : "project"
  );
  const [sourceId, setSourceId] = useState<string>(() => initialProgressId ?? initialProjectId ?? "");
  const [skillPreset, setSkillPreset] = useState<PptSkillPreset>(() =>
    initialProgressId ? "group-meeting" : "paper-talk"
  );
  const [theme, setTheme] = useState<PptTheme>("academic-dark");
  const [slideCount, setSlideCount] = useState<number>(10);
  const [customTitle, setCustomTitle] = useState<string>("");
  const [customPrompt, setCustomPrompt] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Active deck + live multi-agent steps state
  const [selectedDeckId, setSelectedDeckId] = useState<string | null>(null);
  const [activeDeck, setActiveDeck] = useState<PptDeckDto | null>(null);
  const [steps, setSteps] = useState<PptJobStepDto[]>([]);
  const [qaReport, setQaReport] = useState<PptQaReport | null>(null);
  const [agentFilter, setAgentFilter] = useState<PptAgentRole | "all">("all");
  const [workspaceTab, setWorkspaceTab] = useState<"both" | "pipeline" | "preview">("both");
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Slide preview & editing state
  const [slideIdx, setSlideIdx] = useState(0);
  const [editingOpen, setEditingOpen] = useState(false);
  const [draftSlides, setDraftSlides] = useState<PptSlide[]>([]);
  const [draftTitle, setDraftTitle] = useState("");
  const [dirty, setDirty] = useState(false);
  const [savingEdits, setSavingEdits] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fsNotesOpen, setFsNotesOpen] = useState(false);

  const prevStatusRef = useRef<PptDeckStatus | null>(null);

  const loadDecksList = useCallback(
    async (selectFirstIfNone = false) => {
      try {
        const data = await api<DecksListResponse>("/api/ppt/decks");
        setDecks(data.decks);
        setProjects(data.projects);
        setReports(data.reports);
        setLiteratureCount(data.literatureCount);
        setLiteratureCollections(data.literatureCollections ?? []);
        setRuntime(data.runtime);

        setSourceId((curr) => {
          if (curr) return curr;
          if (initialProgressId) return initialProgressId;
          if (initialProjectId) return initialProjectId;
          return data.projects[0]?.id ?? "";
        });
        if (selectFirstIfNone && data.decks.length > 0) {
          setSelectedDeckId((curr) => curr ?? data.decks[0]!.id);
        }
      } catch (err) {
        setFormError(err instanceof Error ? err.message : "加载 Auto-PPT 数据失败");
      } finally {
        setLoadingList(false);
      }
    },
    [initialProjectId, initialProgressId]
  );

  useEffect(() => {
    void loadDecksList(true);
  }, [loadDecksList]);

  useEffect(() => {
    if (sourceKind === "project") {
      if (!projects.some((p) => p.id === sourceId)) {
        setSourceId(projects[0]?.id ?? "");
      }
    } else if (sourceKind === "progress") {
      if (!reports.some((r) => r.id === sourceId)) {
        setSourceId(reports[0]?.id ?? "");
      }
    } else if (sourceKind === "literature") {
      setSourceId("__all__");
    } else {
      setSourceId("");
    }
  }, [sourceKind, projects, reports]);

  const loadDeckDetail = useCallback(async (deckId: string, syncDraft = false) => {
    try {
      const data = await api<DeckDetailResponse>(`/api/ppt/decks/${encodeURIComponent(deckId)}`);
      setActiveDeck(data.deck);
      setSteps(data.steps);
      setQaReport(data.qaReport ?? null);
      setDecks((prev) => prev.map((d) => (d.id === data.deck.id ? data.deck : d)));

      if (prevStatusRef.current === "running" && data.deck.status !== "running") {
        setDraftSlides(data.deck.slides);
        setDraftTitle(data.deck.title);
        setDirty(false);
        setSlideIdx(0);
        if (data.deck.status === "completed") {
          setWorkspaceTab("both");
        }
      } else if (syncDraft) {
        setDraftSlides(data.deck.slides);
        setDraftTitle(data.deck.title);
        setDirty(false);
        setSlideIdx(0);
      }
      prevStatusRef.current = data.deck.status;
    } catch {
      // ignore transient polling errors
    }
  }, []);

  useEffect(() => {
    if (!selectedDeckId) {
      setActiveDeck(null);
      setSteps([]);
      setQaReport(null);
      setAgentFilter("all");
      prevStatusRef.current = null;
      return;
    }
    prevStatusRef.current = null;
    setAgentFilter("all");
    void loadDeckDetail(selectedDeckId, true);
  }, [selectedDeckId, loadDeckDetail]);

  // Poll every 1.2s while activeDeck is running
  useEffect(() => {
    if (!selectedDeckId || activeDeck?.status !== "running") return;
    const timer = window.setInterval(() => {
      void loadDeckDetail(selectedDeckId, false);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [selectedDeckId, activeDeck?.status, loadDeckDetail]);

  // Keyboard navigation in fullscreen presentation mode
  useEffect(() => {
    if (!fullscreenOpen) return;
    const slides = dirty ? draftSlides : activeDeck?.slides ?? [];
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFullscreenOpen(false);
      } else if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") {
        e.preventDefault();
        setSlideIdx((curr) => Math.min(Math.max(0, slides.length - 1), curr + 1));
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        setSlideIdx((curr) => Math.max(0, curr - 1));
      } else if (e.key === "n" || e.key === "N") {
        setFsNotesOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreenOpen, dirty, draftSlides, activeDeck?.slides]);

  const currentSlides = useMemo(() => {
    if (!activeDeck) return [];
    return dirty ? draftSlides : activeDeck.slides;
  }, [activeDeck, dirty, draftSlides]);

  const currentSlide = currentSlides[slideIdx] ?? currentSlides[0] ?? null;

  const selectedSkillMeta = useMemo(
    () => SKILL_PRESET_OPTIONS.find((s) => s.id === skillPreset) ?? SKILL_PRESET_OPTIONS[0]!,
    [skillPreset]
  );

  const agentStates = useMemo(
    () => computeAgentStates(steps, activeDeck?.status ?? "running"),
    [steps, activeDeck?.status]
  );

  const visibleSteps = useMemo(() => {
    if (agentFilter === "all") return steps;
    return steps.filter((s) => s.agentRole === agentFilter);
  }, [steps, agentFilter]);

  const timelineStats = useMemo(() => {
    let toolCalls = 0;
    let totalDurationMs = 0;
    for (const s of steps) {
      if (["Read", "Glob", "Grep", "Write", "Edit", "Bash"].includes(s.toolName)) toolCalls += 1;
      totalDurationMs += s.durationMs;
    }
    return { toolCalls, totalDurationMs };
  }, [steps]);

  const handleGenerate = async () => {
    setFormError(null);
    if (sourceKind === "project" && !sourceId) {
      setFormError("请先选择一个 LaTeX 论文项目。");
      return;
    }
    if (sourceKind === "custom" && !customPrompt.trim() && !customTitle.trim()) {
      setFormError("请输入自定义演示文稿的主题或大纲要求。");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api<{ deck: PptDeckDto }>("/api/ppt/decks/generate", {
        method: "POST",
        body: JSON.stringify({
          sourceKind,
          sourceId,
          skillPreset,
          theme,
          slideCount,
          title: customTitle.trim() || undefined,
          customPrompt: customPrompt.trim() || undefined
        })
      });
      setDecks((prev) => [res.deck, ...prev.filter((d) => d.id !== res.deck.id)]);
      setSelectedDeckId(res.deck.id);
      setActiveDeck(res.deck);
      setSteps([]);
      setQaReport(null);
      setAgentFilter("all");
      prevStatusRef.current = "running";
      setWorkspaceTab("pipeline");
      setEditingOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "启动生成任务失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteDeck = async (deckId: string) => {
    try {
      await api(`/api/ppt/decks/${encodeURIComponent(deckId)}`, { method: "DELETE" });
      setConfirmDeleteId(null);
      setDecks((prev) => {
        const next = prev.filter((d) => d.id !== deckId);
        if (selectedDeckId === deckId) {
          setSelectedDeckId(next[0]?.id ?? null);
        }
        return next;
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "删除失败");
    }
  };

  const updateCurrentSlideDraft = (updater: (slide: PptSlide) => PptSlide) => {
    if (!activeDeck) return;
    const base = dirty ? draftSlides : activeDeck.slides;
    if (!base[slideIdx]) return;
    const next = base.map((s, idx) => (idx === slideIdx ? updater({ ...s }) : s));
    setDraftSlides(next);
    if (!dirty) setDraftTitle(activeDeck.title);
    setDirty(true);
    setSavedNotice(false);
  };

  const handleAddSlide = () => {
    if (!activeDeck) return;
    const base = dirty ? draftSlides : activeDeck.slides;
    const newSlide: PptSlide = {
      index: base.length + 1,
      layout: "bullets",
      title: `新增要点页 ${base.length + 1}`,
      bullets: ["在此填写核心观点 1", "在此填写核心观点 2", "在此填写核心观点 3"],
      takeaway: "本页核心结论总结",
      speakerNotes: ""
    };
    const next = [...base, newSlide].map((s, i) => ({ ...s, index: i + 1 }));
    setDraftSlides(next);
    if (!dirty) setDraftTitle(activeDeck.title);
    setDirty(true);
    setSlideIdx(next.length - 1);
    setEditingOpen(true);
  };

  const handleDeleteCurrentSlide = () => {
    if (!activeDeck) return;
    const base = dirty ? draftSlides : activeDeck.slides;
    if (base.length <= 1) return;
    const next = base.filter((_, i) => i !== slideIdx).map((s, i) => ({ ...s, index: i + 1 }));
    setDraftSlides(next);
    if (!dirty) setDraftTitle(activeDeck.title);
    setDirty(true);
    setSlideIdx((curr) => Math.max(0, Math.min(curr, next.length - 1)));
  };

  const handleSaveEdits = async (themeOverride?: PptTheme) => {
    if (!activeDeck || activeDeck.status === "running") return;
    setSavingEdits(true);
    setSaveError(null);
    setSavedNotice(false);
    try {
      const payload: Record<string, unknown> = {
        title: (dirty ? draftTitle : activeDeck.title).trim() || activeDeck.title,
        theme: themeOverride ?? activeDeck.theme,
        slides: dirty ? draftSlides : activeDeck.slides
      };
      const res = await api<DeckDetailResponse>(`/api/ppt/decks/${encodeURIComponent(activeDeck.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload)
      });
      setActiveDeck(res.deck);
      setSteps(res.steps);
      setQaReport(res.qaReport ?? null);
      setDraftSlides(res.deck.slides);
      setDraftTitle(res.deck.title);
      setDirty(false);
      setDecks((prev) => prev.map((d) => (d.id === res.deck.id ? res.deck : d)));
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 2600);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "保存并重建 PPTX 失败");
    } finally {
      setSavingEdits(false);
    }
  };

  const toggleAllSteps = (expand: boolean) => {
    const map: Record<string, boolean> = {};
    for (const s of steps) map[s.id] = expand;
    setExpandedSteps(map);
  };

  const isEngineReady = Boolean(runtime?.claudeCliAvailable && runtime?.pythonPptxAvailable);

  return (
    <div className="autoppt-page">
      {/* Top Hero Bar */}
      <header className="autoppt-hero">
        <div className="autoppt-hero-left">
          {onBack && (
            <button type="button" className="autoppt-icon-btn" onClick={onBack} title="返回主页">
              <ArrowLeft size={16} />
            </button>
          )}
          <div className="autoppt-hero-icon">
            <Presentation size={22} />
          </div>
          <div>
            <div className="autoppt-hero-title-row">
              <h1>自动做 PPT 工坊</h1>
              <span className={`autoppt-engine-pill ${isEngineReady ? "is-ready" : "is-warn"}`}>
                <span className="autoppt-status-dot" />
                魔改 Claude Code 多智能体 × {runtime?.model ?? "glm-5.3-flash"}
                {runtime?.pythonPptxAvailable ? " · python-pptx ✓" : ""}
              </span>
            </div>
            <p className="autoppt-hero-sub">
              4 个定制 Claude Code 子智能体接力协作（读稿架构师 → 幻灯片编剧 → 视觉构建工程师 → 排版审校官）· 每一步实时透明可视
            </p>
          </div>
        </div>
        <div className="autoppt-hero-stats">
          <div className="autoppt-stat-chip">
            <Presentation size={14} />
            <span>演示稿 {decks.length}</span>
          </div>
          <div className="autoppt-stat-chip">
            <FileText size={14} />
            <span>论文项目 {projects.length}</span>
          </div>
          <div className="autoppt-stat-chip">
            <TrendingUp size={14} />
            <span>进展报告 {reports.length}</span>
          </div>
          <div className="autoppt-stat-chip">
            <BookOpen size={14} />
            <span>文献卡片 {literatureCount}</span>
          </div>
        </div>
      </header>

      {/* Two-Column Studio Workspace */}
      <div className="autoppt-studio">
        {/* Left Sidebar */}
        <aside className="autoppt-sidebar">
          <section className="autoppt-card autoppt-create-card">
            <div className="autoppt-card-head">
              <h2>
                <Sparkles size={16} />
                新建多智能体 PPT 任务
              </h2>
            </div>

            {/* Source Selector Pills */}
            <div className="autoppt-field">
              <label className="autoppt-label">1. 选择内容来源</label>
              <div className="autoppt-source-pills">
                {(["project", "progress", "literature", "custom"] as PptSourceKind[]).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    className={`autoppt-pill-btn ${sourceKind === kind ? "is-active" : ""}`}
                    onClick={() => setSourceKind(kind)}
                  >
                    {kind === "project" && <FileText size={13} />}
                    {kind === "progress" && <TrendingUp size={13} />}
                    {kind === "literature" && <BookOpen size={13} />}
                    {kind === "custom" && <Sparkles size={13} />}
                    <span>{SOURCE_LABELS[kind]}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Dynamic Source Picker */}
            {sourceKind === "project" && (
              <div className="autoppt-field">
                <label className="autoppt-label">选择 LaTeX 论文项目（自动提取 .tex + 真实图表）</label>
                <select
                  className="autoppt-select"
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                >
                  {projects.length === 0 && <option value="">暂无论文项目</option>}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.projectGroup ? `[${p.projectGroup}] ` : ""}
                      {p.name} ({p.mainFile})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {sourceKind === "progress" && (
              <div className="autoppt-field">
                <label className="autoppt-label">选择科研进展报告</label>
                <select
                  className="autoppt-select"
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                >
                  {reports.length === 0 ? (
                    <option value="">自动汇总近期项目活动记录</option>
                  ) : (
                    reports.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.scopeLabel} · 近{r.windowDays}天 ({formatTimeShort(r.createdAt)})
                      </option>
                    ))
                  )}
                </select>
              </div>
            )}

            {sourceKind === "literature" && (
              <div className="autoppt-field">
                <label className="autoppt-label">选择文献知识库范围</label>
                <select
                  className="autoppt-select"
                  value={sourceId || "__all__"}
                  onChange={(e) => setSourceId(e.target.value)}
                >
                  <option value="__all__">全部最近文献卡片（共 {literatureCount} 篇）</option>
                  {literatureCollections.map((c) => (
                    <option key={c.name} value={c.name}>
                      集合：{c.name}（{c.count} 篇）
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* PPT Skill Preset Selector */}
            <div className="autoppt-field">
              <label className="autoppt-label">2. PPT Skill 模式（科研工作流指令集）</label>
              <div className="autoppt-skill-grid">
                {SKILL_PRESET_OPTIONS.map((sk) => (
                  <button
                    key={sk.id}
                    type="button"
                    className={`autoppt-skill-card ${skillPreset === sk.id ? "is-active" : ""}`}
                    onClick={() => setSkillPreset(sk.id)}
                  >
                    <div className="autoppt-skill-card-top">
                      <span className="autoppt-skill-icon">
                        <SkillIcon id={sk.id} />
                      </span>
                      <span className="autoppt-skill-name">{sk.label}</span>
                      <span className="autoppt-skill-tag">{sk.sourceTag}</span>
                    </div>
                    <div className="autoppt-skill-desc">{sk.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Theme & Slide Count */}
            <div className="autoppt-field">
              <label className="autoppt-label">3. 视觉主题与页数</label>
              <div className="autoppt-theme-grid">
                {THEME_OPTIONS.map((th) => (
                  <button
                    key={th.id}
                    type="button"
                    className={`autoppt-theme-swatch ${theme === th.id ? "is-active" : ""}`}
                    onClick={() => setTheme(th.id)}
                  >
                    <span
                      className="autoppt-swatch-preview"
                      style={{ background: th.bg, borderColor: th.accent }}
                    >
                      <span className="autoppt-swatch-bar" style={{ background: th.accent }} />
                      <span className="autoppt-swatch-card" style={{ background: th.card }} />
                    </span>
                    <span className="autoppt-swatch-label">{th.label}</span>
                  </button>
                ))}
              </div>
              <div className="autoppt-count-row">
                <span className="autoppt-count-caption">幻灯片页数</span>
                <div className="autoppt-count-pills">
                  {SLIDE_COUNTS.map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      className={`autoppt-count-btn ${slideCount === cnt ? "is-active" : ""}`}
                      onClick={() => setSlideCount(cnt)}
                    >
                      {cnt} 页
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Title & Extra Instructions */}
            <div className="autoppt-field">
              <label className="autoppt-label">演示文稿标题（可选，默认自动拟定）</label>
              <input
                type="text"
                className="autoppt-input"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="留空将由读稿架构师根据素材自动拟定学术标题"
              />
            </div>

            <div className="autoppt-field">
              <label className="autoppt-label">
                {sourceKind === "custom" ? "演示主题与大纲内容 *" : "额外强调要求（可选）"}
              </label>
              <textarea
                className="autoppt-textarea"
                rows={3}
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                placeholder={selectedSkillMeta.placeholder}
              />
            </div>

            {formError && (
              <div className="autoppt-alert is-error">
                <AlertCircle size={14} />
                <span>{formError}</span>
              </div>
            )}

            <button
              type="button"
              className="autoppt-generate-btn"
              disabled={submitting}
              onClick={handleGenerate}
            >
              {submitting ? (
                <>
                  <Loader2 size={16} className="autoppt-spin" />
                  <span>正在唤醒 4 智能体流水线...</span>
                </>
              ) : (
                <>
                  <Bot size={16} />
                  <span>⚡ 启动 Claude Code 多智能体自动做 PPT</span>
                </>
              )}
            </button>
          </section>

          {/* Saved Decks List */}
          <section className="autoppt-card autoppt-decks-card">
            <div className="autoppt-card-head">
              <h2>
                <Layers size={15} />
                已生成的演示稿 ({decks.length})
              </h2>
              <button
                type="button"
                className="autoppt-ghost-btn"
                onClick={() => void loadDecksList(false)}
                title="刷新列表"
              >
                <RefreshCw size={13} />
              </button>
            </div>

            {loadingList ? (
              <div className="autoppt-empty-mini">
                <Loader2 size={15} className="autoppt-spin" /> 正在加载...
              </div>
            ) : decks.length === 0 ? (
              <div className="autoppt-empty-mini">还没有演示稿，从上方启动第一个多智能体做 PPT 任务吧！</div>
            ) : (
              <div className="autoppt-deck-list">
                {decks.map((d) => {
                  const isSelected = d.id === selectedDeckId;
                  return (
                    <div
                      key={d.id}
                      className={`autoppt-deck-item ${isSelected ? "is-selected" : ""}`}
                      onClick={() => setSelectedDeckId(d.id)}
                    >
                      <div className="autoppt-deck-item-top">
                        <span className="autoppt-deck-item-title" title={d.title}>
                          {d.title}
                        </span>
                        <span className={`autoppt-status-pill is-${d.status}`}>
                          {d.status === "running" && <Loader2 size={11} className="autoppt-spin" />}
                          {d.status === "completed" && <CheckCircle2 size={11} />}
                          {d.status === "failed" && <AlertCircle size={11} />}
                          {d.status === "running" ? "协作中" : d.status === "completed" ? "已完成" : "失败"}
                        </span>
                      </div>
                      <div className="autoppt-deck-item-meta">
                        <span>{SOURCE_LABELS[d.sourceKind]}</span>
                        <span>·</span>
                        <span>{skillBadgeLabel(d.skillPreset)}</span>
                        {d.slideCount > 0 && (
                          <>
                            <span>·</span>
                            <span>{d.slideCount} 页</span>
                          </>
                        )}
                      </div>
                      <div className="autoppt-deck-item-foot">
                        <span className="autoppt-deck-time">{formatTimeShort(d.updatedAt)}</span>
                        <div className="autoppt-deck-item-actions" onClick={(e) => e.stopPropagation()}>
                          {confirmDeleteId === d.id ? (
                            <>
                              <button
                                type="button"
                                className="autoppt-mini-danger"
                                onClick={() => void handleDeleteDeck(d.id)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="autoppt-mini-cancel"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="autoppt-trash-btn"
                              title="删除此演示稿"
                              onClick={() => setConfirmDeleteId(d.id)}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </aside>

        {/* Right Main Workspace */}
        <main className="autoppt-main">
          {!activeDeck ? (
            <div className="autoppt-welcome-card">
              <div className="autoppt-welcome-icon">
                <Bot size={36} />
              </div>
              <h2>魔改 Claude Code 多智能体 PPT 创作工坊</h2>
              <p>
                在左侧选择论文项目、科研进展或文献库，并挑选 <strong>PPT Skill 预设</strong>。系统将依次调度{" "}
                <strong>4 个定制化 Claude Code 子智能体</strong> 共享工作区接力协作，全透明呈现每一步操作并交付可编辑{" "}
                <code>.pptx</code> 与独立 HTML 放映稿。
              </p>
              <div className="autoppt-welcome-grid">
                <div className="autoppt-welcome-feature">
                  <FileSearch size={18} />
                  <strong>① 读稿架构师 + ② 幻灯片编剧</strong>
                  <span>精准提取论文方法、实验指标与真实图表，按 Skill 模板编写分镜与口播备注</span>
                </div>
                <div className="autoppt-welcome-feature">
                  <Wrench size={18} />
                  <strong>③ 视觉构建工程师</strong>
                  <span>自主编写并运行 python-pptx 脚本，生成 16:9 高清演示稿并无畸变嵌入论文图表</span>
                </div>
                <div className="autoppt-welcome-feature">
                  <ShieldCheck size={18} />
                  <strong>④ 排版审校官 + 在线微调</strong>
                  <span>自动质检页数、字数溢出、图表引用与备注，支持浏览器内直接微调并同步重建 .pptx</span>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Active Deck Header & Controls */}
              <div className="autoppt-deck-header">
                <div className="autoppt-deck-header-info">
                  <div className="autoppt-deck-title-row">
                    <h2>{dirty ? draftTitle : activeDeck.title}</h2>
                    <span className={`autoppt-status-pill is-${activeDeck.status}`}>
                      {activeDeck.status === "running" && <Loader2 size={12} className="autoppt-spin" />}
                      {activeDeck.status === "completed" && <CheckCircle2 size={12} />}
                      {activeDeck.status === "failed" && <AlertCircle size={12} />}
                      {activeDeck.status === "running"
                        ? "多智能体协同工作中..."
                        : activeDeck.status === "completed"
                          ? "已交付"
                          : "执行失败"}
                    </span>
                  </div>
                  <div className="autoppt-deck-meta-row">
                    <span className="autoppt-meta-tag">
                      {SOURCE_LABELS[activeDeck.sourceKind]}：{activeDeck.sourceLabel}
                    </span>
                    <span className="autoppt-meta-tag is-skill">{skillBadgeLabel(activeDeck.skillPreset)}</span>
                    <span className="autoppt-meta-tag is-engine">{activeDeck.engine}</span>
                    {activeDeck.sourceKind === "project" && activeDeck.sourceId && onOpenProject && (
                      <button
                        type="button"
                        className="autoppt-link-btn"
                        onClick={() => onOpenProject(activeDeck.sourceId)}
                      >
                        打开原论文项目 →
                      </button>
                    )}
                  </div>
                </div>

                <div className="autoppt-deck-actions">
                  {activeDeck.status === "completed" && (
                    <>
                      <div className="autoppt-quick-themes" title="快速切换主题并同步重建 .pptx">
                        {THEME_OPTIONS.map((th) => (
                          <button
                            key={th.id}
                            type="button"
                            className={`autoppt-qtheme-dot ${activeDeck.theme === th.id ? "is-active" : ""}`}
                            style={{ background: th.bg, borderColor: th.accent }}
                            title={`切换为「${th.label}」主题`}
                            disabled={savingEdits}
                            onClick={() => {
                              if (th.id !== activeDeck.theme) void handleSaveEdits(th.id);
                            }}
                          />
                        ))}
                      </div>
                      <button
                        type="button"
                        className="autoppt-btn-secondary"
                        onClick={() => setFullscreenOpen(true)}
                        disabled={currentSlides.length === 0}
                      >
                        <Maximize2 size={14} />
                        <span>全屏演示</span>
                      </button>
                      <a
                        className="autoppt-btn-secondary"
                        href={appPath(`/api/ppt/decks/${encodeURIComponent(activeDeck.id)}/export.html`)}
                        download
                      >
                        <FileCode2 size={14} />
                        <span>导出 HTML</span>
                      </a>
                      <a
                        className="autoppt-btn-primary"
                        href={appPath(`/api/ppt/decks/${encodeURIComponent(activeDeck.id)}/download.pptx`)}
                        download
                      >
                        <Download size={14} />
                        <span>下载 .pptx</span>
                      </a>
                    </>
                  )}
                </div>
              </div>

              {/* View Mode Switcher */}
              <div className="autoppt-view-tabs">
                <button
                  type="button"
                  className={`autoppt-vtab ${workspaceTab === "both" ? "is-active" : ""}`}
                  onClick={() => setWorkspaceTab("both")}
                >
                  <Layers size={14} />
                  <span>全貌视图（多智能体过程 + 预览）</span>
                </button>
                <button
                  type="button"
                  className={`autoppt-vtab ${workspaceTab === "pipeline" ? "is-active" : ""}`}
                  onClick={() => setWorkspaceTab("pipeline")}
                >
                  <Terminal size={14} />
                  <span>每一步怎么干的 ({steps.length})</span>
                  {activeDeck.status === "running" && <span className="autoppt-live-pulse" />}
                </button>
                <button
                  type="button"
                  className={`autoppt-vtab ${workspaceTab === "preview" ? "is-active" : ""}`}
                  onClick={() => setWorkspaceTab("preview")}
                >
                  <Eye size={14} />
                  <span>16:9 幻灯片预览 & 微调 ({currentSlides.length})</span>
                </button>
              </div>

              {activeDeck.status === "failed" && activeDeck.errorMessage && (
                <div className="autoppt-alert is-error">
                  <AlertCircle size={15} />
                  <span>任务执行失败：{activeDeck.errorMessage}</span>
                </div>
              )}

              {/* PANEL A: Multi-Agent Collaboration Pipeline & Live Step-by-Step Timeline */}
              {(workspaceTab === "both" || workspaceTab === "pipeline") && (
                <section className="autoppt-card autoppt-pipeline-panel">
                  <div className="autoppt-panel-head">
                    <div className="autoppt-panel-title">
                      <Bot size={16} />
                      <h3>多智能体协作流水线（每一步怎么干的）</h3>
                      {activeDeck.status === "running" && (
                        <span className="autoppt-live-tag">
                          <span className="autoppt-status-dot" /> 实时流式同步
                        </span>
                      )}
                    </div>
                    <div className="autoppt-panel-tools">
                      <span className="autoppt-metric-pill">
                        <Wrench size={12} /> 工具调用 {timelineStats.toolCalls} 次
                      </span>
                      {timelineStats.totalDurationMs > 0 && (
                        <span className="autoppt-metric-pill">
                          <Clock size={12} /> 累计 {formatDuration(timelineStats.totalDurationMs)}
                        </span>
                      )}
                      {steps.length > 0 && (
                        <>
                          <button type="button" className="autoppt-ghost-btn" onClick={() => toggleAllSteps(true)}>
                            全部展开
                          </button>
                          <button type="button" className="autoppt-ghost-btn" onClick={() => toggleAllSteps(false)}>
                            全部折叠
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 4-Agent Multi-Agent Collaboration Status Bar */}
                  <div className="autoppt-agents-bar">
                    {AGENT_PIPELINE.map((ag) => {
                      const st = agentStates[ag.role];
                      const isFiltered = agentFilter === ag.role;
                      return (
                        <button
                          key={ag.role}
                          type="button"
                          className={`autoppt-agent-card is-role-${ag.role} is-state-${st.status} ${isFiltered ? "is-filtered" : ""}`}
                          onClick={() => setAgentFilter((curr) => (curr === ag.role ? "all" : ag.role))}
                          title="点击仅看该智能体的执行步骤"
                        >
                          <div className="autoppt-agent-card-top">
                            <span className={`autoppt-agent-avatar is-role-${ag.role}`}>
                              {st.status === "working" ? (
                                <Loader2 size={14} className="autoppt-spin" />
                              ) : st.status === "done" ? (
                                <Check size={14} />
                              ) : st.status === "error" ? (
                                <X size={14} />
                              ) : (
                                <AgentRoleIcon role={ag.role} />
                              )}
                            </span>
                            <div className="autoppt-agent-titles">
                              <span className="autoppt-agent-name">
                                {ag.num} {ag.label}
                              </span>
                              <span className="autoppt-agent-artifact">交付 {ag.artifact}</span>
                            </div>
                            <span className={`autoppt-agent-state-pill is-${st.status}`}>
                              {st.status === "working"
                                ? "工作中"
                                : st.status === "done"
                                  ? "已完成"
                                  : st.status === "error"
                                    ? "异常"
                                    : "等待中"}
                            </span>
                          </div>
                          <div className="autoppt-agent-card-foot">
                            <span className="autoppt-agent-tool-hint">
                              {st.latestTool ? `工具: ${st.latestTool}` : ag.tools}
                            </span>
                            <span className="autoppt-agent-stats">
                              {st.stepCount > 0 ? `${st.stepCount} 步` : "待启动"}
                              {st.durationMs > 0 ? ` · ${formatDuration(st.durationMs)}` : ""}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Agent Filter Pill Strip */}
                  {agentFilter !== "all" && (
                    <div className="autoppt-filter-banner">
                      <span>
                        当前仅展示 <strong>{AGENT_ROLE_LABELS[agentFilter]}</strong> 的执行步骤（{visibleSteps.length} / {steps.length}）
                      </span>
                      <button type="button" className="autoppt-ghost-btn" onClick={() => setAgentFilter("all")}>
                        显示全部智能体
                      </button>
                    </div>
                  )}

                  {/* Reviewer QA Report Card */}
                  {qaReport && (
                    <div className="autoppt-qa-banner">
                      <div className="autoppt-qa-score">
                        <Award size={18} />
                        <strong>{qaReport.score}</strong>
                        <span>/100</span>
                      </div>
                      <div className="autoppt-qa-body">
                        <div className="autoppt-qa-title">排版审校官 QA 评估报告</div>
                        {qaReport.summary && <p className="autoppt-qa-summary">{qaReport.summary}</p>}
                        <div className="autoppt-qa-tags">
                          {qaReport.highlights.map((h, i) => (
                            <span key={`h-${i}`} className="autoppt-qa-tag is-good">
                              ✓ {h}
                            </span>
                          ))}
                          {qaReport.fixes.map((f, i) => (
                            <span key={`f-${i}`} className="autoppt-qa-tag is-fix">
                              🔧 {f}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Vertical Live Execution Timeline */}
                  <div
                    className={`autoppt-timeline ${workspaceTab === "both" && activeDeck.status === "completed" ? "is-bounded" : ""}`}
                  >
                    {visibleSteps.length === 0 ? (
                      <div className="autoppt-empty-mini">
                        {activeDeck.status === "running" ? (
                          <>
                            <Loader2 size={15} className="autoppt-spin" />
                            <span>
                              {agentFilter === "all"
                                ? "正在初始化工作区并唤醒定制 Claude Code 多智能体..."
                                : `「${AGENT_ROLE_LABELS[agentFilter]}」尚未进入执行阶段...`}
                            </span>
                          </>
                        ) : (
                          <span>暂无符合筛选条件的执行记录。</span>
                        )}
                      </div>
                    ) : (
                      visibleSteps.map((step) => {
                        const isExpanded =
                          expandedSteps[step.id] ??
                          (step.status === "running" || step.status === "error" || step.seq === steps.length);
                        const isCodeLike =
                          ["Bash", "Write", "Edit", "Python-PPTX"].includes(step.toolName) ||
                          step.detail.includes("$ ") ||
                          step.detail.includes("--- 执行输出 ---");
                        return (
                          <div
                            key={step.id}
                            className={`autoppt-tl-item is-phase-${step.phase} is-status-${step.status}`}
                          >
                            <div className="autoppt-tl-rail">
                              <span className="autoppt-tl-dot">
                                <StepToolIcon step={step} />
                              </span>
                              <span className="autoppt-tl-line" />
                            </div>
                            <div className="autoppt-tl-content">
                              <button
                                type="button"
                                className="autoppt-tl-header"
                                onClick={() =>
                                  setExpandedSteps((prev) => ({ ...prev, [step.id]: !isExpanded }))
                                }
                              >
                                <div className="autoppt-tl-header-left">
                                  <span className="autoppt-tl-seq">#{String(step.seq).padStart(2, "0")}</span>
                                  <span className={`autoppt-tl-agent is-role-${step.agentRole}`}>
                                    {step.agentLabel || AGENT_ROLE_LABELS[step.agentRole]}
                                  </span>
                                  <span className={`autoppt-tl-phase is-${step.phase}`}>
                                    {phaseBadgeText(step.phase)}
                                  </span>
                                  {step.toolName && <span className="autoppt-tl-tool">{step.toolName}</span>}
                                  <span className="autoppt-tl-title">{step.title}</span>
                                </div>
                                <div className="autoppt-tl-header-right">
                                  {step.durationMs > 0 && (
                                    <span className="autoppt-tl-dur">{formatDuration(step.durationMs)}</span>
                                  )}
                                  {step.detail && (isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                </div>
                              </button>
                              {isExpanded && step.detail && (
                                <pre className={`autoppt-tl-detail ${isCodeLike ? "is-console" : ""}`}>
                                  {step.detail}
                                </pre>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </section>
              )}

              {/* PANEL B: 16:9 Slide Preview & Inline Editor */}
              {(workspaceTab === "both" || workspaceTab === "preview") && (
                <section className="autoppt-card autoppt-preview-panel">
                  <div className="autoppt-panel-head">
                    <div className="autoppt-panel-title">
                      <Presentation size={16} />
                      <h3>16:9 幻灯片预览 & 在线微调</h3>
                      {currentSlide && (
                        <span className="autoppt-layout-chip">
                          {LAYOUT_LABELS[currentSlide.layout]} · 第 {slideIdx + 1} / {currentSlides.length} 页
                        </span>
                      )}
                    </div>
                    <div className="autoppt-panel-tools">
                      {currentSlides.length > 0 && (
                        <>
                          <button
                            type="button"
                            className="autoppt-ghost-btn"
                            disabled={slideIdx <= 0}
                            onClick={() => setSlideIdx((c) => Math.max(0, c - 1))}
                          >
                            <ChevronLeft size={14} /> 上一页
                          </button>
                          <button
                            type="button"
                            className="autoppt-ghost-btn"
                            disabled={slideIdx >= currentSlides.length - 1}
                            onClick={() => setSlideIdx((c) => Math.min(currentSlides.length - 1, c + 1))}
                          >
                            下一页 <ChevronRight size={14} />
                          </button>
                          <button
                            type="button"
                            className={`autoppt-toggle-edit-btn ${editingOpen ? "is-active" : ""}`}
                            disabled={activeDeck.status === "running"}
                            onClick={() => setEditingOpen((v) => !v)}
                          >
                            <Edit3 size={13} />
                            <span>{editingOpen ? "收起微调面板" : "在线微调此页"}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {currentSlides.length === 0 ? (
                    <div className="autoppt-stage-placeholder">
                      {activeDeck.status === "running" ? (
                        <>
                          <Loader2 size={24} className="autoppt-spin" />
                          <p>4 个定制 Claude Code 子智能体正在接力读稿、编剧、渲染并审校，完成后将立即展示 16:9 高清预览...</p>
                        </>
                      ) : (
                        <p>暂无可预览的幻灯片内容。</p>
                      )}
                    </div>
                  ) : (
                    <>
                      {/* Main 16:9 Stage */}
                      <div className="autoppt-stage-shell">
                        {currentSlide && (
                          <SlideStageCanvas
                            deck={activeDeck}
                            slide={currentSlide}
                            slideIdx={slideIdx}
                            totalSlides={currentSlides.length}
                          />
                        )}
                        <button
                          type="button"
                          className="autoppt-stage-nav is-prev"
                          disabled={slideIdx <= 0}
                          onClick={() => setSlideIdx((c) => Math.max(0, c - 1))}
                          aria-label="上一页"
                        >
                          <ChevronLeft size={20} />
                        </button>
                        <button
                          type="button"
                          className="autoppt-stage-nav is-next"
                          disabled={slideIdx >= currentSlides.length - 1}
                          onClick={() => setSlideIdx((c) => Math.min(currentSlides.length - 1, c + 1))}
                          aria-label="下一页"
                        >
                          <ChevronRight size={20} />
                        </button>
                      </div>

                      {/* Slide Filmstrip */}
                      <div className="autoppt-filmstrip-bar">
                        <div className="autoppt-filmstrip">
                          {currentSlides.map((s, idx) => (
                            <button
                              key={`${s.index}-${idx}`}
                              type="button"
                              className={`autoppt-thumb ${idx === slideIdx ? "is-active" : ""}`}
                              data-ppt-theme={activeDeck.theme}
                              onClick={() => setSlideIdx(idx)}
                            >
                              <div className="autoppt-thumb-head">
                                <span className="autoppt-thumb-num">{String(idx + 1).padStart(2, "0")}</span>
                                <span className="autoppt-thumb-layout">{LAYOUT_LABELS[s.layout]}</span>
                              </div>
                              <div className="autoppt-thumb-title">{s.title}</div>
                            </button>
                          ))}
                          {activeDeck.status !== "running" && (
                            <button
                              type="button"
                              className="autoppt-thumb-add"
                              onClick={handleAddSlide}
                              title="在末尾添加新幻灯片"
                            >
                              <Plus size={16} />
                              <span>新增一页</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Speaker Notes Display Bar */}
                      {currentSlide && (
                        <div className="autoppt-notes-strip">
                          <div className="autoppt-notes-label">
                            <StickyNote size={14} />
                            <span>演讲者口播备注</span>
                          </div>
                          <p className="autoppt-notes-text">
                            {currentSlide.speakerNotes || "（本页暂无演讲备注，可点击上方「在线微调此页」补充）"}
                          </p>
                        </div>
                      )}

                      {/* Inline Editor Drawer */}
                      {editingOpen && currentSlide && (
                        <div className="autoppt-editor-box">
                          <div className="autoppt-editor-head">
                            <h4>正在微调第 {slideIdx + 1} 页</h4>
                            <div className="autoppt-editor-head-actions">
                              {currentSlides.length > 1 && (
                                <button
                                  type="button"
                                  className="autoppt-btn-danger-ghost"
                                  onClick={handleDeleteCurrentSlide}
                                >
                                  <Trash2 size={13} /> 删除此页
                                </button>
                              )}
                              <button
                                type="button"
                                className="autoppt-btn-primary"
                                disabled={savingEdits}
                                onClick={() => void handleSaveEdits()}
                              >
                                {savingEdits ? (
                                  <>
                                    <Loader2 size={14} className="autoppt-spin" /> 正在重建 .pptx...
                                  </>
                                ) : savedNotice ? (
                                  <>
                                    <Check size={14} /> 已保存并同步重建 .pptx
                                  </>
                                ) : (
                                  <>
                                    <Save size={14} /> 保存修改并同步重建 .pptx
                                  </>
                                )}
                              </button>
                            </div>
                          </div>

                          {saveError && (
                            <div className="autoppt-alert is-error">
                              <AlertCircle size={14} />
                              <span>{saveError}</span>
                            </div>
                          )}

                          <div className="autoppt-editor-grid">
                            <div className="autoppt-field">
                              <label className="autoppt-label">演示文稿总标题</label>
                              <input
                                type="text"
                                className="autoppt-input"
                                value={dirty ? draftTitle : activeDeck.title}
                                onChange={(e) => {
                                  if (!dirty) setDraftSlides(activeDeck.slides);
                                  setDraftTitle(e.target.value);
                                  setDirty(true);
                                }}
                              />
                            </div>
                            <div className="autoppt-field">
                              <label className="autoppt-label">当前页版式</label>
                              <select
                                className="autoppt-select"
                                value={currentSlide.layout}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({
                                    ...s,
                                    layout: e.target.value as PptSlideLayout
                                  }))
                                }
                              >
                                {(Object.keys(LAYOUT_LABELS) as PptSlideLayout[]).map((ly) => (
                                  <option key={ly} value={ly}>
                                    {LAYOUT_LABELS[ly]} ({ly})
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="autoppt-field">
                              <label className="autoppt-label">本页标题</label>
                              <input
                                type="text"
                                className="autoppt-input"
                                value={currentSlide.title}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({ ...s, title: e.target.value }))
                                }
                              />
                            </div>
                            <div className="autoppt-field">
                              <label className="autoppt-label">副标题（可选）</label>
                              <input
                                type="text"
                                className="autoppt-input"
                                value={currentSlide.subtitle ?? ""}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({ ...s, subtitle: e.target.value || undefined }))
                                }
                              />
                            </div>
                          </div>

                          {currentSlide.layout === "two-col" ? (
                            <div className="autoppt-editor-grid">
                              <div className="autoppt-field">
                                <label className="autoppt-label">左栏标题</label>
                                <input
                                  type="text"
                                  className="autoppt-input"
                                  value={currentSlide.leftTitle ?? ""}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({ ...s, leftTitle: e.target.value }))
                                  }
                                />
                                <label className="autoppt-label" style={{ marginTop: 8 }}>
                                  左栏要点（每行一条）
                                </label>
                                <textarea
                                  className="autoppt-textarea"
                                  rows={4}
                                  value={(currentSlide.leftPoints ?? []).join("\n")}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({
                                      ...s,
                                      leftPoints: e.target.value
                                        .split("\n")
                                        .map((x) => x.trim())
                                        .filter(Boolean)
                                    }))
                                  }
                                />
                              </div>
                              <div className="autoppt-field">
                                <label className="autoppt-label">右栏标题</label>
                                <input
                                  type="text"
                                  className="autoppt-input"
                                  value={currentSlide.rightTitle ?? ""}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({ ...s, rightTitle: e.target.value }))
                                  }
                                />
                                <label className="autoppt-label" style={{ marginTop: 8 }}>
                                  右栏要点（每行一条）
                                </label>
                                <textarea
                                  className="autoppt-textarea"
                                  rows={4}
                                  value={(currentSlide.rightPoints ?? []).join("\n")}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({
                                      ...s,
                                      rightPoints: e.target.value
                                        .split("\n")
                                        .map((x) => x.trim())
                                        .filter(Boolean)
                                    }))
                                  }
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="autoppt-field">
                              <label className="autoppt-label">本页要点列表（每行一条）</label>
                              <textarea
                                className="autoppt-textarea"
                                rows={4}
                                value={(currentSlide.bullets ?? []).join("\n")}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({
                                    ...s,
                                    bullets: e.target.value
                                      .split("\n")
                                      .map((x) => x.trim())
                                      .filter(Boolean)
                                  }))
                                }
                              />
                            </div>
                          )}

                          {currentSlide.layout === "figure" && (
                            <div className="autoppt-editor-grid">
                              <div className="autoppt-field">
                                <label className="autoppt-label">
                                  <ImageIcon size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
                                  嵌入图表文件
                                </label>
                                <select
                                  className="autoppt-select"
                                  value={currentSlide.figureFile ?? ""}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({
                                      ...s,
                                      figureFile: e.target.value || undefined
                                    }))
                                  }
                                >
                                  <option value="">（不嵌入图片）</option>
                                  {activeDeck.figures.map((fig) => (
                                    <option key={fig} value={fig}>
                                      {fig}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="autoppt-field">
                                <label className="autoppt-label">图注说明</label>
                                <input
                                  type="text"
                                  className="autoppt-input"
                                  value={currentSlide.figureCaption ?? ""}
                                  onChange={(e) =>
                                    updateCurrentSlideDraft((s) => ({ ...s, figureCaption: e.target.value }))
                                  }
                                />
                              </div>
                            </div>
                          )}

                          {currentSlide.layout === "metrics" && (
                            <div className="autoppt-field">
                              <div className="autoppt-metrics-editor-head">
                                <label className="autoppt-label">核心指标卡片</label>
                                <button
                                  type="button"
                                  className="autoppt-ghost-btn"
                                  onClick={() =>
                                    updateCurrentSlideDraft((s) => ({
                                      ...s,
                                      metrics: [...(s.metrics ?? []), { label: "新指标", value: "95.0%", note: "对比说明" }]
                                    }))
                                  }
                                >
                                  <Plus size={12} /> 添加指标
                                </button>
                              </div>
                              <div className="autoppt-metrics-editor-list">
                                {(currentSlide.metrics ?? []).map((m, mi) => (
                                  <div key={mi} className="autoppt-metric-editor-row">
                                    <input
                                      type="text"
                                      className="autoppt-input"
                                      placeholder="指标名"
                                      value={m.label}
                                      onChange={(e) =>
                                        updateCurrentSlideDraft((s) => ({
                                          ...s,
                                          metrics: (s.metrics ?? []).map((item, k) =>
                                            k === mi ? { ...item, label: e.target.value } : item
                                          )
                                        }))
                                      }
                                    />
                                    <input
                                      type="text"
                                      className="autoppt-input"
                                      placeholder="数值"
                                      value={m.value}
                                      onChange={(e) =>
                                        updateCurrentSlideDraft((s) => ({
                                          ...s,
                                          metrics: (s.metrics ?? []).map((item, k) =>
                                            k === mi ? { ...item, value: e.target.value } : item
                                          )
                                        }))
                                      }
                                    />
                                    <input
                                      type="text"
                                      className="autoppt-input"
                                      placeholder="说明"
                                      value={m.note ?? ""}
                                      onChange={(e) =>
                                        updateCurrentSlideDraft((s) => ({
                                          ...s,
                                          metrics: (s.metrics ?? []).map((item, k) =>
                                            k === mi ? { ...item, note: e.target.value } : item
                                          )
                                        }))
                                      }
                                    />
                                    <button
                                      type="button"
                                      className="autoppt-trash-btn"
                                      onClick={() =>
                                        updateCurrentSlideDraft((s) => ({
                                          ...s,
                                          metrics: (s.metrics ?? []).filter((_, k) => k !== mi)
                                        }))
                                      }
                                    >
                                      <X size={13} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          <div className="autoppt-editor-grid">
                            <div className="autoppt-field">
                              <label className="autoppt-label">页底核心结论 (Takeaway)</label>
                              <input
                                type="text"
                                className="autoppt-input"
                                value={currentSlide.takeaway ?? ""}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({ ...s, takeaway: e.target.value || undefined }))
                                }
                              />
                            </div>
                            <div className="autoppt-field">
                              <label className="autoppt-label">演讲者口播备注 (Speaker Notes)</label>
                              <textarea
                                className="autoppt-textarea"
                                rows={2}
                                value={currentSlide.speakerNotes ?? ""}
                                onChange={(e) =>
                                  updateCurrentSlideDraft((s) => ({ ...s, speakerNotes: e.target.value }))
                                }
                              />
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>

      {/* Fullscreen Presentation Mode Overlay */}
      {fullscreenOpen && activeDeck && currentSlide && (
        <div className="autoppt-fs-overlay">
          <div className="autoppt-fs-stage-wrap">
            <SlideStageCanvas
              deck={activeDeck}
              slide={currentSlide}
              slideIdx={slideIdx}
              totalSlides={currentSlides.length}
            />
          </div>
          {fsNotesOpen && (
            <div className="autoppt-fs-notes">
              <strong>演讲者备注：</strong>
              {currentSlide.speakerNotes || "（本页暂无备注）"}
            </div>
          )}
          <div className="autoppt-fs-controls">
            <button
              type="button"
              disabled={slideIdx <= 0}
              onClick={() => setSlideIdx((c) => Math.max(0, c - 1))}
            >
              <ChevronLeft size={16} /> 上一页
            </button>
            <span className="autoppt-fs-counter">
              {slideIdx + 1} / {currentSlides.length}
            </span>
            <button
              type="button"
              disabled={slideIdx >= currentSlides.length - 1}
              onClick={() => setSlideIdx((c) => Math.min(currentSlides.length - 1, c + 1))}
            >
              下一页 <ChevronRight size={16} />
            </button>
            <button type="button" onClick={() => setFsNotesOpen((v) => !v)}>
              <StickyNote size={14} /> {fsNotesOpen ? "隐藏备注 (N)" : "显示备注 (N)"}
            </button>
            <button type="button" onClick={() => setFullscreenOpen(false)}>
              <Minimize2 size={14} /> 退出演示 (Esc)
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default AutoPptPage;
