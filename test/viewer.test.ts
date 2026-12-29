import { afterEach, describe, expect, it } from 'vitest';
import mupdf from 'mupdf';
import { readFileSync } from 'node:fs';
import { createViewer } from './viewerHarness';
import { bigPdf } from './bigPdf';

let viewer: ReturnType<typeof createViewer> | undefined;
afterEach(() => { viewer?.dispose(); viewer = undefined; });

describe('PDF links', () => {
  for (const mode of ['single', 'scroll']) {
    for (const rotation of [0, 90, 180, 270]) {
      it(`opens a link at its rendered position in ${mode} mode, rotation ${rotation}`, async () => {
        viewer = createViewer();
        viewer.evaluate(`viewMode = '${mode}';`);
        await viewer.load('with-links');
        viewer.evaluate(`pageRotations.set(0, ${rotation}); pageDimensionsCache.clear(); ${mode === 'scroll' ? 'renderScrollPage(0)' : 'renderPage()'};`);
        const root = mode === 'single' ? viewer.element('pdf-canvas') : viewer.element('scroll-container');
        const target = mode === 'single' ? root : root.querySelector('[data-page="0"]')!.querySelector('.scroll-page-canvas')!;
        const geometry = mode === 'single' ? 'singleTransform' : 'scrollTransforms.get(0)';
        // Locate the visible link independently using its actual MuPDF bounds and rotation.
        const point = viewer.evaluate(`transformPoint(${geometry}.matrix, 100, 82)`);
        const event = { target, clientX: point.x * target.rect.width / target.width, clientY: point.y * target.rect.height / target.height };
        await root.dispatch('mousedown', event);
        await root.dispatch('mouseup', event);
        expect(viewer.messages.filter(m => m.type === 'openExternal')).toEqual([{ type: 'openExternal', url: 'https://example.com' }]);
        viewer.messages.length = 0;
        const empty = viewer.evaluate(`transformPoint(${geometry}.matrix, 100, 710)`);
        await root.dispatch('mousedown', { target, clientX: empty.x * target.rect.width / target.width, clientY: empty.y * target.rect.height / target.height });
        await root.dispatch('mouseup', { target, clientX: empty.x * target.rect.width / target.width, clientY: empty.y * target.rect.height / target.height });
        expect(viewer.messages).toEqual([]);
      });
    }
  }
  for (const mode of ['single', 'scroll']) {
    for (const rotation of [0, 90]) {
      for (const modifier of ['ctrlKey', 'metaKey']) {
        it(`sends the page position on ${modifier}+click instead of following a link in ${mode} mode, rotation ${rotation}`, async () => {
          viewer = createViewer();
          viewer.evaluate(`viewMode = '${mode}';`);
          await viewer.load('with-links');
          viewer.evaluate(`pageRotations.set(0, ${rotation}); pageDimensionsCache.clear(); ${mode === 'scroll' ? 'renderScrollPage(0)' : 'renderPage()'};`);
          const root = mode === 'single' ? viewer.element('pdf-canvas') : viewer.element('scroll-container');
          const target = mode === 'single' ? root : root.querySelector('[data-page="0"]')!.querySelector('.scroll-page-canvas')!;
          const geometry = mode === 'single' ? 'singleTransform' : 'scrollTransforms.get(0)';
          const point = viewer.evaluate(`transformPoint(${geometry}.matrix, 100, 82)`);
          const event = { target, [modifier]: true, clientX: point.x * target.rect.width / target.width, clientY: point.y * target.rect.height / target.height };
          await root.dispatch('mousedown', event);
          await root.dispatch('mouseup', event);
          expect(viewer.messages).toHaveLength(1);
          const [message] = viewer.messages;
          expect(message).toMatchObject({ type: 'syncTexInverse', page: 1 });
          expect(message.x).toBeCloseTo(100, 6);
          expect(message.y).toBeCloseTo(82, 6);
        });
      }
    }
  }
  it('sends SyncTeX coordinates without the page /Rotate and CropBox', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.load('with-links');
    viewer.evaluate(`{ const o = doc.loadPage(0).getObject(); const box = (v) => { const a = doc.newArray(); for (const n of v) a.push(n); return a; };
      o.put('MediaBox', box([0, 0, 612, 792])); o.put('CropBox', box([50, 60, 560, 760])); o.put('Rotate', 90); }
      pageDimensionsCache.clear(); renderPage();`);
    const root = viewer.element('pdf-canvas');
    // The PDF user-space point (100, 700) is 100 pt from the left and 92 pt from the top of the MediaBox.
    const point = viewer.evaluate(`{ const p = doc.loadPage(0); const m = mupdf.Matrix.concat(p.getTransform(), singleTransform.matrix); p.destroy(); transformPoint(m, 100, 700) }`);
    const event = { target: root, ctrlKey: true, clientX: point.x * root.rect.width / root.width, clientY: point.y * root.rect.height / root.height };
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [message] = viewer.messages;
    expect(message.type).toBe('syncTexInverse');
    expect(message.x).toBeCloseTo(100, 6);
    expect(message.y).toBeCloseTo(92, 6);
  });

  it('follows the link at the clicked point when the host has no SyncTeX data', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.load('with-links');
    viewer.evaluate(`renderPage();`);
    const root = viewer.element('pdf-canvas');
    const point = viewer.evaluate(`transformPoint(singleTransform.matrix, 100, 82)`);
    const event = { target: root, ctrlKey: true, clientX: point.x * root.rect.width / root.width, clientY: point.y * root.rect.height / root.height };
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [request] = viewer.messages;
    expect(request).toMatchObject({ type: 'syncTexInverse', link: true, cjk: false });
    viewer.messages.length = 0;
    // An answer to an older click is ignored.
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: request.token - 1 } });
    expect(viewer.messages).toEqual([]);
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [latest] = viewer.messages.splice(0);
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: latest.token } });
    expect(viewer.messages).toEqual([{ type: 'openExternal', url: 'https://example.com' }]);
    // Answers arriving after a newer Ctrl+click: only the newer one is followed.
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [older] = viewer.messages.splice(0);
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [newer] = viewer.messages.splice(0);
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: older.token } });
    expect(viewer.messages).toEqual([]);
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: newer.token } });
    expect(viewer.messages).toEqual([{ type: 'openExternal', url: 'https://example.com' }]);
    viewer.messages.length = 0;
    // A plain click after a Ctrl+click cancels the pending answer.
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [cancelled] = viewer.messages.splice(0);
    const plain = { ...event, ctrlKey: false };
    await root.dispatch('mousedown', plain);
    await root.dispatch('mouseup', plain);
    viewer.messages.length = 0;
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: cancelled.token } });
    expect(viewer.messages).toEqual([]);
    // After a reload, the answer to a click on the previous file is ignored.
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    const [beforeReload] = viewer.messages.splice(0);
    await viewer.load('with-links');
    viewer.messages.length = 0;
    await viewer.window.dispatch('message', { data: { type: 'followLink', token: beforeReload.token } });
    expect(viewer.messages).toEqual([]);
  });

  it('resolves an internal link on the clicked scroll page', async () => {
    viewer = createViewer();
    await viewer.load('multi-page');
    viewer.evaluate(`const linkPage = doc.loadPage(1); linkPage.createLink([72,72,200,92], '#page=5'); linkPage.destroy(); renderScrollPage(1);`);
    const root = viewer.element('scroll-container');
    const target = root.querySelector('[data-page="1"]')!.querySelector('.scroll-page-canvas')!;
    await root.dispatch('mousedown', { target, clientX: 100, clientY: 82 });
    await root.dispatch('mouseup', { target, clientX: 100, clientY: 82 });
    expect(viewer.evaluate('currentPage')).toBe(4);
  });
});


