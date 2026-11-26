export interface Span {
  from: number;
  to: number;
}

const TOKENS = /\w+|\s+|[^\w\s]/g;
const MAX_CELLS = 4_000_000;

export function changedRanges(before: string, after: string): Span[] {
  const a = before.match(TOKENS) ?? [];
  const b = after.match(TOKENS) ?? [];
  if (a.length * b.length > MAX_CELLS) return [];

  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1] + 1
          : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }

  const ranges: Span[] = [];
  let i = 0;
  let pos = 0;
  for (let j = 0; j < b.length; ) {
    if (i < a.length && a[i] === b[j]) {
      i++;
      pos += b[j++].length;
    } else if (i < a.length && common[(i + 1) * width + j] >= common[i * width + j + 1]) {
      i++;
    } else {
      const last = ranges.at(-1);
      const to = pos + b[j].length;
      if (last && last.to === pos) last.to = to;
      else if (b[j].trim()) ranges.push({ from: pos, to });
      pos = to;
      j++;
    }
  }
  return ranges;
}
