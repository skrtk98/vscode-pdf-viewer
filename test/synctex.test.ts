import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import mupdf from 'mupdf';
import { parseSyncTex, syncTexLookup, syncTexForward, sourcePathCandidates, inputTagsForFile } from '../src/synctex';

// test/fixtures/synctex/main.pdf was built with `pdflatex -synctex=1 main.tex` (TeX Live 2022) in /work.
// test/fixtures/synctex-ja/main.pdf was built with `uplatex -synctex=1` and dvipdfmx.
const fixture = 'test/fixtures/synctex';
const load = (dir: string) => parseSyncTex(gunzipSync(readFileSync(`${dir}/main.synctex.gz`)).toString('utf8'));
const data = load(fixture);

/** Look up the centre of the first occurrence of `word` on a page, as the viewer would send it. */
function lookupWord(pageIndex: number, word: string, dir = fixture) {
  const doc = mupdf.Document.openDocument(readFileSync(`${dir}/main.pdf`), 'application/pdf');
  try {
    const page = doc.loadPage(pageIndex);
    const quad = page.search(word)[0][0];
    page.destroy();
    const cjk = /[\u3000-\u9fff]/.test(word);
    const result = syncTexLookup(load(dir), pageIndex + 1, (quad[0] + quad[2]) / 2, (quad[1] + quad[5]) / 2, { cjk });
    return result && `${path.posix.basename(result.file)}:${result.line}`;
  } finally {
    doc.destroy();
  }
}

describe('parseSyncTex', () => {
  it('reads input files, including ones opened after the preamble', () => {
    expect(data.inputs.get(1)).toBe('/work/./main.tex');
    expect(data.inputs.get(5)).toBe('/work/./chapters/part.tex');
    expect([...data.pages.keys()]).toEqual([1, 2]);
  });

  it('accepts CRLF line endings and applies unit and magnification', () => {
    const text = [
      'SyncTeX Version:1', 'Input:1:a.tex', 'Output:pdf', 'Magnification:2000', 'Unit:2',
      'X Offset:0', 'Y Offset:0', 'Content:', '{1',
      '(1,5:0,1000:100000,500,0', 'k1,6:20000,1000:10000', ')', '}1', '',
    ].join('\r\n');
    const parsed = parseSyncTex(text);
    // One file unit is 2 * 2 sp here, so the kern at 20000 units ends at 80000 sp.
    const bp = (units: number) => units * 4 / 65781.76;
    expect(syncTexLookup(parsed, 1, bp(10000), bp(1000))).toEqual({ file: 'a.tex', line: 6 });
  });
});

describe('syncTexLookup on real pdfLaTeX output', () => {
  it.each([
    [0, 'Introduction', 'main.tex:3'],
    [0, 'first', 'main.tex:4'],
    // "span" begins source line 5 but is typeset at the end of the line that starts with line 4.
    [0, 'span', 'main.tex:5'],
    [0, 'somewhere', 'main.tex:6'],
    [0, 'starts', 'main.tex:8'],
    [0, 'sentence', 'part.tex:2'],
    [1, 'Text', 'main.tex:14'],
  ])('page %i word %s maps to %s', (page, word, expected) => {
    expect(lookupWord(page, word)).toBe(expected);
  });

  it('maps the empty end of a paragraph to its last source line, not the blank line after it', () => {
    // The last line of the first paragraph ends around x = 260 bp at baseline y ≈ 180.5 bp.
    expect(syncTexLookup(data, 1, 500, 180)).toMatchObject({ line: 6 });
  });

  it('uses the nearest line between lines and outside the text block', () => {
    expect(syncTexLookup(data, 1, 300, 162)).toMatchObject({ line: 5 });
    expect(syncTexLookup(data, 1, 20, 157)).toMatchObject({ line: 4 });
  });

  it('returns undefined for a page without SyncTeX records', () => {
    expect(syncTexLookup(data, 3, 100, 100)).toBeUndefined();
  });
});

describe('syncTexLookup on upLaTeX output through DVI', () => {
  it('applies the one-inch DVI offset', () => {
    const ja = load('test/fixtures/synctex-ja');
    expect(ja.xOffset).toBeCloseTo(72, 3);
    expect(ja.yOffset).toBeCloseTo(72, 3);
  });

  it.each([
    ['はじめに', 'main.tex:3'],
    ['これは', 'main.tex:4'],
    ['段落です', 'main.tex:4'],
    ['行をまたぐ', 'main.tex:4'],
    ['書いて', 'main.tex:4'],
    ['二行目', 'main.tex:5'],
    ['さらに', 'main.tex:5'],
    // TeX records nothing for source line 6, which continues the paragraph; line 5 is the closest.
    ['三行目', 'main.tex:5'],
    ['別の', 'main.tex:8'],
    ['始まり', 'main.tex:8'],
  ])('%s maps to %s', (word, expected) => {
    expect(lookupWord(0, word, 'test/fixtures/synctex-ja')).toBe(expected);
  });
});