describe('scroll raster lifetime', () => {
  it('copies exactly the same pixels as the single-page renderer', async () => {
    viewer = createViewer();
    await viewer.load('simple');
    viewer.evaluate('renderScrollPage(0);');
    const scrollImage = viewer.element('scroll-container').querySelector('[data-page="0"]')!.querySelector('.scroll-page-canvas')!.image;
    viewer.evaluate("viewMode = 'single'; renderPage();");
    const singleImage = viewer.element('pdf-canvas').image;
    expect(scrollImage.width).toBe(singleImage.width);
    expect(scrollImage.height).toBe(singleImage.height);
    expect(Buffer.from(scrollImage.data).equals(Buffer.from(singleImage.data))).toBe(true);
  });
});


describe('viewer settings', () => {
  it('preserves resolution and user zoom when a file reload omits settings', async () => {
    viewer = createViewer();
    await viewer.load('simple', { defaultZoom: 1.25, renderResolution: 192 });
    expect(viewer.evaluate('scale')).toBe(1.25);
    viewer.evaluate('applyScale(2);');
    await viewer.load('simple');
    expect(viewer.evaluate('scale')).toBe(2);
    expect(viewer.evaluate('computeRenderScale()')).toBe(4);
  });

  it('retains initial settings while waiting for a PDF password', async () => {
    viewer = createViewer();
    const doc = mupdf.Document.openDocument(readFileSync('test/fixtures/simple.pdf'), 'application/pdf') as mupdf.PDFDocument;
    const buffer = doc.saveToBuffer('encrypt=aes-256,user-password=secret,owner-password=owner');
    const bytes = new Uint8Array(buffer.asUint8Array());
    buffer.destroy(); doc.destroy();
    await viewer.loadData(bytes, { defaultZoom: 1.5, renderResolution: 192 });
    expect(viewer.messages).toContainEqual({ type: 'requestPassword' });
    await viewer.loadData(bytes, { password: 'secret' });
    expect(viewer.evaluate('scale')).toBe(1.5);
    expect(viewer.evaluate('computeRenderScale()')).toBe(3);
    expect(viewer.messages.filter(m => m.type === 'error')).toEqual([]);
  });
});


describe('document loading', () => {
  const encrypted = () => {
    const doc = mupdf.Document.openDocument(readFileSync('test/fixtures/simple.pdf'), 'application/pdf') as mupdf.PDFDocument;
    const buffer = doc.saveToBuffer('encrypt=aes-256,user-password=secret,owner-password=owner');
    const bytes = new Uint8Array(buffer.asUint8Array());
    buffer.destroy(); doc.destroy();
    return bytes;
  };
  const fixture = (name: string) => new Uint8Array(readFileSync(`test/fixtures/${name}.pdf`));
  const gate = () => { let open!: () => void; const promise = new Promise<void>(r => { open = r; }); return { promise, open }; };

  it('fetches the PDF with a range request and applies the settings sent with it', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', fixture('simple'));
    await viewer.loadUrl('pdf:a', { loadId: 0, defaultZoom: 1.5 });
    expect(viewer.requests).toEqual([{ url: 'pdf:a', headers: { Range: 'bytes=0-' } }]);
    expect(viewer.evaluate('totalPages')).toBe(1);
    expect(viewer.evaluate('scale')).toBe(1.5);
    expect(viewer.messages).toEqual([]);
    expect(viewer.status.some(t => /^Loading PDF… [\d.]+ MB \/ [\d.]+ MB$/.test(t))).toBe(true);
  });

  it('fills the status as a progress bar while loading and hides it afterwards', async () => {
    viewer = createViewer();
    const slow = gate();
    const bytes = fixture('simple');
    viewer.served.set('pdf:a', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:a', { loadId: 0 });
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    const status = viewer.element('status');
    expect([...status.classes].sort()).toEqual(['progress', 'visible']);
    const half = bytes.byteLength >> 1;
    expect(status.style['--progress']).toBe(`${(half / bytes.byteLength * 100).toFixed(1)}%`);
    slow.open();
    await load;
    expect(status.classes.has('visible')).toBe(false);
    expect(viewer.evaluate('totalPages')).toBe(1);
  });

  it('does not show stale progress from a read that finishes after a newer load', async () => {
    viewer = createViewer();
    const slow = gate();
    const bytes = fixture('multi-page');
    // Unlike the default harness, deliver the second chunk even after an abort,
    // as when a read has already resolved before the newer load arrives.
    viewer.evaluate('globalThis').fetch = async () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(bytes.slice(0, 100));
        await slow.promise;
        controller.enqueue(bytes.slice(100));
        controller.close();
      },
    }), { status: 206, headers: { 'Content-Range': `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}` } });
    const old = viewer.loadUrl('pdf:old', { loadId: 0 });
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    await viewer.loadData(fixture('simple'), { loadId: 1 });
    await new Promise(r => setTimeout(r, 120));
    slow.open();
    await old;
    expect(viewer.element('status').classes.has('visible')).toBe(false);
    expect(viewer.evaluate('totalPages')).toBe(1);
  });

  it('asks the host for the bytes when the fetch fails, keeping the settings', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', new Error('blocked'));
    await viewer.loadUrl('pdf:a', { loadId: 0, defaultZoom: 1.5 });
    expect(viewer.messages).toEqual([{ type: 'fetchFailed', loadId: 0 }]);
    await viewer.loadData(fixture('simple'), { loadId: 0 });
    expect(viewer.evaluate('totalPages')).toBe(1);
    expect(viewer.evaluate('scale')).toBe(1.5);
  });

  it('discards a fetch that completes after a newer load', async () => {
    viewer = createViewer();
    const slow = gate();
    viewer.served.set('pdf:old', { bytes: fixture('multi-page'), gate: slow.promise });
    viewer.served.set('pdf:new', fixture('simple'));
    const old = viewer.loadUrl('pdf:old', { loadId: 0 });
    await viewer.loadUrl('pdf:new', { loadId: 1 });
    slow.open();
    await old;
    expect(viewer.evaluate('totalPages')).toBe(1);
    expect(viewer.messages).toEqual([]);
  });

  it('ignores bytes for an older file version arriving after a newer one', async () => {
    viewer = createViewer();
    await viewer.loadData(fixture('multi-page'), { loadId: 1 });
    await viewer.loadData(fixture('simple'), { loadId: 0 });
    expect(viewer.evaluate('totalPages')).toBe(5);
  });

  it('opens an encrypted PDF with the entered password without fetching it again', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', encrypted());
    await viewer.loadUrl('pdf:a', { loadId: 0 });
    expect(viewer.messages).toEqual([{ type: 'requestPassword', loadId: 0 }]);
    await viewer.window.dispatch('message', { data: { type: 'password', loadId: 0, password: 'secret' } });
    expect(viewer.requests).toHaveLength(1);
    expect(viewer.evaluate('totalPages')).toBe(1);
    expect(viewer.evaluate('pendingPassword')).toBeNull();
  });

  it('does not apply a password to a file version that is being replaced', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', encrypted());
    await viewer.loadUrl('pdf:a', { loadId: 0 });
    const slow = gate();
    viewer.served.set('pdf:b', { bytes: encrypted(), gate: slow.promise });
    const reload = viewer.loadUrl('pdf:b', { loadId: 1 });
    await viewer.window.dispatch('message', { data: { type: 'password', loadId: 0, password: 'secret' } });
    expect(viewer.evaluate('doc')).toBeNull();
    slow.open();
    await reload;
    expect(viewer.messages).toEqual([{ type: 'requestPassword', loadId: 0 }, { type: 'requestPassword', loadId: 1 }]);
  });

  it('accepts the correct password after an empty one', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', encrypted());
    await viewer.loadUrl('pdf:a', { loadId: 0 });
    await viewer.window.dispatch('message', { data: { type: 'password', loadId: 0, password: '' } });
    await viewer.window.dispatch('message', { data: { type: 'password', loadId: 0, password: 'secret' } });
    expect(viewer.evaluate('totalPages')).toBe(1);
    expect(viewer.messages.filter(m => m.type === 'error')).toEqual([]);
  });

  it('cancels the transfer when the body exceeds its declared size', async () => {
    viewer = createViewer();
    let cancelled = false;
    const bytes = fixture('simple');
    viewer.evaluate('globalThis').fetch = async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(bytes); },
      cancel() { cancelled = true; },
    }), { status: 206, headers: { 'Content-Range': `bytes 0-9/10` } });
    await viewer.loadUrl('pdf:a', { loadId: 0 });
    expect(cancelled).toBe(true);
    expect(viewer.messages).toEqual([{ type: 'fetchFailed', loadId: 0 }]);
  });

  it('releases the downloaded bytes once an unencrypted PDF opens', async () => {
    viewer = createViewer();
    viewer.served.set('pdf:a', fixture('simple'));
    await viewer.loadUrl('pdf:a', { loadId: 0 });
    expect(viewer.evaluate('pendingPassword')).toBeNull();
  });

  it('shows a message without inline styles when the PDF has no outline', async () => {
    viewer = createViewer();
    await viewer.load('simple');
    const panel = viewer.element('outline-panel');
    expect(panel.children.map(c => [c.className, c.textContent])).toEqual([['outline-empty', 'No outline']]);
  });
});

