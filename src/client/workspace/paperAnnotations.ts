import { api } from "../api";

export interface AnnotationRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaperAnnotation {
  id: string;
  projectId: string;
  branchId: string;
  branchName: string;
  authorId: string;
  authorName: string;
  sourceKind: "pdf" | "editor";
  pageNumber: number | null;
  rects: AnnotationRect[];
  filePath: string | null;
  startOffset: number | null;
  endOffset: number | null;
  startLine: number | null;
  endLine: number | null;
  quoteText: string;
  noteText: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PopoverAnchor {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface PaperAnnotationDraft {
  sourceKind: "pdf" | "editor";
  quoteText: string;
  anchor: PopoverAnchor;
  pageNumber?: number;
  rects?: AnnotationRect[];
  filePath?: string;
  startOffset?: number;
  endOffset?: number;
  startLine?: number;
  endLine?: number;
}

export async function fetchPaperAnnotations(projectId: string): Promise<PaperAnnotation[]> {
  const data = await api<{ annotations: PaperAnnotation[] }>(`/api/projects/${projectId}/annotations`);
  return data.annotations ?? [];
}

export async function createPaperAnnotation(
  projectId: string,
  payload: {
    branchId?: string;
    sourceKind: "pdf" | "editor";
    quoteText: string;
    noteText: string;
    pageNumber?: number;
    rects?: AnnotationRect[];
    filePath?: string;
    startOffset?: number;
    endOffset?: number;
    startLine?: number;
    endLine?: number;
  }
): Promise<PaperAnnotation> {
  const data = await api<{ annotation: PaperAnnotation }>(`/api/projects/${projectId}/annotations`, {
    method: "POST",
    body: JSON.stringify(payload)
  });
  return data.annotation;
}

export async function updatePaperAnnotation(
  projectId: string,
  annotationId: string,
  patch: { noteText?: string; resolved?: boolean }
): Promise<PaperAnnotation> {
  const data = await api<{ annotation: PaperAnnotation }>(`/api/projects/${projectId}/annotations/${annotationId}`, {
    method: "PATCH",
    body: JSON.stringify(patch)
  });
  return data.annotation;
}

export async function deletePaperAnnotation(projectId: string, annotationId: string): Promise<void> {
  await api<{ ok: boolean }>(`/api/projects/${projectId}/annotations/${annotationId}`, {
    method: "DELETE"
  });
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function closestPageElement(node: Node | null, pdfRoot: HTMLElement): HTMLElement | null {
  let el: Element | null = node instanceof Element ? node : node?.parentElement ?? null;
  while (el && el !== pdfRoot) {
    if (el instanceof HTMLElement && el.classList.contains("page") && el.dataset.pageNumber) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/** Merge fragmented same-line DOM client rects into clean continuous underline segments. */
function mergeLineRects(raw: DOMRect[]): DOMRect[] {
  const sorted = raw
    .filter((r) => r.width >= 2 && r.height >= 2)
    .sort((a, b) => (Math.abs(a.top - b.top) < Math.min(a.height, b.height) * 0.55 ? a.left - b.left : a.top - b.top));

  const merged: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const prevH = prev.bottom - prev.top;
      const sameLine =
        Math.abs((r.top + r.bottom) / 2 - (prev.top + prev.bottom) / 2) <= Math.max(prevH, r.height) * 0.55;
      const closeX = r.left <= prev.right + Math.max(prevH, r.height) * 1.4 && r.right >= prev.left - 4;
      if (sameLine && closeX) {
        prev.left = Math.min(prev.left, r.left);
        prev.top = Math.min(prev.top, r.top);
        prev.right = Math.max(prev.right, r.right);
        prev.bottom = Math.max(prev.bottom, r.bottom);
        continue;
      }
    }
    merged.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }
  return merged.map((m) => new DOMRect(m.left, m.top, m.right - m.left, m.bottom - m.top));
}

/** Extract normalized PDF selection coordinates & screen anchor from a browser Selection inside pdfRoot. */
export function extractPdfSelection(selection: Selection | null, pdfRoot: HTMLElement | null): PaperAnnotationDraft | null {
  if (!selection || !pdfRoot || selection.isCollapsed || selection.rangeCount === 0) return null;
  const quoteText = selection.toString().replace(/\s+/g, " ").trim();
  if (!quoteText) return null;

  const range = selection.getRangeAt(0);
  if (!pdfRoot.contains(range.startContainer) && !pdfRoot.contains(range.endContainer)) return null;

  const pageEl =
    closestPageElement(range.startContainer, pdfRoot) ??
    closestPageElement(range.endContainer, pdfRoot) ??
    closestPageElement(range.commonAncestorContainer, pdfRoot);
  if (!pageEl) return null;

  const pageNumber = Number.parseInt(pageEl.dataset.pageNumber ?? "", 10);
  if (!Number.isFinite(pageNumber) || pageNumber < 1) return null;

  const pageBox = pageEl.getBoundingClientRect();
  if (pageBox.width <= 0 || pageBox.height <= 0) return null;

  const rawRects = Array.from(range.getClientRects()).filter(
    (r) =>
      r.width >= 2 &&
      r.height >= 2 &&
      r.right > pageBox.left &&
      r.left < pageBox.right &&
      r.bottom > pageBox.top &&
      r.top < pageBox.bottom
  );
  const lineRects = mergeLineRects(rawRects);
  if (lineRects.length === 0) return null;

  const rects: AnnotationRect[] = lineRects.slice(0, 60).map((r) => {
    const left = clamp01((r.left - pageBox.left) / pageBox.width);
    const top = clamp01((r.top - pageBox.top) / pageBox.height);
    const right = clamp01((r.right - pageBox.left) / pageBox.width);
    const bottom = clamp01((r.bottom - pageBox.top) / pageBox.height);
    return {
      x: Number(left.toFixed(5)),
      y: Number(top.toFixed(5)),
      w: Number(Math.max(0.002, right - left).toFixed(5)),
      h: Number(Math.max(0.002, bottom - top).toFixed(5))
    };
  });

  const first = lineRects[0]!;
  const last = lineRects[lineRects.length - 1]!;
  const anchor: PopoverAnchor = {
    left: Math.min(...lineRects.map((r) => r.left)),
    right: Math.max(...lineRects.map((r) => r.right)),
    top: first.top,
    bottom: last.bottom
  };

  return {
    sourceKind: "pdf",
    pageNumber,
    rects,
    quoteText: quoteText.slice(0, 4000),
    anchor
  };
}

export function annotationLocationLabel(a: Pick<PaperAnnotation, "sourceKind" | "pageNumber" | "filePath" | "startLine" | "endLine">): string {
  if (a.sourceKind === "pdf" && a.pageNumber) {
    return `PDF 第 ${a.pageNumber} 页`;
  }
  if (a.filePath) {
    const base = a.filePath.split("/").pop() || a.filePath;
    if (a.startLine) {
      return a.endLine && a.endLine !== a.startLine ? `${base} L${a.startLine}-${a.endLine}` : `${base} L${a.startLine}`;
    }
    return base;
  }
  return "批注";
}

export function formatAnnotationsAsMarkdown(annotations: readonly PaperAnnotation[]): string {
  const active = annotations.filter((a) => !a.resolved);
  const list = active.length > 0 ? active : annotations;
  return list
    .map((a, idx) => {
      const loc = annotationLocationLabel(a);
      const ver = a.branchName ? `${a.branchName} · ` : "";
      const quote = a.quoteText.replace(/\s+/g, " ").trim();
      const note = a.noteText.trim();
      return `${idx + 1}. [${ver}${loc}]\n   - 原文：「${quote}」\n   - 修改建议：${note}`;
    })
    .join("\n\n");
}
