import { describe, it, expect } from 'vitest';
import { CharInfo, findClosestChar, findCharAt, computeSelectionQuads, extractSelectedText, expandWordAtChar } from '../src/textSelection';

/** Lay out one line of 10x10 glyphs, starting at x = 0 and y = `top`. */
function line(text: string, blockIdx: number, lineIdx: number, top: number): CharInfo[] {
  return [...text].map((c, i) => ({
    quad: [i * 10, top, i * 10 + 10, top, i * 10, top + 10, i * 10 + 10, top + 10],
    c, blockIdx, lineIdx,
  }));
}

describe('findClosestChar', () => {
  const chars = [...line('abc', 0, 0, 0), ...line('def', 0, 1, 20)];

  it('returns the character with the nearest centroid', () => {
    expect(findClosestChar(chars, 16, 4)).toBe(1);
    expect(findClosestChar(chars, 24, 22)).toBe(5);
  });

  it('returns the nearest character for a point outside all quads', () => {
    expect(findClosestChar(chars, 500, -500)).toBe(2);
  });

  it('returns -1 for an empty list', () => {
    expect(findClosestChar([], 0, 0)).toBe(-1);
  });
});

describe('findCharAt', () => {
  // A 20-wide letter, a 4-wide space and another 20-wide letter.
  const chars: CharInfo[] = [['W', 0, 20], [' ', 20, 24], ['W', 24, 44]].map(([c, l, r]) => ({
    quad: [+l, 0, +r, 0, +l, 10, +r, 10], c: String(c), blockIdx: 0, lineIdx: 0,
  }));

  it('prefers the character containing the point over a nearer centroid', () => {
    expect(findClosestChar(chars, 19, 5)).toBe(1);
    expect(findCharAt(chars, 19, 5)).toBe(0);
    expect(findCharAt(chars, 25, 5)).toBe(2);
    expect(findCharAt(chars, 22, 5)).toBe(1);
  });

  it('tests the rotated quad itself, not its bounding box', () => {
    const turned = chars.map(ch => {
      const quad = [...ch.quad] as CharInfo['quad'];
      for (let i = 0; i < 8; i += 2) {
        const [x, y] = [ch.quad[i], ch.quad[i + 1]];
        quad[i] = (x - y) * Math.SQRT1_2;
        quad[i + 1] = (x + y) * Math.SQRT1_2;
      }
      return { ...ch, quad };
    });
    // (19, 5) before the 45-degree turn: inside the first letter, also inside the space's bounding box.
    expect(findCharAt(turned, 14 * Math.SQRT1_2, 24 * Math.SQRT1_2)).toBe(0);
  });

  it('falls back to the nearest character outside all quads', () => {
    expect(findCharAt(chars, 500, 5)).toBe(2);
    expect(findCharAt([], 0, 0)).toBe(-1);
  });
});

describe('computeSelectionQuads', () => {
  const chars = [...line('abc', 0, 0, 0), ...line('def', 0, 1, 20)];

  it('merges the selected characters into one quad per line', () => {
    expect(computeSelectionQuads(chars, 1, 4)).toEqual([
      [10, 0, 30, 0, 10, 10, 30, 10],
      [0, 20, 20, 20, 0, 30, 20, 30],
    ]);
  });

  it('gives the same result when start and end are swapped', () => {
    expect(computeSelectionQuads(chars, 4, 1)).toEqual(computeSelectionQuads(chars, 1, 4));
  });

  it('keeps lines with the same index in different blocks apart', () => {
    const blocks = [...line('ab', 0, 0, 0), ...line('cd', 1, 0, 40)];
    expect(computeSelectionQuads(blocks, 0, 3)).toEqual([
      [0, 0, 20, 0, 0, 10, 20, 10],
      [0, 40, 20, 40, 0, 50, 20, 50],
    ]);
  });
});

describe('extractSelectedText', () => {
  const chars = [...line('abc', 0, 0, 0), ...line('def', 0, 1, 20)];

  it('returns the text of a forward range, including both ends', () => {
    expect(extractSelectedText(chars, 1, 4)).toBe('bcde');
  });

  it('returns the text in document order for a backward range', () => {
    expect(extractSelectedText(chars, 4, 1)).toBe('bcde');
  });
});

describe('expandWordAtChar', () => {
  it('stops at whitespace on both sides', () => {
    const chars = line('ab cdefg hi', 0, 0, 0);
    expect(expandWordAtChar(chars, 3)).toEqual([3, 7]);
    expect(expandWordAtChar(chars, 7)).toEqual([3, 7]);
  });

  it('returns [-1, -1] for a space between two words', () => {
    const chars = line('ab cde fg', 0, 0, 0);
    expect(expandWordAtChar(chars, 2)).toEqual([-1, -1]);
    expect(expandWordAtChar(chars, 6)).toEqual([-1, -1]);
  });

  it('returns [-1, -1] for whitespace at the start and end of a line', () => {
    const chars = [...line(' ab ', 0, 0, 0), ...line('\tcd\u00a0', 0, 1, 20)];
    for (const idx of [0, 3, 4, 7]) expect(expandWordAtChar(chars, idx)).toEqual([-1, -1]);
    expect(expandWordAtChar(chars, 1)).toEqual([1, 2]);
    expect(expandWordAtChar(chars, 6)).toEqual([5, 6]);
  });

  it('expands up to the first and last characters of the list', () => {
    const chars = line('abcdef', 0, 0, 0);
    expect(expandWordAtChar(chars, 0)).toEqual([0, 5]);
    expect(expandWordAtChar(chars, 5)).toEqual([0, 5]);
  });

  it('does not cross line boundaries', () => {
    const chars = [...line('ab', 0, 0, 0), ...line('cd', 0, 1, 20), ...line('ef', 0, 2, 40)];
    expect(expandWordAtChar(chars, 2)).toEqual([2, 3]);
    expect(expandWordAtChar(chars, 3)).toEqual([2, 3]);
  });

  it('does not cross block boundaries', () => {
    const chars = [...line('ab', 0, 0, 0), ...line('cd', 1, 0, 20), ...line('ef', 2, 0, 40)];
    expect(expandWordAtChar(chars, 2)).toEqual([2, 3]);
    expect(expandWordAtChar(chars, 3)).toEqual([2, 3]);
  });

  it('returns [-1, -1] for an index out of range', () => {
    const chars = line('ab', 0, 0, 0);
    expect(expandWordAtChar(chars, -1)).toEqual([-1, -1]);
    expect(expandWordAtChar(chars, chars.length)).toEqual([-1, -1]);
    expect(expandWordAtChar([], 0)).toEqual([-1, -1]);
  });
});
