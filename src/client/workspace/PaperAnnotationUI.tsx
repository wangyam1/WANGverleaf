import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, CheckCircle2, ClipboardCopy, Edit3, Highlighter, Mic, MicOff, RotateCcw, Send, Trash2, X } from "lucide-react";
import {
  annotationLocationLabel,
  formatAnnotationsAsMarkdown,
  type PaperAnnotation,
  type PaperAnnotationDraft,
  type PopoverAnchor
} from "./paperAnnotations";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionErrorEventLike {
  error: string;
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function useVoiceDictation(onCommitText: (chunk: string) => void) {
  const [listening, setListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [voiceHint, setVoiceHint] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const onCommitRef = useRef(onCommitText);
  onCommitRef.current = onCommitText;

  const stop = () => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    recognitionRef.current = null;
    setListening(false);
    setInterimText("");
  };

  useEffect(() => () => stop(), []);

  const toggle = (focusInput?: () => void) => {
    if (listening) {
      stop();
      return;
    }
    setVoiceHint(null);

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      focusInput?.();
      setVoiceHint("当前浏览器不支持内置语音接口，已聚焦输入框：请直接按 Mac 双击 Fn 或 Win+H 使用系统语音输入");
      return;
    }

    if (typeof window !== "undefined" && !window.isSecureContext) {
      focusInput?.();
      setVoiceHint(
        "HTTP 页面会被浏览器拦截麦克风：可直接按 Mac 双击 Fn / Win+H 听写，或在 Chrome 地址栏打开 chrome://flags/#unsafely-treat-insecure-origin-as-secure 添加当前网址解锁"
      );
      return;
    }

    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        let finalChunk = "";
        let interimChunk = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res?.[0]?.transcript ?? "";
          if (res?.isFinal) finalChunk += text;
          else interimChunk += text;
        }
        if (finalChunk.trim()) {
          onCommitRef.current(finalChunk);
        }
        setInterimText(interimChunk);
      };
      rec.onerror = (event) => {
        setListening(false);
        setInterimText("");
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          focusInput?.();
          setVoiceHint("麦克风权限受限，已聚焦输入框：可直接使用 Mac 双击 Fn / Win+H 语音输入，或在浏览器允许麦克风权限");
        } else if (event.error !== "aborted" && event.error !== "no-speech") {
          setVoiceHint(`语音识别中断 (${event.error})，请重试或改用手动输入`);
        }
      };
      rec.onend = () => {
        recognitionRef.current = null;
        setListening(false);
        setInterimText("");
      };
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      focusInput?.();
      setVoiceHint("无法启动网页麦克风，已聚焦输入框：可按 Mac 双击 Fn / Win+H 直接语音听写");
    }
  };

  return { listening, interimText, voiceHint, toggle, stop, clearHint: () => setVoiceHint(null) };
}

function computePopoverPosition(anchor: PopoverAnchor, popoverW = 304, popoverH = 228): { left: number; top: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const margin = 12;

  // Prefer immediately to the right of the selected passage; fall back inside right viewport edge cleanly.
  let left = anchor.right + 14;
  if (left + popoverW > vw - margin) {
    left = Math.max(margin, vw - popoverW - margin);
  }
  const desiredTop = anchor.top - 10;
  const top = Math.max(46, Math.min(vh - popoverH - margin, desiredTop));
  return { left: Math.round(left), top: Math.round(top) };
}

export interface PaperAnnotationPopoverProps {
  draft: PaperAnnotationDraft | null;
  inspecting: { annotation: PaperAnnotation; anchor: PopoverAnchor } | null;
  saving: boolean;
  onClose: () => void;
  onCreate: (noteText: string) => Promise<void>;
  onUpdate: (annotationId: string, patch: { noteText?: string; resolved?: boolean }) => Promise<void>;
  onDelete: (annotationId: string) => Promise<void>;
}

