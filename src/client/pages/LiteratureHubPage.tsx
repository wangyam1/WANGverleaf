import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  ExternalLink,
  FolderOpen,
  GitFork,
  Link2,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X
} from "lucide-react";
import { api } from "../api";
import "./researchHub.css";

export type LiteratureRole = "Baseline" | "Method" | "Survey" | "Dataset" | "Theory" | "Other";

export interface ResearchLiteratureItem {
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

export interface ProjectBrief {
  id: string;
  name: string;
  projectGroup: string;
}

interface AutoHarvestState {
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

interface GraphData {
  nodes: Array<{
    id: string;
    kind: "project" | "paper" | "concept";
    label: string;
    sublabel: string;
    role?: string;
    refId?: string;
    degree: number;
  }>;
  edges: Array<{ source: string; target: string; kind: "links" | "concept" }>;
}

const ROLE_COLORS: Record<LiteratureRole, string> = {
  Baseline: "role-baseline",
  Method: "role-method",
  Survey: "role-survey",
  Dataset: "role-dataset",
  Theory: "role-theory",
  Other: "role-other"
};

export function LiteratureHubPage({
  onOpenProject,
  onJumpProgress
}: {
  onOpenProject: (projectId: string) => void;
  onJumpProgress?: () => void;
}) {
  const [items, setItems] = useState<ResearchLiteratureItem[]>([]);
  const [projects, setProjects] = useState<ProjectBrief[]>([]);
  const [harvestState, setHarvestState] = useState<AutoHarvestState | null>(null);
  const [zhipuInfo, setZhipuInfo] = useState<{ configured: boolean; model: string }>({ configured: true, model: "glm-5.3-flash" });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [viewMode, setViewMode] = useState<"wiki" | "graph">("wiki");
  const [collectionFilter, setCollectionFilter] = useState<string>("all");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [newCollection, setNewCollection] = useState("2026-12 收录");
  const [newPeriod, setNewPeriod] = useState(() => new Date().toISOString().slice(0, 10));
  const [newLinkedProjects, setNewLinkedProjects] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);

  const [harvestProjectId, setHarvestProjectId] = useState<string>("all");
  const [enrichingId, setEnrichingId] = useState<string | null>(null);
  const [batchEnriching, setBatchEnriching] = useState(false);

  const [graphData, setGraphData] = useState<GraphData | null>(null);
  const [graphFocusNode, setGraphFocusNode] = useState<string | null>(null);

  const [editNote, setEditNote] = useState("");
  const [editRole, setEditRole] = useState<LiteratureRole>("Other");
  const [editCollection, setEditCollection] = useState("");
  const [editLinked, setEditLinked] = useState<string[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const res = await api<{
        items: ResearchLiteratureItem[];
        projects: ProjectBrief[];
        harvestState: AutoHarvestState;
        zhipu: { configured: boolean; model: string };
      }>("/api/research/literature");
      setItems(res.items);
      setProjects(res.projects);
      setHarvestState(res.harvestState);
      setZhipuInfo(res.zhipu);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载文献库失败");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadGraph = useCallback(async () => {
    try {
      const g = await api<GraphData>("/api/research/graph");
      setGraphData(g);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    void loadData();
    void loadGraph();
  }, [loadData, loadGraph]);

