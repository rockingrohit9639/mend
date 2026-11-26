import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export const LINE_HEIGHT = 19;
export const BAR_HEIGHT = 24;

export const editorTheme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "var(--editor)", color: "var(--text)", fontSize: "12.5px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: `${LINE_HEIGHT}px` },
    ".cm-content": { padding: "0", caretColor: "#aeafad" },
    ".cm-line": { padding: "0 16px 0 6px" },
    ".cm-gutters": { backgroundColor: "var(--editor)", color: "var(--faint)", border: "none" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 16px", minWidth: "44px" },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.035)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#aeafad" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "#264f78",
    },
    ".cm-selectionMatch": { backgroundColor: "rgba(173, 214, 255, 0.12)" },
    ".cm-searchMatch": { backgroundColor: "rgba(234, 92, 0, 0.33)" },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(81, 92, 106, 0.8)" },
    ".cm-panels": { backgroundColor: "var(--bg)", color: "var(--text)", borderColor: "var(--border)" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
    ".cm-panel.cm-search input, .cm-panel.cm-search button": { fontFamily: "var(--ui)", fontSize: "12px" },
  },
  { dark: true },
);

export const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "#569cd6" },
  { tag: [t.controlKeyword, t.moduleKeyword], color: "#c586c0" },
  { tag: [t.string, t.special(t.string), t.character], color: "#ce9178" },
  { tag: t.regexp, color: "#d16969" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "#6a9955" },
  { tag: [t.number, t.integer, t.float], color: "#b5cea8" },
  { tag: [t.bool, t.null, t.atom], color: "#569cd6" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "#dcdcaa" },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: "#4ec9b0" },
  { tag: [t.variableName, t.propertyName, t.attributeName, t.labelName], color: "#9cdcfe" },
  { tag: [t.constant(t.variableName), t.standard(t.variableName)], color: "#4fc1ff" },
  { tag: [t.tagName, t.angleBracket], color: "#569cd6" },
  { tag: [t.heading], color: "#569cd6", fontWeight: "bold" },
  { tag: [t.link, t.url], color: "#3794ff", textDecoration: "underline" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.invalid, color: "#f44747" },
  { tag: [t.meta, t.processingInstruction], color: "#9b9b9b" },
]);
