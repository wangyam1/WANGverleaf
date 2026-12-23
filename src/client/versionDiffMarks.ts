import { StateEffect, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { cleanupSemantic, makeDiff, type Diff } from "@sanity/diff-match-patch";
import { makeLineDiff } from "./lineDiff";

export interface VersionDiffConfig {
  enabled: boolean;
  baseContent: string | null;
  baseLabel: string;
}

export const setVersionDiff = StateEffect.define<VersionDiffConfig | null>();

class DeletedLinesWidget extends WidgetType {
  constructor(
    private readonly deletedText: string,
    private readonly lineCount: number,
    private readonly baseLabel: string
  ) {
    super();
  }

  override get estimatedHeight(): number {
    return 26;
  }

  eq(other: DeletedLinesWidget): boolean {
    return other.deletedText === this.deletedText && other.baseLabel === this.baseLabel;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-vdiff-deleted-widget";

    const header = document.createElement("button");
    header.type = "button";
    header.className = "cm-vdiff-deleted-toggle";
    header.textContent = `− 相比 ${this.baseLabel} 删除了 ${this.lineCount} 行（点击展开原文）`;

    const pre = document.createElement("pre");
    pre.className = "cm-vdiff-deleted-code";
    pre.hidden = true;
    const trimmed = this.deletedText.endsWith("\n") ? this.deletedText.slice(0, -1) : this.deletedText;
    pre.textContent = trimmed.split("\n").map((line) => `- ${line}`).join("\n");

    header.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    header.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const willShow = pre.hidden;
      pre.hidden = !willShow;
      header.textContent = willShow
        ? `− 相比 ${this.baseLabel} 删除了 ${this.lineCount} 行（点击收起）`
        : `− 相比 ${this.baseLabel} 删除了 ${this.lineCount} 行（点击展开原文）`;
      view.requestMeasure();
    });

    wrapper.append(header, pre);
    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const addedLineDeco = Decoration.line({ class: "cm-vdiff-line-added" });
const modifiedLineDeco = Decoration.line({ class: "cm-vdiff-line-modified" });
const inlineAddedDeco = Decoration.mark({ class: "cm-vdiff-inline-added" });

const TOKEN_RE = /(\\[a-zA-Z@]+|\\[^a-zA-Z\s]|\d+(?:\.\d+)?|[A-Za-z0-9_]+|[\u3400-\u9fff\uf900-\ufaff]|[ \t]+|[^\s])/g;
const PURE_SPACE_RE = /^[ \t]+$/;
const CONTENT_CHAR_RE = /[A-Za-z0-9\u3400-\u9fff\uf900-\ufaff]/;
const SHORT_BRIDGE_RE = /^[\s,.;:/\\\-()[\]{}&$~]+$/;
const TRIVIAL_EQUAL_LINE_RE = /^\s*(?:\\(?:toprule|midrule|bottomrule|hline|cline\{[^}]*\}|centering|raggedright|raggedleft|smallskip|medskip|bigskip|noindent|par|begin\{[^}]+\}|end\{[^}]+\})|[{}])?\s*$/;

const LATEX_WRAPPER_CMDS = new Set([
  "\\textbf", "\\textit", "\\emph", "\\texttt", "\\text", "\\textrm", "\\textsf", "\\textsc",
  "\\mathrm", "\\mathbf", "\\mathcal", "\\mathbb", "\\mathit", "\\boldsymbol",
  "\\multicolumn", "\\multirow", "\\rowcolor", "\\cellcolor", "\\color", "\\textcolor",
  "\\tmark", "\\hspace", "\\vspace", "\\to", "\\rightarrow", "\\quad", "\\qquad",
  "\\footnotesize", "\\scriptsize", "\\small", "\\normalsize", "\\large",
  "\\toprule", "\\midrule", "\\bottomrule", "\\hline", "\\centering",
  "\\begin", "\\end", "\\item"
]);

const SURROGATE_START = 0xd800;
const SURROGATE_COUNT = 0x800;
const MAX_TOKEN_ID = 0xffff - SURROGATE_COUNT;
const LINE_SIMILARITY_THRESHOLD = 0.45;
const MAX_INLINE_COVERAGE = 0.78;