describe('progressive loading', () => {
  const bytes = bigPdf(30);
  const gate = () => { let open!: () => void; const promise = new Promise<void>(r => { open = r; }); return { promise, open }; };
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise(r => setTimeout(r, 0));
  };
  /** Page 1 as the viewer draws it at the current scale, from the whole file. */
  const expectedFirstPage = (v: ReturnType<typeof createViewer>) => {
    v.evaluate('globalThis').bigBytes = bytes;
    return v.evaluate(`(() => {
      const d = engine.Document.openDocument(bigBytes, 'application/pdf');
      const p = d.loadPage(0);
      const b = p.getBounds();
      const g = createPageTransform(engine, b, clampRenderScale(computeRenderScale(), 612, 792), 0);
      const px = p.toPixmap(g.matrix, engine.ColorSpace.DeviceRGB, false);
      const image = pixmapImage(px);
      px.destroy(); p.destroy(); d.destroy();
      return image;
    })()`);
  };
  const rangeBytes = (v: ReturnType<typeof createViewer>) => v.requests
    .map(r => /^bytes=(\d+)-(\d+)$/.exec(r.headers.Range))
    .filter(m => m !== null)
    .reduce((sum, m) => sum + Number(m![2]) - Number(m![1]) + 1, 0);

  it('draws the first page of a large PDF before the download finishes, then opens it as usual', async () => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    const container = viewer.element('scroll-container');
    await settle(() => container.children[0]?.children[0].image !== undefined);

    expect(viewer.evaluate('doc')).toBe(null);
    expect(container.children).toHaveLength(30);
    expect(container.children[2].children[0].image).toBeUndefined();
    const drawn = container.children[0].children[0].image;
    const expected = expectedFirstPage(viewer);
    expect([drawn.width, drawn.height]).toEqual([expected.width, expected.height]);
    expect(Buffer.from(drawn.data).equals(Buffer.from(expected.data))).toBe(true);
    expect(viewer.element('page-count').textContent).toBe('30');
    // Only the parts the first page needs, beyond the half the download has delivered.
    expect(rangeBytes(viewer)).toBeGreaterThan(0);
    expect(rangeBytes(viewer)).toBeLessThan(bytes.byteLength / 4);

    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
    expect(container.children).toHaveLength(30);
    expect(container.children[0].dataset.page).toBe('0');
    expect(viewer.messages.filter(m => m.type === 'error')).toEqual([]);
  });

  it('draws the page in single-page mode', async () => {
    viewer = createViewer();
    viewer.evaluate("PROGRESSIVE_MIN_BYTES = 0; setViewMode('single');");
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    const canvas = viewer.element('pdf-canvas');
    await settle(() => canvas.image !== undefined);
    expect(viewer.evaluate('doc')).toBe(null);
    const expected = expectedFirstPage(viewer);
    expect(Buffer.from(canvas.image.data).equals(Buffer.from(expected.data))).toBe(true);
    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
  });

  it('waits for the whole file when range requests are not answered as ranges', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, noRanges: true });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    await settle(() => viewer!.requests.length > 1);
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    expect(viewer.element('scroll-container').children).toHaveLength(0);
    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
    expect(viewer.messages.filter(m => m.type === 'error')).toEqual([]);
  });

  it('keeps the previous version in view on a reload instead of previewing', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    viewer.served.set('pdf:big', bytes);
    await viewer.loadUrl('pdf:big', { loadId: 0 });
    viewer.requests.length = 0;
    await viewer.loadUrl('pdf:big', { loadId: 1 });
    expect(viewer.requests).toEqual([{ url: 'pdf:big', headers: { Range: 'bytes=0-' } }]);
  });

  it('leaves files under the size threshold to the download alone', async () => {
    viewer = createViewer();
    viewer.evaluate(`PROGRESSIVE_MIN_BYTES = ${bytes.byteLength + 1};`);
    viewer.served.set('pdf:big', bytes);
    await viewer.loadUrl('pdf:big', { loadId: 0 });
    expect(viewer.requests).toEqual([{ url: 'pdf:big', headers: { Range: 'bytes=0-' } }]);
  });

  it('stops when a range answer is from another version of the file', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, rangeVersion: '"v2"' });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    await settle(() => viewer!.requests.length > 1);
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    expect(viewer.element('scroll-container').children).toHaveLength(0);
    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
  });

  it('waits for the whole file when the download has no version label', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, noVersion: true });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 0));
    expect(viewer.requests).toHaveLength(1);
    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
  });

  it('removes the preview when the download fails', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, failAfterGate: true });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    const container = viewer.element('scroll-container');
    await settle(() => container.children.length > 0);
    slow.open();
    await load;
    expect(viewer.messages).toEqual([{ type: 'fetchFailed', loadId: 0 }]);
    expect(container.children).toHaveLength(0);
    expect(viewer.element('page-count').textContent).toBe('1');
  });

  it('draws only the part of the page in view at a high zoom', async () => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0, defaultZoom: 8 });
    const container = viewer.element('scroll-container');
    await settle(() => container.children[0]?.children[0].image !== undefined);
    const wrapper = container.children[0];
    expect([wrapper.style.width, wrapper.style.height]).toEqual([`${612 * 8}px`, `${792 * 8}px`]);
    // The container is 800 × 600 CSS pixels; the margin is 600 on each side that can scroll into view.
    const tile = wrapper.children[0];
    expect([tile.width, tile.height]).toEqual([1400, 1200]);
    expect([tile.style.width, tile.style.height]).toEqual(['1400px', '1200px']);
    slow.open();
    await load;
  });

  /** Start loading with the download held, and wait for the preview's first page. */
  const startPreview = async (extra: Record<string, unknown> = {}) => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0, ...extra });
    const container = viewer.element('scroll-container');
    await settle(() => container.children[0]?.children[0].image !== undefined);
    return { v: viewer, load, container, finish: async () => { slow.open(); await load; } };
  };
  /** Wait out the delay after a zoom change and the fetches of the redraw. */
  const redrawn = async (done: () => boolean) => {
    await new Promise(r => setTimeout(r, 200));
    await settle(done);
  };
  const tileOf = (wrapper: any) => {
    const { left, top, width, height } = wrapper.children[0].style;
    return [left, top, width, height].map(parseFloat);
  };

  it('draws only a view-sized tile of a page ahead of the view at a high zoom', async () => {
    const { v, container, finish } = await startPreview({ defaultZoom: 8 });
    const next = container.children[1];
    const scroller = v.element('canvas-container');
    // The second page starts 100 pixels below the view.
    scroller.scrollTop = 792 * 8 - 600 - 100;
    await scroller.dispatch('scroll');
    await redrawn(() => next.children[0].image !== undefined);
    expect([next.children[0].width, next.children[0].height]).toEqual([1400, 1200]);
    // Once in view, the part shown is drawn.
    scroller.scrollTop = 792 * 8 + 3000;
    await scroller.dispatch('scroll');
    await redrawn(() => tileOf(next)[1] > 0);
    expect(tileOf(next)).toEqual([0, 2400, 1400, 1800]);
    await finish();
  });

  it('draws the part scrolled into view during a preview', async () => {
    const { v, container, finish } = await startPreview({ defaultZoom: 8 });
    const wrapper = container.children[0];
    const scroller = v.element('canvas-container');
    scroller.scrollLeft = 2000;
    scroller.scrollTop = 3000;
    await scroller.dispatch('scroll');
    await redrawn(() => tileOf(wrapper)[0] > 0);
    expect(container.children).toHaveLength(30);
    expect(container.children[0]).toBe(wrapper);
    expect(tileOf(wrapper)).toEqual([1400, 2400, 2000, 1800]);
    const canvas = wrapper.children[0];
    expect([canvas.image.width, canvas.image.height]).toEqual([2000, 1800]);
    await finish();
  });

  it('draws a later page once the preview is scrolled near it', async () => {
    const { v, container, finish } = await startPreview();
    // Every page has its place from the start; only those near the view are drawn.
    expect(container.children).toHaveLength(30);
    expect(container.children[2].children[0].image).toBeUndefined();
    const scroller = v.element('canvas-container');
    scroller.scrollTop = 1000;
    await scroller.dispatch('scroll');
    await redrawn(() => container.children[2].children[0].image !== undefined);
    expect(container.children[2].children[0].image).toBeDefined();
    await finish();
  });

  it('redraws a page that a wider next page moves sideways', async () => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:mixed', { bytes: bigPdf(30, 400, page => page ? 792 : 612), gate: slow.promise });
    const load = viewer.loadUrl('pdf:mixed', { loadId: 0, defaultZoom: 8 });
    const container = viewer.element('scroll-container');
    await settle(() => container.children[0]?.children[0].image !== undefined);
    const scroller = viewer.element('canvas-container');
    // The bottom right corner of the first page, where the second one comes into view.
    scroller.scrollLeft = 612 * 8 - 800;
    scroller.scrollTop = 792 * 8 + 32 - 600;
    await scroller.dispatch('scroll');
    await redrawn(() => container.children[1].children[0].image !== undefined);
    // The first page is now centred 720 pixels further right.
    await redrawn(() => tileOf(container.children[0])[0] === 2776);
    expect(tileOf(container.children[0])[0]).toBe(612 * 8 - 800 - 720 - 600);
    slow.open();
    await load;
  });

  it('still draws the preview when the zoom changes while the first page is being drawn', async () => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    viewer.evaluate(`{
      const render = renderTile;
      let zoomed = false;
      renderTile = (...args) => {
        if (!zoomed) { zoomed = true; setScale(2); }
        return render(...args);
      };
    }`);
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    const container = viewer.element('scroll-container');
    await redrawn(() => container.children[0]?.children[0].image !== undefined);
    expect(container.children[0].style.width).toBe(`${612 * 2}px`);
    expect(container.children[0].children[0].image.width).toBe(612 * 2);
    slow.open();
    await load;
  });

  it('redraws the preview at a new zoom level and keeps that level when the file opens', async () => {
    const { v, container, finish } = await startPreview({ defaultZoom: 1 });
    const wrapper = container.children[0];
    v.evaluate('setScale(8);');
    // Stretched at once, then drawn again.
    expect(wrapper.style.width).toBe(`${612 * 8}px`);
    await redrawn(() => wrapper.children[0].width === 1400);
    expect([wrapper.children[0].width, wrapper.children[0].height]).toEqual([1400, 1200]);
    await finish();
    expect(v.evaluate('scale')).toBe(8);
    expect(container.children[0].style.width).toBe(`${612 * 8}px`);
  });

  it('keeps a zoom level chosen before the preview has anything to show', async () => {
    viewer = createViewer();
    viewer.layoutPages();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    const ranges = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, rangeGate: ranges.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0, defaultZoom: 1 });
    await settle(() => viewer!.requests.length > 1);
    viewer.evaluate('setScale(2);');
    ranges.open();
    const container = viewer.element('scroll-container');
    await settle(() => container.children[0]?.children[0].image !== undefined);
    expect(container.children[0].children[0].image.width).toBe(612 * 2);
    slow.open();
    await load;
    expect(viewer.evaluate('scale')).toBe(2);
  });

  it('cancels its range requests when the download finishes first', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const ranges = gate();
    viewer.served.set('pdf:big', { bytes, gate: Promise.resolve(), rangeGate: ranges.promise });
    await viewer.loadUrl('pdf:big', { loadId: 0 });
    expect(viewer.evaluate('totalPages')).toBe(30);
    expect(viewer.rangeSignals.length).toBeGreaterThan(0);
    expect(viewer.rangeSignals.every(signal => signal.aborted)).toBe(true);
    ranges.open();
  });

  it('removes the preview when the version that replaces it does not open', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const old = viewer.loadUrl('pdf:big', { loadId: 0 });
    const container = viewer.element('scroll-container');
    await settle(() => container.children.length > 0);
    expect(viewer.element('page-count').textContent).toBe('30');
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/corrupted.pdf')), { loadId: 1 });
    expect(viewer.messages.some(m => m.type === 'error')).toBe(true);
    expect(container.children).toHaveLength(0);
    expect(viewer.element('page-count').textContent).toBe('1');
    slow.open();
    await old;
  });

  it('draws the preview again in the view mode switched to', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise });
    const load = viewer.loadUrl('pdf:big', { loadId: 0 });
    await settle(() => viewer!.element('scroll-container').children.length > 0);
    viewer.evaluate("setViewMode('single');");
    const canvas = viewer.element('pdf-canvas');
    await settle(() => canvas.image !== undefined);
    expect(Buffer.from(canvas.image.data).equals(Buffer.from(expectedFirstPage(viewer).data))).toBe(true);
    slow.open();
    await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
  });

  const linked = bigPdf(30, 400, undefined, { target: 20 });
  /** A preview of `linked` whose download stays half done until `download.open()`. */
  const startLinkedPreview = async (mode = 'scroll') => {
    const v = viewer = createViewer();
    v.layoutPages();
    v.evaluate(`PROGRESSIVE_MIN_BYTES = 0; setViewMode('${mode}');`);
    const download = gate();
    v.served.set('pdf:linked', { bytes: linked, gate: download.promise });
    const load = v.loadUrl('pdf:linked', { loadId: 0 });
    await settle(() => v.evaluate('preview?.links.has(0)'));
    return { v, download, load };
  };
  const scrollPage = (v: ReturnType<typeof createViewer>, i: number) => v.element('scroll-container').children[i];
  /** Where page 1 shows a point of page space, in client coordinates. */
  const clientPoint = (v: ReturnType<typeof createViewer>, mode: string, x: number, y: number) => {
    const target = mode === 'single' ? v.element('pdf-canvas') : scrollPage(v, 0).children[0];
    if (mode === 'single') target.rect = { left: 0, top: 0, width: 612, height: 792 };
    return { target: mode === 'single' ? target : v.element('scroll-container'), event: { clientX: x, clientY: y, target } };
  };

  it('draws further pages as they are scrolled to, fetching what they need', async () => {
    const { v, download, load } = await startLinkedPreview();
    expect(scrollPage(v, 19).children[0].image).toBeUndefined();
    const fetched = rangeBytes(v);

    v.element('canvas-container').scrollTop = 19 * 792;
    await v.element('canvas-container').dispatch('scroll');
    await settle(() => scrollPage(v, 19).children[0].image !== undefined);

    expect(v.evaluate('doc')).toBe(null);
    expect(scrollPage(v, 19).children[0].image).toBeDefined();
    expect(scrollPage(v, 10).children[0].image).toBeUndefined();
    expect(v.element('page-input').value).toBe('20');
    expect(rangeBytes(v)).toBeGreaterThan(fetched);
    expect(rangeBytes(v)).toBeLessThan(linked.byteLength / 2);
    download.open();
    await load;
    // The full document opens at the page that was being read.
    expect(v.evaluate('currentPage')).toBe(19);
    expect(v.element('canvas-container').scrollTop).toBe(19 * 792);
  });

  for (const mode of ['scroll', 'single']) {
    it(`selects text on a preview page in ${mode} mode and keeps it when the document opens`, async () => {
      const { v, download, load } = await startLinkedPreview(mode);
      // "Page 1" has its baseline 150 points above the bottom of the page.
      const { target, event } = clientPoint(v, mode, 110, 630);
      await target.dispatch('dblclick', event);
      await v.evaluate('copySelection()');
      expect(v.clipboard).toEqual(['Page']);
      const overlay = mode === 'single' ? v.element('search-overlay') : scrollPage(v, 0).children[1];
      expect(overlay.fills.length).toBeGreaterThan(0);

      download.open();
      await load;
      await v.evaluate('copySelection()');
      expect(v.clipboard).toEqual(['Page', 'Page']);
    });

    it(`follows links on a preview page in ${mode} mode`, async () => {
      const { v, download, load } = await startLinkedPreview(mode);
      const click = async (x: number, y: number) => {
        const { target, event } = clientPoint(v, mode, x, y);
        await target.dispatch('mousedown', event);
        await target.dispatch('mouseup', event);
      };
      await click(100, 145);
      expect(v.messages).toContainEqual({ type: 'openExternal', url: 'https://example.com/' });
      await click(100, 75);
      expect(v.element('page-input').value).toBe('20');
      if (mode === 'single') {
        // Page 1 must not stay clickable while page 20 is on its way.
        await settle(() => v.evaluate('preview.shown?.startsWith("19 ")'));
        expect(v.evaluate('preview.shown')).toMatch(/^19 /);
      }
      expect(v.evaluate('doc')).toBe(null);
      download.open();
      await load;
      expect(v.evaluate('currentPage')).toBe(19);
    });
  }

  it('redraws the preview at a new zoom and keeps that zoom when the document opens', async () => {
    const { v, download, load } = await startLinkedPreview();
    v.evaluate('applyScale(2)');
    await settle(() => scrollPage(v, 0).children[0].image.width > 612);
    expect(scrollPage(v, 0).style.width).toBe('1224px');
    expect(scrollPage(v, 0).children[0].image.width).toBeGreaterThan(612);
    download.open();
    await load;
    expect(v.evaluate('scale')).toBe(2);
  });

  it('stretches the single preview page to a new zoom until it is redrawn', async () => {
    const { v, download, load } = await startLinkedPreview('single');
    const canvas = v.element('pdf-canvas');
    v.evaluate('applyScale(2)');
    expect([canvas.style.width, canvas.style.height]).toEqual(['1224px', '1584px']);
    await settle(() => canvas.width === 1224);
    expect(canvas.width).toBe(1224);
    download.open();
    await load;
  });

  it('picks the word under a double-click on a preview page, not the nearest character', async () => {
    const { v, download, load } = await startLinkedPreview();
    // Just inside the right edge of the "e" of "Page 1", where the space's centre is nearer.
    const { target, event } = clientPoint(v, 'scroll', 169, 630);
    await target.dispatch('dblclick', event);
    await v.evaluate('copySelection()');
    expect(v.clipboard).toEqual(['Page']);
    download.open();
    await load;
  });

  it('can still return to a drawn page after range requests stop working', async () => {
    const { v, download, load } = await startLinkedPreview('single');
    const canvas = v.element('pdf-canvas');
    (v.served.get('pdf:linked') as { noRanges?: boolean }).noRanges = true;
    const requests = v.requests.length;
    v.evaluate('goToPage(19)');
    await settle(() => v.requests.length > requests);
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    expect(canvas.width).toBe(0);
    v.evaluate('goToPage(0)');
    await settle(() => canvas.width > 0);
    expect(canvas.width).toBeGreaterThan(0);
    download.open();
    await load;
    expect(v.evaluate('currentPage')).toBe(0);
  });

  it('stops answering clicks on an old preview once a newer load starts', async () => {
    const { v, download, load } = await startLinkedPreview();
    const { target, event } = clientPoint(v, 'scroll', 110, 630);
    await target.dispatch('dblclick', event);
    const next = gate();
    v.served.set('pdf:newer', { bytes: linked, gate: next.promise, noRanges: true });
    const newer = v.loadUrl('pdf:newer', { loadId: 1 });
    await v.evaluate('copySelection()');
    expect(v.clipboard).toEqual([]);
    await target.dispatch('dblclick', event);
    await v.evaluate('copySelection()');
    expect(v.clipboard).toEqual([]);
    download.open(); next.open();
    await load; await newer;
    expect(v.evaluate('totalPages')).toBe(30);
  });

  it('stops drawing a preview once a newer load starts', async () => {
    viewer = createViewer();
    viewer.evaluate('PROGRESSIVE_MIN_BYTES = 0;');
    const slow = gate();
    const ranges = gate();
    viewer.served.set('pdf:big', { bytes, gate: slow.promise, rangeGate: ranges.promise });
    const old = viewer.loadUrl('pdf:big', { loadId: 0 });
    // The preview is waiting on its first range request.
    await settle(() => viewer!.requests.length > 1);
    const newer = gate();
    viewer.served.set('pdf:newer', { bytes, gate: newer.promise, noRanges: true });
    const load = viewer.loadUrl('pdf:newer', { loadId: 1 });
    ranges.open();
    for (let i = 0; i < 100; i++) await new Promise(r => setTimeout(r, 0));
    expect(viewer.element('scroll-container').children).toHaveLength(0);
    slow.open(); newer.open();
    await old; await load;
    expect(viewer.evaluate('totalPages')).toBe(30);
  });
});


