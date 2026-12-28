import { describe, it, expect } from 'vitest';
import { CharInfo, findClosestChar, computeSelectionQuads, extractSelectedText, expandWordAtChar } from '../src/textSelection';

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