function countTextLines(text: string): number {
  if (!text) return 0;
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

function splitChunkLines(text: string): string[] {
  if (!text) return [];
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
}

function tokenizeLine(line: string): string[] {
  return line.match(TOKEN_RE) ?? [];
}

function isContentToken(token: string): boolean {
  if (PURE_SPACE_RE.test(token)) return false;
  if (token.startsWith("\\")) {
    return token.length > 2 && !LATEX_WRAPPER_CMDS.has(token);
  }
  return CONTENT_CHAR_RE.test(token);
}

interface ContentProfile {
  counts: Map<string, number>;
  totalWeight: number;
}

function buildContentProfile(line: string): ContentProfile {
  const counts = new Map<string, number>();
  let totalWeight = 0;
  for (const token of tokenizeLine(line)) {
    if (!isContentToken(token)) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
    totalWeight += token.length;
  }
  return { counts, totalWeight };
}

function profileSimilarity(a: ContentProfile, b: ContentProfile): number {
  if (a.totalWeight === 0 || b.totalWeight === 0) return 0;
  let overlap = 0;
  const [smaller, larger] = a.counts.size <= b.counts.size ? [a.counts, b.counts] : [b.counts, a.counts];
  for (const [tok, count] of smaller) {
    const other = larger.get(tok);
    if (other) overlap += Math.min(count, other) * tok.length;
  }
  return (2 * overlap) / (a.totalWeight + b.totalWeight);
}

function isTrivialEqualChunk(text: string): boolean {
  const lines = splitChunkLines(text);
  if (lines.length === 0 || lines.length > 2) return false;
  return lines.every((line) => TRIVIAL_EQUAL_LINE_RE.test(line));
}

function coalesceDiffs(rawDiffs: Diff[]): Diff[] {
  if (rawDiffs.length <= 2) return rawDiffs;
  const expanded: Diff[] = [];
  for (let i = 0; i < rawDiffs.length; i++) {
    const [op, text] = rawDiffs[i];
    if (op === 0 && i > 0 && i < rawDiffs.length - 1 && isTrivialEqualChunk(text)) {
      const prevOp = rawDiffs[i - 1][0];
      const nextOp = rawDiffs[i + 1][0];
      if (prevOp !== 0 && nextOp !== 0) {
        expanded.push([-1, text], [1, text]);
        continue;
      }
    }
    expanded.push([op, text]);
  }

  const merged: Diff[] = [];
  let delBuf = "";
  let insBuf = "";
  const flush = () => {
    if (delBuf) {
      merged.push([-1, delBuf]);
      delBuf = "";
    }
    if (insBuf) {
      merged.push([1, insBuf]);
      insBuf = "";
    }
  };

  for (const [op, text] of expanded) {
    if (op === 0) {
      flush();
      const prev = merged[merged.length - 1];
      if (prev && prev[0] === 0) prev[1] += text;
      else merged.push([0, text]);
    } else if (op === -1) {
      delBuf += text;
    } else {
      insBuf += text;
    }
  }
  flush();
  return merged;
}

/**
 * Order-preserving line pairing inside a replacement hunk.
 * Returns a map from newLine index -> matched oldLine index (only when similarity >= threshold).
 */
function pairReplacementLines(oldLines: string[], newLines: string[]): Map<number, number> {
  const m = oldLines.length;
  const n = newLines.length;
  const matches = new Map<number, number>();
  if (m === 0 || n === 0) return matches;

  const oldProfiles = oldLines.map(buildContentProfile);
  const newProfiles = newLines.map(buildContentProfile);

  if (m * n <= 900) {
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    const simCache: number[][] = Array.from({ length: m }, (_, i) =>
      Array.from({ length: n }, (_, j) => profileSimilarity(oldProfiles[i], newProfiles[j]))
    );
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        let best = Math.max(dp[i - 1][j], dp[i][j - 1]);
        const sim = simCache[i - 1][j - 1];
        if (sim >= LINE_SIMILARITY_THRESHOLD) {
          const cand = dp[i - 1][j - 1] + sim;
          if (cand > best) best = cand;
        }
        dp[i][j] = best;
      }
    }
    let i = m;
    let j = n;
    while (i > 0 && j > 0) {
      const sim = simCache[i - 1][j - 1];
      if (sim >= LINE_SIMILARITY_THRESHOLD && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + sim)) < 1e-9) {
        matches.set(j - 1, i - 1);
        i--;
        j--;
      } else if (dp[i - 1][j] >= dp[i][j - 1]) {
        i--;
      } else {
        j--;
      }
    }
    return matches;
  }

  let oldCursor = 0;
  for (let j = 0; j < n && oldCursor < m; j++) {
    const limit = Math.min(m, oldCursor + 8);
    let bestIdx = -1;
    let bestSim = LINE_SIMILARITY_THRESHOLD;
    for (let i = oldCursor; i < limit; i++) {
      const sim = profileSimilarity(oldProfiles[i], newProfiles[j]);
      if (sim >= bestSim) {
        bestSim = sim;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      matches.set(j, bestIdx);
      oldCursor = bestIdx + 1;
    }
  }
  return matches;
}

