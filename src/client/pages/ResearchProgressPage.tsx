import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  BookOpen,
  Check,
  ClipboardCopy,
  FileClock,
  LoaderCircle,
  Presentation,
  RefreshCw,
  Sparkles,
  Trash2,
  Zap
} from "lucide-react";
import { api } from "../api";
import type { ProjectBrief, ResearchLiteratureItem } from "./LiteratureHubPage";
import "./researchHub.css";

export interface ResearchProgressReport {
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

interface ActivityLogRow {
  id: string;
  projectId: string;
  projectName: string;
  branchName: string;
  category: string;
  actor: string;
  target: string;
  summary: string;
  detailText: string;
  updatedAt: string;
}

interface BranchRow {
  projectId: string;
  projectName: string;
  name: string;
  label: string;
  createdAt: string;
}

function formatTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

export function ResearchProgressPage({
  onOpenProject,
  onJumpLiterature,
  onJumpAutoPpt
}: {
  onOpenProject: (projectId: string) => void;
  onJumpLiterature?: () => void;
  onJumpAutoPpt?: () => void;
}) {
  const [projects, setProjects] = useState<ProjectBrief[]>([]);
  const [recentLogs, setRecentLogs] = useState<ActivityLogRow[]>([]);
  const [recentLit, setRecentLit] = useState<ResearchLiteratureItem[]>([]);
  const [recentBranches, setRecentBranches] = useState<BranchRow[]>([]);
  const [reports, setReports] = useState<ResearchProgressReport[]>([]);
  const [zhipu, setZhipu] = useState<{ configured: boolean; model: string }>({ configured: true, model: "glm-5.3-flash" });

  const [windowDays, setWindowDays] = useState<number>(7);
  const [scopeProjectId, setScopeProjectId] = useState<string>("all");
  const [focusPrompt, setFocusPrompt] = useState<string>("");
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ windowDays: String(windowDays), projectId: scopeProjectId });
      const res = await api<{
        projects: ProjectBrief[];
        recentLogs: ActivityLogRow[];
        recentLiterature: ResearchLiteratureItem[];
        recentBranches: BranchRow[];
        reports: ResearchProgressReport[];
        zhipu: { configured: boolean; model: string };
      }>(`/api/research/progress?${qs.toString()}`);
      setProjects(res.projects);
      setRecentLogs(res.recentLogs);
      setRecentLit(res.recentLiterature);
      setRecentBranches(res.recentBranches);
      setReports(res.reports);
      setZhipu(res.zhipu);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载科研进展失败");
    } finally {
      setLoading(false);
    }
  }, [windowDays, scopeProjectId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const activeReport = reports.find((r) => r.id === selectedReportId) ?? reports[0] ?? null;

  const handleGenerate = async () => {
    if (generating) return;
    setGenerating(true);
    setError("");
    try {
      const res = await api<{ report: ResearchProgressReport }>("/api/research/progress/generate", {
        method: "POST",
        body: JSON.stringify({
          windowDays,
          projectId: scopeProjectId,
          focusPrompt: focusPrompt.trim() || undefined
        })
      });
      setReports((prev) => [res.report, ...prev]);
      setSelectedReportId(res.report.id);
      setFocusPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "调用 glm-5.3-flash 总结失败");
    } finally {
      setGenerating(false);
    }
  };

  const handleDeleteReport = async (id: string) => {
    await api(`/api/research/progress/${id}`, { method: "DELETE" });
    setReports((prev) => prev.filter((r) => r.id !== id));
    if (selectedReportId === id) setSelectedReportId(null);
  };

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1800);
  };

  return (
    <div className="rh-page">
      <div className="rh-header">
        <div>
          <h1 className="rh-title">
            <Activity size={22} />
            <span>科研进展 · 智能周报与文献联动</span>
            <span className="rh-model-badge">
              <Sparkles size={11} />
              {zhipu.model}
            </span>
          </h1>
          <p className="rh-subtitle">
            自动聚合全平台项目修改日志、版本演进、红线批注与文献收集库新增文献，由 <code>{zhipu.model}</code> 输出「不限字数深度总结」与「TL;DR 100字汉语总结」。
          </p>
        </div>
        <div className="rh-header-actions">
          {onJumpLiterature && (
            <button type="button" className="rh-btn-ghost" onClick={onJumpLiterature}>
              <BookOpen size={13} /> 查看文献收集库
            </button>
          )}
          {onJumpAutoPpt && (
            <button type="button" className="rh-btn-ghost" onClick={onJumpAutoPpt}>
              <Presentation size={13} /> 一键转组会 PPT
            </button>
          )}
          <button type="button" className="rh-btn-ghost" onClick={() => void loadData()}>
            <RefreshCw size={13} className={loading ? "spin" : ""} /> 刷新动态
          </button>
        </div>
      </div>

      {/* Generator Control Bar */}
      <section className="rh-harvest-bar">
        <div className="rh-progress-controls">
          <div className="rh-segmented">
            {[
              { days: 1, label: "近 24h" },
              { days: 7, label: "近 7 天" },
              { days: 30, label: "近 30 天" },
              { days: 0, label: "全部" }
            ].map((opt) => (
              <button
                key={opt.days}
                type="button"
                className={windowDays === opt.days ? "is-active" : ""}
                onClick={() => setWindowDays(opt.days)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            className="rh-select"
            value={scopeProjectId}
            onChange={(e) => setScopeProjectId(e.target.value)}
            aria-label="选择汇总范围"
          >
            <option value="all">全部科研项目 ({projects.length})</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>

          <input
            className="rh-input rh-focus-input"
            placeholder="可选重点方向（如：重点总结实验与新增 Baseline 文献的关系）"
            value={focusPrompt}
            onChange={(e) => setFocusPrompt(e.target.value)}
          />

          <button
            type="button"
            className="rh-btn-primary"
            disabled={generating}
            onClick={() => void handleGenerate()}
          >
            {generating ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            <span>{generating ? "5.3-Flash 正在总结..." : "生成科研进展总结"}</span>
          </button>
        </div>

        {/* Live Telemetry Counters */}
        <div className="rh-stat-strip">
          <div className="rh-stat-card"><span>项目日志</span><strong>{recentLogs.length}</strong></div>
          <div className="rh-stat-card"><span>版本演进</span><strong>{recentBranches.length}</strong></div>
          <div className="rh-stat-card is-lit"><span>新增/更新文献</span><strong>{recentLit.length}</strong></div>
          <div className="rh-stat-card"><span>已保存总结</span><strong>{reports.length}</strong></div>
        </div>
      </section>

      {error && <div className="rh-error-banner">{error}</div>}

      {/* Dual-Column AI Summary Stage: TL;DR (100字汉语) + Unlimited Full Summary */}
      <section className="rh-progress-main">
        <div className="rh-report-stage">
          {activeReport ? (
            <>
              <div className="rh-report-meta-bar">
                <div>
                  <strong>{activeReport.scopeLabel}</strong>
                  <span className="rh-period-tag">
                    {activeReport.windowDays === 0 ? "全部历史" : `近 ${activeReport.windowDays} 天`}
                  </span>
                  <span className="rh-mono-tag">{activeReport.modelUsed}</span>
                  <span className="rh-muted-time">{formatTs(activeReport.createdAt)}</span>
                </div>
                <div className="rh-detail-actions">
                  <button
                    type="button"
                    className="rh-btn-ghost"
                    onClick={() => copyText("tldr", activeReport.tldrZh)}
                  >
                    {copiedKey === "tldr" ? <Check size={12} /> : <ClipboardCopy size={12} />}
                    <span>{copiedKey === "tldr" ? "已复制 TL;DR" : "复制 100字摘要"}</span>
                  </button>
                  <button
                    type="button"
                    className="rh-btn-ghost"
                    onClick={() => copyText("full", `## TL;DR\n${activeReport.tldrZh}\n\n## 详细科研进展\n${activeReport.fullSummary}`)}
                  >
                    {copiedKey === "full" ? <Check size={12} /> : <ClipboardCopy size={12} />}
                    <span>{copiedKey === "full" ? "已复制全文" : "复制完整报告"}</span>
                  </button>
                </div>
              </div>

              {/* TWO EXPLICIT COLUMNS AS REQUESTED */}
              <div className="rh-dual-columns">
                {/* Column 1: TL;DR 100字汉语极简总结 */}
                <div className="rh-tldr-card">
                  <div className="rh-col-header">
                    <span className="rh-col-badge is-tldr"><Zap size={12} /> Too Long; Didn&apos;t Read · 100字汉语总结</span>
                    <span className="rh-char-count">{activeReport.tldrZh.replace(/\s+/g, "").length} 字</span>
                  </div>
                  <p className="rh-tldr-text">{activeReport.tldrZh}</p>
                  <div className="rh-tldr-stats">
                    <span>版本演进 {activeReport.stats.versions}</span>
                    <span>文件改动 {activeReport.stats.fileEdits}</span>
                    <span>批注动态 {activeReport.stats.annotations}</span>
                    <span>新增文献 {activeReport.stats.newLiterature}</span>
                  </div>
                </div>

                {/* Column 2: 不限字数深度科研进展总结 */}
                <div className="rh-full-summary-card">
                  <div className="rh-col-header">
                    <span className="rh-col-badge is-full"><Sparkles size={12} /> 不限字数 · 深度科研进展与文献联动报告</span>
                    <span className="rh-char-count">{activeReport.fullSummary.length} 字符</span>
                  </div>
                  <div className="rh-full-summary-body">{activeReport.fullSummary}</div>
                </div>
              </div>
            </>
          ) : (
            <div className="rh-empty rh-empty-tall">
              <Sparkles size={26} />
              <strong>尚未生成科研进展总结</strong>
              <p>点击上方「生成科研进展总结」，系统会自动读取所有项目日志、版本演进、批注与文献收集库，由 <code>glm-5.3-flash</code> 生成不限字数深度报告与 100 字汉语 TL;DR。</p>
            </div>
          )}
        </div>

        {/* Right Column: Historical Reports + Live Linked Feed (Logs + New Literature) */}
        <aside className="rh-progress-aside">
          <div className="rh-aside-box">
            <div className="rh-aside-head">
              <strong><FileClock size={13} /> 历史总结归档 ({reports.length})</strong>
            </div>
            <div className="rh-aside-list">
              {reports.length === 0 ? (
                <div className="rh-empty-sm">暂无历史报告</div>
              ) : (
                reports.map((r) => (
                  <div
                    key={r.id}
                    className={`rh-history-item${activeReport?.id === r.id ? " is-active" : ""}`}
                    onClick={() => setSelectedReportId(r.id)}
                  >
                    <div className="rh-history-top">
                      <strong>{r.scopeLabel}</strong>
                      <span>{formatTs(r.createdAt)}</span>
                      <button
                        type="button"
                        className="rh-icon-btn is-danger"
                        title="删除报告"
                        onClick={(e) => { e.stopPropagation(); void handleDeleteReport(r.id); }}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    <p>{r.tldrZh}</p>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="rh-aside-box">
            <div className="rh-aside-head">
              <strong><BookOpen size={13} /> 联动 · 近期新增文献 ({recentLit.length})</strong>
            </div>
            <div className="rh-aside-list">
              {recentLit.length === 0 ? (
                <div className="rh-empty-sm">所选时间窗内暂无新增文献</div>
              ) : (
                recentLit.slice(0, 10).map((lit) => (
                  <div key={lit.id} className="rh-feed-item" onClick={() => onJumpLiterature?.()}>
                    <div className="rh-feed-top">
                      <span className="rh-role-mini">{lit.roleTag}</span>
                      <span>{lit.collection}</span>
                    </div>
                    <div className="rh-feed-title">{lit.title}</div>
                    {lit.userNote && <div className="rh-feed-sub">{lit.userNote}</div>}
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="rh-aside-box">
            <div className="rh-aside-head">
              <strong><Activity size={13} /> 联动 · 近期项目日志与版本 ({recentLogs.length + recentBranches.length})</strong>
            </div>
            <div className="rh-aside-list">
              {recentBranches.slice(0, 6).map((b, i) => (
                <div key={`b-${i}`} className="rh-feed-item" onClick={() => onOpenProject(b.projectId)}>
                  <div className="rh-feed-top">
                    <span className="rh-ver-mini">{b.name}</span>
                    <span>{b.projectName}</span>
                    <em>{formatTs(b.createdAt)}</em>
                  </div>
                  <div className="rh-feed-sub">{b.label || "新版本快照"}</div>
                </div>
              ))}
              {recentLogs.slice(0, 8).map((l) => (
                <div key={l.id} className="rh-feed-item" onClick={() => onOpenProject(l.projectId)}>
                  <div className="rh-feed-top">
                    <span className="rh-log-mini">{l.projectName}</span>
                    <span>{l.target}</span>
                    <em>{formatTs(l.updatedAt)}</em>
                  </div>
                  <div className="rh-feed-sub">{l.summary}</div>
                </div>
              ))}
            </div>
          </div>
        </aside>
      </section>
    </div>
  );
}