describe('document selection lifecycle', () => {
  it('drops selected text and pending drag painting when the document reloads', async () => {
    viewer = createViewer();
    viewer.evaluate("viewMode = 'single';");
    await viewer.load('searchable');
    const canvas = viewer.element('pdf-canvas');
    await canvas.dispatch('dblclick', { clientX: 80, clientY: 67 });
    await viewer.evaluate('copySelection()');
    expect(viewer.clipboard).toEqual(['Hello']);
    await canvas.dispatch('mousedown', { clientX: 75, clientY: 67 });
    await canvas.dispatch('mousemove', { clientX: 95, clientY: 67 });
    expect(viewer.frames.size).toBe(1);
    await viewer.load('simple');
    expect(viewer.frames.size).toBe(0);
    expect(viewer.evaluate('isDragging')).toBe(false);
    expect(viewer.evaluate('selectionPageChars.length')).toBe(0);
    await viewer.evaluate('copySelection()');
    expect(viewer.clipboard).toEqual(['Hello']);
    expect(viewer.element('search-overlay').fills).toEqual([]);
  });
  for (const mode of ['single', 'scroll']) {
    it(`selects a word from its edge but nothing from a space in ${mode} mode`, async () => {
      viewer = createViewer();
      viewer.evaluate(`viewMode = '${mode}';`);
      await viewer.load('searchable');
      viewer.evaluate(mode === 'scroll' ? 'renderScrollPage(0)' : 'renderPage()');
      const root = viewer.element(mode === 'single' ? 'pdf-canvas' : 'scroll-container');
      const target = mode === 'single' ? root : root.querySelector('[data-page="0"]')!.querySelector('.scroll-page-canvas')!;
      const geometry = mode === 'single' ? 'singleTransform' : 'scrollTransforms.get(0)';
      // Double-click a fraction of the way across a character of "Hello World".
      const dblclick = async (index: number, fraction: number) => {
        const point = viewer!.evaluate(`{ const q = buildCharList(0)[${index}].quad;
          transformPoint(${geometry}.matrix, q[0] + (q[2] - q[0]) * ${fraction}, (q[1] + q[5]) / 2) }`);
        await root.dispatch('dblclick', { target, clientX: point.x * target.rect.width / target.width, clientY: point.y * target.rect.height / target.height });
        await viewer!.evaluate('copySelection()');
      };
      await dblclick(5, 0.5);
      expect(viewer.clipboard).toEqual([]);
      await dblclick(6, 0.05);
      expect(viewer.clipboard).toEqual(['World']);
      // A space leaves the existing selection alone.
      await dblclick(5, 0.5);
      expect(viewer.clipboard).toEqual(['World', 'World']);
    });
  }
  it('does not paint a previous page selection on the next single page', async () => {
    viewer = createViewer();
    viewer.evaluate("viewMode = 'single';");
    await viewer.load('searchable');
    await viewer.element('pdf-canvas').dispatch('dblclick', { clientX: 80, clientY: 67 });
    expect(viewer.element('search-overlay').fills.length).toBeGreaterThan(0);
    viewer.evaluate('goToPage(1);');
    expect(viewer.element('search-overlay').fills).toEqual([]);
  });
});