function computeTokenInlineSpans(oldLine: string, newLine: string): Array<[number, number]> {
  if (!newLine || oldLine === newLine || oldLine.length + newLine.length > 24_000) return [];
  const oldTokens = tokenizeLine(oldLine);
  const newTokens = tokenizeLine(newLine);
  if (newTokens.length === 0) return [];

  const vocab: string[] = [""];
  const tokenToChar = new Map<string, string>();
  const encode = (tokens: string[]): string | null => {
    const out: string[] = [];
    for (const tok of tokens) {
      let ch = tokenToChar.get(tok);
      if (ch === undefined) {
        const id = vocab.length;
        if (id >= MAX_TOKEN_ID) return null;
        ch = String.fromCharCode(id < SURROGATE_START ? id : id + SURROGATE_COUNT);
        vocab.push(tok);
        tokenToChar.set(tok, ch);
      }
      out.push(ch);
    }
    return out.join("");
  };

  const oldEnc = encode(oldTokens);
  const newEnc = encode(newTokens);
  if (oldEnc === null || newEnc === null) return [];

  const diffs = cleanupSemantic(makeDiff(oldEnc, newEnc, { checkLines: false, timeout: 0.1 }));
  const rawSpans: Array<[number, number]> = [];
  let cursor = 0;

  for (const [op, encoded] of diffs) {
    if (op === -1) continue;
    let segLen = 0;
    for (let k = 0; k < encoded.length; k++) {
      const code = encoded.charCodeAt(k);
      const id = code < SURROGATE_START ? code : code - SURROGATE_COUNT;
      segLen += vocab[id]!.length;
    }
    if (op === 1 && segLen > 0) {
      rawSpans.push([cursor, cursor + segLen]);
    }
    cursor += segLen;
  }

  if (rawSpans.length === 0) return [];

  const merged: Array<[number, number]> = [];
  for (const [start, end] of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && start - prev[1] <= 3 && SHORT_BRIDGE_RE.test(newLine.slice(prev[1], start))) {
      prev[1] = end;
    } else {
      merged.push([start, end]);
    }
  }

  const cleaned: Array<[number, number]> = [];
  let highlightedVisibleChars = 0;
  for (let [s, e] of merged) {
    while (s < e && (newLine[s] === " " || newLine[s] === "\t")) s++;
    while (e > s && (newLine[e - 1] === " " || newLine[e - 1] === "\t")) e--;
    if (e > s) {
      cleaned.push([s, e]);
      highlightedVisibleChars += newLine.slice(s, e).replace(/\s+/g, "").length;
    }
  }

  const totalVisibleChars = newLine.replace(/\s+/g, "").length;
  if (totalVisibleChars > 0 && highlightedVisibleChars / totalVisibleChars > MAX_INLINE_COVERAGE) {
    return [];
  }
  return cleaned;
}

