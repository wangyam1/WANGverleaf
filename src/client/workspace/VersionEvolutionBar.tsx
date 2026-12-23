import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, FileDiff, FileMinus2, FilePenLine, FilePlus2, FolderArchive, GitBranch, Highlighter, LoaderCircle, Plus } from "lucide-react";
import { Modal } from "../Dialog";

export interface ProjectBranch {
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

export interface BranchStateResponse {
  branches: ProjectBranch[];
  activeBranchId: string | null;
  baseBranchId: string | null;
  diffSummary: BranchDiffSummary;
}

interface VersionEvolutionBarProps {
  branches: ProjectBranch[];
  activeBranchId: string | null;
  baseBranch: ProjectBranch | null;
  diffSummary: BranchDiffSummary;
  diffHighlightOn: boolean;
  onToggleDiffHighlight: () => void;
  busy: boolean;
  readOnly: boolean;
  maxUploadSizeMB: number;
  onCheckout: (branchId: string) => Promise<void>;
  onUploadZipVersion: (file: File, label: string) => Promise<void>;
  onCreateSnapshotVersion: (label: string) => Promise<void>;
  onOpenChangedFile: (path: string) => void;
}

export function VersionEvolutionBar({
  branches,
  activeBranchId,
  baseBranch,
  diffSummary,
  diffHighlightOn,
  onToggleDiffHighlight,
  busy,
  readOnly,
  maxUploadSizeMB,
  onCheckout,
  onUploadZipVersion,
  onCreateSnapshotVersion,
  onOpenChangedFile
}: VersionEvolutionBarProps) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [diffFilesOpen, setDiffFilesOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false);
  const [selectedZip, setSelectedZip] = useState<File | null>(null);
  const [versionLabel, setVersionLabel] = useState("");
  const [modalError, setModalError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  const nextVersionNumber = branches.reduce((max, b) => Math.max(max, b.versionNumber), 0) + 1;
  const activeBranch = branches.find((b) => b.id === activeBranchId) ?? branches[branches.length - 1] ?? null;

  const openPanel = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setPanelOpen(true);
  }, []);

  const scheduleClosePanel = useCallback(() => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setPanelOpen(false);
      setDiffFilesOpen(false);
    }, 180);
  }, []);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  useEffect(() => {
    if (!panelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPanelOpen(false);
        setDiffFilesOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panelOpen]);

  const submitZipUpload = async () => {
    if (!selectedZip || submitting) return;
    if (selectedZip.size > maxUploadSizeMB * 1024 * 1024) {
      setModalError(`压缩包大小不能超过 ${maxUploadSizeMB} MB`);
      return;
    }
    setSubmitting(true);
    setModalError("");
    try {
      await onUploadZipVersion(selectedZip, versionLabel.trim());
      setUploadModalOpen(false);
      setSelectedZip(null);
      setVersionLabel("");
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "上传新版压缩包失败");
    } finally {
      setSubmitting(false);
    }
  };

  const submitSnapshot = async () => {
    if (submitting) return;
    setSubmitting(true);
    setModalError("");
    try {
      await onCreateSnapshotVersion(versionLabel.trim());
      setSnapshotModalOpen(false);
      setVersionLabel("");
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "创建新版本失败");
    } finally {
      setSubmitting(false);
    }
  };

  return <>
    <div className="version-evolution-bar" role="region" aria-label="项目版本演进">
      <div
        className={`version-trigger-wrap${panelOpen ? " is-open" : ""}`}
        onMouseEnter={openPanel}
        onMouseLeave={scheduleClosePanel}
      >
        <button
          type="button"
          className="version-trigger-tag"
          aria-expanded={panelOpen}
          title="移入或点击展开版本演进与差异对比"
          onClick={() => setPanelOpen((cur) => !cur)}
        >
          <GitBranch size={13} aria-hidden="true" />
          <span>版本演进</span>
          {activeBranch && <span className="version-trigger-badge">{activeBranch.name}</span>}
          {branches.length > 1 && <span className="version-trigger-count">/{branches.length}</span>}
          {busy
            ? <LoaderCircle size={12} className="spin" aria-hidden="true" />
            : <ChevronDown size={12} className="version-trigger-caret" aria-hidden="true" />}
        </button>

        {panelOpen && (
          <div
            className="version-hover-drawer"
            onMouseEnter={openPanel}
            onMouseLeave={scheduleClosePanel}
          >
            <div className="version-drawer-section">
              <div className="version-drawer-label">演进链（点击切换版本）</div>
              <div className="version-evolution-chain" role="tablist" aria-label="版本选择">
                {branches.map((branch, idx) => {
                  const isCurrent = branch.id === activeBranch?.id;
                  const tooltip = [
                    `${branch.name}${branch.label ? ` · ${branch.label}` : ""}`,
                    branch.createdByUsername ? `上传者 IP: ${branch.createdByUsername}` : "",
                    `主文件: ${branch.mainFile}`,
                    `时间: ${new Date(branch.createdAt).toLocaleString()}`
                  ].filter(Boolean).join("\n");
                  return <span className="version-evolution-node" key={branch.id}>
                    {idx > 0 && <ArrowRight size={11} className="version-evolution-arrow" aria-hidden="true" />}
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      disabled={busy}
                      className={`version-pill${isCurrent ? " active" : ""}`}
                      title={tooltip}
                      onClick={() => { if (!isCurrent) void onCheckout(branch.id); }}
                    >
                      <span className="version-pill-name">{branch.name}</span>
                      {branch.label && <span className="version-pill-label">{branch.label}</span>}
                      {isCurrent && <Check size={11} aria-hidden="true" />}
                    </button>
                  </span>;
                })}
              </div>
            </div>

            <div className="version-drawer-actions">
              {baseBranch && (
                <button
                  type="button"
                  className={`version-diff-summary-btn${diffFilesOpen ? " is-active" : ""}`}
                  onClick={() => setDiffFilesOpen((cur) => !cur)}
                >
                  <FileDiff size={13} aria-hidden="true" />
                  <span>对比 {baseBranch.name}:</span>
                  <span className="vdiff-stat-add">+{diffSummary.totalAddedLines}</span>
                  <span className="vdiff-stat-del">-{diffSummary.totalDeletedLines}</span>
                  <span className="vdiff-stat-files">({diffSummary.changedFiles.length} 文件)</span>
                </button>
              )}

              <button
                type="button"
                className={`version-highlight-toggle${diffHighlightOn && baseBranch ? " is-on" : ""}`}
                disabled={!baseBranch}
                aria-pressed={Boolean(diffHighlightOn && baseBranch)}
                onClick={onToggleDiffHighlight}
              >
                <Highlighter size={13} aria-hidden="true" />
                <span>改动高亮</span>
                <span className="version-highlight-badge">{baseBranch ? (diffHighlightOn ? "ON" : "OFF") : "OFF"}</span>
              </button>

              {!readOnly && <>
                <button
                  type="button"
                  className="version-action-btn primary-subtle"
                  disabled={busy}
                  onClick={() => {
                    setPanelOpen(false);
                    setModalError("");
                    setSelectedZip(null);
                    setVersionLabel("");
                    setUploadModalOpen(true);
                  }}
                >
                  <FolderArchive size={13} aria-hidden="true" />
                  <span>上传新版 ZIP (v{nextVersionNumber})</span>
                </button>
                <button
                  type="button"
                  className="version-action-btn"
                  disabled={busy}
                  onClick={() => {
                    setPanelOpen(false);
                    setModalError("");
                    setVersionLabel("");
                    setSnapshotModalOpen(true);
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>新建 v{nextVersionNumber}</span>
                </button>
              </>}
            </div>

            {baseBranch && diffFilesOpen && (
              <div className="version-drawer-diff-list">
                {diffSummary.changedFiles.length === 0 ? (
                  <div className="version-diff-popover-empty">当前版本与 {baseBranch.name} 内容完全一致</div>
                ) : (
                  <ul className="version-diff-file-list">
                    {diffSummary.changedFiles.map((file) => (
                      <li key={file.path}>
                        <button
                          type="button"
                          className={`version-diff-file-item status-${file.status}`}
                          disabled={file.status === "deleted"}
                          onClick={() => {
                            if (file.status !== "deleted") {
                              onOpenChangedFile(file.path);
                              setPanelOpen(false);
                              setDiffFilesOpen(false);
                            }
                          }}
                        >
                          {file.status === "added"
                            ? <FilePlus2 size={13} className="vdiff-icon-add" aria-hidden="true" />
                            : file.status === "deleted"
                              ? <FileMinus2 size={13} className="vdiff-icon-del" aria-hidden="true" />
                              : <FilePenLine size={13} className="vdiff-icon-mod" aria-hidden="true" />}
                          <span className="version-diff-file-path">{file.path}</span>
                          <span className="version-diff-file-counts">
                            {file.addedLines > 0 && <span className="vdiff-stat-add">+{file.addedLines}</span>}
                            {file.deletedLines > 0 && <span className="vdiff-stat-del">-{file.deletedLines}</span>}
                            {file.status === "deleted" && <span className="vdiff-deleted-tag">已删</span>}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Whisper-quiet right status hint & quick highlight toggle */}
      <div className="version-bar-quiet-right">
        {baseBranch && (
          <button
            type="button"
            className={`version-quiet-hl${diffHighlightOn ? " is-on" : ""}`}
            title={`快速切换对比 ${baseBranch.name} 改动高亮`}
            onClick={onToggleDiffHighlight}
          >
            <Highlighter size={12} aria-hidden="true" />
            <span>高亮 {diffHighlightOn ? "ON" : "OFF"}</span>
          </button>
        )}
      </div>
    </div>

    <Modal
      open={uploadModalOpen}
      title={`上传新版本压缩包（创建 v${nextVersionNumber}）`}
      description={`上传的 ZIP 将自动解压为新版本 v${nextVersionNumber}，同时保留 ${activeBranch?.name ?? "v1"} 及历史版本快照，并支持高亮查看与上一版的全部改动。`}
      onOpenChange={(open) => { if (!submitting) setUploadModalOpen(open); }}
      footer={<>
        <button type="button" disabled={submitting} onClick={() => setUploadModalOpen(false)}>取消</button>
        <button type="button" className="primary" disabled={submitting || !selectedZip} onClick={() => void submitZipUpload()}>
          {submitting ? <><LoaderCircle size={14} className="spin" /> 上传并解压中...</> : `创建并切换到 v${nextVersionNumber}`}
        </button>
      </>}
    >
      {modalError && <p className="error dialog-error" role="alert">{modalError}</p>}
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip,application/x-zip-compressed"
        style={{ display: "none" }}
        onChange={(event) => {
          const picked = event.target.files?.[0] ?? null;
          setSelectedZip(picked);
          setModalError("");
          event.target.value = "";
        }}
      />
      <div
        className="version-upload-dropzone"
        role="button"
        tabIndex={0}
        onClick={() => zipInputRef.current?.click()}
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); zipInputRef.current?.click(); } }}
      >
        <FolderArchive size={22} aria-hidden="true" />
        <div>
          <strong>{selectedZip ? selectedZip.name : "点击选择 .zip 论文压缩包"}</strong>
          <small>{selectedZip ? `${(selectedZip.size / 1024 / 1024).toFixed(2)} MB` : `最大 ${maxUploadSizeMB} MB，支持嵌套目录，自动提取主文件`}</small>
        </div>
      </div>
      <label className="form-field" style={{ marginTop: 12 }}>
        版本说明（可选）
        <input
          value={versionLabel}
          placeholder={`例如：审稿回复版 / 补充实验结果`}
          maxLength={120}
          onChange={(event) => setVersionLabel(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && selectedZip) void submitZipUpload(); }}
        />
      </label>
    </Modal>

    <Modal
      open={snapshotModalOpen}
      title={`基于当前内容新建版本 v${nextVersionNumber}`}
      description={`将先保存 ${activeBranch?.name ?? "v1"} 当前快照，并基于它分叉出新的工作版本 v${nextVersionNumber}。之后在 v${nextVersionNumber} 中的所有在线修改都可以通过“改动高亮 ON/OFF”与 ${activeBranch?.name ?? "v1"} 实时对比。`}
      onOpenChange={(open) => { if (!submitting) setSnapshotModalOpen(open); }}
      footer={<>
        <button type="button" disabled={submitting} onClick={() => setSnapshotModalOpen(false)}>取消</button>
        <button type="button" className="primary" disabled={submitting} onClick={() => void submitSnapshot()}>
          {submitting ? <><LoaderCircle size={14} className="spin" /> 创建中...</> : `创建 v${nextVersionNumber}`}
        </button>
      </>}
    >
      {modalError && <p className="error dialog-error" role="alert">{modalError}</p>}
      <label className="form-field">
        版本说明（可选）
        <input
          autoFocus
          value={versionLabel}
          placeholder={`例如：二稿修改 / 实验补充`}
          maxLength={120}
          onChange={(event) => setVersionLabel(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void submitSnapshot(); }}
        />
      </label>
    </Modal>
  </>;
}
