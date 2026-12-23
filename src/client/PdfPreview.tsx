import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, LoaderCircle, Minus, Plus, RefreshCw, Search, X } from "lucide-react";
import { acquirePdfDocument, evictPdfDocument, type PdfDocumentLease, type PdfLoadingMode } from "./pdfDocuments";
import { PDF_MIN_ZOOM, PDF_MAX_ZOOM, PdfViewerSession, type PdfFindOptions, type PdfFindQuery, type PdfFindResult, type PdfFitMode, type PdfTarget, type PdfZoomState } from "./pdfViewer";
import { PdfZoomMenu } from "./PdfZoomMenu";
import { PdfOutline } from "./PdfOutline";
import type { PdfOutlineEntry } from "./pdfBookmarks";
import { formatShortcutKey } from "./shortcuts";
import type { PdfViewMemory } from "./pdfViewMemory";
import { extractPdfSelection, type PaperAnnotation, type PaperAnnotationDraft, type PopoverAnchor } from "./workspace/paperAnnotations";

export { evictPdfDocument, preloadPdf, preloadPdfRuntime, type PdfLoadingMode } from "./pdfDocuments";
export type { PdfTarget } from "./pdfViewer";

interface PreviewDocument {
  url: string;
  lease: PdfDocumentLease;
  session: PdfViewerSession | null;
  appliedTarget?: PdfTarget;
}

const pdfFindToggles = [["caseSensitive", "Aa", "matchCase"], ["wholeWord", "ab", "wholeWord"]] as const;

function dispose(document: PreviewDocument | null): void {
  if (!document) return;
  document.session?.destroy();
  document.lease.release();
}