describe('search overlays', () => {
  it('clears scroll highlights when the query becomes empty', async () => {
    viewer = createViewer();
    await viewer.load('searchable');
    viewer.evaluate('renderScrollPage(0); startSearch("Hello");');
    const overlay = viewer.element('scroll-container').querySelector('[data-page="0"]')!.querySelector('.scroll-page-overlay')!;
    expect(overlay.fills.length).toBeGreaterThan(0);
    viewer.evaluate('startSearch("");');
    expect(overlay.fills).toEqual([]);
    expect(viewer.element('search-info').textContent).toBe('');
  });
  it('clears search safely when reloading with fewer pages', async () => {
    viewer = createViewer();
    await viewer.load('searchable');
    viewer.evaluate('renderScrollPage(1); currentPage = 1; startSearch("Page");');
    await viewer.load('simple');
    expect(viewer.evaluate('searchQuery')).toBe('');
    expect(viewer.evaluate('currentPage')).toBe(0);
  });
});


describe('incremental search', () => {
  it('searches the page navigated to while idle work is pending and paints its hits', async () => {
    viewer = createViewer();
    await viewer.load('searchable');
    viewer.evaluate('renderScrollPage(1); startSearch("Page"); goToPage(1);');
    viewer.flushIdle();
    expect(viewer.evaluate('getTotalHits()')).toBe(1);
    expect(viewer.element('search-info').textContent).toBe('- / 1');
    const overlay = viewer.element('scroll-container').querySelector('[data-page="1"]')!.querySelector('.scroll-page-overlay')!;
    expect(overlay.fills.length).toBeGreaterThan(0);
  });
  it('keeps the selected hit when earlier pages finish searching', async () => {
    viewer = createViewer();
    await viewer.load('multi-page');
    viewer.evaluate('goToPage(3); startSearch("Page"); navigateSearch(1);');
    viewer.flushIdle();
    expect(viewer.evaluate('searchHitIndex')).toBe(3);
    expect(viewer.evaluate('currentPage')).toBe(3);
    expect(viewer.element('search-info').textContent).toBe('4 / 5');
  });
  it('cancels old idle work when the query is replaced', async () => {
    viewer = createViewer();
    await viewer.load('searchable');
    viewer.evaluate('startSearch("Page"); startSearch("Hello");');
    viewer.flushIdle();
    expect(viewer.evaluate('searchHits.map(hits => hits.length)')).toEqual([1, 0]);
  });
});