describe('syncTexLookup on a Japanese paragraph ended by \\par on its last source line', () => {
  // The paragraph box carries line 4, which is also where half of its text comes from.
  it.each([
    ['これは', 'main.tex:3'],
    ['書いて', 'main.tex:3'],
    ['二行目', 'main.tex:4'],
    ['最後の行', 'main.tex:4'],
    ['次の段落', 'main.tex:5'],
  ])('%s maps to %s', (word, expected) => {
    expect(lookupWord(0, word, 'test/fixtures/synctex-ja-par')).toBe(expected);
  });

  it('maps the start of a line to the text it continues', () => {
    const ja = load('test/fixtures/synctex-ja-par');
    expect(syncTexLookup(ja, 1, 80, 141, { cjk: true })).toMatchObject({ line: 4 });
    const other = load('test/fixtures/synctex-ja');
    expect(syncTexLookup(other, 1, 80, 183.6, { cjk: true })).toMatchObject({ line: 5 });
  });
});

describe('sourcePathCandidates', () => {
  it('tries the part after /./ in the PDF directory and the roots before the recorded absolute path', () => {
    expect(sourcePathCandidates('/work/./chapters/part.tex', '/home/me/paper', path.posix, ['/home/me']))
      .toEqual(['/home/me/paper/chapters/part.tex', '/home/me/chapters/part.tex', '/work/chapters/part.tex']);
  });

  it('resolves relative paths against the PDF directory and the roots', () => {
    expect(sourcePathCandidates('./main.tex', '/home/me/paper/build', path.posix, ['/home/me/paper']))
      .toEqual(['/home/me/paper/build/main.tex', '/home/me/paper/main.tex']);
    expect(sourcePathCandidates('main.tex', 'C:\\paper', path.win32)).toEqual(['C:\\paper\\main.tex']);
    expect(sourcePathCandidates('../common/defs.tex', '/p/doc', path.posix)).toEqual(['/p/common/defs.tex']);
  });

  it('handles Windows paths recorded by MiKTeX or TeX Live', () => {
    expect(sourcePathCandidates('C:/Users/me/paper/./main.tex', 'D:\\copy', path.win32))
      .toEqual(['D:\\copy\\main.tex', 'C:\\Users\\me\\paper\\main.tex']);
  });

  it('finds a project compiled on Windows when read on Linux, without joining the drive path', () => {
    expect(sourcePathCandidates('C:/work/./main.tex', '/home/me/project', path.posix)).toEqual(['/home/me/project/main.tex']);
    expect(sourcePathCandidates('C:/work/main.tex', '/home/me/project', path.posix)).toEqual([]);
  });

  it('keeps the whole of a relative path that contains ./', () => {
    expect(sourcePathCandidates('chapters/./part.tex', '/repo', path.posix)).toEqual(['/repo/chapters/part.tex']);
  });

  it('prefers a recorded absolute path inside the workspace over a copy next to the PDF', () => {
    expect(sourcePathCandidates('/repo/./chapters/part.tex', '/repo/build', path.posix, ['/repo'], ['/repo']))
      .toEqual(['/repo/chapters/part.tex', '/repo/build/chapters/part.tex']);
    expect(sourcePathCandidates('/work/./main.tex', '/repo/build', path.posix, ['/repo'], ['/repo']))
      .toEqual(['/repo/build/main.tex', '/repo/main.tex', '/work/main.tex']);
    // With several workspace folders, a path in any of them comes first.
    expect(sourcePathCandidates('/repo/src/./main.tex', '/repo/out', path.posix, [], ['/repo/out', '/repo/src']))
      .toEqual(['/repo/src/main.tex', '/repo/out/main.tex']);
  });

  it('does not duplicate a candidate', () => {
    expect(sourcePathCandidates('/p/./main.tex', '/p', path.posix)).toEqual(['/p/main.tex']);
  });
});

