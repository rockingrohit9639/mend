export type Side = "current" | "incoming";

export interface Conflict {
  current: string;
  incoming: string;
  base: string | null;
  markers: { start: string; base: string | null; separator: string; end: string };
}

export type Segment = { kind: "common"; text: string } | { kind: "conflict"; conflict: Conflict };

const LINES = /[^\n]*\n|[^\n]+$/g;

function isMarker(line: string, char: string) {
  const rest = line.slice(7);
  return line.startsWith(char.repeat(7)) && (rest === "" || /^\s/.test(rest));
}

export function ensureNewline(text: string) {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

export function conflictMarkers({ current, incoming, base, markers }: Conflict) {
  const baseBlock = markers.base === null ? "" : markers.base + ensureNewline(base ?? "");
  return markers.start + ensureNewline(current) + baseBlock + markers.separator + ensureNewline(incoming) + markers.end;
}

export function wholeFileConflict(current: string, incoming: string, base: string | null): Segment[] {
  const markers = { start: "<<<<<<< current\n", base: null, separator: "=======\n", end: ">>>>>>> incoming\n" };
  return [{ kind: "conflict", conflict: { current, incoming, base, markers } }];
}

export function sideText(segments: Segment[], side: Side) {
  return segments.map((segment) => (segment.kind === "common" ? segment.text : segment.conflict[side])).join("");
}

export function preferRebuilt(working: Segment[], rebuilt: Segment[] | null): Segment[] {
  const sameFile =
    rebuilt !== null &&
    sideText(rebuilt, "current") === sideText(working, "current") &&
    sideText(rebuilt, "incoming") === sideText(working, "incoming");
  const labels = working.find((segment) => segment.kind === "conflict")?.conflict.markers;
  if (!sameFile || !labels) return working;
  return rebuilt.map((segment) =>
    segment.kind === "common"
      ? segment
      : {
          kind: "conflict",
          conflict: { ...segment.conflict, markers: { ...segment.conflict.markers, start: labels.start, end: labels.end } },
        },
  );
}

export function parseConflicts(text: string): Segment[] | null {
  const segments: Segment[] = [];
  let common = "";
  let open: Conflict | null = null;
  let section: "current" | "base" | "incoming" = "current";

  for (const line of text.match(LINES) ?? []) {
    if (!open) {
      if (isMarker(line, "<")) {
        if (common) segments.push({ kind: "common", text: common });
        common = "";
        open = { current: "", incoming: "", base: null, markers: { start: line, base: null, separator: "", end: "" } };
        section = "current";
      } else {
        common += line;
      }
    } else if (section === "current" && isMarker(line, "|")) {
      open.base = "";
      open.markers.base = line;
      section = "base";
    } else if (section !== "incoming" && isMarker(line, "=")) {
      open.markers.separator = line;
      section = "incoming";
    } else if (section === "incoming" && isMarker(line, ">")) {
      open.markers.end = line;
      segments.push({ kind: "conflict", conflict: open });
      open = null;
    } else if (section === "base") {
      open.base += line;
    } else {
      open[section] += line;
    }
  }

  if (open || !segments.some((segment) => segment.kind === "conflict")) return null;
  if (common) segments.push({ kind: "common", text: common });
  return segments;
}
