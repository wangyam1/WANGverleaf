import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { PaperAnnotation, PaperAnnotationDraft } from "./workspace/paperAnnotations";

export interface EditorAnnotationConfig {
  enabled: boolean;
  filePath: string;
  annotations: readonly PaperAnnotation[];
  draft: PaperAnnotationDraft | null;
  activeId: string | null;
}

export const setEditorAnnotationConfig = StateEffect.define<EditorAnnotationConfig>();

function buildDecorations(state: EditorState, config: EditorAnnotationConfig): DecorationSet {
  const docLen = state.doc.length;
  const marks: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const item of config.annotations) {
    if (item.sourceKind !== "editor" || item.filePath !== config.filePath) continue;
    if (item.startOffset === null || item.endOffset === null) continue;
    const from = Math.max(0, Math.min(docLen, item.startOffset));
    const to = Math.max(from, Math.min(docLen, item.endOffset));
    if (to <= from) continue;
    const classes = ["cm-paper-anno-underline"];
    if (item.resolved) classes.push("is-resolved");
    if (item.id === config.activeId) classes.push("is-active");
    marks.push({
      from,
      to,
      deco: Decoration.mark({
        class: classes.join(" "),
        attributes: { "data-paper-anno-id": item.id }
      })
    });
  }

  if (
    config.draft &&
    config.draft.sourceKind === "editor" &&
    config.draft.filePath === config.filePath &&
    config.draft.startOffset !== undefined &&
    config.draft.endOffset !== undefined
  ) {
    const from = Math.max(0, Math.min(docLen, config.draft.startOffset));
    const to = Math.max(from, Math.min(docLen, config.draft.endOffset));
    if (to > from) {
      marks.push({
        from,
        to,
        deco: Decoration.mark({ class: "cm-paper-anno-draft" })
      });
    }
  }

  marks.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(marks.map((m) => m.deco.range(m.from, m.to)), true);
}

const emptyConfig: EditorAnnotationConfig = {
  enabled: false,
  filePath: "",
  annotations: [],
  draft: null,
  activeId: null
};

export const paperAnnotationState = StateField.define<{
  config: EditorAnnotationConfig;
  decorations: DecorationSet;
}>({
  create: () => ({ config: emptyConfig, decorations: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorAnnotationConfig)) {
        return {
          config: effect.value,
          decorations: buildDecorations(tr.state, effect.value)
        };
      }
    }
    if (tr.docChanged) {
      return {
        config: value.config,
        decorations: value.decorations.map(tr.changes)
      };
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decorations)
});

export function paperAnnotationExtension(handlers: {
  getConfig: () => EditorAnnotationConfig;
  onSelect: (draft: PaperAnnotationDraft) => void;
  onClickAnnotation: (id: string, anchor: { left: number; right: number; top: number; bottom: number }) => void;
}): Extension {
  return [
    paperAnnotationState,
    EditorView.domEventHandlers({
      mouseup(event, view) {
        if (event.button !== 0) return false;
        const cfg = handlers.getConfig();
        const sel = view.state.selection.main;

        // Clicking an existing red underline when no drag selection was made opens the popover.
        if (sel.empty) {
          const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-paper-anno-id]") : null;
          const id = target?.dataset.paperAnnoId;
          if (id && target) {
            const box = target.getBoundingClientRect();
            handlers.onClickAnnotation(id, {
              left: box.left,
              right: box.right,
              top: box.top,
              bottom: box.bottom
            });
          }
          return false;
        }

        if (!cfg.enabled) return false;
        const quoteText = view.state.sliceDoc(sel.from, sel.to).trim();
        if (!quoteText) return false;

        const startLine = view.state.doc.lineAt(sel.from).number;
        const endLine = view.state.doc.lineAt(sel.to).number;
        const startCoords = view.coordsAtPos(sel.from);
        const endCoords = view.coordsAtPos(sel.to);
        const anchor = {
          left: Math.min(startCoords?.left ?? event.clientX, endCoords?.left ?? event.clientX),
          right: Math.max(startCoords?.right ?? event.clientX, endCoords?.right ?? event.clientX, event.clientX),
          top: Math.min(startCoords?.top ?? event.clientY, endCoords?.top ?? event.clientY),
          bottom: Math.max(startCoords?.bottom ?? event.clientY, endCoords?.bottom ?? event.clientY)
        };

        handlers.onSelect({
          sourceKind: "editor",
          filePath: cfg.filePath,
          startOffset: sel.from,
          endOffset: sel.to,
          startLine,
          endLine,
          quoteText: quoteText.slice(0, 4000),
          anchor
        });
        return false;
      }
    })
  ];
}
