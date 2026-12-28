/** Text-selection helpers over a page's structured-text characters. */

/**
 * A single character extracted from a MuPDF structured-text walk,
 * positioned in MuPDF page space.
 */
export interface CharInfo {
  /** Eight-value quad `[ulX, ulY, urX, urY, llX, llY, lrX, lrY]` in MuPDF page coordinates. */
  quad: [number, number, number, number, number, number, number, number];
  /** The Unicode character at this position. */
  c: string;
  /** Zero-based index of the text block that contains this character. */
  blockIdx: number;
  /** Zero-based index of the line within its block. */
  lineIdx: number;
}

/**
 * Find the index of the character whose centroid is nearest to a MuPDF page point.
 *
 * Uses squared Euclidean distance so no `Math.sqrt` is needed.
 *
 * @param chars - Character list produced by {@link buildCharList}.
 * @param devX - X position in MuPDF page coordinates.
 * @param devY - Y position in MuPDF page coordinates.
 * @returns Index into `chars`, or `-1` if the array is empty.
 */
export function findClosestChar(chars: CharInfo[], devX: number, devY: number): number {
  let best = -1, bestDist = Infinity;
  for (let i = 0; i < chars.length; i++) {
    const q = chars[i].quad;
    const mx = (q[0] + q[2] + q[4] + q[6]) / 4;
    const my = (q[1] + q[3] + q[5] + q[7]) / 4;
    const d = (mx - devX) ** 2 + (my - devY) ** 2;
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}

/** Whether a point lies inside a character quad, which may be rotated. */
function quadContains(q: CharInfo['quad'], x: number, y: number): boolean {
  // Corners in order around the outline: ul, ur, lr, ll.
  const corners = [[q[0], q[1]], [q[2], q[3]], [q[6], q[7]], [q[4], q[5]]];
  const sides = corners.map(([ax, ay], i) => {
    const [bx, by] = corners[(i + 1) % 4];
    return (bx - ax) * (y - ay) - (by - ay) * (x - ax);
  });
  // Inside means on the same side of all four edges, whichever way they wind.
  return sides.every(s => s >= 0) || sides.every(s => s <= 0);
}

/**
 * Find the character under a MuPDF page point.
 *
 * Unlike {@link findClosestChar}, a character whose quad contains the point
 * wins over a neighbour with a nearer centroid, so the edge of a wide letter
 * does not resolve to the narrow space beside it, or the reverse.
 *
 * @param chars - Character list produced by {@link buildCharList}.
 * @param devX - X position in MuPDF page coordinates.
 * @param devY - Y position in MuPDF page coordinates.
 * @returns Index into `chars` of the containing character (the one with the
 * nearest centroid if several overlap), else the result of {@link findClosestChar}.
 */
export function findCharAt(chars: CharInfo[], devX: number, devY: number): number {
  const inside = chars.flatMap((ch, i) => quadContains(ch.quad, devX, devY) ? [i] : []);
  if (!inside.length) return findClosestChar(chars, devX, devY);
  return inside[findClosestChar(inside.map(i => chars[i]), devX, devY)];
}

/**
 * Compute merged highlight quads for the current selection range.
 *
 * Characters on the same block+line are merged into a single spanning quad
 * so the highlight appears as one rectangle per line rather than per glyph.
 *
 * @param chars - Character list produced by {@link buildCharList}.
 * @param startIdx - Index of the selection anchor character.
 * @param endIdx - Index of the selection focus character.
 * @returns Array of eight-value quad arrays in MuPDF page coordinates.
 */
export function computeSelectionQuads(chars: CharInfo[], startIdx: number, endIdx: number): number[][] {
  const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
  const selected = chars.slice(lo, hi + 1);
  if (!selected.length) return [];
  const lines = new Map<string, CharInfo[]>();
  for (const ch of selected) {
    const key = `${ch.blockIdx}-${ch.lineIdx}`;
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key)!.push(ch);
  }
  const quads: number[][] = [];
  for (const group of lines.values()) {
    const f = group[0].quad, l = group[group.length - 1].quad;
    quads.push([f[0], f[1], l[2], l[3], f[4], f[5], l[6], l[7]]);
  }
  return quads;
}

/**
 * Concatenate the characters in a selection range into a plain string.
 *
 * @param chars - Character list produced by {@link buildCharList}.
 * @param startIdx - Index of the selection anchor character.
 * @param endIdx - Index of the selection focus character.
 * @returns The selected text.
 */
export function extractSelectedText(chars: CharInfo[], startIdx: number, endIdx: number): string {
  const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
  return chars.slice(lo, hi + 1).map(ch => ch.c).join('');
}

/**
 * Expand a character index outward to word boundaries on the same line.
 *
 * A "word" is a contiguous run of non-whitespace characters within the same
 * block and line.  Expansion does not cross line or block boundaries.
 * A whitespace seed character belongs to no word.
 *
 * @param chars - Character list produced by {@link buildCharList}.
 * @param idx - The seed character index.
 * @returns `[lo, hi]` indices of the word, or `[-1, -1]` if `idx` is invalid
 * or the character at `idx` is whitespace.
 */
export function expandWordAtChar(chars: CharInfo[], idx: number): [number, number] {
  if (idx < 0 || idx >= chars.length || /\s/.test(chars[idx].c)) return [-1, -1];
  const { blockIdx, lineIdx } = chars[idx];
  let lo = idx, hi = idx;
  while (lo > 0 && chars[lo - 1].blockIdx === blockIdx && chars[lo - 1].lineIdx === lineIdx && !/\s/.test(chars[lo - 1].c)) lo--;
  while (hi < chars.length - 1 && chars[hi + 1].blockIdx === blockIdx && chars[hi + 1].lineIdx === lineIdx && !/\s/.test(chars[hi + 1].c)) hi++;
  return [lo, hi];
}