export function PdfPreview({ toolbarHost, url, loadingMode, target, compiling = false, showOutline = true, viewMemory, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange, annotationMode = false, annotations = [], draftAnnotation = null, activeAnnotationId = null, focusPdfPage = null, onAnnotationSelect, onAnnotationClick }: {
  url: string;
  toolbarHost?: HTMLDivElement | null;
  loadingMode: PdfLoadingMode;
  target: PdfTarget | null;
  compiling?: boolean;
  showOutline?: boolean;
  viewMemory?: PdfViewMemory;
  onViewportLocation: (page: number, x: number, y: number) => void;
  onDoubleClickLocation?: (page: number, x: number, y: number) => void;
  onDisplayedUrlChange?: (url: string) => void;
  annotationMode?: boolean;
  annotations?: readonly PaperAnnotation[];
  draftAnnotation?: PaperAnnotationDraft | null;
  activeAnnotationId?: string | null;
  focusPdfPage?: { page: number; nonce: number } | null;
  onAnnotationSelect?: (draft: PaperAnnotationDraft) => void;
  onAnnotationClick?: (annotation: PaperAnnotation, anchor: PopoverAnchor) => void;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const displayed = useRef<PreviewDocument | null>(null);
  const pending = useRef<PreviewDocument | null>(null);
  const [displayedUrl, setDisplayedUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [scale, setScale] = useState<PdfZoomState>(() => {
    const saved = viewMemory?.read();
    return saved ? { zoom: saved.zoom, fitMode: saved.fitMode } : { zoom: 100, fitMode: "width" };
  });
  const { zoom, fitMode } = scale;
  const [pagination, setPagination] = useState({ page: 0, totalPages: 0 });
  const [outline, setOutline] = useState<{ owner: PreviewDocument; entries: readonly PdfOutlineEntry[]; activeId: number | null } | null>(null);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const findId = useId();
  const findTrigger = useRef<HTMLButtonElement>(null);
  const findBar = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findOrigin = useRef<HTMLElement | null>(null);
  const composingFind = useRef(false);
  const findQuery = useRef<PdfFindQuery | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findDraft, setFindDraft] = useState("");
  const [findOptions, setFindOptions] = useState<PdfFindOptions>({ caseSensitive: false, wholeWord: false });
  const [findResult, setFindResult] = useState<PdfFindResult | null>(null);
  const [touchPendingDraft, setTouchPendingDraft] = useState<PaperAnnotationDraft | null>(null);
  const latest = useRef({ url, target, scale, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange });
  latest.current = { url, target, scale, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange };

  useEffect(() => {
    let cancelled = false;
    const entry: PreviewDocument = { url, lease: acquirePdfDocument(url, loadingMode), session: null };
    pending.current = entry;
    setError(false);
    setLoading(true);
    const fail = () => {
      if (cancelled || (pending.current !== entry && displayed.current !== entry)) return;
      if (pending.current === entry) { pending.current = null; dispose(entry); }
      setError(true);
      setLoading(false);
    };
    void entry.lease.promise.then((document) => {
      if (cancelled || pending.current !== entry || !host.current) return;
      entry.session = new PdfViewerSession(host.current, document, {
        onReady: () => {
          if (cancelled || pending.current !== entry) return;
          const previous = displayed.current;
          pending.current = null;
          displayed.current = entry;
          entry.session?.show();
          setOutline(null);
          setFindResult(null);
          if (entry.session) {
            const pageState = entry.session.pageState();
            setPagination(pageState);
            latest.current.scale = entry.session.zoomState();
            setScale(latest.current.scale);
            viewMemory?.remember({ page: pageState.page, ...latest.current.scale });
            if (entry.appliedTarget) viewMemory?.visitTarget(entry.appliedTarget);
            if (findQuery.current) entry.session.findText(findQuery.current);
          }
          setPageInput(null);
          setDisplayedUrl(url);
          setLoading(false);
          setError(false);
          latest.current.onDisplayedUrlChange?.(url);
          dispose(previous);
        },
        onError: fail,
        onPageChange: (page, totalPages) => {
          if (displayed.current !== entry) return;
          setPagination({ page, totalPages });
          viewMemory?.remember({ page });
        },
        onTargetApplied: (appliedTarget) => {
          entry.appliedTarget = appliedTarget;
          if (displayed.current === entry) viewMemory?.visitTarget(appliedTarget);
        },
        onFindResult: (result) => {
          if (displayed.current === entry && findQuery.current) setFindResult(result);
        },
        onOutline: (entries, activeId) => {
          if (displayed.current === entry) setOutline({ owner: entry, entries, activeId });
        },
        onZoom: (value, mode = null) => {
          // The old PDF remains interactive while its replacement paints.
          // Carry its zoom forward without accepting stale SyncTeX positions.
          if (displayed.current !== entry) return;
          const nextScale = { zoom: value, fitMode: mode };
          latest.current.scale = nextScale;
          viewMemory?.remember(nextScale);
          setScale((current) => current.zoom === value && current.fitMode === mode ? current : nextScale);
        },
        onLocation: ({ page, x, y }) => {
          if (displayed.current === entry && latest.current.url === entry.url) {
            latest.current.onViewportLocation(page, x, y);
          }
        },
        onDoubleClick: ({ page, x, y }) => {
          if (displayed.current === entry && latest.current.url === entry.url) {
            latest.current.onDoubleClickLocation?.(page, x, y);
          }
        }
      }, {
        ...latest.current.scale,
        page: viewMemory?.read().page,
        location: displayed.current?.session?.location(),
        target: latest.current.target && viewMemory?.hasVisitedTarget(latest.current.target) ? null : latest.current.target
      });
    }).catch(fail);
    return () => {
      cancelled = true;
      if (pending.current === entry) { pending.current = null; dispose(entry); }
      // Keep the displayed document alive while the next request/render starts.
    };
  }, [url, loadingMode, retry, viewMemory]);

  useEffect(() => {
    displayed.current?.session?.setZoom(zoom, fitMode);
    pending.current?.session?.setZoom(zoom, fitMode);
  }, [zoom, fitMode]);

  useEffect(() => {
    if (target && viewMemory?.hasVisitedTarget(target)) return;
    if (displayed.current?.url === url) displayed.current.session?.showTarget(target);
    if (pending.current?.url === url) pending.current.session?.showTarget(target);
  }, [url, target?.nonce, viewMemory]);

  const latestAnno = useRef({
    annotationMode,
    annotations,
    draftAnnotation,
    activeAnnotationId,
    onAnnotationSelect,
    onAnnotationClick
  });
  latestAnno.current = {
    annotationMode,
    annotations,
    draftAnnotation,
    activeAnnotationId,
    onAnnotationSelect,
    onAnnotationClick
  };

  useEffect(() => {
    if (!focusPdfPage) return;
    displayed.current?.session?.goToPage(focusPdfPage.page);
  }, [focusPdfPage?.nonce]);

  // Paint persistent red underlines & pins onto every rendered PDF.js page (survives zoom & virtualized scrolling).
  useEffect(() => {
    const root = host.current;
    if (!root) return;
    let rafId = 0;

    const paintLayers = () => {
      rafId = 0;
      const { annotations: items, draftAnnotation: draft, activeAnnotationId: activeId } = latestAnno.current;
      const pdfItems = items.filter((a) => a.sourceKind === "pdf" && a.pageNumber !== null && a.rects.length > 0);
      const pages = root.querySelectorAll<HTMLElement>(".pdfViewer .page[data-page-number]");
      pages.forEach((pageEl) => {
        const pageNum = Number.parseInt(pageEl.dataset.pageNumber ?? "", 10);
        if (!Number.isFinite(pageNum)) return;
        const pageItems = pdfItems.filter((a) => a.pageNumber === pageNum);
        const pageDraft = draft && draft.sourceKind === "pdf" && draft.pageNumber === pageNum && draft.rects?.length ? draft : null;

        let layer = pageEl.querySelector<HTMLDivElement>(":scope > .pdf-annotation-layer");
        if (pageItems.length === 0 && !pageDraft) {
          if (layer) layer.remove();
          return;
        }
        if (!layer) {
          layer = document.createElement("div");
          layer.className = "pdf-annotation-layer";
          pageEl.appendChild(layer);
        }

        const sig = JSON.stringify({
          activeId,
          items: pageItems.map((a) => [a.id, a.resolved, a.rects]),
          draft: pageDraft?.rects ?? null
        });
        if (layer.dataset.annoSig === sig) return;
        layer.dataset.annoSig = sig;
        layer.innerHTML = "";

        for (const item of pageItems) {
          const itemIndex = items.findIndex((x) => x.id === item.id);
          const badgeNum = itemIndex >= 0 ? items.length - itemIndex : 1;
          item.rects.forEach((r, rIdx) => {
            const mark = document.createElement("span");
            mark.className = "pdf-anno-mark"
              + (item.resolved ? " is-resolved" : "")
              + (item.id === activeId ? " is-active" : "");
            mark.dataset.annoId = item.id;
            mark.style.left = `${r.x * 100}%`;
            mark.style.top = `${r.y * 100}%`;
            mark.style.width = `${r.w * 100}%`;
            mark.style.height = `${r.h * 100}%`;
            layer!.appendChild(mark);

            if (rIdx === item.rects.length - 1) {
              const pin = document.createElement("button");
              pin.type = "button";
              pin.className = "pdf-anno-pin"
                + (item.resolved ? " is-resolved" : "")
                + (item.id === activeId ? " is-active" : "");
              pin.dataset.annoId = item.id;
              pin.title = `批注 #${badgeNum}：${item.noteText.slice(0, 60)}`;
              pin.textContent = String(badgeNum);
              pin.style.left = `min(calc(${(r.x + r.w) * 100}% + 2px), calc(100% - 18px))`;
              pin.style.top = `${Math.max(0, r.y * 100)}%`;
              pin.addEventListener("mousedown", (ev) => { ev.stopPropagation(); });
              pin.addEventListener("click", (ev) => {
                ev.stopPropagation();
                const box = pin.getBoundingClientRect();
                latestAnno.current.onAnnotationClick?.(item, {
                  left: box.left, right: box.right, top: box.top, bottom: box.bottom
                });
              });
              layer!.appendChild(pin);
            }
          });
        }

        if (pageDraft && pageDraft.rects) {
          for (const r of pageDraft.rects) {
            const mark = document.createElement("span");
            mark.className = "pdf-anno-mark is-draft";
            mark.style.left = `${r.x * 100}%`;
            mark.style.top = `${r.y * 100}%`;
            mark.style.width = `${r.w * 100}%`;
            mark.style.height = `${r.h * 100}%`;
            layer.appendChild(mark);
          }
        }
      });
    };

    const schedulePaint = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(paintLayers);
    };

    paintLayers();
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const targetEl = m.target instanceof Element ? m.target : m.target.parentElement;
        if (targetEl?.closest(".pdf-annotation-layer")) continue;
        schedulePaint();
        break;
      }
    });
    observer.observe(root, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [annotations, draftAnnotation, activeAnnotationId, displayedUrl, zoom, fitMode, pagination.page]);

  // Capture PDF text drag-selection in Annotation Mode, and click-to-inspect on saved red underlines.
  useEffect(() => {
    const root = host.current;
    if (!root) return;

    const handleMouseUp = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      if (targetEl?.closest(".pdf-anno-pin")) return;

      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        if (!latestAnno.current.annotationMode) return;
        const draft = extractPdfSelection(sel, root);
        if (draft) {
          sel.removeAllRanges();
          latestAnno.current.onAnnotationSelect?.(draft);
        }
        return;
      }

      // Collapsed click: check if user clicked directly over any saved red underline mark.
      const marks = root.querySelectorAll<HTMLElement>(".pdf-anno-mark[data-anno-id]");
      for (const mark of marks) {
        const box = mark.getBoundingClientRect();
        if (
          event.clientX >= box.left - 2 &&
          event.clientX <= box.right + 2 &&
          event.clientY >= box.top - 2 &&
          event.clientY <= box.bottom + 4
        ) {
          const id = mark.dataset.annoId;
          const found = latestAnno.current.annotations.find((a) => a.id === id);
          if (found) {
            latestAnno.current.onAnnotationClick?.(found, {
              left: box.left, right: box.right, top: box.top, bottom: box.bottom
            });
          }
          break;
        }
      }
    };

    const handleSelectionChange = () => {
      if (!latestAnno.current.annotationMode) {
        setTouchPendingDraft(null);
        return;
      }
      const isCoarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
      if (!isCoarse) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setTouchPendingDraft(null);
        return;
      }
      const draft = extractPdfSelection(sel, root);
      setTouchPendingDraft(draft);
    };

    root.addEventListener("mouseup", handleMouseUp);
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      root.removeEventListener("mouseup", handleMouseUp);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);

  useEffect(() => {
    if (!annotationMode) setTouchPendingDraft(null);
  }, [annotationMode]);

  useEffect(() => () => {
    dispose(pending.current);
    dispose(displayed.current);
    pending.current = displayed.current = null;
    latest.current.onDisplayedUrlChange?.("");
  }, []);

  const retryDocument = () => {
    evictPdfDocument(url, loadingMode);
    setRetry((value) => value + 1);
  };
  const selectZoom = (value: number, mode: PdfFitMode) => {
    latest.current.scale = { zoom: value, fitMode: mode };
    viewMemory?.remember(latest.current.scale);
    setScale(latest.current.scale);
  };
  const changeZoom = (difference: number) => selectZoom(Math.max(Math.min(PDF_MIN_ZOOM, zoom), Math.min(PDF_MAX_ZOOM, zoom + difference)), null);
  const changePage = (difference: number) => {
    const session = displayed.current?.session;
    if (!session) return;
    setPageInput(null);
    session.goToPage(session.pageState().page + difference);
  };
  const commitPage = () => {
    if (pageInput !== null && /^\d+$/.test(pageInput.trim())) displayed.current?.session?.goToPage(Number(pageInput.trim()));
    setPageInput(null);
  };

  const openFind = (origin: HTMLElement | null) => {
    if (findOpen) {
      findInput.current?.focus({ preventScroll: true });
      findInput.current?.select();
      return;
    }
    findOrigin.current = origin;
    setFindOpen(true);
  };
  const closeFind = () => {
    if (findBar.current?.contains(document.activeElement)) {
      const origin = findOrigin.current;
      const focus = origin?.isConnected ? origin : findTrigger.current;
      focus?.focus({ preventScroll: true });
    }
    findOrigin.current = null;
    composingFind.current = false;
    findQuery.current = null;
    displayed.current?.session?.clearFind();
    setFindDraft("");
    setFindResult(null);
    setFindOpen(false);
  };
  const updateFind = (value: string, options = findOptions) => {
    setFindDraft(value);
    if (composingFind.current) return;
    const text = value.trim();
    const previous = findQuery.current;
    if (text === (previous?.text ?? "") && (!previous || (previous.caseSensitive === options.caseSensitive && previous.wholeWord === options.wholeWord))) return;
    const query = text ? { text, ...options } : null;
    findQuery.current = query;
    setFindResult(null);
    const session = displayed.current?.session;
    if (query) session?.findText(query);
    else session?.clearFind();
  };
  const stepFind = (direction: "next" | "previous") => {
    if (findQuery.current) displayed.current?.session?.findText(findQuery.current, direction);
  };
  const findKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // React can bubble events from portalled controls that aren't in this PDF.
    if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingFind.current) return;
    if (pagination.totalPages && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      openFind(event.target instanceof HTMLElement ? event.target : null);
    } else if (findOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  };
  const hasFindQuery = findDraft.trim() === findQuery.current?.text;
  const matches = hasFindQuery ? findResult : null;
  const findLabel = t("editor.pdfFind.label");

  const toolbar = <div className="pdf-toolbar" role="toolbar" aria-label={t("editor.pdfControls")}>
      <div className="pdf-page-controls">
        <button type="button" disabled={pagination.page <= 1} title={t("editor.pdfPreviousPage")} aria-label={t("editor.pdfPreviousPage")} onClick={() => changePage(-1)}><ChevronUp size={14} /></button>
        <button type="button" disabled={!pagination.totalPages || pagination.page >= pagination.totalPages} title={t("editor.pdfNextPage")} aria-label={t("editor.pdfNextPage")} onClick={() => changePage(1)}><ChevronDown size={14} /></button>
        <input className="pdf-page-input" type="text" inputMode="numeric" aria-label={t("editor.pdfPageNumber")} placeholder="—" disabled={!pagination.totalPages}
          style={{ width: `${Math.max(2, String(pagination.totalPages).length) + 1}ch` }}
          value={pageInput ?? (pagination.totalPages ? String(pagination.page) : "")}
          onChange={(event) => setPageInput(event.target.value)} onBlur={commitPage}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); commitPage(); }
            else if (event.key === "Escape") { event.preventDefault(); setPageInput(null); }
          }} />
        <span className="pdf-page-total">/ {pagination.totalPages || "—"}</span>
      </div>
      <div className="pdf-zoom-controls">
        <button disabled={zoom <= PDF_MIN_ZOOM} title={t("editor.pdfZoomOut")} aria-label={t("editor.pdfZoomOut")} onClick={() => changeZoom(-10)}><Minus size={14} /></button>
        <PdfZoomMenu zoom={zoom} fitMode={fitMode} onChange={selectZoom} />
        <button disabled={zoom >= PDF_MAX_ZOOM} title={t("editor.pdfZoomIn")} aria-label={t("editor.pdfZoomIn")} onClick={() => changeZoom(10)}><Plus size={14} /></button>
      </div>
      <button type="button" ref={findTrigger} className="pdf-find-trigger" disabled={!pagination.totalPages} aria-label={findLabel}
        title={`${findLabel} (${formatShortcutKey("F")})`} aria-expanded={findOpen} aria-controls={findOpen ? findId : undefined}
        onClick={(event) => findOpen ? closeFind() : openFind(event.currentTarget)}><Search size={15} aria-hidden="true" /></button>
      {showOutline && outline?.entries.length && stage.current ? <PdfOutline key={displayedUrl} stage={stage.current} entries={outline.entries} activeId={outline.activeId}
        onSelect={(id) => { if (displayed.current === outline.owner) void outline.owner.session?.goToOutline(id); }} /> : null}
    </div>;
  return <div className="pdf-viewer" onKeyDown={findKeyDown}>
    {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar}
    {findOpen && <div className="pdf-find-bar" id={findId} ref={findBar} role="search" aria-label={findLabel}>
      <div className="pdf-find-field" data-no-results={matches?.total === 0 ? "true" : undefined}>
        <input ref={findInput} autoFocus type="text" inputMode="search" enterKeyHint="search" autoComplete="off" spellCheck={false}
          aria-label={findLabel} placeholder={t("editor.pdfFind.placeholder")} value={findDraft}
          onChange={(event) => updateFind(event.currentTarget.value)}
          onCompositionStart={() => { composingFind.current = true; }}
          onCompositionEnd={(event) => { composingFind.current = false; updateFind(event.currentTarget.value); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingFind.current) return;
            event.preventDefault();
            stepFind(event.shiftKey ? "previous" : "next");
          }} />
        <div className="pdf-find-tools">
          {pdfFindToggles.map(([option, symbol, labelKey]) => {
            const label = t(`editor.search.${labelKey}`);
            return <button type="button" key={option} name={option} aria-label={label} title={label}
              aria-pressed={findOptions[option]} onClick={() => {
                const options = { ...findOptions, [option]: !findOptions[option] };
                setFindOptions(options);
                updateFind(findDraft, options);
              }}>{symbol}</button>;
          })}
          <span className="pdf-find-status" role="status">
            {hasFindQuery && (matches ? matches.total > 0 ? <>
              <span aria-hidden="true">{matches.current} / {matches.total}</span>
              <span className="sr-only">{t("editor.pdfFind.position", { current: matches.current, total: matches.total })}</span>
            </> : t("editor.search.noMatches") : t("editor.pdfFind.searching"))}
          </span>
        </div>
      </div>
      <div className="pdf-find-actions">
        <button type="button" disabled={!matches?.total} aria-label={t("editor.pdfFind.previous")} title={`${t("editor.pdfFind.previous")} (Shift+Enter)`}
          onClick={() => stepFind("previous")}><ChevronUp size={15} aria-hidden="true" /></button>
        <button type="button" disabled={!matches?.total} aria-label={t("editor.pdfFind.next")} title={`${t("editor.pdfFind.next")} (Enter)`}
          onClick={() => stepFind("next")}><ChevronDown size={15} aria-hidden="true" /></button>
        <button type="button" aria-label={t("editor.pdfFind.close")} title={`${t("editor.pdfFind.close")} (Esc)`} onClick={closeFind}><X size={15} aria-hidden="true" /></button>
      </div>
    </div>}
    <div className="pdf-stage" ref={stage}>
      <div className="pdf-pages" ref={host} />
      {!displayedUrl && <div className="pdf-initial-state">
        {error ? <div className="preview-empty"><strong>{t("editor.pdfLoadFailed")}</strong><button type="button" onClick={retryDocument}><RefreshCw size={14} />{t("common.retry")}</button></div> :
          <div className="pdf-loading" role="status" aria-live="polite"><LoaderCircle className="spin" size={24} /><span>{t("editor.loadingPdf")}</span></div>}
      </div>}
      {compiling && <div className="pdf-compiling-overlay" role="status" aria-live="polite"><LoaderCircle className="spin" size={16} /><span>{t("editor.compiling")}</span></div>}
      {loading && displayedUrl && !compiling && <div className="pdf-loading-overlay" role="status" aria-live="polite"><LoaderCircle className="spin" size={16} /><span>{t("editor.loadingPdf")}</span></div>}
      {touchPendingDraft && annotationMode && (
        <button
          type="button"
          className="pdf-mobile-anno-confirm"
          onClick={(e) => {
            e.stopPropagation();
            const chosen = touchPendingDraft;
            setTouchPendingDraft(null);
            window.getSelection()?.removeAllRanges();
            latestAnno.current.onAnnotationSelect?.(chosen);
          }}
        >
          红线下划并批注选中内容
        </button>
      )}
      {error && displayedUrl && <div className="pdf-load-error-overlay" role="status" aria-live="polite"><span>{t("editor.pdfLoadFailed")}</span><button type="button" onClick={retryDocument}><RefreshCw size={13} />{t("common.retry")}</button></div>}
    </div>
  </div>;
}