describe('thumbnail initialization', () => {
  it('forwards the password used to open the document to the worker', async () => {
    viewer = createViewer();
    const doc = mupdf.Document.openDocument(readFileSync('test/fixtures/simple.pdf'), 'application/pdf') as mupdf.PDFDocument;
    const buffer = doc.saveToBuffer('encrypt=aes-256,user-password=secret,owner-password=owner');
    const bytes = new Uint8Array(buffer.asUint8Array());
    buffer.destroy(); doc.destroy();
    await viewer.loadData(bytes, { password: 'secret' });
    await viewer.finishThumbnailFetch(0);
    expect(viewer.workerMessages).toHaveLength(1);
    expect(viewer.workerMessages[0]).toMatchObject({ type: 'init', password: 'secret', data: bytes });
  });
  it('ignores a stale worker fetch completing after a reload', async () => {
    viewer = createViewer();
    await viewer.load('simple');
    await viewer.load('searchable');
    await viewer.finishThumbnailFetch(1);
    await viewer.finishThumbnailFetch(0);
    expect(viewer.workerMessages).toHaveLength(1);
    expect(viewer.workerMessages[0].data).toEqual(readFileSync('test/fixtures/searchable.pdf'));
  });
});


describe('transformed viewer interactions', () => {
  for (const mode of ['single', 'scroll']) {
    for (const rotation of [0, 90, 180, 270]) {
      it(`selects the visible word at fractional zoom and DPI in ${mode}, rotation ${rotation}`, async () => {
        viewer = createViewer();
        viewer.evaluate(`viewMode = '${mode}'; dpr = 1.25;`);
        await viewer.load('searchable', { defaultZoom: 1.33, renderResolution: 144 });
        viewer.evaluate(`pageRotations.set(0, ${rotation}); pageDimensionsCache.clear(); ${mode === 'single' ? 'renderPage()' : 'renderScrollPage(0)'}; startSearch('Hello');`);
        const root = mode === 'single' ? viewer.element('pdf-canvas') : viewer.element('scroll-container');
        const target = mode === 'single' ? root : root.querySelector('[data-page="0"]')!.querySelector('.scroll-page-canvas')!;
        const overlay = mode === 'single' ? viewer.element('search-overlay') : root.querySelector('[data-page="0"]')!.querySelector('.scroll-page-overlay')!;
        const highlight = overlay.fills[0];
        // Click the center of the painted search hit, in actual CSS dimensions.
        const x = (highlight[0] + highlight[4]) / 2;
        const y = (highlight[1] + highlight[5]) / 2;
        await root.dispatch('dblclick', { target, clientX: x * target.rect.width / target.width, clientY: y * target.rect.height / target.height });
        await viewer.evaluate('copySelection()');
        expect(viewer.clipboard).toEqual(['Hello']);
        expect(overlay.fills.length).toBe(2);
      });
    }
  }
  it('hit-tests a clipped tile after CSS resizing before the next render', async () => {
    viewer = createViewer();
    await viewer.load('simple', { defaultZoom: 4, renderResolution: 144 });
    viewer.evaluate(`const p = doc.loadPage(0); p.createLink([400,400,480,450], 'https://example.com/tile').destroy(); p.destroy();`);
    const root = viewer.element('scroll-container');
    const wrapper = root.querySelector('[data-page="0"]')!;
    wrapper.rect = { left: -1000, top: -1000, width: 2448, height: 3168 };
    viewer.evaluate('renderScrollPage(0);');
    expect(viewer.evaluate('pageTiles.get(0).cssLeft')).toBeGreaterThan(0);
    expect(viewer.evaluate('pageTiles.get(0).cssTop')).toBeGreaterThan(0);
    const target = wrapper.querySelector('.scroll-page-canvas')!;
    // Simulate CSS zoom while retaining the old tile pixels until the debounce fires.
    target.rect = { left: -200, top: -150, width: parseFloat(target.style.width) * 1.25, height: parseFloat(target.style.height) * 1.25 };
    const local = viewer.evaluate('transformPoint(scrollTransforms.get(0).matrix, 440, 425)');
    const event = { target, clientX: target.rect.left + local.x * target.rect.width / target.width, clientY: target.rect.top + local.y * target.rect.height / target.height };
    await root.dispatch('mousedown', event);
    await root.dispatch('mouseup', event);
    expect(viewer.messages).toContainEqual({ type: 'openExternal', url: 'https://example.com/tile' });
  });
});

