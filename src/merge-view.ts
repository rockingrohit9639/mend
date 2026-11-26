import { defaultKeymap, history, historyKeymap, indentWithTab, invertedEffects } from "@codemirror/commands";
import { type LanguageSupport, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import {
  type ChangeSet,
  EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  WidgetType,
} from "@codemirror/view";
import { type Conflict, conflictMarkers, ensureNewline, type Segment, type Side } from "./conflicts";
import { changedRanges, type Span } from "./diff";
import { BAR_HEIGHT, editorTheme, highlightStyle, LINE_HEIGHT } from "./theme";

export interface Region extends Span {
  accepted: Side[];
  edited: boolean;
  ignored: boolean;
}

export interface MergeStatus {
  total: number;
  unresolved: number;
  dirty: boolean;
}

export interface MergeEditor {
  status(): MergeStatus;
  regions(): Region[];
  content(): string;
  next(): void;
  previous(): void;
  acceptAll(side: Side): void;
  destroy(): void;
}

interface Link {
  label: string;
  run?: () => void;
}

interface PaneSegment {
  span: Span;
  isConflict: boolean;
  tone: string;
  boxed: boolean;
  bar: Bar | null;
  marks: Span[];
}

type Tone = Side | "both" | "manual" | "ignored" | "unresolved";

const SIDES: Side[] = ["incoming", "current"];
const SIDE_LABEL: Record<Side, string> = { current: "Current", incoming: "Incoming" };
const other = (side: Side): Side => (side === "current" ? "incoming" : "current");

export const isResolved = (region: Region) => region.accepted.length > 0 || region.edited || region.ignored;

function toneOf(region: Region): Tone {
  if (region.edited) return "manual";
  if (region.ignored) return "ignored";
  if (region.accepted.length === 2) return "both";
  return region.accepted[0] ?? "unresolved";
}

function regionText(conflict: Conflict, accepted: Side[]) {
  if (accepted.length === 0) return conflict.base ?? "";
  return accepted.map((side, i) => (i < accepted.length - 1 ? ensureNewline(conflict[side]) : conflict[side])).join("");
}

function spansOf(texts: string[]): Span[] {
  return texts.reduce<Span[]>((spans, text) => {
    const from = spans.at(-1)?.to ?? 0;
    return [...spans, { from, to: from + text.length }];
  }, []);
}

const shift = (spans: Span[], offset: number) => spans.map(({ from, to }) => ({ from: from + offset, to: to + offset }));

function lineCount(doc: Text, span: Span) {
  return span.from === span.to ? 0 : doc.lineAt(span.to - 1).number - doc.lineAt(span.from).number + 1;
}

function blockPoint(doc: Text, pos: number, rank: number) {
  const line = doc.lineAt(pos);
  return pos === line.from ? { pos, side: rank - 3 } : { pos: line.to, side: rank + 1 };
}

function touches(changes: ChangeSet, span: Span) {
  let hit = false;
  changes.iterChangedRanges((fromA, toA) => {
    hit ||= fromA < span.to && (toA > span.from || fromA === span.from);
  });
  return hit;
}

function element(tag: string, className: string, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function lens(className: string, links: Link[]) {
  const bar = element("div", `mend-bar ${className}`);
  links.forEach(({ label, run }, i) => {
    if (i > 0) bar.append(element("span", "mend-sep", "|"));
    if (!run) return bar.append(element("span", "mend-label", label));
    const link = element("button", "mend-link", label);
    link.addEventListener("mousedown", (event) => event.preventDefault());
    link.addEventListener("click", run);
    bar.append(link);
  });
  return bar;
}

class Spacer extends WidgetType {
  constructor(
    readonly lines: number,
    readonly className: string,
  ) {
    super();
  }

  eq(other: Spacer) {
    return other.lines === this.lines && other.className === this.className;
  }

  toDOM() {
    const node = element("div", `mend-spacer ${this.className}`);
    node.style.height = `${this.lines * LINE_HEIGHT}px`;
    return node;
  }

  get estimatedHeight() {
    return this.lines * LINE_HEIGHT;
  }
}

class Bar extends WidgetType {
  constructor(
    readonly key: string,
    readonly render: () => HTMLElement,
  ) {
    super();
  }

  eq(other: Bar) {
    return other.key === this.key;
  }

  toDOM() {
    return this.render();
  }

  get estimatedHeight() {
    return BAR_HEIGHT;
  }

  ignoreEvent() {
    return true;
  }
}

function decorate(doc: Text, segments: PaneSegment[], heights: number[]): DecorationSet {
  const decorations = segments.flatMap(({ span, isConflict, tone, boxed, bar, marks }, k) => {
    const lines = lineCount(doc, span);
    const first = doc.lineAt(span.from).number;
    const gap = heights[k] - lines;
    const box = (last: boolean) => (boxed ? ` mend-box${last ? " mend-box-end" : ""}` : "");
    const out: Range<Decoration>[] = Array.from({ length: isConflict ? lines : 0 }, (_, i) =>
      Decoration.line({ class: `${tone}${box(gap === 0 && i === lines - 1)}` }).range(doc.line(first + i).from),
    );
    if (bar) {
      const point = blockPoint(doc, span.from, 1);
      out.push(Decoration.widget({ widget: bar, block: true, side: point.side }).range(point.pos));
    }
    if (gap > 0) {
      const point = blockPoint(doc, span.to, isConflict ? 2 : 0);
      const className = `${tone}${box(true)}`;
      out.push(Decoration.widget({ widget: new Spacer(gap, className), block: true, side: point.side }).range(point.pos));
    }
    for (const mark of marks.filter((m) => m.to > m.from)) {
      out.push(Decoration.mark({ class: "mend-word" }).range(mark.from, mark.to));
    }
    return out;
  });
  return Decoration.set(decorations, true);
}

const setRegion = StateEffect.define<{ index: number; region: Region }>({
  map: ({ index, region }, mapping) => ({
    index,
    region: { ...region, from: mapping.mapPos(region.from, -1), to: mapping.mapPos(region.to, -1) },
  }),
});

const regionsField = StateField.define<Region[]>({
  create: () => [],
  update(regions, tr) {
    const explicit = new Map(tr.effects.filter((e) => e.is(setRegion)).map((e) => [e.value.index, e.value.region]));
    if (!tr.docChanged && explicit.size === 0) return regions;
    return regions.map(
      (region, index) =>
        explicit.get(index) ??
        (tr.docChanged
          ? {
              ...region,
              from: tr.changes.mapPos(region.from, -1),
              to: tr.changes.mapPos(region.to, -1),
              edited: region.edited || touches(tr.changes, region),
            }
          : region),
    );
  },
});

const undoRegions = invertedEffects.of((tr) => {
  const before = tr.startState.field(regionsField, false);
  if (!before) return [];
  return tr.effects
    .filter((e) => e.is(setRegion))
    .map((e) => setRegion.of({ index: e.value.index, region: before[e.value.index] }));
});

const replaceDecorations = StateEffect.define<DecorationSet>();

const sideDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (decorations, tr) =>
    tr.effects.find((e) => e.is(replaceDecorations))?.value ?? decorations.map(tr.changes),
  provide: (field) => EditorView.decorations.from(field),
});