export function PaperAnnotationPopover({
  draft,
  inspecting,
  saving,
  onClose,
  onCreate,
  onUpdate,
  onDelete
}: PaperAnnotationPopoverProps) {
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const voice = useVoiceDictation((chunk) => {
    setNote((prev) => {
      const trimmed = chunk.trim();
      if (!trimmed) return prev;
      return prev ? `${prev}${/[，。！？、\s]$/.test(prev) ? "" : " "}${trimmed}` : trimmed;
    });
  });

  useEffect(() => {
    voice.stop();
    voice.clearHint();
    setCopiedFlag(false);
    if (draft) {
      setNote("");
      setEditing(true);
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    } else if (inspecting) {
      setNote(inspecting.annotation.noteText);
      setEditing(false);
    }
  }, [draft, inspecting?.annotation.id]);

  useEffect(() => {
    if (!draft && !inspecting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        voice.stop();
        onClose();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target || cardRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".pdf-anno-mark, .pdf-anno-pin, [data-paper-anno-id]")) return;
      // Don't immediately close if user is starting a new drag inside the PDF or editor; mouseup handles new selection.
      if (target instanceof Element && target.closest(".pdfViewer, .cm-content")) return;
      voice.stop();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [draft, inspecting, onClose]);

  if (!draft && !inspecting) return null;

  const anchor = draft ? draft.anchor : inspecting!.anchor;
  const pos = computePopoverPosition(anchor);
  const quoteText = draft ? draft.quoteText : inspecting!.annotation.quoteText;
  const locLabel = draft
    ? annotationLocationLabel({
        sourceKind: draft.sourceKind,
        pageNumber: draft.pageNumber ?? null,
        filePath: draft.filePath ?? null,
        startLine: draft.startLine ?? null,
        endLine: draft.endLine ?? null
      })
    : `${inspecting!.annotation.branchName ? `${inspecting!.annotation.branchName} · ` : ""}${annotationLocationLabel(inspecting!.annotation)}`;

  const handleSubmit = async () => {
    const trimmed = note.trim();
    if (!trimmed || saving) return;
    voice.stop();
    if (draft) {
      await onCreate(trimmed);
    } else if (inspecting) {
      await onUpdate(inspecting.annotation.id, { noteText: trimmed });
      setEditing(false);
    }
  };

  return createPortal(
    <div
      ref={cardRef}
      className="paper-anno-popover"
      style={{ left: pos.left, top: pos.top }}
      role="dialog"
      aria-label={draft ? "添加论文批注" : "查看论文批注"}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="paper-anno-popover-head">
        <span className="paper-anno-popover-title">
          <span className="paper-anno-red-dot" aria-hidden="true" />
          <strong>{draft ? "新增批注" : editing ? "编辑批注" : "已保存批注"}</strong>
          <span className="paper-anno-loc">{locLabel}</span>
        </span>
        <button
          type="button"
          className="paper-anno-icon-btn"
          aria-label="关闭"
          onClick={() => {
            voice.stop();
            onClose();
          }}
        >
          <X size={13} />
        </button>
      </div>

      <div className="paper-anno-quote" title={quoteText}>
        {quoteText}
      </div>

      {editing ? (
        <>
          <div className="paper-anno-input-wrap">
            <textarea
              ref={textareaRef}
              className="paper-anno-textarea"
              rows={3}
              value={note}
              placeholder="输入这段怎么修改，或点击下方语音输入..."
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            {voice.listening && (
              <div className="paper-anno-listening-bar">
                <span className="paper-anno-voice-wave" aria-hidden="true" />
                <span>{voice.interimText ? voice.interimText : "正在聆听中文/英文语音..."}</span>
              </div>
            )}
          </div>

          {voice.voiceHint && (
            <div className="paper-anno-voice-hint">
              <span>{voice.voiceHint}</span>
              {voice.voiceHint.includes("chrome://flags") && (
                <button
                  type="button"
                  className="paper-anno-flag-copy"
                  onClick={() => {
                    void navigator.clipboard?.writeText("chrome://flags/#unsafely-treat-insecure-origin-as-secure");
                    setCopiedFlag(true);
                    window.setTimeout(() => setCopiedFlag(false), 1800);
                  }}
                >
                  {copiedFlag ? "已复制地址" : "复制 Flag 地址"}
                </button>
              )}
            </div>
          )}

          <div className="paper-anno-popover-foot">
            <button
              type="button"
              className={`paper-anno-voice-btn${voice.listening ? " is-recording" : ""}`}
              title={voice.listening ? "停止语音输入" : "点击语音输入修改意见"}
              onClick={() => voice.toggle(() => textareaRef.current?.focus())}
            >
              {voice.listening ? <MicOff size={13} /> : <Mic size={13} />}
              <span>{voice.listening ? "停止语音" : "语音输入"}</span>
            </button>

            <div className="paper-anno-foot-right">
              {!draft && (
                <button
                  type="button"
                  className="paper-anno-ghost-btn"
                  onClick={() => {
                    voice.stop();
                    setNote(inspecting?.annotation.noteText ?? "");
                    setEditing(false);
                  }}
                >
                  取消
                </button>
              )}
              <button
                type="button"
                className="paper-anno-save-btn"
                disabled={saving || !note.trim()}
                onClick={() => void handleSubmit()}
              >
                <Send size={12} />
                <span>{saving ? "保存中..." : "保存"}</span>
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className={`paper-anno-body${inspecting?.annotation.resolved ? " is-resolved" : ""}`}>
            {inspecting?.annotation.noteText}
          </div>
          <div className="paper-anno-popover-foot">
            <button
              type="button"
              className="paper-anno-ghost-btn"
              onClick={() => {
                setNote(inspecting?.annotation.noteText ?? "");
                setEditing(true);
                window.setTimeout(() => textareaRef.current?.focus(), 20);
              }}
            >
              <Edit3 size={12} />
              <span>编辑 / 语音</span>
            </button>
            <div className="paper-anno-foot-right">
              <button
                type="button"
                className="paper-anno-ghost-btn"
                title={inspecting?.annotation.resolved ? "恢复为待修改" : "标记为已修改"}
                onClick={() => inspecting && void onUpdate(inspecting.annotation.id, { resolved: !inspecting.annotation.resolved })}
              >
                {inspecting?.annotation.resolved ? <RotateCcw size={12} /> : <CheckCircle2 size={12} />}
                <span>{inspecting?.annotation.resolved ? "重开" : "已改"}</span>
              </button>
              <button
                type="button"
                className="paper-anno-danger-btn"
                title="删除此批注"
                onClick={() => inspecting && void onDelete(inspecting.annotation.id)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>,
    document.body
  );
}

export interface PaperAnnotationDrawerProps {
  open: boolean;
  annotationMode: boolean;
  annotations: readonly PaperAnnotation[];
  currentBranchId?: string | null;
  currentBranchName?: string;
  activeId: string | null;
  onClose: () => void;
  onJump: (annotation: PaperAnnotation) => void;
  onSwitchBranch?: (branchId: string) => void;
  onToggleResolved: (annotation: PaperAnnotation) => Promise<void>;
  onDelete: (annotationId: string) => Promise<void>;
}

function isSameVersionAnnotation(
  item: PaperAnnotation,
  currentBranchId?: string | null,
  currentBranchName?: string
): boolean {
  if (!currentBranchId && !currentBranchName) return true;
  if (currentBranchId && item.branchId) return item.branchId === currentBranchId;
  if (currentBranchName && item.branchName) return item.branchName === currentBranchName;
  return false;
}

export function PaperAnnotationDrawer({
  open,
  annotationMode,
  annotations,
  currentBranchId,
  currentBranchName,
  activeId,
  onClose,
  onJump,
  onSwitchBranch,
  onToggleResolved,
  onDelete
}: PaperAnnotationDrawerProps) {
  const [filter, setFilter] = useState<"open" | "all" | "resolved">("open");
  const [versionScope, setVersionScope] = useState<"current" | "all">("current");
  const [copiedAll, setCopiedAll] = useState(false);

  if (!open) return null;

  const hasVersioning = Boolean(currentBranchId || currentBranchName);
  const currentVersionList = hasVersioning
    ? annotations.filter((a) => isSameVersionAnnotation(a, currentBranchId, currentBranchName))
    : annotations;
  const scopedList = hasVersioning && versionScope === "current" ? currentVersionList : annotations;
  const otherVersionCount = Math.max(0, annotations.length - currentVersionList.length);

  const openCount = scopedList.filter((a) => !a.resolved).length;
  const resolvedCount = scopedList.length - openCount;
  const filtered = scopedList.filter((a) => {
    if (filter === "open") return !a.resolved;
    if (filter === "resolved") return a.resolved;
    return true;
  });

  const handleCopyAll = () => {
    const md = formatAnnotationsAsMarkdown(scopedList);
    if (!md) return;
    void navigator.clipboard?.writeText(md);
    setCopiedAll(true);
    window.setTimeout(() => setCopiedAll(false), 1800);
  };

  return (
    <aside className="paper-anno-drawer" aria-label="论文批注记录">
      <div className="paper-anno-drawer-head">
        <span className="paper-anno-drawer-title">
          <Highlighter size={13} />
          <strong>批注记录</strong>
          <span className="paper-anno-drawer-count">{scopedList.length}</span>
        </span>
        <div className="paper-anno-drawer-tools">
          {scopedList.length > 0 && (
            <button
              type="button"
              className="paper-anno-mini-btn"
              title="一键复制当前列表待改批注（Markdown）"
              onClick={handleCopyAll}
            >
              {copiedAll ? <Check size={12} /> : <ClipboardCopy size={12} />}
              <span>{copiedAll ? "已复制" : "复制全部"}</span>
            </button>
          )}
          <button type="button" className="paper-anno-icon-btn" aria-label="收起批注列表" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
      </div>

      {hasVersioning && (
        <div className="paper-anno-scope-bar">
          <button
            type="button"
            className={versionScope === "current" ? "is-active" : ""}
            onClick={() => setVersionScope("current")}
          >
            当前版本{currentBranchName ? ` ${currentBranchName}` : ""} ({currentVersionList.length})
          </button>
          <button
            type="button"
            className={versionScope === "all" ? "is-active" : ""}
            onClick={() => setVersionScope("all")}
          >
            全部版本 ({annotations.length})
          </button>
        </div>
      )}

      {annotationMode && (
        <div className="paper-anno-mode-tip">
          <span className="paper-anno-red-dot" aria-hidden="true" />
          <span>在 PDF 或代码中划选文段，自动红线下划并弹出批注悬窗（仅绑定当前版本）</span>
        </div>
      )}

      <div className="paper-anno-filter-bar">
        <button type="button" className={filter === "open" ? "is-active" : ""} onClick={() => setFilter("open")}>
          待改 ({openCount})
        </button>
        <button type="button" className={filter === "all" ? "is-active" : ""} onClick={() => setFilter("all")}>
          全部 ({scopedList.length})
        </button>
        <button type="button" className={filter === "resolved" ? "is-active" : ""} onClick={() => setFilter("resolved")}>
          已改 ({resolvedCount})
        </button>
      </div>

      <div className="paper-anno-list">
        {filtered.length === 0 ? (
          <div className="paper-anno-empty">
            {scopedList.length === 0
              ? hasVersioning && versionScope === "current" && otherVersionCount > 0
                ? `当前版本${currentBranchName ? ` ${currentBranchName}` : ""} 暂无批注（历史版本共有 ${otherVersionCount} 条，为防错位已隐藏红线；可点上方「全部版本」回看）。`
                : "暂无批注。划选 PDF 或 LaTeX 中的任意文段即可下划线添加修改意见。"
              : "当前筛选下暂无批注。"}
          </div>
        ) : (
          filtered.map((item, idx) => {
            const matchesCurrent = isSameVersionAnnotation(item, currentBranchId, currentBranchName);
            return (
              <div
                key={item.id}
                className={`paper-anno-card${item.id === activeId ? " is-active" : ""}${item.resolved ? " is-resolved" : ""}${!matchesCurrent ? " is-other-version" : ""}`}
                onClick={() => {
                  if (matchesCurrent) {
                    onJump(item);
                  } else if (item.branchId && onSwitchBranch) {
                    onSwitchBranch(item.branchId);
                  }
                }}
              >
                <div className="paper-anno-card-top">
                  <span className="paper-anno-card-loc">
                    <span className="paper-anno-card-num">#{scopedList.length - idx}</span>
                    {item.branchName && (
                      <span className={`paper-anno-ver-badge${matchesCurrent ? " is-current" : ""}`}>
                        {item.branchName}
                      </span>
                    )}
                    {annotationLocationLabel(item)}
                  </span>
                  <div className="paper-anno-card-actions" onClick={(e) => e.stopPropagation()}>
                    {!matchesCurrent && item.branchId && onSwitchBranch && (
                      <button
                        type="button"
                        className="paper-anno-switch-btn"
                        title={`切换到 ${item.branchName || "该版本"} 查看原位标记`}
                        onClick={() => onSwitchBranch(item.branchId)}
                      >
                        切至{item.branchName || "该版"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="paper-anno-icon-btn"
                      title={item.resolved ? "标记为待改" : "标记为已改"}
                      onClick={() => void onToggleResolved(item)}
                    >
                      {item.resolved ? <RotateCcw size={12} /> : <CheckCircle2 size={12} />}
                    </button>
                    <button
                      type="button"
                      className="paper-anno-icon-btn is-danger"
                      title="删除"
                      onClick={() => void onDelete(item.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div className="paper-anno-card-quote">“{item.quoteText}”</div>
                <div className="paper-anno-card-note">{item.noteText}</div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