export function buildVersionDiffDecorations(state: EditorState, config: VersionDiffConfig | null): DecorationSet {
  if (!config || !config.enabled || config.baseContent === null) return Decoration.none;
  const currentText = state.doc.toString();
  const normalizedBase = config.baseContent.replace(/\r\n?/g, "\n");
  if (currentText === normalizedBase) return Decoration.none;
  if (currentText.length > 400_000 || normalizedBase.length > 400_000) return Decoration.none;

  const diffs = coalesceDiffs(makeLineDiff(normalizedBase, currentText));
  const ranges: Range<Decoration>[] = [];
  const docLength = state.doc.length;
  let pos = 0;

  const markLineRange = (fromOffset: number, toOffset: number, deco: Decoration): void => {
    const safeFrom = Math.max(0, Math.min(fromOffset, docLength));
    const safeTo = Math.max(safeFrom, Math.min(toOffset, docLength));
    let line = state.doc.lineAt(safeFrom);
    while (true) {
      ranges.push(deco.range(line.from));
      if (line.to >= safeTo || line.number >= state.doc.lines) break;
      const nextFrom = line.to + 1;
      if (nextFrom >= safeTo) break;
      line = state.doc.line(line.number + 1);
    }
  };

  for (let i = 0; i < diffs.length; i++) {
    const [op, chunk] = diffs[i];
    if (op === 0) {
      pos += chunk.length;
      continue;
    }
    if (op === -1) {
      const next = diffs[i + 1];
      if (next && next[0] === 1) {
        const deletedText = chunk;
        const insertedText = next[1];
        const hunkStart = pos;
        const hunkEnd = pos + insertedText.length;

        const safeAnchor = Math.max(0, Math.min(hunkStart, docLength));
        const anchorLine = state.doc.lineAt(safeAnchor);
        ranges.push(
          Decoration.widget({
            widget: new DeletedLinesWidget(deletedText, countTextLines(deletedText), config.baseLabel),
            side: -1,
            block: true
          }).range(anchorLine.from)
        );

        const oldLines = splitChunkLines(deletedText);
        const newLines = splitChunkLines(insertedText);
        const paired = pairReplacementLines(oldLines, newLines);

        let lineOffset = hunkStart;
        for (let j = 0; j < newLines.length; j++) {
          const newLineText = newLines[j];
          const safeLineStart = Math.max(0, Math.min(lineOffset, docLength));
          const docLine = state.doc.lineAt(safeLineStart);
          const matchedOldIdx = paired.get(j);
          if (matchedOldIdx !== undefined) {
            ranges.push(modifiedLineDeco.range(docLine.from));
            const spans = computeTokenInlineSpans(oldLines[matchedOldIdx], newLineText);
            for (const [s, e] of spans) {
              const markFrom = Math.max(docLine.from, Math.min(docLine.from + s, docLine.to));
              const markTo = Math.max(markFrom, Math.min(docLine.from + e, docLine.to));
              if (markTo > markFrom) {
                ranges.push(inlineAddedDeco.range(markFrom, markTo));
              }
            }
          } else {
            ranges.push(addedLineDeco.range(docLine.from));
          }
          lineOffset += newLineText.length + 1;
        }

        pos = hunkEnd;
        i += 1;
      } else {
        const atEof = pos >= docLength && docLength > 0;
        const safeAnchor = Math.max(0, Math.min(pos, docLength));
        const anchorPos = atEof ? docLength : state.doc.lineAt(safeAnchor).from;
        ranges.push(
          Decoration.widget({
            widget: new DeletedLinesWidget(chunk, countTextLines(chunk), config.baseLabel),
            side: atEof ? 1 : -1,
            block: true
          }).range(anchorPos)
        );
      }
      continue;
    }
    if (op === 1) {
      const hunkStart = pos;
      const hunkEnd = pos + chunk.length;
      markLineRange(hunkStart, hunkEnd, addedLineDeco);
      pos = hunkEnd;
    }
  }

  return Decoration.set(ranges, true);
}

interface VersionDiffFieldState {
  config: VersionDiffConfig | null;
  decorations: DecorationSet;
}

export const versionDiffMarks = StateField.define<VersionDiffFieldState>({
  create: () => ({ config: null, decorations: Decoration.none }),
  update(value, transaction) {
    let config = value.config;
    let configChanged = false;
    for (const effect of transaction.effects) {
      if (effect.is(setVersionDiff)) {
        config = effect.value;
        configChanged = true;
      }
    }
    if (!configChanged && !transaction.docChanged) return value;
    return {
      config,
      decorations: buildVersionDiffDecorations(transaction.state, config)
    };
  },
  provide: (field) => EditorView.decorations.from(field, (s) => s.decorations)
});