export function createMergeEditor(
  hosts: Record<Side | "result", HTMLElement>,
  segments: Segment[],
  language: LanguageSupport | null,
  onUpdate: () => void,
): MergeEditor {
  const conflicts = segments.flatMap((segment) => (segment.kind === "conflict" ? [segment.conflict] : []));
  const conflictIndex = segments.map((_, k) => segments.slice(0, k).filter((s) => s.kind === "conflict").length);
  const shared: Extension[] = [
    lineNumbers(),
    highlightSpecialChars(),
    drawSelection(),
    syntaxHighlighting(highlightStyle),
    editorTheme,
    language ?? [],
  ];

  const makeSide = (side: Side) => {
    const texts = segments.map((segment) => (segment.kind === "common" ? segment.text : segment.conflict[side]));
    const view = new EditorView({
      parent: hosts[side],
      state: EditorState.create({
        doc: texts.join(""),
        extensions: [
          shared,
          highlightSelectionMatches(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          sideDecorations,
        ],
      }),
    });
    const spans = spansOf(texts);
    const marks = segments.map((segment, k) =>
      segment.kind === "common"
        ? []
        : shift(
            changedRanges(segment.conflict.base ?? segment.conflict[other(side)], segment.conflict[side]),
            spans[k].from,
          ),
    );
    return { view, spans, marks, counts: spans.map((span) => lineCount(view.state.doc, span)) };
  };
  const panes = { incoming: makeSide("incoming"), current: makeSide("current") };

  const resultTexts = segments.map((segment) =>
    segment.kind === "common" ? segment.text : (segment.conflict.base ?? ""),
  );
  const initialRegions: Region[] = spansOf(resultTexts)
    .filter((_, k) => segments[k].kind === "conflict")
    .map((span) => ({ ...span, accepted: [], edited: false, ignored: false }));

  const resultSpans = (regions: Region[], length: number): Span[] =>
    segments.map((segment, k) => {
      const n = conflictIndex[k];
      if (segment.kind === "conflict") return regions[n];
      return { from: regions[n - 1]?.to ?? 0, to: regions[n]?.from ?? length };
    });

  const layout = (state: EditorState) => {
    const regions = state.field(regionsField);
    const spans = resultSpans(regions, state.doc.length);
    const heights = segments.map((_, k) =>
      Math.max(panes.current.counts[k], panes.incoming.counts[k], lineCount(state.doc, spans[k])),
    );
    return { regions, spans, heights };
  };

  const apply = (updates: { index: number; accepted: Side[]; ignored?: boolean }[]) => {
    const state = result.state;
    const regions = state.field(regionsField);
    const texts = updates.map(({ index, accepted }) => regionText(conflicts[index], accepted));
    const changes = state.changes(
      updates.map(({ index }, i) => ({ from: regions[index].from, to: regions[index].to, insert: texts[i] })),
    );
    const effects = updates.map(({ index, accepted, ignored = false }, i) => {
      const from = changes.mapPos(regions[index].from, -1);
      return setRegion.of({ index, region: { from, to: from + texts[i].length, accepted, edited: false, ignored } });
    });
    result.dispatch({ changes, effects, userEvent: "input.merge" });
  };

  const accept = (index: number, accepted: Side[]) => apply([{ index, accepted }]);

  const sideBar = (side: Side, index: number, region: Region) => {
    const order = region.accepted.indexOf(side);
    const both = region.accepted.length === 2;
    const conflict = conflicts[index];
    const combinable = conflict.current !== "" && conflict.incoming !== "";
    const resolved = isResolved(region);
    return new Bar(`${side}:${index}:${order}:${both}:${resolved}`, () => {
      if (!resolved) {
        return lens(`mend-box mend-${side}`, [
          { label: `Accept ${SIDE_LABEL[side]}`, run: () => accept(index, [side]) },
          ...(combinable ? [{ label: "Accept Combination", run: () => accept(index, ["incoming", "current"]) }] : []),
          { label: "Ignore", run: () => apply([{ index, accepted: [], ignored: true }]) },
        ]);
      }
      if (order < 0) {
        return lens(`mend-${side}`, [
          { label: `Add ${SIDE_LABEL[side]}`, run: () => accept(index, [...region.accepted, side]) },
        ]);
      }
      return lens(`mend-${side}`, [
        { label: both ? `✓ Accepted ${order === 0 ? "first" : "second"}` : "✓ Accepted" },
        { label: "Remove", run: () => accept(index, region.accepted.filter((s) => s !== side)) },
      ]);
    });
  };

  const resultBar = (index: number, region: Region) => {
    const tone = toneOf(region);
    const reset = { label: "Reset", run: () => accept(index, []) };
    const links = (): Link[] => {
      if (tone === "unresolved") return [{ label: "No Changes Accepted" }];
      if (tone === "manual") return [{ label: "Manually Resolved" }, reset];
      if (tone === "ignored") return [{ label: "Ignored" }, reset];
      return [
        { label: region.accepted.map((side) => SIDE_LABEL[side]).join(" + ") },
        ...region.accepted.map((side) => ({
          label: `Remove ${SIDE_LABEL[side]}`,
          run: () => accept(index, region.accepted.filter((s) => s !== side)),
        })),
        ...SIDES.filter((side) => !region.accepted.includes(side)).map((side) => ({
          label: `Add ${SIDE_LABEL[side]}`,
          run: () => accept(index, [...region.accepted, side]),
        })),
      ];
    };
    return new Bar(`${index}:${tone}:${region.accepted.join("+")}`, () =>
      lens(`mend-${tone}${tone === "unresolved" ? " mend-box" : ""}`, links()),
    );
  };

  const resultMarks = (state: EditorState, index: number, region: Region) => {
    const base = conflicts[index].base;
    if (base === null || region.ignored || region.accepted.length + Number(region.edited) === 0) return [];
    return shift(changedRanges(base, state.doc.sliceString(region.from, region.to)), region.from);
  };

  const decorateResult = (state: EditorState) => {
    const { regions, spans, heights } = layout(state);
    const paneSegments = segments.map((segment, k): PaneSegment => {
      if (segment.kind === "common") {
        return { span: spans[k], isConflict: false, tone: "", boxed: false, bar: null, marks: [] };
      }
      const index = conflictIndex[k];
      const region = regions[index];
      const tone = toneOf(region);
      return {
        span: spans[k],
        isConflict: true,
        tone: tone === "unresolved" ? "" : `mend-${tone}`,
        boxed: tone === "unresolved",
        bar: resultBar(index, region),
        marks: resultMarks(state, index, region),
      };
    });
    return decorate(state.doc, paneSegments, heights);
  };

  const resultDecorations = StateField.define<DecorationSet>({
    create: decorateResult,
    update: (decorations, tr) =>
      tr.docChanged || tr.effects.some((e) => e.is(setRegion)) ? decorateResult(tr.state) : decorations,
    provide: (field) => EditorView.decorations.from(field),
  });

  const rulers = (["incoming", "current", "result"] as const).map((name) => {
    const ruler = element("div", "mend-ruler");
    hosts[name].append(ruler);
    return ruler;
  });

  const renderRulers = (regions: Region[]) => {
    const height = Math.max(result.contentHeight, 1);
    const marks = regions.map((region) => {
      const top = (result.lineBlockAt(region.from).top / height) * 100;
      return `<div class="mend-mark mend-${toneOf(region)}" style="top:${top}%"></div>`;
    });
    for (const ruler of rulers) ruler.innerHTML = marks.join("");
  };

  const syncSides = (state: EditorState) => {
    const { regions, heights } = layout(state);
    for (const side of SIDES) {
      const pane = panes[side];
      const paneSegments = segments.map((segment, k): PaneSegment => {
        if (segment.kind === "common") {
          return { span: pane.spans[k], isConflict: false, tone: "", boxed: false, bar: null, marks: [] };
        }
        const index = conflictIndex[k];
        const region = regions[index];
        return {
          span: pane.spans[k],
          isConflict: true,
          tone: region.accepted.includes(side) ? `mend-${side}` : "",
          boxed: !isResolved(region),
          bar: sideBar(side, index, region),
          marks: pane.marks[k],
        };
      });
      pane.view.dispatch({ effects: replaceDecorations.of(decorate(pane.view.state.doc, paneSegments, heights)) });
    }
    requestAnimationFrame(() => renderRulers(regions));
  };

  const result = new EditorView({
    parent: hosts.result,
    state: EditorState.create({
      doc: resultTexts.join(""),
      extensions: [
        shared,
        history(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        highlightSelectionMatches(),
        search({ top: true }),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        regionsField.init(() => initialRegions),
        resultDecorations,
        undoRegions,
        EditorView.updateListener.of((update) => {
          const regionsChanged = update.transactions.some((tr) => tr.effects.some((e) => e.is(setRegion)));
          if (!update.docChanged && !regionsChanged) return;
          syncSides(update.state);
          onUpdate();
        }),
      ],
    }),
  });
  const initialDoc = result.state.doc;
  syncSides(result.state);

  const scrollers = [panes.incoming.view, panes.current.view, result].map((view) => view.scrollDOM);
  let leader: HTMLElement | null = null;
  for (const scroller of scrollers) {
    scroller.addEventListener("scroll", () => {
      if (leader && leader !== scroller) return;
      leader = scroller;
      for (const other of scrollers.filter((s) => s !== scroller)) {
        other.scrollTop = scroller.scrollTop;
        other.scrollLeft = scroller.scrollLeft;
      }
      requestAnimationFrame(() => {
        leader = null;
      });
    });
  }

  const jump = (direction: 1 | -1) => {
    const regions = result.state.field(regionsField);
    const head = result.state.selection.main.head;
    const open = regions.filter((region) => !isResolved(region));
    const pool = open.length > 0 ? open : regions;
    const target =
      direction > 0
        ? (pool.find((region) => region.from > head) ?? pool[0])
        : (pool.findLast((region) => region.from < head) ?? pool.at(-1));
    if (!target) return;
    result.dispatch({
      selection: { anchor: target.from },
      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
    });
    result.focus();
  };

  requestAnimationFrame(() => jump(1));

  return {
    status: () => {
      const regions = result.state.field(regionsField);
      return {
        total: regions.length,
        unresolved: regions.filter((region) => !isResolved(region)).length,
        dirty: !result.state.doc.eq(initialDoc),
      };
    },
    regions: () => result.state.field(regionsField),
    content: () => {
      const { regions, spans } = layout(result.state);
      return segments
        .map((segment, k) =>
          segment.kind === "conflict" && !isResolved(regions[conflictIndex[k]])
            ? conflictMarkers(segment.conflict)
            : result.state.doc.sliceString(spans[k].from, spans[k].to),
        )
        .join("");
    },
    next: () => jump(1),
    previous: () => jump(-1),
    acceptAll: (side) => apply(conflicts.map((_, index) => ({ index, accepted: [side] }))),
    destroy: () => {
      for (const view of [panes.incoming.view, panes.current.view, result]) view.destroy();
    },
  };
}
