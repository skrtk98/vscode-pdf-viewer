import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { transformSync } from 'esbuild';
import mupdf from 'mupdf';
import { renderTile } from '../src/raster';

/** Minimal DOM adapter; actual viewer handlers and MuPDF run unchanged. */
export function createViewer() {
  const messages: any[] = [];
  const workerMessages: any[] = [];
  const thumbnailFetches: (() => void)[] = [];
  /**
   * PDF responses by URL, answered as VS Code answers range requests.
   * `gate` holds the second half of a `bytes=0-` body until the test releases it;
   * `noRanges` answers other ranges with the whole file, as a server without range support would;
   * `rangeGate` holds answers to other ranges; `rangeVersion` labels them
   * with another ETag, as after the file changed on disk; `noVersion` omits the
   * ETag; `failAfterGate` ends the `bytes=0-` body with an error instead of its second half.
   */
  const served = new Map<string, Uint8Array | Error | {
    bytes: Uint8Array; gate: Promise<void>; noRanges?: boolean; rangeGate?: Promise<void>; rangeVersion?: string;
    noVersion?: boolean; failAfterGate?: boolean;
  }>();
  /** Signals of the requests for other ranges than `bytes=0-`. */
  const rangeSignals: AbortSignal[] = [];
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const status: string[] = [];
  const clipboard: string[] = [];
  const idle = new Map<number, (deadline: { timeRemaining(): number }) => void>();
  const frames = new Map<number, () => void>();
  let nextId = 0;
  /** Whether scroll pages are placed one below another, instead of all sharing one rectangle. */
  let laidOut = false;
  class Element {
    style: Record<string, any> = { setProperty(name: string, value: string) { this[name] = value; } };
    dataset: Record<string, string> = {};
    children: Element[] = [];
    parent: Element | null = null;
    className = '';
    classes = new Set<string>();
    classList = {
      add: (name: string) => { this.classes.add(name); },
      remove: (name: string) => { this.classes.delete(name); },
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !this.classes.has(name);
        if (on) this.classes.add(name); else this.classes.delete(name);
        return on;
      },
      contains: (name: string) => this.classes.has(name),
    };
    listeners: Record<string, Function[]> = {};
    width = 612; height = 792;
    clientWidth = 800; clientHeight = 600;
    scrollTop = 0; scrollLeft = 0;
    value = ''; textContent = '';
    rect = { left: 0, top: 0, width: 612, height: 792 };
    clears = 0;
    fills: number[][] = [];
    path: number[] = [];
    image: any;
    context = {
      clearRect: () => { this.clears++; this.fills = []; },
      beginPath: () => { this.path = []; },
      moveTo: (x: number, y: number) => this.path.push(x, y),
      lineTo: (x: number, y: number) => this.path.push(x, y),
      closePath() {}, fill: () => this.fills.push([...this.path]),
      putImageData: (image: any) => { this.image = image; },
    };
    set innerHTML(_: string) { this.children = []; }
    appendChild(child: Element) { this.children.push(child); child.parent = this; }
    getContext() { return this.context; }
    getBoundingClientRect() {
      const rect = laidOut ? this.layoutRect() : this.rect;
      return { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
    }
    layoutRect(): { left: number; top: number; width: number; height: number } {
      const px = (value: string | undefined) => parseFloat(value ?? '') || 0;
      const scroller = element('canvas-container');
      if (this === scroller) return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
      if (this.className === 'scroll-page') {
        const before = this.parent!.children.slice(0, this.parent!.children.indexOf(this));
        const top = before.reduce((sum, page) => sum + px(page.style.height), 0) - scroller.scrollTop;
        // Pages are centred in the width of the widest one.
        const widest = Math.max(...this.parent!.children.map(page => px(page.style.width)));
        const left = (widest - px(this.style.width)) / 2 - scroller.scrollLeft;
        return { left, top, width: px(this.style.width), height: px(this.style.height) };
      }
      if (this.className === 'scroll-page-canvas') {
        const page = this.parent!.layoutRect();
        return { left: page.left + px(this.style.left), top: page.top + px(this.style.top), width: px(this.style.width), height: px(this.style.height) };
      }
      return this.rect;
    }
    addEventListener(type: string, listener: Function) { (this.listeners[type] ??= []).push(listener); }
    async dispatch(type: string, event: any = {}) {
      for (const listener of this.listeners[type] ?? []) await listener({ target: this, button: 0, preventDefault() {}, ...event });
    }
    matches(selector: string): boolean {
      if (selector.startsWith('[data-page=')) return this.dataset.page === selector.match(/"(.*?)"/)?.[1];
      return this.className.split(' ').includes(selector.slice(1));
    }
    closest(selector: string): Element | null { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
      this.parent = null;
    }
    scrollIntoView() {} select() {} blur() {}
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const window = new Element() as any;
  window.devicePixelRatio = 1;
  window.matchMedia = () => ({ addEventListener() {} });
  const document = new Element() as any;
  document.getElementById = element;
  document.createElement = () => new Element();
  document.body = new Element();
  document.activeElement = null;
  const context = createContext({
    console, window, document, Uint8Array, Uint8ClampedArray,
    setTimeout, clearTimeout,
    requestIdleCallback: (callback: any) => { idle.set(++nextId, callback); return nextId; },
    cancelIdleCallback: (id: number) => idle.delete(id),
    requestAnimationFrame: (callback: any) => { frames.set(++nextId, callback); return nextId; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    ResizeObserver: class { observe() {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    ImageData: class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} },
    acquireVsCodeApi: () => ({ postMessage: (msg: any) => messages.push(msg) }),
    navigator: { clipboard: { writeText: async (text: string) => { clipboard.push(text); } } },
    fetch: async (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => {
      const entry = served.get(url);
      if (entry === undefined) {
        return new Promise(resolve => { thumbnailFetches.push(() => resolve({ blob: async () => ({}) })); });
      }
      requests.push({ url, headers: init?.headers ?? {} });
      if (entry instanceof Error) throw entry;
      const { bytes, gate, noRanges, rangeGate, rangeVersion, noVersion, failAfterGate } = entry instanceof Uint8Array
        ? { bytes: entry, gate: Promise.resolve() } as { bytes: Uint8Array; gate: Promise<void>; noRanges?: boolean; rangeGate?: Promise<void>; rangeVersion?: string; noVersion?: boolean; failAfterGate?: boolean }
        : entry;
      const range = /^bytes=(\d+)-(\d+)$/.exec(init?.headers?.Range ?? '');
      if (range) {
        if (init?.signal) rangeSignals.push(init.signal);
        await rangeGate;
        init?.signal?.throwIfAborted();
        if (noRanges) return new Response(bytes.slice(), { status: 200 });
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), bytes.byteLength - 1);
        return new Response(bytes.slice(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`, ETag: rangeVersion ?? '"v1"' },
        });
      }
      const half = bytes.byteLength >> 1;
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes.slice(0, half));
          await gate;
          if (signal?.aborted) controller.error(signal.reason);
          else if (failAfterGate) controller.error(new Error('connection lost'));
          else { controller.enqueue(bytes.slice(half)); controller.close(); }
        },
      });
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`, ...(noVersion ? {} : { ETag: '"v1"' }) },
      });
    },
    AbortController, Response, ReadableStream, Date,
    URL: { createObjectURL: () => 'blob:thumbnail-worker', revokeObjectURL() {} },
    Worker: class extends Element {
      postMessage(message: any) { workerMessages.push(message); }
      terminate() {}
    },
    engine: mupdf, renderTile,
  });
  // The modules viewer.ts imports, in dependency order, run as one script so tests can reach its globals.
  const modules = ['coords', 'textSelection', 'partialPdf', 'pdfFetch', 'contextMenu']
    .map(name => readFileSync(`src/${name}.ts`, 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, ''))
    .join('\n')
    // Tests set the threshold for progressive loading to their small fixtures.
    .replace('const PROGRESSIVE_MIN_BYTES', 'let PROGRESSIVE_MIN_BYTES');
  let viewer = readFileSync('src/viewer.ts', 'utf8').replace(/^import .*;\n/gm, '');
  viewer = viewer.slice(0, viewer.lastIndexOf('(async () => {'));
  runInContext(transformSync(modules + '\n' + viewer, { loader: 'ts', target: 'es2022' }).code, context);
  const evaluate = (code: string): any => runInContext(code, context);
  evaluate('mupdf = engine;');
  const statusEl = element('status');
  Object.defineProperty(statusEl, 'textContent', { set(text: string) { status.push(text); }, get() { return status.at(-1) ?? ''; } });
  return {
    layoutPages() { laidOut = true; },
    evaluate, element, window, document, messages, clipboard, frames, workerMessages, served, status, requests, rangeSignals,
    async finishThumbnailFetch(index: number) {
      thumbnailFetches[index]();
      for (let i = 0; i < 6; i++) await Promise.resolve();
    },
    async loadData(data: Uint8Array, extra: Record<string, unknown> = {}) {
      await window.dispatch('message', { data: { type: 'load', data, ...extra } });
    },
    async loadUrl(url: string, extra: Record<string, unknown> = {}) {
      await window.dispatch('message', { data: { type: 'load', url, ...extra } });
    },
    async load(fixture: string, extra: Record<string, unknown> = {}) {
      await window.dispatch('message', { data: { type: 'load', data: readFileSync(`test/fixtures/${fixture}.pdf`), ...extra } });
      if (messages.some(m => m.type === 'error')) throw new Error(JSON.stringify(messages));
    },
    flushIdle() {
      for (const [id, callback] of [...idle]) { idle.delete(id); callback({ timeRemaining: () => 100 }); }
    },
    dispose() {
      evaluate('clearSyncTexMarker(); if (statusTimer) clearTimeout(statusTimer); if (zoomDebounceTimer) clearTimeout(zoomDebounceTimer); stextCache.forEach(s => s.destroy()); doc?.destroy();');
    },
  };
}
