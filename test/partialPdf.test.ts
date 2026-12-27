import { describe, expect, it } from 'vitest';
import mupdf from 'mupdf';
import { BLOCK_SIZE, READAHEAD, PartialFile, isTryLater, untilComplete } from '../src/partialPdf';
import { bigPdf } from './bigPdf';

const never = new AbortController().signal;

describe('PartialFile', () => {
  const file = (size: number) => new PartialFile(new Uint8Array(size), 'v1');
  const readInto = (f: PartialFile, position: number, length: number) => {
    const memory = new Uint8Array(length + 8);
    return { result: f.handle().read(memory, 8, length, position), memory };
  };

  it('reads what the download has written and records the rest as missing', () => {
    const f = new PartialFile(Uint8Array.from({ length: 3 * BLOCK_SIZE }, (_, i) => i & 0xff), 'v1');
    f.setReceived(BLOCK_SIZE + 10);
    const { result, memory } = readInto(f, 5, BLOCK_SIZE);
    expect(result).toBe(BLOCK_SIZE);
    expect(memory[8]).toBe(5);
    expect(readInto(f, BLOCK_SIZE, 11).result).toBe(-1);
    expect(f.misses).toBe(1);
    expect(f.complete).toBe(false);
  });

  it('returns 0 at the end of the file and clips reads that run past it', () => {
    const f = file(100);
    f.setReceived(100);
    expect(readInto(f, 100, 10).result).toBe(0);
    expect(readInto(f, 90, 50).result).toBe(10);
    expect(f.complete).toBe(true);
  });

  it('asks for block-aligned ranges of at least the readahead, merged, without present blocks', () => {
    const f = file(64 * BLOCK_SIZE);
    f.store(20 * BLOCK_SIZE, new Uint8Array(BLOCK_SIZE));
    readInto(f, 16 * BLOCK_SIZE + 3, 10);
    readInto(f, 17 * BLOCK_SIZE, 10);
    readInto(f, 63 * BLOCK_SIZE + 5, 100);
    expect(f.takeMissing()).toEqual([
      [16 * BLOCK_SIZE, 20 * BLOCK_SIZE],
      [21 * BLOCK_SIZE, 16 * BLOCK_SIZE + READAHEAD + BLOCK_SIZE],
      [63 * BLOCK_SIZE, 64 * BLOCK_SIZE],
    ]);
    expect(f.misses).toBe(0);
  });

  it('extends a range to cover a read longer than the readahead', () => {
    const f = file(64 * BLOCK_SIZE);
    readInto(f, 0, READAHEAD + 1);
    expect(f.takeMissing()).toEqual([[0, READAHEAD + BLOCK_SIZE]]);
  });

  it('marks the short last block present and does not overwrite bytes the download wrote', () => {
    const f = file(BLOCK_SIZE + 10);
    f.bytes.fill(1, 0, 20);
    f.setReceived(20);
    f.store(0, new Uint8Array(BLOCK_SIZE).fill(2));
    f.store(BLOCK_SIZE, new Uint8Array(10).fill(3));
    expect(f.bytes[19]).toBe(1);
    expect(f.bytes[20]).toBe(2);
    expect(f.has(0, BLOCK_SIZE + 10)).toBe(true);
    expect(f.takeMissing()).toEqual([]);
  });
});

describe('untilComplete', () => {
  const bytes = bigPdf(30);
  const render = (doc: mupdf.Document, pageIndex: number) => {
    const page = doc.loadPage(pageIndex);
    const pixmap = page.toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceRGB, false);
    const pixels = new Uint8Array(pixmap.getPixels());
    pixmap.destroy(); page.destroy();
    return pixels;
  };
  const open = (f: PartialFile) => () => {
    const stream = new mupdf.Stream(f.handle());
    try { return mupdf.Document.openDocument(stream, 'application/pdf'); } finally { stream.destroy(); }
  };

  it('opens the file and renders the first page exactly, fetching only part of it', async () => {
    const f = new PartialFile(new Uint8Array(bytes.byteLength), 'v1');
    let fetched = 0;
    let rounds = 0;
    const fetchBytes = async (start: number, end: number) => { fetched += end - start; rounds++; return bytes.slice(start, end); };
    const doc = await untilComplete(f, fetchBytes, open(f), d => d.destroy(), never);
    expect(await untilComplete(f, fetchBytes, () => doc.countPages(), () => {}, never)).toBe(30);
    const full = mupdf.Document.openDocument(bytes, 'application/pdf');
    const first = await untilComplete(f, fetchBytes, () => render(doc, 0), () => {}, never);
    expect(Buffer.from(first).equals(Buffer.from(render(full, 0)))).toBe(true);
    expect(rounds).toBeGreaterThan(1);
    expect(fetched).toBeLessThan(bytes.byteLength / 4);
    // A later page needs the page objects before it too, but comes out the same.
    const later = await untilComplete(f, fetchBytes, () => render(doc, 15), () => {}, never);
    expect(Buffer.from(later).equals(Buffer.from(render(full, 15)))).toBe(true);
    full.destroy(); doc.destroy();
  });

  it('needs no fetch for bytes the download has delivered', async () => {
    const f = new PartialFile(bytes.slice(), 'v1');
    f.setReceived(bytes.byteLength);
    const doc = await untilComplete(f, async () => { throw new Error('fetched'); }, open(f), d => d.destroy(), never);
    expect(doc.countPages()).toBe(30);
    doc.destroy();
  });

  it('rethrows errors that are not about missing data', async () => {
    const f = new PartialFile(new Uint8Array(100), 'v1');
    f.setReceived(100);
    await expect(untilComplete(f, async () => new Uint8Array(), () => { throw new Error('broken'); }, () => {}, never))
      .rejects.toThrow('broken');
    expect(isTryLater('TRYLATER')).toBe(true);
  });

  it('stops when aborted and passes fetch failures on', async () => {
    const f = new PartialFile(new Uint8Array(bytes.byteLength), 'v1');
    const abort = new AbortController();
    abort.abort();
    await expect(untilComplete(f, async () => bytes, open(f), d => d.destroy(), abort.signal)).rejects.toThrow();
    await expect(untilComplete(f, async () => { throw new Error('no ranges'); }, open(f), d => d.destroy(), never))
      .rejects.toThrow('no ranges');
  });
});
