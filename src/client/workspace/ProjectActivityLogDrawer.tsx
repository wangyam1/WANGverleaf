import { useCallback, useEffect, useState } from "react";
import { Check, ClipboardCopy, ClipboardList, RefreshCw, Send, Trash2, X } from "lucide-react";
import { api } from "../api";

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

export interface ProjectActivityLogItem {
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

interface ActivityLogsResponse {
  logs: ProjectActivityLogItem[];
  total: number;
  branches: string[];
}

export async function fetchProjectActivityLogs(
  projectId: string,
  options?: { group?: "all" | "files" | "annotations" | "versions"; branch?: string; limit?: number }
): Promise<ActivityLogsResponse> {
  const params = new URLSearchParams();
  if (options?.group && options.group !== "all") params.set("group", options.group);
  if (options?.branch && options.branch !== "all") params.set("branch", options.branch);
  if (options?.limit) params.set("limit", String(options.limit));
  const qs = params.toString();
  return api<ActivityLogsResponse>(`/api/projects/${projectId}/activity-logs${qs ? `?${qs}` : ""}`);
}

const CATEGORY_META: Record<ActivityCategory, { label: string; tone: string }> = {
  file_edit: { label: "改文件", tone: "file" },
  file_create: { label: "新建/上传", tone: "file" },
  file_delete: { label: "删文件", tone: "danger" },
  file_rename: { label: "重命名", tone: "file" },
  annotation_add: { label: "加批注", tone: "anno" },
  annotation_edit: { label: "改批注", tone: "warn" },
  annotation_resolve: { label: "批注状态", tone: "ok" },
  annotation_delete: { label: "删批注", tone: "danger" },
  comment_add: { label: "加批注", tone: "anno" },
  comment_edit: { label: "改批注", tone: "warn" },
  comment_resolve: { label: "批注状态", tone: "ok" },
  comment_delete: { label: "删批注", tone: "danger" },
  comment_reply: { label: "回复批注", tone: "anno" },
  version_upload: { label: "上传新版", tone: "ver" },
  version_create: { label: "新建版本", tone: "ver" },
  version_checkout: { label: "切换版本", tone: "ver" },
  manual_note: { label: "备忘", tone: "note" }
};

function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function formatLogsMarkdown(projectName: string, logs: readonly ProjectActivityLogItem[]): string {
  const header = `# ${projectName} 项目修改与批注日志（共 ${logs.length} 条）\n`;
  const lines = logs.map((item, idx) => {
    const meta = CATEGORY_META[item.category] ?? { label: item.category };
    const ver = item.branchName ? `[${item.branchName}] ` : "";
    const head = `${idx + 1}. ${ver}**${meta.label}** · \`${item.target}\` (${formatLogTime(item.updatedAt)}, ${item.actor})\n   - ${item.summary}`;
    if (!item.detailText) return head;
    const indented = item.detailText
      .split("\n")
      .map((l) => `     ${l}`)
      .join("\n");
    return `${head}\n${indented}`;
  });
  return `${header}\n${lines.join("\n\n")}`;
}

export interface ProjectActivityLogDrawerProps {
  open: boolean;
  projectId: string;
  projectName: string;
  refreshSignal: number;
  onClose: () => void;
  onTotalChange?: (total: number) => void;
  onJumpFile?: (filePath: string, line?: number) => void;
  onJumpPdfPage?: (page: number) => void;
}

export function ProjectActivityLogDrawer({
  open,
  projectId,
  projectName,
  refreshSignal,
  onClose,
  onTotalChange,
  onJumpFile,
  onJumpPdfPage
}: ProjectActivityLogDrawerProps) {
  const [group, setGroup] = useState<"all" | "files" | "annotations" | "versions">("all");
  const [branch, setBranch] = useState<string>("all");
  const [logs, setLogs] = useState<ProjectActivityLogItem[]>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualText, setManualText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchProjectActivityLogs(projectId, { group, branch, limit: 250 });
      setLogs(data.logs);
      setBranches(data.branches);
      setTotal(data.total);
      onTotalChange?.(data.total);
    } catch {
      // ignore transient network errors
    } finally {
      setLoading(false);
    }
  }, [projectId, group, branch, onTotalChange]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load, refreshSignal]);

  // Periodically refresh while open so live web typing flushes appear automatically
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      void load();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [open, load]);

  if (!open) return null;

  const handleCopy = () => {
    if (logs.length === 0) return;
    void navigator.clipboard?.writeText(formatLogsMarkdown(projectName, logs));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleAddManual = async () => {
    const trimmed = manualText.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await api(`/api/projects/${projectId}/activity-logs`, {
        method: "POST",
        body: JSON.stringify({ summary: trimmed })
      });
      setManualText("");
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (logId: string) => {
    await api(`/api/projects/${projectId}/activity-logs/${logId}`, { method: "DELETE" });
    setLogs((prev) => prev.filter((item) => item.id !== logId));
    setTotal((prev) => {
      const next = Math.max(0, prev - 1);
      onTotalChange?.(next);
      return next;
    });
  };

  const handleTargetClick = (item: ProjectActivityLogItem) => {
    const pdfMatch = /^PDF\s*第\s*(\d+)\s*页/.exec(item.target);
    if (pdfMatch && onJumpPdfPage) {
      onJumpPdfPage(Number.parseInt(pdfMatch[1]!, 10));
      return;
    }
    const lineMatch = /^(.+?)\s+L(\d+)/.exec(item.target);
    if (lineMatch && onJumpFile) {
      onJumpFile(lineMatch[1]!, Number.parseInt(lineMatch[2]!, 10));
      return;
    }
    if (item.category.startsWith("file_") && item.category !== "file_delete" && onJumpFile) {
      const sumLine = /第\s*(\d+)\s*行/.exec(item.summary);
      onJumpFile(item.target, sumLine ? Number.parseInt(sumLine[1]!, 10) : 1);
    }
  };

  return (
    <aside className="project-log-drawer" role="dialog" aria-label="项目修改与批注日志">
      <div className="project-log-head">
        <span className="project-log-title">
          <ClipboardList size={14} />
          <strong>项目日志</strong>
          <span className="project-log-count">{total}</span>
        </span>
        <div className="project-log-tools">
          <button
            type="button"
            className="project-log-mini-btn"
            title="刷新日志"
            onClick={() => void load()}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
          <button
            type="button"
            className="project-log-mini-btn"
            disabled={logs.length === 0}
            title="复制全部日志为 Markdown"
            onClick={handleCopy}
          >
            {copied ? <Check size={12} /> : <ClipboardCopy size={12} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button type="button" className="project-log-mini-btn" aria-label="关闭项目日志" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="project-log-filters">
        <div className="project-log-tabs">
          <button type="button" className={group === "all" ? "is-active" : ""} onClick={() => setGroup("all")}>全部</button>
          <button type="button" className={group === "files" ? "is-active" : ""} onClick={() => setGroup("files")}>改文件</button>
          <button type="button" className={group === "annotations" ? "is-active" : ""} onClick={() => setGroup("annotations")}>批注</button>
          <button type="button" className={group === "versions" ? "is-active" : ""} onClick={() => setGroup("versions")}>版本</button>
        </div>
        {branches.length > 0 && (
          <select
            className="project-log-branch-select"
            aria-label="按版本筛选日志"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          >
            <option value="all">全部版本</option>
            {branches.map((b) => (
              <option key={b} value={b}>{b}</option>
            ))}
          </select>
        )}
      </div>

      <div className="project-log-list">
        {logs.length === 0 ? (
          <div className="project-log-empty">
            {loading
              ? "正在加载项目日志..."
              : "暂无记录。在网页端修改任意文件、新增/修改/删除批注、或切换/上传版本，都会自动记录在这里（跨版本永久保留）。"}
          </div>
        ) : (
          logs.map((item) => {
            const meta = CATEGORY_META[item.category] ?? { label: item.category, tone: "note" };
            const isDiff = item.category === "file_edit" && item.detailText.length > 0;
            return (
              <div key={item.id} className="project-log-card">
                <div className="project-log-card-top">
                  <span className={`project-log-cat tone-${meta.tone}`}>{meta.label}</span>
                  {item.branchName && <span className="project-log-ver">{item.branchName}</span>}
                  <button
                    type="button"
                    className="project-log-target"
                    title={item.target}
                    onClick={() => handleTargetClick(item)}
                  >
                    {item.target}
                  </button>
                  <button
                    type="button"
                    className="project-log-del-btn"
                    title="删除此条日志"
                    onClick={() => void handleDelete(item.id)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>

                <div className="project-log-summary">{item.summary}</div>

                {item.detailText && (
                  isDiff ? (
                    <pre className="project-log-diff">
                      {item.detailText.split("\n").map((line, i) => (
                        <span
                          key={i}
                          className={
                            line.startsWith("+ ") ? "is-add" : line.startsWith("- ") ? "is-del" : ""
                          }
                        >
                          {line}
                        </span>
                      ))}
                    </pre>
                  ) : (
                    <div className="project-log-detail">{item.detailText}</div>
                  )
                )}

                <div className="project-log-meta">
                  <span>{item.actor}</span>
                  <span>{formatLogTime(item.updatedAt)}</span>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="project-log-foot">
        <input
          type="text"
          className="project-log-input"
          value={manualText}
          placeholder="手动补记一条修改日志..."
          onChange={(e) => setManualText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleAddManual();
            }
          }}
        />
        <button
          type="button"
          className="project-log-send"
          disabled={submitting || !manualText.trim()}
          title="记入项目日志"
          onClick={() => void handleAddManual()}
        >
          <Send size={12} />
        </button>
      </div>
    </aside>
  );
}