  // Poll harvest progress every 1.5s while glm-5.3-flash auto-harvest is running
  useEffect(() => {
    if (!harvestState?.running) return;
    const timer = window.setInterval(() => {
      void api<{ harvestState: AutoHarvestState }>("/api/research/literature/auto-harvest/status")
        .then((res) => {
          setHarvestState(res.harvestState);
          if (!res.harvestState.running) {
            void loadData();
            void loadGraph();
          }
        })
        .catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [harvestState?.running, loadData, loadGraph]);

  const projectNameMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const collections = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      counts.set(item.collection, (counts.get(item.collection) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (collectionFilter !== "all" && item.collection !== collectionFilter) return false;
      if (roleFilter !== "all" && item.roleTag !== roleFilter) return false;
      if (projectFilter !== "all" && !item.linkedProjectIds.includes(projectFilter)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.authors.toLowerCase().includes(q) ||
        item.arxivId.toLowerCase().includes(q) ||
        item.userNote.toLowerCase().includes(q) ||
        item.wikiMethod.toLowerCase().includes(q) ||
        item.wikiProblem.toLowerCase().includes(q) ||
        item.concepts.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [items, collectionFilter, roleFilter, projectFilter, searchQuery]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? filteredItems[0] ?? null,
    [items, selectedId, filteredItems]
  );

  useEffect(() => {
    if (!selectedItem) return;
    setEditNote(selectedItem.userNote);
    setEditRole(selectedItem.roleTag);
    setEditCollection(selectedItem.collection);
    setEditLinked(selectedItem.linkedProjectIds);
  }, [selectedItem?.id]);

  const pendingCount = useMemo(() => items.filter((i) => i.aiStatus !== "ready").length, [items]);

  const handleBatchAdd = async () => {
    if (!batchText.trim() || adding) return;
    setAdding(true);
    setError("");
    try {
      await api("/api/research/literature", {
        method: "POST",
        body: JSON.stringify({
          batchText,
          collection: newCollection,
          readPeriod: newPeriod,
          linkedProjectIds: newLinkedProjects,
          autoEnrich: true
        })
      });
      setBatchText("");
      setAddOpen(false);
      await loadData();
      await loadGraph();
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加文献失败");
    } finally {
      setAdding(false);
    }
  };

  const handleAutoHarvest = async () => {
    setError("");
    try {
      const res = await api<{ started: boolean; harvestState: AutoHarvestState }>("/api/research/literature/auto-harvest", {
        method: "POST",
        body: JSON.stringify({ projectId: harvestProjectId === "all" ? undefined : harvestProjectId })
      });
      setHarvestState(res.harvestState);
    } catch (err) {
      setError(err instanceof Error ? err.message : "启动自动提取失败");
    }
  };

  const handleEnrichOne = async (litId: string) => {
    setEnrichingId(litId);
    setError("");
    try {
      const res = await api<{ item: ResearchLiteratureItem }>(`/api/research/literature/${litId}/enrich`, {
        method: "POST"
      });
      setItems((prev) => prev.map((x) => (x.id === res.item.id ? res.item : x)));
      void loadGraph();
    } catch (err) {
      setError(err instanceof Error ? err.message : "5.3-Flash 拆解卡片失败");
    } finally {
      setEnrichingId(null);
    }
  };

  const handleEnrichAllPending = async () => {
    setBatchEnriching(true);
    try {
      await api("/api/research/literature/enrich-pending", { method: "POST" });
      // Poll a few times so UI shows cards completing
      let ticks = 0;
      const poll = window.setInterval(() => {
        ticks++;
        void loadData();
        void loadGraph();
        if (ticks >= 12) {
          window.clearInterval(poll);
          setBatchEnriching(false);
        }
      }, 3000);
    } catch {
      setBatchEnriching(false);
    }
  };

  const handleSaveCardMeta = async () => {
    if (!selectedItem || savingEdit) return;
    setSavingEdit(true);
    try {
      const res = await api<{ item: ResearchLiteratureItem }>(`/api/research/literature/${selectedItem.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          userNote: editNote,
          roleTag: editRole,
          collection: editCollection,
          linkedProjectIds: editLinked
        })
      });
      setItems((prev) => prev.map((x) => (x.id === res.item.id ? res.item : x)));
      void loadGraph();
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (litId: string) => {
    await api(`/api/research/literature/${litId}`, { method: "DELETE" });
    setItems((prev) => prev.filter((x) => x.id !== litId));
    if (selectedId === litId) setSelectedId(null);
    void loadGraph();
  };

  // Compute clean 3-column layered SVG positions for EmpiricalWiki Graph View
  const graphLayout = useMemo(() => {
    if (!graphData) return null;
    const width = 920;
    const projNodes = graphData.nodes.filter((n) => n.kind === "project");
    const paperNodes = graphData.nodes.filter((n) => n.kind === "paper").slice(0, 26);
    const conceptNodes = graphData.nodes.filter((n) => n.kind === "concept");
    const maxCol = Math.max(projNodes.length, Math.ceil(paperNodes.length / 2), conceptNodes.length, 6);
    const height = Math.max(440, maxCol * 54 + 60);

    const pos = new Map<string, { x: number; y: number }>();
    const placeColumn = (list: typeof projNodes, x: number) => {
      const step = (height - 70) / Math.max(1, list.length);
      list.forEach((n, i) => {
        pos.set(n.id, { x, y: 42 + step * (i + 0.5) });
      });
    };
    placeColumn(projNodes, 125);
    const leftPapers = paperNodes.filter((_, i) => i % 2 === 0);
    const rightPapers = paperNodes.filter((_, i) => i % 2 === 1);
    placeColumn(leftPapers, 385);
    placeColumn(rightPapers, 575);
    placeColumn(conceptNodes, 815);

    const visibleIds = new Set(pos.keys());
    const visibleEdges = graphData.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
    const visibleNodes = graphData.nodes.filter((n) => visibleIds.has(n.id));
    return { width, height, pos, nodes: visibleNodes, edges: visibleEdges };
  }, [graphData]);

  return (
    <div className="rh-page">
      <div className="rh-header">
        <div>
          <h1 className="rh-title">
            <BookOpen size={22} />
            <span>文献收集 · EmpiricalWiki 知识库</span>
            <span className="rh-model-badge">
              <Sparkles size={11} />
              {zhipuInfo.model}
            </span>
          </h1>
          <p className="rh-subtitle">
            每篇文献自动拆解为「研究问题 / 核心方法 / 实验基准 / 启示」结构化卡片，并与在研论文项目、科研进展库双向打通。
          </p>
        </div>
        <div className="rh-header-actions">
          <div className="rh-segmented">
            <button type="button" className={viewMode === "wiki" ? "is-active" : ""} onClick={() => setViewMode("wiki")}>
              <BookOpen size={13} /> 卡片知识库 ({items.length})
            </button>
            <button type="button" className={viewMode === "graph" ? "is-active" : ""} onClick={() => { setViewMode("graph"); void loadGraph(); }}>
              <GitFork size={13} /> 联动知识图谱
            </button>
          </div>
          {onJumpProgress && (
            <button type="button" className="rh-btn-ghost" onClick={onJumpProgress}>
              <Link2 size={13} /> 去科研进展总结
            </button>
          )}
          <button type="button" className="rh-btn-primary" onClick={() => setAddOpen((v) => !v)}>
            <Plus size={14} /> 添加 / 批量粘贴 arXiv
          </button>
        </div>
      </div>

      {/* Auto-Harvest Automation Banner (glm-5.3-flash reads uploaded project experiments & baselines) */}
      <section className="rh-harvest-bar">
        <div className="rh-harvest-left">
          <div className="rh-harvest-title">
            <Wand2 size={15} />
            <strong>5.3-Flash 自动提取论文实验 &amp; Baseline 文献</strong>
            <span className="rh-chip-subtle">上传新版 ZIP 时也会自动同步</span>
          </div>
          <p className="rh-harvest-desc">
            自动扫描已上传论文的 <code>experiments / method / .bib</code>，提取核心对比基线与方法论文，编译结构化卡片并关联到对应项目。
          </p>
        </div>
        <div className="rh-harvest-controls">
          <select
            className="rh-select"
            value={harvestProjectId}
            onChange={(e) => setHarvestProjectId(e.target.value)}
            aria-label="选择扫描项目"
          >
            <option value="all">扫描全部在研项目 ({projects.length})</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <button
            type="button"
            className="rh-btn-accent"
            disabled={Boolean(harvestState?.running)}
            onClick={() => void handleAutoHarvest()}
          >
            {harvestState?.running ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            <span>{harvestState?.running ? "5.3-Flash 正在提取..." : "一键自动提取 Baseline"}</span>
          </button>
          {pendingCount > 0 && (
            <button
              type="button"
              className="rh-btn-ghost"
              disabled={batchEnriching}
              onClick={() => void handleEnrichAllPending()}
            >
              {batchEnriching ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
              <span>AI 拆解待处理卡片 ({pendingCount})</span>
            </button>
          )}
        </div>
      </section>

      {/* Live Step-by-Step Harvest Log */}
      {harvestState && (harvestState.running || harvestState.steps.length > 0) && (
        <div className={`rh-harvest-trace${harvestState.running ? " is-running" : ""}`}>
          <div className="rh-trace-head">
            <span>
              {harvestState.running ? "⚡ 正在执行：" : "✓ 最近一次 5.3-Flash 提取任务："}
              <strong>{harvestState.stage}</strong>
              {harvestState.totalProjects > 0 && ` (${harvestState.processedProjects}/${harvestState.totalProjects})`}
            </span>
            <span className="rh-trace-counts">
              +{harvestState.addedCount} 新增 · {harvestState.updatedCount} 更新
            </span>
          </div>
          <div className="rh-trace-steps">
            {harvestState.steps.slice(-6).map((st, idx) => (
              <div key={idx} className={`rh-trace-step is-${st.status}`}>
                <span className="rh-trace-dot" />
                <span>{st.message}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && <div className="rh-error-banner">{error}</div>}

      {/* Batch Add Drawer */}
      {addOpen && (
        <div className="rh-add-panel">
          <div className="rh-add-head">
            <strong>批量添加文献（支持 arXiv 链接 / 编号 + 同行写备注）</strong>
            <button type="button" className="rh-icon-btn" onClick={() => setAddOpen(false)}><X size={14} /></button>
          </div>
          <textarea
            className="rh-textarea"
            rows={4}
            value={batchText}
            placeholder={"每行一篇，支持直接粘贴 arXiv 链接并在后面写备注，例如：\nhttps://arxiv.org/abs/1706.03762 核心架构方法\nhttps://arxiv.org/pdf/2005.11401 RAG 基线参考"}
            onChange={(e) => setBatchText(e.target.value)}
          />
          <div className="rh-add-meta">
            <label>
              分类文件夹
              <input className="rh-input" value={newCollection} onChange={(e) => setNewCollection(e.target.value)} />
            </label>
            <label>
              阅读日期/时期
              <input className="rh-input" value={newPeriod} onChange={(e) => setNewPeriod(e.target.value)} />
            </label>
            <div className="rh-proj-check-wrap">
              <span>关联项目：</span>
              {projects.map((p) => (
                <label key={p.id} className="rh-proj-pill">
                  <input
                    type="checkbox"
                    checked={newLinkedProjects.includes(p.id)}
                    onChange={(e) =>
                      setNewLinkedProjects((cur) =>
                        e.target.checked ? [...cur, p.id] : cur.filter((x) => x !== p.id)
                      )
                    }
                  />
                  <span>{p.name}</span>
                </label>
              ))}
            </div>
            <button type="button" className="rh-btn-primary" disabled={adding || !batchText.trim()} onClick={() => void handleBatchAdd()}>
              {adding ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
              <span>{adding ? "抓取 arXiv 并调用 5.3-Flash 拆解..." : "导入并自动生成卡片"}</span>
            </button>
          </div>
        </div>
      )}

      {viewMode === "graph" ? (
        <section className="rh-graph-panel">
          <div className="rh-graph-head">
            <div>
              <strong>文献收集 × 概念方法 × 在研项目 知识图谱（EmpiricalWiki 视图）</strong>
              <p>点击任意项目节点直接打开项目或过滤文献；点击文献节点查看其完整知识卡片。</p>
            </div>
            <button type="button" className="rh-btn-ghost" onClick={() => void loadGraph()}>
              <RefreshCw size={13} /> 刷新图谱
            </button>
          </div>
          {graphLayout && graphLayout.nodes.length > 0 ? (
            <div className="rh-graph-canvas">
              <svg viewBox={`0 0 ${graphLayout.width} ${graphLayout.height}`} className="rh-graph-svg">
                {/* Column headers */}
                <text x="125" y="20" textAnchor="middle" className="rh-graph-col-title">在研论文项目</text>
                <text x="480" y="20" textAnchor="middle" className="rh-graph-col-title">文献知识卡片（Zotero + arXiv + 自动提取）</text>
                <text x="815" y="20" textAnchor="middle" className="rh-graph-col-title">核心方法 / 概念标签</text>

                {graphLayout.edges.map((e, i) => {
                  const s = graphLayout.pos.get(e.source);
                  const t = graphLayout.pos.get(e.target);
                  if (!s || !t) return null;
                  const highlighted = !graphFocusNode || graphFocusNode === e.source || graphFocusNode === e.target;
                  const cx = (s.x + t.x) / 2;
                  return (
                    <path
                      key={i}
                      d={`M ${s.x} ${s.y} C ${cx} ${s.y}, ${cx} ${t.y}, ${t.x} ${t.y}`}
                      className={`rh-graph-edge kind-${e.kind}${highlighted ? " is-hot" : " is-dim"}`}
                    />
                  );
                })}

                {graphLayout.nodes.map((n) => {
                  const p = graphLayout.pos.get(n.id);
                  if (!p) return null;
                  const connected =
                    !graphFocusNode ||
                    graphFocusNode === n.id ||
                    graphLayout.edges.some(
                      (e) =>
                        (e.source === graphFocusNode && e.target === n.id) ||
                        (e.target === graphFocusNode && e.source === n.id)
                    );
                  const boxW = n.kind === "paper" ? 176 : n.kind === "project" ? 148 : 132;
                  return (
                    <g
                      key={n.id}
                      transform={`translate(${p.x}, ${p.y})`}
                      className={`rh-graph-node kind-${n.kind}${connected ? "" : " is-dim"}`}
                      onMouseEnter={() => setGraphFocusNode(n.id)}
                      onMouseLeave={() => setGraphFocusNode(null)}
                      onClick={() => {
                        if (n.kind === "paper" && n.refId) {
                          setSelectedId(n.refId);
                          setViewMode("wiki");
                        } else if (n.kind === "project" && n.refId) {
                          setProjectFilter(n.refId);
                          setViewMode("wiki");
                        }
                      }}
                    >
                      <rect x={-boxW / 2} y={-16} width={boxW} height={32} rx={8} />
                      <text y={-1} textAnchor="middle" className="rh-graph-node-label">
                        {n.label.length > 22 ? `${n.label.slice(0, 22)}…` : n.label}
                      </text>
                      <text y={11} textAnchor="middle" className="rh-graph-node-sub">
                        {n.sublabel.length > 26 ? `${n.sublabel.slice(0, 26)}…` : n.sublabel}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          ) : (
            <div className="rh-empty">暂无图谱节点，点击「AI 拆解待处理卡片」或「一键自动提取 Baseline」即可自动建图。</div>
          )}
        </section>
      ) : (
        <div className="rh-wiki-grid">
          {/* Left Explorer Sidebar */}
          <aside className="rh-sidebar">
            <div className="rh-search-box">
              <Search size={13} />
              <input
                type="search"
                placeholder="搜标题、备注、概念、arXiv..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <div className="rh-filter-section">
              <div className="rh-filter-heading">文库分组</div>
              <button
                type="button"
                className={`rh-nav-item${collectionFilter === "all" ? " is-active" : ""}`}
                onClick={() => setCollectionFilter("all")}
              >
                <FolderOpen size={13} /> <span>全部文献</span> <em>{items.length}</em>
              </button>
              {collections.map(([col, cnt]) => (
                <button
                  key={col}
                  type="button"
                  className={`rh-nav-item${collectionFilter === col ? " is-active" : ""}`}
                  onClick={() => setCollectionFilter(col)}
                >
                  <FolderOpen size={13} /> <span>{col}</span> <em>{cnt}</em>
                </button>
              ))}
            </div>

            <div className="rh-filter-section">
              <div className="rh-filter-heading">按科研角色筛选</div>
              <div className="rh-chip-row">
                {(["all", "Baseline", "Method", "Survey", "Dataset", "Theory"] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    className={`rh-filter-chip${roleFilter === r ? " is-active" : ""}`}
                    onClick={() => setRoleFilter(r)}
                  >
                    {r === "all" ? "全部" : r}
                  </button>
                ))}
              </div>
            </div>

            <div className="rh-filter-section">
              <div className="rh-filter-heading">按关联论文项目</div>
              <button
                type="button"
                className={`rh-nav-item${projectFilter === "all" ? " is-active" : ""}`}
                onClick={() => setProjectFilter("all")}
              >
                <Link2 size={13} /> <span>不限项目</span>
              </button>
              {projects.map((p) => {
                const cnt = items.filter((i) => i.linkedProjectIds.includes(p.id)).length;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`rh-nav-item${projectFilter === p.id ? " is-active" : ""}`}
                    onClick={() => setProjectFilter(p.id)}
                  >
                    <Link2 size={13} /> <span>{p.name}</span> <em>{cnt}</em>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Center Literature List */}
          <section className="rh-list-pane">
            {loading ? (
              <div className="rh-empty"><LoaderCircle size={20} className="spin" /> 正在加载文献知识库...</div>
            ) : filteredItems.length === 0 ? (
              <div className="rh-empty">当前筛选条件下暂无文献。</div>
            ) : (
              filteredItems.map((item) => (
                <article
                  key={item.id}
                  className={`rh-paper-row${selectedItem?.id === item.id ? " is-selected" : ""}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="rh-paper-row-top">
                    <span className={`rh-role-pill ${ROLE_COLORS[item.roleTag]}`}>{item.roleTag}</span>
                    <span className="rh-period-tag">{item.readPeriod || item.year || "已收录"}</span>
                    <span className="rh-col-tag">{item.collection}</span>
                    {item.aiStatus === "ready" && <span className="rh-wiki-ok">Wiki ✓</span>}
                  </div>
                  <h3 className="rh-paper-title">{item.title}</h3>
                  {item.authors && <div className="rh-paper-authors">{item.authors}{item.year ? ` · ${item.year}` : ""}</div>}
                  {item.userNote && <div className="rh-paper-note">💡 {item.userNote}</div>}
                  {item.linkedProjectIds.length > 0 && (
                    <div className="rh-paper-links">
                      {item.linkedProjectIds.map((pid) => (
                        <span key={pid} className="rh-link-pill">↳ {projectNameMap.get(pid) ?? "项目"}</span>
                      ))}
                    </div>
                  )}
                </article>
              ))
            )}
          </section>

          {/* Right EmpiricalWiki Detail Card */}
          <section className="rh-detail-pane">
            {selectedItem ? (
              <>
                <div className="rh-detail-head">
                  <div className="rh-detail-badges">
                    <span className={`rh-role-pill ${ROLE_COLORS[selectedItem.roleTag]}`}>{selectedItem.roleTag}</span>
                    {selectedItem.arxivId && <span className="rh-mono-tag">arXiv:{selectedItem.arxivId}</span>}
                    <span className="rh-period-tag">{selectedItem.readPeriod}</span>
                  </div>
                  <div className="rh-detail-actions">
                    {selectedItem.url && (
                      <a href={selectedItem.url} target="_blank" rel="noreferrer" className="rh-btn-ghost">
                        <ExternalLink size={12} /> 原文
                      </a>
                    )}
                    <button
                      type="button"
                      className="rh-btn-accent"
                      disabled={enrichingId === selectedItem.id}
                      onClick={() => void handleEnrichOne(selectedItem.id)}
                    >
                      {enrichingId === selectedItem.id ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
                      <span>{selectedItem.aiStatus === "ready" ? "5.3-Flash 重拆卡片" : "5.3-Flash 拆解卡片"}</span>
                    </button>
                    <button
                      type="button"
                      className="rh-icon-btn is-danger"
                      title="删除此文献"
                      onClick={() => void handleDelete(selectedItem.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                <h2 className="rh-detail-title">{selectedItem.title}</h2>
                {selectedItem.authors && (
                  <p className="rh-detail-authors">{selectedItem.authors} {selectedItem.year ? `(${selectedItem.year})` : ""}</p>
                )}

                {/* Structured EmpiricalWiki 4-quadrant card */}
                <div className="rh-wiki-cards">
                  <div className="rh-wiki-box">
                    <div className="rh-wiki-label">研究问题 · Problem</div>
                    <p>{selectedItem.wikiProblem || "尚未拆解 — 点击右上角「5.3-Flash 拆解卡片」自动生成。"}</p>
                  </div>
                  <div className="rh-wiki-box">
                    <div className="rh-wiki-label">核心方法 · Method / Mechanism</div>
                    <p>{selectedItem.wikiMethod || "待生成"}</p>
                  </div>
                  <div className="rh-wiki-box">
                    <div className="rh-wiki-label">数据与基准 · Dataset / Setup</div>
                    <p>{selectedItem.wikiDataset || "待生成"}</p>
                  </div>
                  <div className="rh-wiki-box is-highlight">
                    <div className="rh-wiki-label">核心结论与借鉴 · Findings &amp; Takeaway</div>
                    <p>{selectedItem.wikiFindings || "待生成"}</p>
                  </div>
                </div>

                {selectedItem.concepts.length > 0 && (
                  <div className="rh-concepts-row">
                    {selectedItem.concepts.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className="rh-concept-tag"
                        onClick={() => setSearchQuery(c)}
                      >
                        # {c}
                      </button>
                    ))}
                  </div>
                )}

                {/* User editable metadata & project links */}
                <div className="rh-edit-card">
                  <div className="rh-edit-row">
                    <label>
                      分类
                      <input className="rh-input" value={editCollection} onChange={(e) => setEditCollection(e.target.value)} />
                    </label>
                    <label>
                      角色标签
                      <select className="rh-select" value={editRole} onChange={(e) => setEditRole(e.target.value as LiteratureRole)}>
                        <option value="Baseline">Baseline</option>
                        <option value="Method">Method</option>
                        <option value="Survey">Survey</option>
                        <option value="Dataset">Dataset</option>
                        <option value="Theory">Theory</option>
                        <option value="Other">Other</option>
                      </select>
                    </label>
                  </div>
                  <label className="rh-edit-full">
                    我的批注 / 定位（为什么收这篇）
                    <textarea className="rh-textarea" rows={2} value={editNote} onChange={(e) => setEditNote(e.target.value)} />
                  </label>
                  <div className="rh-edit-projects">
                    <span>关联在研项目（打通科研进展与知识图谱）：</span>
                    <div className="rh-proj-pills">
                      {projects.map((p) => {
                        const checked = editLinked.includes(p.id);
                        return (
                          <div key={p.id} className={`rh-proj-chip-wrap${checked ? " is-linked" : ""}`}>
                            <label>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setEditLinked((cur) =>
                                    e.target.checked ? [...cur, p.id] : cur.filter((x) => x !== p.id)
                                  )
                                }
                              />
                              <span>{p.name}</span>
                            </label>
                            {checked && (
                              <button
                                type="button"
                                className="rh-proj-open-mini"
                                title={`进入项目 ${p.name}`}
                                onClick={() => onOpenProject(p.id)}
                              >
                                <ExternalLink size={10} />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                  <div className="rh-edit-foot">
                    <button type="button" className="rh-btn-primary" disabled={savingEdit} onClick={() => void handleSaveCardMeta()}>
                      {savingEdit ? "保存中..." : "保存批注与项目关联"}
                    </button>
                  </div>
                </div>

                {selectedItem.abstract && (
                  <details className="rh-abstract-details">
                    <summary>查看英文原始摘要 (Abstract)</summary>
                    <p>{selectedItem.abstract}</p>
                  </details>
                )}
              </>
            ) : (
              <div className="rh-empty">在左侧选择一篇文献查看其 EmpiricalWiki 知识卡片。</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