describe('parseSyncTex robustness', () => {
  it('reads compressed vertical positions (",=")', () => {
    const parsed = parseSyncTex([
      'Input:1:a.tex', 'Content:', '{1', '(1,9:0,1000:100000,500,0',
      'k1,3:20000,1000:10000', 'k1,4:40000,=:10000', 'k1,5:60000,=:10000', ')', '}1',
    ].join('\n'));
    const at = (x: number) => syncTexLookup(parsed, 1, x * parsed.scale, 1000 * parsed.scale)?.line;
    expect([at(10000), at(30000), at(50000)]).toEqual([3, 4, 5]);
  });

  it('scales offsets by the unit but not the magnification', () => {
    const parsed = parseSyncTex(['Unit:8192', 'Magnification:2000', 'X Offset:578', 'Y Offset:578', 'Content:'].join('\n'));
    expect(parsed.xOffset).toBeCloseTo(578 * 8192 / 65781.76, 6);
    expect(parsed.scale).toBeCloseTo(8192 * 2 / 65781.76, 9);
  });

  const content = (...records: (string | string[])[]) =>
    ['Input:1:a.tex', 'Unit:1', 'X Offset:0', 'Y Offset:0', 'Content:', '{1', ...records, '}1'].flat().join('\n');
  const lineAt = (text: string, x: number, y: number) => {
    const parsed = parseSyncTex(text);
    return syncTexLookup(parsed, 1, x * parsed.scale, y * parsed.scale)?.line;
  };

  it('keeps PDF form definitions out of the page and keeps boxes that only place a form', () => {
    const text = content(
      '<1', '(1,99:0,1000:100000,500,0', 'k1,99:50000,1000:100', ')', '>',
      '(1,20:0,5000:100000,500,0', 'f1:0,5000', ')',
      '(1,30:0,9000:100000,500,0', 'k1,30:50000,9000:100', ')',
    );
    // A point where the form's own coordinates would put line 99 belongs to the box at y = 5000.
    expect(lineAt(text, 1000, 1000)).toBe(20);
    expect(lineAt(text, 1000, 4900)).toBe(20);
    const parsed = parseSyncTex(text);
    expect(syncTexLookup(parsed, 1, 1000 * parsed.scale, 4900 * parsed.scale, { cjk: true })).toMatchObject({ line: 20 });
  });

  it('applies the magnification and offsets of a post scriptum', () => {
    const parsed = parseSyncTex([
      'Unit:1', 'Magnification:1000', 'X Offset:0', 'Y Offset:0', 'Content:', 'Postamble:', 'Count:0',
      'Post scriptum:', 'Magnification:2', 'X Offset:72bp', 'Y Offset:1in',
    ].join('\n'));
    expect(parsed.scale).toBeCloseTo(2 / 65781.76, 12);
    expect(parsed.xOffset).toBeCloseTo(72, 3);
    expect(parsed.yOffset).toBeCloseTo(72, 3);
  });

  it('reads rule records', () => {
    expect(lineAt(content('(1,12:0,1000:100000,500,0', 'r1,10:0,1000:100000,500,0', ')'), 50000, 1000)).toBe(10);
  });

  it('keeps words on the paragraph-ending line and skips only its trailing glue', () => {
    // A paragraph ended by \par on its last source line: the box and its last words share line 5.
    const text = content('(1,5:0,1000:100000,500,0', 'k1,4:30000,1000:100', 'k1,5:60000,1000:100', 'k1,5:100000,1000:40000', ')');
    expect(lineAt(text, 10000, 1000)).toBe(4);
    expect(lineAt(text, 40000, 1000)).toBe(5);
  });

  it('handles a box with more records than a call accepts as arguments', () => {
    const records = Array.from({ length: 150000 }, (_, i) => `k1,${i % 7 + 1}:${i * 10},1000:5`);
    expect(lineAt(content('(1,9:0,1000:2000000,500,0', records, ')'), 15, 1000)).toBe(3);
  });

  it('parses deeply nested boxes in linear memory and finds the innermost record', () => {
    const depth = 20000;
    const lines = ['Input:1:a.tex', 'Content:', '{1'];
    for (let i = 0; i < depth; i++) lines.push(`(1,1:0,1000:100000,500,0`);
    lines.push('k1,7:50000,1000:100');
    for (let i = 0; i < depth; i++) lines.push(')');
    lines.push('}1');
    const started = performance.now();
    const parsed = parseSyncTex(lines.join('\n'));
    expect(syncTexLookup(parsed, 1, 1 * parsed.scale, 1000 * parsed.scale)).toEqual({ file: 'a.tex', line: 7 });
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

/** Text whose characters have their centre inside the rectangle found for a source line. */
function forwardText(line: number, file = 'main.tex', dir = fixture) {
  const synctex = load(dir);
  const tags = new Set([...synctex.inputs].filter(([, p]) => p.endsWith(`/./${file}`)).map(([tag]) => tag));
  const rect = syncTexForward(synctex, tags, line);
  if (!rect) return undefined;
  const doc = mupdf.Document.openDocument(readFileSync(`${dir}/main.pdf`), 'application/pdf');
  try {
    const page = doc.loadPage(rect.page - 1);
    const text = JSON.parse(page.toStructuredText().asJSON()) as
      { blocks: { lines?: { text: string; bbox: { x: number; y: number; w: number; h: number } }[] }[] };
    page.destroy();
    const inside = text.blocks.flatMap(b => b.lines ?? []).filter(l => {
      const cx = l.bbox.x + l.bbox.w / 2, cy = l.bbox.y + l.bbox.h / 2;
      return cy >= rect.y && cy <= rect.y + rect.height && l.bbox.x < rect.x + rect.width && l.bbox.x + l.bbox.w > rect.x && cx >= 0;
    });
    return { page: rect.page, text: inside.map(l => l.text).join(' ') };
  } finally {
    doc.destroy();
  }
}

describe('syncTexForward', () => {
  it('finds the typeset line of a source line', () => {
    expect(forwardText(4)).toEqual({ page: 1, text: expect.stringContaining('This is the first paragraph') });
    expect(forwardText(8)).toEqual({ page: 1, text: expect.stringContaining('A second paragraph starts here.') });
    expect(forwardText(14)).toEqual({ page: 2, text: expect.stringContaining('Text on the second page.') });
  });

  it('finds a source line that starts in the middle of a typeset line', () => {
    expect(forwardText(5)?.text).toContain('span more');
    expect(forwardText(6)?.text).toContain('ends up somewhere');
  });

  it('finds lines of an included file through its own input tag', () => {
    expect(forwardText(2, 'chapters/part.tex')).toEqual({ page: 1, text: expect.stringContaining('This sentence lives in an included file.') });
  });

  it('uses the nearest earlier line with records for a line without any', () => {
    // pLaTeX and upLaTeX do not record line 6 of synctex-ja, which continues the paragraph.
    const ja = load('test/fixtures/synctex-ja');
    const tags = new Set([1]);
    expect(ja.inputs.get(1)).toBe('/work/./main.tex');
    expect(syncTexForward(ja, tags, 6)).toEqual(syncTexForward(ja, tags, 5));
    // \input on line 12 has no records of its own.
    expect(syncTexForward(data, new Set([1]), 12)).toEqual(syncTexForward(data, new Set([1]), 11));
    // Lines before the first record use the first one after them.
    expect(forwardText(1)?.text).toContain('Introduction');
  });

  it('maps the blank line that ends a paragraph to its last typeset line', () => {
    expect(forwardText(7)?.text).toContain('in the middle of a typeset line.');
    expect(forwardText(7)?.text).not.toContain('ends up somewhere');
  });

  it('finds Japanese text, including continuation lines that pLaTeX does not record', () => {
    const ja = 'test/fixtures/synctex-ja';
    expect(forwardText(4, 'main.tex', ja)?.text).toContain('これは日本語の段落です');
    expect(forwardText(8, 'main.tex', ja)?.text).toContain('別の段落はここから始まります');
  });

  it('returns nothing for a file that is not in the SyncTeX data', () => {
    expect(syncTexForward(data, new Set(), 4)).toBeUndefined();
    expect(syncTexForward(data, new Set([999]), 4)).toBeUndefined();
  });

  it('maps the line that ends a paragraph across pages to its last typeset line', () => {
    // Every line box of the paragraph carries the line where TeX finished it (20).
    const text = [
      'SyncTeX Version:1', 'Input:1:a.tex', 'Output:pdf', 'Magnification:1000', 'Unit:1',
      'X Offset:0', 'Y Offset:0', 'Content:',
      '{1', '(1,20:0,100:1000,10,2', 'k1,18:10,100:5', 'x1,20:20,100', ')', '}1',
      '{2', '(1,20:0,50:1000,10,2', 'k1,19:10,50:5', 'x1,20:20,50', ')',
      '(1,20:0,80:1000,10,2', 'x1,20:20,80', ')', '}2', '',
    ].join('\n');
    const rect = syncTexForward(parseSyncTex(text), new Set([1]), 20)!;
    const unit = 1 / 65781.76;
    expect(rect.page).toBe(2);
    expect(rect.y).toBeCloseTo(70 * unit);
    // A line with words of its own still maps to its first typeset line.
    expect(syncTexForward(parseSyncTex(text), new Set([1]), 18)!.page).toBe(1);
  });

  it('applies the unit, magnification and offsets to the rectangle', () => {
    const text = [
      'SyncTeX Version:1', 'Input:1:a.tex', 'Output:pdf', 'Magnification:2000', 'Unit:2',
      'X Offset:0', 'Y Offset:0', 'Content:', '{1',
      '(1,5:1000,3000:100000,500,100', 'k1,5:20000,3000:10000', ')', '}1', '',
    ].join('\n');
    const rect = syncTexForward(parseSyncTex(text), new Set([1]), 5)!;
    const unit = 4 / 65781.76;
    expect(rect.page).toBe(1);
    expect(rect.x).toBeCloseTo(1000 * unit);
    expect(rect.y).toBeCloseTo(2500 * unit);
    expect(rect.width).toBeCloseTo(100000 * unit);
    expect(rect.height).toBeCloseTo(600 * unit);
  });
});

describe('inputTagsForFile', () => {
  const data = (...inputs: string[]) => parseSyncTex([
    'SyncTeX Version:1', ...inputs.map((p, i) => `Input:${i + 1}:${p}`), 'Output:pdf', 'Magnification:1000', 'Unit:1',
    'X Offset:0', 'Y Offset:0', 'Content:', '',
  ].join('\n'));
  const existing = (files: Record<string, string>) => async (p: string) => files[p];

  it('matches only the first existing candidate, as inverse search opens', async () => {
    const synctex = data('/proj/./main.tex');
    const resolve = existing({ '/proj/main.tex': '/proj/main.tex', '/proj/build/main.tex': '/proj/build/main.tex' });
    const tags = (file: string) => inputTagsForFile(synctex, file, '/proj/build', path.posix, resolve, ['/proj'], ['/proj']);
    expect(await tags('/proj/main.tex')).toEqual(new Set([1]));
    expect(await tags('/proj/build/main.tex')).toEqual(new Set());
  });

  it('falls back to a later candidate when the first does not exist', async () => {
    const synctex = data('/work/./main.tex');
    const resolve = existing({ '/proj/main.tex': '/proj/main.tex' });
    expect(await inputTagsForFile(synctex, '/proj/main.tex', '/proj/build', path.posix, resolve, ['/proj'], ['/proj']))
      .toEqual(new Set([1]));
  });

  it('matches a recorded path that is a link with another name', async () => {
    const synctex = data('/proj/./alias.tex', '/proj/./entry');
    const resolve = existing({
      '/proj/main.tex': '/proj/main.tex', '/proj/alias.tex': '/proj/main.tex', '/proj/entry': '/proj/main.tex',
    });
    expect(await inputTagsForFile(synctex, '/proj/main.tex', '/proj', path.posix, resolve, [], ['/proj']))
      .toEqual(new Set([1, 2]));
  });

  it('treats a directory whose name starts with two dots as inside the project', async () => {
    const synctex = data('/proj/./..hidden/entry');
    const resolve = existing({ '/proj/main.tex': '/proj/main.tex', '/proj/..hidden/entry': '/proj/main.tex' });
    expect(await inputTagsForFile(synctex, '/proj/main.tex', '/proj', path.posix, resolve, [], ['/proj']))
      .toEqual(new Set([1]));
  });

  it('does not resolve distribution files with other names', async () => {
    const synctex = data('/usr/share/texlive/texmf-dist/tex/latex/base/article.cls', '/proj/./main.tex');
    const asked: string[] = [];
    const resolve = async (p: string) => { asked.push(p); return p; };
    expect(await inputTagsForFile(synctex, '/proj/main.tex', '/proj', path.posix, resolve, [], ['/proj']))
      .toEqual(new Set([2]));
    expect(asked.some(p => p.endsWith('article.cls'))).toBe(false);
  });

  it('matches a file opened through a symbolic link', async () => {
    const synctex = data('/proj/./src/main.tex', '/proj/./other.tex');
    const resolve = existing({
      '/proj/main-link.tex': '/proj/src/main.tex', '/proj/src/main.tex': '/proj/src/main.tex', '/proj/other.tex': '/proj/other.tex',
    });
    expect(await inputTagsForFile(synctex, '/proj/main-link.tex', '/proj', path.posix, resolve, [], ['/proj']))
      .toEqual(new Set([1]));
  });
});