describe('page rotation across reloads', () => {
  const fixture = (name: string) => new Uint8Array(readFileSync(`test/fixtures/${name}.pdf`));
  const encrypted = () => {
    const doc = mupdf.Document.openDocument(readFileSync('test/fixtures/multi-page.pdf'), 'application/pdf') as mupdf.PDFDocument;
    const buffer = doc.saveToBuffer('encrypt=aes-256,user-password=secret,owner-password=owner');
    const bytes = new Uint8Array(buffer.asUint8Array());
    buffer.destroy(); doc.destroy();
    return bytes;
  };
  const rotate = async (page: number) => {
    viewer!.evaluate(`currentPage = ${page};`);
    await viewer!.element('btn-rotate').dispatch('click');
  };
  const pageSize = (page: number) => viewer!.evaluate(`JSON.stringify(getPageDimensions(${page}))`);

  for (const mode of ['single', 'scroll']) {
    it(`keeps rotated pages rotated when the PDF reloads in ${mode} mode`, async () => {
      viewer = createViewer();
      viewer.evaluate(`viewMode = '${mode}';`);
      await viewer.loadData(fixture('multi-page'), { loadId: 0 });
      const upright = pageSize(1);
      await rotate(1);
      const rotated = pageSize(1);
      expect(rotated).not.toBe(upright);

      await viewer.loadData(fixture('multi-page'), { loadId: 1 });
      expect(viewer.evaluate('getRotation(1)')).toBe(90);
      expect(viewer.evaluate('getRotation(0)')).toBe(0);
      expect(pageSize(1)).toBe(rotated);
      if (mode === 'scroll') {
        const { width, height } = JSON.parse(rotated);
        const wrapper = viewer.element('scroll-container').querySelector('[data-page="1"]')!;
        expect(wrapper.style.width).toBe(`${Math.round(width * viewer.evaluate('scale'))}px`);
        expect(wrapper.style.height).toBe(`${Math.round(height * viewer.evaluate('scale'))}px`);
      } else {
        viewer.evaluate('currentPage = 1; renderPage();');
        const canvas = viewer.element('pdf-canvas');
        expect(canvas.width > canvas.height).toBe(JSON.parse(rotated).width > JSON.parse(rotated).height);
        expect(canvas.width > canvas.height).not.toBe(JSON.parse(upright).width > JSON.parse(upright).height);
      }
    });
  }

  it('rebuilds the scroll layout with the same page sizes, so the restored position shows the same page', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'scroll';`);
    await viewer.loadData(fixture('multi-page'), { loadId: 0 });
    await rotate(0);
    await rotate(2);
    const layout = () => viewer!.element('scroll-container').querySelectorAll('.scroll-page')
      .map(page => `${page.style.width}x${page.style.height}`).join();
    const before = layout();
    viewer.element('canvas-container').scrollTop = 1234;
    await viewer.loadData(fixture('multi-page'), { loadId: 1 });
    expect(layout()).toBe(before);
    expect(viewer.element('canvas-container').scrollTop).toBe(1234);
  });

  it('keeps rotations when a reload fails to open the new version', async () => {
    viewer = createViewer();
    await viewer.loadData(fixture('multi-page'), { loadId: 0 });
    await rotate(3);
    // The page count can be read, but loading the page tree fails later.
    const broken = new TextEncoder().encode([
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Count 1 /Kids [null] >> endobj',
      'trailer << /Root 1 0 R >>', '%%EOF', '',
    ].join('\n'));
    await viewer.loadData(broken, { loadId: 1 });
    expect(viewer.messages.some(m => m.type === 'error')).toBe(true);
    await viewer.loadData(fixture('multi-page'), { loadId: 2 });
    expect(viewer.evaluate('getRotation(3)')).toBe(90);
  });

  it('drops rotations of pages that no longer exist after a reload', async () => {
    viewer = createViewer();
    await viewer.loadData(fixture('multi-page'), { loadId: 0 });
    await rotate(0);
    await rotate(3);
    await viewer.loadData(fixture('simple'), { loadId: 1 });
    expect(viewer.evaluate('[...pageRotations.keys()].join()')).toBe('0');
    await viewer.loadData(fixture('multi-page'), { loadId: 2 });
    expect(viewer.evaluate('getRotation(3)')).toBe(0);
  });

  it('keeps rotations when an encrypted PDF reloads and the password is entered again', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(encrypted(), { loadId: 0, password: 'secret' });
    await rotate(2);
    const rotated = pageSize(2);
    viewer.evaluate('globalThis.firstDoc = doc;');
    await viewer.loadData(encrypted(), { loadId: 1 });
    expect(viewer.messages.at(-1)).toEqual({ type: 'requestPassword', loadId: 1 });
    await viewer.window.dispatch('message', { data: { type: 'password', loadId: 1, password: 'secret' } });
    expect(viewer.messages.filter(m => m.type === 'error')).toEqual([]);
    expect(viewer.evaluate('doc !== null && doc !== globalThis.firstDoc')).toBe(true);
    expect(viewer.evaluate('activeLoadId')).toBe(1);
    expect(viewer.evaluate('getRotation(2)')).toBe(90);
    viewer.evaluate('currentPage = 2; renderPage();');
    const canvas = viewer.element('pdf-canvas');
    const { width, height } = JSON.parse(rotated);
    expect(canvas.width > canvas.height).toBe(width > height);
  });
});

describe('SyncTeX forward search', () => {
  const target = (extra: Record<string, unknown> = {}) =>
    ({ type: 'syncTexForward', loadId: 0, page: 2, x: 72, y: 100, width: 200, height: 10, ...extra });
  const send = (msg: Record<string, unknown>) => viewer!.window.dispatch('message', { data: msg });
  const markers = (root: any) => root.querySelectorAll('.synctex-marker');
  const px = (value: string) => parseFloat(value);

  it('goes to the page and marks the rectangle in single-page mode', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target());
    expect(viewer.evaluate('currentPage')).toBe(1);
    const [marker] = markers(viewer.element('canvas-wrapper'));
    const scale = viewer.evaluate('scale');
    expect(px(marker.style.left)).toBeCloseTo(72 * scale - 2);
    expect(px(marker.style.top)).toBeCloseTo(100 * scale - 2);
    expect(px(marker.style.width)).toBeCloseTo(200 * scale + 4);
    expect(px(marker.style.height)).toBeCloseTo(10 * scale + 4);
  });

  it('marks the rectangle on its page in scroll mode and replaces an earlier marker', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'scroll';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target({ page: 3 }));
    await send(target({ page: 3, y: 300 }));
    const page = viewer.element('scroll-container').querySelector('[data-page="2"]')!;
    const all = markers(viewer.element('scroll-container'));
    expect(all).toHaveLength(1);
    expect(all[0].parent).toBe(page);
    expect(px(all[0].style.top)).toBeCloseTo(300 * viewer.evaluate('scale') - 2);
  });

  it('follows the viewer rotation', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    viewer.evaluate('pageRotations.set(1, 90);');
    await send(target());
    const [marker] = markers(viewer.element('canvas-wrapper'));
    const scale = viewer.evaluate('scale');
    expect(px(marker.style.width)).toBeCloseTo(10 * scale + 4);
    expect(px(marker.style.height)).toBeCloseTo(200 * scale + 4);
    // Turned a quarter clockwise, the top edge (y = 100..110 from the top) is now on the right.
    const height = viewer.evaluate('doc.loadPage(1).getBounds()[3]');
    expect(px(marker.style.left)).toBeCloseTo((height - 110) * scale - 2);
    expect(px(marker.style.top)).toBeCloseTo(72 * scale - 2);
  });

  it('places a rectangle on a page with /Rotate and a CropBox', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.load('with-links', { loadId: 0 });
    viewer.evaluate(`{ const o = doc.loadPage(0).getObject(); const box = (v) => { const a = doc.newArray(); for (const n of v) a.push(n); return a; };
      o.put('MediaBox', box([0, 0, 612, 792])); o.put('CropBox', box([50, 60, 560, 760])); o.put('Rotate', 90); }
      pageDimensionsCache.clear(); renderPage();`);
    await send(target({ page: 1, x: 100, y: 92, width: 20, height: 10 }));
    // In PDF space the rectangle is x 100..120, y 690..700. The CropBox moves the origin to
    // (50, 60), and /Rotate 90 turns the 510 x 700 page clockwise: (x, y) -> (y - 60, x - 50).
    const [marker] = markers(viewer.element('canvas-wrapper'));
    const scale = viewer.evaluate('scale');
    expect(px(marker.style.left)).toBeCloseTo(630 * scale - 2);
    expect(px(marker.style.top)).toBeCloseTo(50 * scale - 2);
    expect(px(marker.style.width)).toBeCloseTo(10 * scale + 4);
    expect(px(marker.style.height)).toBeCloseTo(20 * scale + 4);
  });

  it('removes the marker when another page is shown in single-page mode', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target());
    viewer.evaluate('goToPage(1); renderPage();');
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(1);
    viewer.evaluate('goToPage(2);');
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
  });

  it('converts from the MediaBox with the page /Rotate and CropBox, as the inverse of Ctrl+click', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.load('with-links');
    viewer.evaluate(`{ const o = doc.loadPage(0).getObject(); const box = (v) => { const a = doc.newArray(); for (const n of v) a.push(n); return a; };
      o.put('MediaBox', box([0, 0, 612, 792])); o.put('CropBox', box([50, 60, 560, 760])); o.put('Rotate', 90); }
      pageDimensionsCache.clear(); renderPage();`);
    const back = viewer.evaluate(`{ const r = syncTexRectToPage(0, { page: 1, x: 100, y: 92, width: 0, height: 0 }); syncTexPoint(0, { x: r[0], y: r[1] }) }`);
    expect(back.x).toBeCloseTo(100, 6);
    expect(back.y).toBeCloseTo(92, 6);
  });

  it('waits for a newer PDF version that is still loading', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target({ loadId: 1 }));
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
    expect(viewer.evaluate('currentPage')).toBe(0);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 1 });
    expect(viewer.evaluate('currentPage')).toBe(1);
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(1);
  });

  it('drops a waiting position when a newer request starts', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target({ loadId: 1 }));
    await send({ type: 'syncTexForwardCancel' });
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 1 });
    expect(viewer.evaluate('currentPage')).toBe(0);
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
  });

  it('ignores targets for an older version and pages that do not exist', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 1 });
    await send(target({ loadId: 0 }));
    await send(target({ loadId: 1, page: 9 }));
    await send(target({ loadId: 1, x: Number.NaN }));
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
    expect(viewer.evaluate('currentPage')).toBe(0);
    expect(viewer.evaluate('pendingSyncTexTarget')).toBeNull();
  });

  it('removes the marker when the zoom changes or the PDF reloads', async () => {
    viewer = createViewer();
    viewer.evaluate(`viewMode = 'single';`);
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 0 });
    await send(target());
    viewer.evaluate('applyScale(2);');
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
    await send(target());
    await viewer.loadData(new Uint8Array(readFileSync('test/fixtures/multi-page.pdf')), { loadId: 1 });
    expect(markers(viewer.element('canvas-wrapper'))).toHaveLength(0);
  });
});
