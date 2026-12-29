import type * as MupdfTypes from 'mupdf';
import { renderTile } from './raster';
import { createPageTransform, tileTransform, transformPoint, canvasPointToPage, PageTransform, Matrix, buildOutlineTree, OutlineNode } from './coords';
import { CharInfo, findClosestChar, findCharAt, computeSelectionQuads, extractSelectedText, expandWordAtChar } from './textSelection';
import { toBytes, fetchPdf } from './pdfFetch';
import { PartialFile, RangesUnsupported, fetchRange, untilComplete } from './partialPdf';
import { showContextMenu } from './contextMenu';

declare global {
  interface Window {
    WASM_URI: string;
    MUPDF_JS_URI: string;
    WORKER_URI: string;
  }
}

declare function acquireVsCodeApi(): { postMessage: (msg: unknown) => void };
const vscode = acquireVsCodeApi();

let mupdf: typeof MupdfTypes | null = null;

type ViewMode = 'single' | 'scroll';

let doc: MupdfTypes.Document | null = null;
let currentPage = 0;
let totalPages = 0;
let hasLoadedDocument = false;
let scale = 1.0;
let dpr = window.devicePixelRatio || 1;
let pageRotations: Map<number, number> = new Map();
let searchHits: MupdfTypes.Quad[][][] = [];
let searchQuery = '';
let searchHitIndex = -1;
let searchIdleHandle: number | null = null;
let worker: Worker | null = null;
let thumbnailGeneration = 0;
let renderScale = 1.0;
let singleTransform: PageTransform | null = null;
const scrollTransforms = new Map<number, PageTransform>();

let selectionPageChars: CharInfo[] = [];
let selectionStartIdx = -1;
let selectionEndIdx = -1;
let isDragging = false;
let thumbObserver: IntersectionObserver | null = null;
let defaultSettings: { defaultZoom?: number; renderResolution?: number } = {};
let rafHandle: number | null = null;
const pageDimensionsCache = new Map<number, { width: number; height: number }>();
type FitMode = 'none' | 'width' | 'page';

/**
 * Cached tile geometry for a scroll-mode page canvas.
 *
 * Tracks which CSS sub-region of the page was rendered so the overlay can
 * apply the matching translation offset and so scroll events can detect when
 * the visible area has moved outside the tile and a re-render is needed.
 */
interface PageTileInfo {
  /** CSS pixel offset of the tile's left edge within the page wrapper. */
  cssLeft: number;
  /** CSS pixel offset of the tile's top edge within the page wrapper. */
  cssTop: number;
  /** CSS pixel offset of the tile's right edge within the page wrapper. */
  cssRight: number;
  /** CSS pixel offset of the tile's bottom edge within the page wrapper. */
  cssBottom: number;
  /** UI `scale` value at the time the tile was drawn, used to rescale CSS dimensions on zoom. */
  renderedAtScale: number;
}

let viewMode: ViewMode = 'scroll';
let fitMode: FitMode = 'none';
let scrollObserver: IntersectionObserver | null = null;
const renderedScrollPages = new Set<number>();
let sidebarVisible = false;
let thumbsSidebarVisible = false;
let selectionPage = 0;
let zoomDebounceTimer: ReturnType<typeof setTimeout> | null = null;
/** Whether the zoom was changed before the first document opened, which then keeps it. */
let zoomChosen = false;
const MAX_RENDER_SCALE = 8;
const MAX_PIXMAP_DIM = 8192;
const TILE_MARGIN_CSS = 600;
const pageTiles = new Map<number, PageTileInfo>();
let scrollTileTimer: ReturnType<typeof setTimeout> | null = null;
const stextCache = new Map<number, MupdfTypes.StructuredText>();

/**
 * Return the cached structured text for a page, loading it on first access.
 *
 * Results are stored in {@link stextCache} so that repeated selection and search
 * operations on the same page do not re-parse the PDF stream each time.
 *
 * @param pageIndex - Zero-based page index.
 * @returns The structured text object, or `null` if the document is not loaded.
 */
function getPageSText(pageIndex: number): MupdfTypes.StructuredText | null {
  if (!doc || !mupdf) return null;
  if (stextCache.has(pageIndex)) return stextCache.get(pageIndex)!;
  const page = doc.loadPage(pageIndex);
  const stext = page.toStructuredText('preserve-whitespace');
  page.destroy();
  stextCache.set(pageIndex, stext);
  return stext;
}

/**
 * Walk the structured text of a page and return every character as a
 * {@link CharInfo} with its quad in MuPDF page coordinates.
 *
 * @param pageIndex - Zero-based page index.
 * @returns Flat array of characters in document order.
 */
function buildCharList(pageIndex: number): CharInfo[] {
  if (!doc) return preview?.chars.get(pageIndex) ?? [];
  const stext = getPageSText(pageIndex);
  return stext ? charsOf(stext) : [];
}

/** Every character of a page's structured text, in document order. */
function charsOf(stext: MupdfTypes.StructuredText): CharInfo[] {
  const chars: CharInfo[] = [];
  let bi = 0, li = 0;
  stext.walk({
    beginTextBlock() { li = 0; },
    onChar(c: string, _o: unknown, _f: unknown, _s: unknown, quad: MupdfTypes.Quad) {
      chars.push({ quad: [...quad], c, blockIdx: bi, lineIdx: li });
    },
    endLine() { li++; },
    endTextBlock() { bi++; },
  });
  return chars;
}

const canvas = document.getElementById('pdf-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const overlayCanvas = document.getElementById('search-overlay') as HTMLCanvasElement;
const overlayCtx = overlayCanvas.getContext('2d')!;
const canvasContainer = document.getElementById('canvas-container')!;
const canvasWrapper = document.getElementById('canvas-wrapper')!;
const scrollContainer = document.getElementById('scroll-container')!;
const outlinePanel = document.getElementById('outline-panel')!;
const thumbsPanel = document.getElementById('thumbs-panel')!;
const sidebar = document.getElementById('sidebar')!;
const pageInput = document.getElementById('page-input') as HTMLInputElement;
const pageCount = document.getElementById('page-count')!;
const zoomInput = document.getElementById('zoom-input') as HTMLInputElement;
const searchInput = document.getElementById('search-input') as HTMLInputElement;
const searchInfo = document.getElementById('search-info')!;
const tabOutline = document.getElementById('tab-outline') as HTMLButtonElement;
const thumbsSidebar = document.getElementById('thumbs-sidebar')!;
const btnThumbs = document.getElementById('btn-thumbs') as HTMLButtonElement;
const btnViewMode = document.getElementById('btn-view-mode') as HTMLButtonElement;
const btnSidebar = document.getElementById('btn-sidebar') as HTMLButtonElement;
const btnFitWidth = document.getElementById('btn-fit-width') as HTMLButtonElement;
const btnFitPage = document.getElementById('btn-fit-page') as HTMLButtonElement;
const statusEl = document.getElementById('status')!;

let statusTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Display a transient status message at the bottom of the viewer.
 *
 * The message fades out automatically after 2.5 seconds.  Calling this
 * function again before the timer fires resets the countdown.
 *
 * @param msg - The text to display.
 */
function showStatus(msg: string): void {
  statusEl.textContent = msg;
  statusEl.classList.remove('progress');
  statusEl.classList.add('visible');
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => statusEl.classList.remove('visible'), 2500);
}

/**
 * Show a message that stays until {@link hideProgress}, with its background
 * filled as a progress bar when the fraction is known.
 *
 * @param msg - The text to display.
 * @param fraction - Completed fraction from 0 to 1, or `null` when unknown.
 */
function showProgress(msg: string, fraction: number | null): void {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  statusEl.textContent = msg;
  statusEl.classList.toggle('progress', fraction !== null);
  // CSSOM changes are allowed by the CSP, unlike inline style attributes.
  if (fraction !== null) statusEl.style.setProperty('--progress', `${(Math.min(1, fraction) * 100).toFixed(1)}%`);
  statusEl.classList.add('visible');
}

/** Hide a message shown by {@link showProgress}. */
function hideProgress(): void {
  statusEl.classList.remove('visible');
}

/**
 * Compute the combined render scale from the current UI scale, device pixel
 * ratio, and the user-configured render resolution setting.
 *
 * @returns `scale * dpr * (renderResolution / 96)`.
 */
function computeRenderScale(): number {
  return scale * dpr * ((defaultSettings.renderResolution ?? 96) / 96);
}

/**
 * Clamp a render scale so the resulting pixmap does not exceed engine limits.
 *
 * The scale is capped at {@link MAX_RENDER_SCALE} and at whatever value would
 * make either dimension of the page reach {@link MAX_PIXMAP_DIM} pixels.
 *
 * @param rs - Unclamped render scale candidate.
 * @param w - Page display width in PDF user-space units.
 * @param h - Page display height in PDF user-space units.
 * @returns The clamped render scale.
 */
function clampRenderScale(rs: number, w: number, h: number): number {
  return Math.min(rs, MAX_RENDER_SCALE, MAX_PIXMAP_DIM / w, MAX_PIXMAP_DIM / h);
}

/**
 * Calculate the CSS-pixel tile region to render for a scroll-mode page.
 *
 * Returns the visible area of the page expanded by {@link TILE_MARGIN_CSS} on
 * all sides, clamped to the page bounds.  If the page is not in the viewport
 * the full page bounds are returned as a fallback, or in a preview the
 * top-left part of the page, no larger than the view plus one margin.
 *
 * @param pageIndex - Zero-based page index.
 * @param displayW - Page display width in PDF user-space units (after rotation).
 * @param displayH - Page display height in PDF user-space units (after rotation).
 * @returns `{ left, top, right, bottom }` in CSS pixels relative to the page wrapper.
 */
function getScrollPageTileCSS(
  pageIndex: number,
  displayW: number,
  displayH: number,
): { left: number; top: number; right: number; bottom: number } {
  const pageCssW = displayW * scale;
  const pageCssH = displayH * scale;
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  if (!wrapper) return { left: 0, top: 0, right: pageCssW, bottom: pageCssH };

  const containerRect = canvasContainer.getBoundingClientRect();
  const wrapperRect   = wrapper.getBoundingClientRect();

  const visLeft   = Math.max(0,        containerRect.left   - wrapperRect.left);
  const visTop    = Math.max(0,        containerRect.top    - wrapperRect.top);
  const visRight  = Math.min(pageCssW, containerRect.right  - wrapperRect.left);
  const visBottom = Math.min(pageCssH, containerRect.bottom - wrapperRect.top);

  if (visRight <= visLeft || visBottom <= visTop) {
    // A preview draws ahead of the view, where a whole page at a high zoom would be huge.
    if (!doc) return {
      left: 0,
      top: 0,
      right: Math.min(pageCssW, canvasContainer.clientWidth + TILE_MARGIN_CSS),
      bottom: Math.min(pageCssH, canvasContainer.clientHeight + TILE_MARGIN_CSS),
    };
    return { left: 0, top: 0, right: pageCssW, bottom: pageCssH };
  }

  return {
    left:   Math.max(0,        visLeft   - TILE_MARGIN_CSS),
    top:    Math.max(0,        visTop    - TILE_MARGIN_CSS),
    right:  Math.min(pageCssW, visRight  + TILE_MARGIN_CSS),
    bottom: Math.min(pageCssH, visBottom + TILE_MARGIN_CSS),
  };
}

/**
 * Return the clockwise rotation (degrees) for a page.
 *
 * @param pageIndex - Zero-based page index; defaults to `currentPage`.
 * @returns Rotation value from {@link pageRotations}, or `0` if none was set.
 */
function getRotation(pageIndex = currentPage): number {
  return pageRotations.get(pageIndex) ?? 0;
}

/**
 * Return the display dimensions of a page in PDF user-space units.
 *
 * Results are cached in {@link pageDimensionsCache}.  Width and height are
 * swapped when the page rotation is 90° or 270°.
 *
 * @param pageIndex - Zero-based page index.
 * @returns `{ width, height }` in PDF user-space units after rotation.
 */
function getPageDimensions(pageIndex: number): { width: number; height: number } {
  const cached = pageDimensionsCache.get(pageIndex);
  if (cached) return cached;
  if (!doc) {
    // In a preview, a page not read yet is assumed to be as large as the first one read.
    const bounds = preview && (preview.bounds.get(pageIndex) ?? preview.bounds.values().next().value);
    if (!bounds) return { width: 612, height: 792 };
    const size = createPageTransform(mupdf!, bounds, 1, getRotation(pageIndex));
    return { width: size.width, height: size.height };
  }
  const page = doc.loadPage(pageIndex);
  const b = page.getBounds();
  page.destroy();
  const geometry = createPageTransform(mupdf!, b, 1, getRotation(pageIndex));
  const dims = { width: geometry.width, height: geometry.height };
  pageDimensionsCache.set(pageIndex, dims);
  return dims;
}

/**
 * Convert an RGB pixmap without alpha into canvas image data.
 *
 * @param pixmap - The rendered page.
 * @returns Opaque RGBA image data of the same size.
 */
function pixmapImage(pixmap: MupdfTypes.Pixmap): ImageData {
  const rgb = pixmap.getPixels();
  const pw = pixmap.getWidth();
  const ph = pixmap.getHeight();
  const rgba = new Uint8ClampedArray(pw * ph * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
  }
  return new ImageData(rgba, pw, ph);
}

/**
 * Render the current page onto the single-page canvas.
 *
 * Computes the pixmap at the current render scale and rotation, writes the
 * image data to both the page canvas and the overlay canvas, then redraws
 * highlights and syncs sidebar state.
 */
function renderPage(): void {
  if (!doc || !mupdf) {
    if (!preview) return;
    // Another page's picture must not take clicks meant for this one.
    if (!preview.shown?.startsWith(`${currentPage} `)) {
      canvas.width = 0;
      canvas.height = 0;
      overlayCanvas.width = 0;
      overlayCanvas.height = 0;
      singleTransform = null;
      preview.shown = null;
    }
    preview.wake();
    return;
  }
  // Single-page mode shows every page in the same place; the marker belongs to one of them.
  if (syncTexMarker && syncTexMarker.page !== currentPage) clearSyncTexMarker();

  const page = doc.loadPage(currentPage);
  const raster = rasterSinglePage(page, currentPage);
  page.destroy();
  showSinglePage(raster);
  updateOutlineHighlight();
  syncThumbActive();
}

/** Rasterize a whole page for the single-page canvas. */
function rasterSinglePage(page: MupdfTypes.Page, pageIndex: number) {
  const engine = mupdf!;
  const b = page.getBounds();
  const { width: displayW, height: displayH } = getPageDimensions(pageIndex);
  const rs = clampRenderScale(computeRenderScale(), displayW, displayH);
  const geometry = createPageTransform(engine, b, rs, getRotation(pageIndex));
  const pixmap = page.toPixmap(geometry.matrix, engine.ColorSpace.DeviceRGB, false);
  const image = pixmapImage(pixmap);
  const transform = tileTransform(engine, geometry, pixmap.getBounds() as MupdfTypes.Rect);
  pixmap.destroy();
  return { image, transform, renderScale: rs, displayW, displayH };
}

/** Put a page from {@link rasterSinglePage} on the single-page canvas. */
function showSinglePage({ image, transform, renderScale: rs, displayW, displayH }: ReturnType<typeof rasterSinglePage>): void {
  renderScale = rs;
  singleTransform = transform;

  canvas.width = image.width;
  canvas.height = image.height;
  canvas.style.width = `${Math.round(displayW * scale)}px`;
  canvas.style.height = `${Math.round(displayH * scale)}px`;

  overlayCanvas.width = image.width;
  overlayCanvas.height = image.height;
  overlayCanvas.style.width = canvas.style.width;
  overlayCanvas.style.height = canvas.style.height;

  ctx.putImageData(image, 0, 0);
  drawHighlights();
}

/**
 * Redraw all highlights (search and selection) on the appropriate overlay canvases.
 *
 * In scroll mode, refreshes the overlay for every rendered page.
 * In single-page mode, clears the overlay canvas and redraws both search and
 * selection highlights for the current page.
 */
function drawHighlights(): void {
  if (viewMode === 'scroll') {
    for (const pageIndex of renderedScrollPages) {
      refreshScrollPageOverlay(pageIndex);
    }
    return;
  }
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  drawSearchHighlights();
  drawSelectionHighlight();
}

/**
 * Paint search hit quads on the single-page overlay canvas.
 *
 * The active hit is rendered in a brighter orange; all others in translucent yellow.
 * Does nothing when there is no active search query or no hits on the current page.
 */
function drawSearchHighlights(): void {
  if (!searchQuery) return;
  const hits = searchHits[currentPage];
  if (!hits?.length) return;

  for (let i = 0; i < hits.length; i++) {
    const isActive = i === getPageHitIndex();
    overlayCtx.fillStyle = isActive
      ? 'rgba(255, 120, 0, 0.45)'
      : 'rgba(255, 200, 0, 0.30)';
    for (const quad of hits[i]) {
      if (singleTransform) fillQuad(overlayCtx, quad, singleTransform.matrix);
    }
  }
}

/**
 * Map the global `searchHitIndex` to a page-local hit index for the current page.
 *
 * @returns The zero-based hit index within the current page's hit array,
 *          or `-1` if the active hit is on a different page.
 */
function getPageHitIndex(): number {
  if (searchHitIndex < 0) return -1;
  let idx = 0;
  for (let p = 0; p < currentPage; p++) {
    idx += searchHits[p]?.length ?? 0;
  }
  const local = searchHitIndex - idx;
  if (local < 0 || local >= (searchHits[currentPage]?.length ?? 0)) return -1;
  return local;
}

/** Paint a MuPDF page-space quad through the same transform used to render. */
function fillQuad(context: CanvasRenderingContext2D, quad: readonly number[], matrix: Matrix): void {
  const points = [0, 2, 6, 4].map(i => transformPoint(matrix, quad[i], quad[i + 1]));
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  context.closePath();
  context.fill();
}

function drawCanvasQuads(context: CanvasRenderingContext2D, quads: number[][], matrix: Matrix): void {
  context.fillStyle = 'rgba(0, 120, 215, 0.25)';
  for (const quad of quads) fillQuad(context, quad, matrix);
}

/**
 * Draw the current text selection highlight on the single-page overlay canvas.
 *
 * Does nothing when there is no active selection or when both indices are equal
 * (i.e. a zero-length selection from a click).
 */
function drawSelectionHighlight(): void {
  if (selectionPage !== currentPage) return;
  if (selectionStartIdx < 0 || selectionEndIdx < 0 || selectionStartIdx === selectionEndIdx) return;
  const chars = buildCharList(currentPage);
  const quads = computeSelectionQuads(chars, selectionStartIdx, selectionEndIdx);
  if (singleTransform) drawCanvasQuads(overlayCtx, quads, singleTransform.matrix);
}

/**
 * Open and display a PDF document from raw bytes.
 *
 * Handles password authentication, resets per-document state (selection,
 * stext cache, search), applies default zoom from settings, builds the outline
 * tree, and starts the thumbnail worker.  Posts a `requestPassword` message to
 * the host when the document is encrypted and no password is provided.
 *
 * @param data - Raw PDF file bytes.
 * @param password - Optional decryption password.
 * @returns `'password'` when the document waits for a password, `'failed'` on
 *   an error or a wrong password, otherwise `'opened'`.
 */
function loadDocument(data: Uint8Array, password?: string): 'opened' | 'password' | 'failed' {
  if (!mupdf) return 'failed';
  if (doc) {
    doc.destroy();
    doc = null;
  }

  // A version that fails to open (for example, written halfway through a build) must not drop
  // rotations that the next good version still needs.
  const previousRotations = new Map(pageRotations);
  try {
    const newDoc = mupdf.Document.openDocument(data, 'application/pdf');

    if (newDoc.needsPassword()) {
      if (!password) {
        vscode.postMessage({ type: 'requestPassword', loadId: activeLoadId });
        newDoc.destroy();
        return 'password';
      }
      const result = newDoc.authenticatePassword(password);
      if (result === 0) {
        vscode.postMessage({ type: 'error', message: 'Incorrect PDF password.' });
        newDoc.destroy();
        return 'failed';
      }
    }

    // A preview shows these same bytes: its selection, zoom and position carry over.
    const previewed = preview !== null;
    // Page sizes in a preview are partly guesses, so remember a place on a page, not a scroll offset.
    const anchor = previewed && viewMode === 'scroll' && canvasContainer.scrollTop > 0 ? scrollAnchor() : null;
    preview = null;
    // Otherwise a selection belongs to the old document, including deferred drag painting.
    if (!previewed) resetSelection();

    clearSyncTexMarker();
    doc = newDoc;
    previewShown = false;
    totalPages = doc.countPages();
    // Keep rotations across reloads (the viewer shows one file), keyed by page
    // number; drop those for pages the new version no longer has.
    for (const pageIndex of [...pageRotations.keys()]) {
      if (pageIndex >= totalPages) pageRotations.delete(pageIndex);
    }
    pageDimensionsCache.clear();
    stextCache.forEach(s => s.destroy());
    stextCache.clear();

    const zoom = defaultSettings.defaultZoom;
    if (!hasLoadedDocument && !zoomChosen && zoom && zoom > 0) {
      scale = zoom;
      zoomInput.value = `${Math.round(scale * 100)}%`;
    }

    hasLoadedDocument = true;

    if (currentPage >= totalPages) currentPage = totalPages - 1;
    if (currentPage < 0) currentPage = 0;

    pageInput.max = String(totalPages);
    pageInput.value = String(currentPage + 1);
    pageCount.textContent = String(totalPages);

    const rawOutline = doc.loadOutline();
    if (rawOutline && rawOutline.length > 0) {
      const outlineNodes = buildOutlineTree(rawOutline);
      renderOutlineDOM(outlineNodes, outlinePanel, 0);
    } else {
      // Built with DOM APIs: the CSP blocks inline style attributes.
      outlinePanel.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'outline-empty';
      empty.textContent = 'No outline';
      outlinePanel.appendChild(empty);
    }

    clearSearch(false);
    if (viewMode === 'scroll') {
      const savedScrollTop = canvasContainer.scrollTop;
      buildScrollContainer(savedScrollTop > 0 ? savedScrollTop : undefined);
      if (anchor) restoreScrollAnchor(anchor);
    } else {
      renderPage();
    }
    startThumbnails(data, password);
    const target = pendingSyncTexTarget;
    if (target && target.loadId === activeLoadId) {
      pendingSyncTexTarget = null;
      showSyncTexTarget(target);
    }
    return 'opened';

  } catch (err) {
    pageRotations = previousRotations;
    const msg = err instanceof Error ? err.message : String(err);
    vscode.postMessage({ type: 'error', message: `Failed to open PDF: ${msg}` });
    showStatus(`Error: ${msg}`);
    return 'failed';
  }
}

/**
 * Render an {@link OutlineNode} tree into the sidebar as clickable DOM elements.
 *
 * Each node is a `div.outline-node` with an inline toggle arrow when it has
 * children.  Clicking a node navigates to its target page.
 *
 * @param nodes - Array of outline nodes to render.
 * @param container - The DOM element to render into (cleared first).
 * @param depth - Current nesting depth, used to compute left padding.
 */
function renderOutlineDOM(nodes: OutlineNode[], container: HTMLElement, depth: number): void {
  container.innerHTML = '';
  for (const node of nodes) {
    const item = document.createElement('div');
    item.className = 'outline-node';
    item.style.paddingLeft = `${depth * 12 + 4}px`;
    item.dataset.page = String(node.page);

    const toggle = document.createElement('span');
    toggle.className = 'outline-toggle';
    if (node.children.length > 0) {
      toggle.textContent = '▶';
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const childDiv = item.nextElementSibling as HTMLElement | null;
        if (childDiv?.classList.contains('outline-children')) {
          const hidden = childDiv.style.display === 'none';
          childDiv.style.display = hidden ? '' : 'none';
          toggle.textContent = hidden ? '▼' : '▶';
        }
      });
    }
    item.appendChild(toggle);

    const label = document.createElement('span');
    label.textContent = node.title;
    item.appendChild(label);

    item.addEventListener('click', () => goToPage(node.page));
    container.appendChild(item);

    if (node.children.length > 0) {
      const childContainer = document.createElement('div');
      childContainer.className = 'outline-children';
      renderOutlineDOM(node.children, childContainer, depth + 1);
      container.appendChild(childContainer);
    }
  }
}

/**
 * Highlight the outline node that best matches the current page.
 *
 * Selects the node whose page number is the greatest value ≤ `currentPage`.
 * All other nodes have the `active` class removed.
 */
function updateOutlineHighlight(): void {
  const allNodes = outlinePanel.querySelectorAll<HTMLElement>('.outline-node[data-page]');
  let best: HTMLElement | null = null;
  let bestPage = -1;
  for (const n of allNodes) {
    const p = parseInt(n.dataset.page ?? '-1');
    if (p <= currentPage && p > bestPage) {
      bestPage = p;
      best = n;
    }
  }
  for (const n of allNodes) n.classList.remove('active');
  if (best) best.classList.add('active');
}

/**
 * Navigate to a page by zero-based index, clamping to the valid range.
 *
 * Updates `currentPage`, the page-number input, and either scrolls to the
 * page (scroll mode) or re-renders (single-page mode).
 *
 * @param pageIndex - Target zero-based page index.
 */
function goToPage(pageIndex: number): void {
  if (!doc && !preview) return;
  const clamped = Math.max(0, Math.min(totalPages - 1, pageIndex));
  currentPage = clamped;
  pageInput.value = String(clamped + 1);
  if (viewMode === 'scroll') {
    scrollToPage(clamped);
  } else {
    renderPage();
  }
  preview?.wake();
}

/**
 * Compute the scale that makes the current page fill the container width.
 *
 * @returns The fit-width scale, or the current `scale` if no document is loaded.
 */
function fitWidthScale(): number {
  if (!doc) return scale;
  const { width } = getPageDimensions(currentPage);
  return (canvasContainer.clientWidth - 32) / width;
}

/**
 * Compute the scale that makes the current page fit entirely within the container.
 *
 * @returns The fit-page scale (minimum of fit-width and fit-height), or the
 *          current `scale` if no document is loaded.
 */
function fitPageScale(): number {
  if (!doc) return scale;
  const { width, height } = getPageDimensions(currentPage);
  const fw = (canvasContainer.clientWidth - 32) / width;
  return Math.min(fw, (canvasContainer.clientHeight - 32) / height);
}

const BASE_ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0, 24.0, 32.0, 48.0, 64.0];

/**
 * Build the list of discrete zoom step values, including fit-width and fit-page.
 *
 * Merges {@link BASE_ZOOM_STEPS} with the two computed fit scales, deduplicates
 * values that are within 0.01 of each other, and clamps everything to [0.05, 64].
 *
 * @returns Sorted, deduplicated array of zoom step values.
 */
function buildZoomSteps(): number[] {
  const extras = doc ? [fitWidthScale(), fitPageScale()] : [];
  const all = [...BASE_ZOOM_STEPS, ...extras]
    .map(s => Math.max(0.05, Math.min(64,s)))
    .sort((a, b) => a - b);
  return all.filter((s, i) => i === 0 || s - all[i - 1] > 0.01);
}

/**
 * Step the zoom level one increment in the given direction.
 *
 * Finds the next/previous value in the {@link buildZoomSteps} list relative
 * to the current scale and calls {@link applyScale}.
 *
 * @param dir - `1` to zoom in, `-1` to zoom out.
 */
function stepScale(dir: 1 | -1): void {
  const steps = buildZoomSteps();
  let idx = -1;
  if (dir > 0) {
    idx = steps.findIndex(s => s > scale + 0.0001);
  } else {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i] < scale - 0.0001) { idx = i; break; }
    }
  }
  if (idx >= 0) applyScale(steps[idx]);
}

/**
 * Apply a new zoom scale, update the toolbar input, detect fit-mode changes,
 * and re-render the current view.
 *
 * @param newScale - The target scale value (clamped to [0.05, 64]).
 */
function applyScale(newScale: number, skipFitDetect = false): void {
  clearSyncTexMarker();
  const oldScale = scale;
  scale = Math.max(0.05, Math.min(64,newScale));
  // A zoom chosen before the first document opens is kept when it does.
  if (!doc && scale !== oldScale) zoomChosen = true;
  // A preview redraws later: until then, stretch its single page (scroll pages are stretched below).
  if (preview?.shown && viewMode === 'single') {
    for (const { style } of [canvas, overlayCanvas]) {
      style.width = `${Math.round(parseFloat(style.width) * scale / oldScale)}px`;
      style.height = `${Math.round(parseFloat(style.height) * scale / oldScale)}px`;
    }
  }
  zoomInput.value = `${Math.round(scale * 100)}%`;
  if (!skipFitDetect) {
    const fw = doc ? fitWidthScale() : -1;
    const fp = doc ? fitPageScale() : -1;
    const detected: FitMode = scale === fp ? 'page' : scale === fw ? 'width' : 'none';
    if (detected !== fitMode) {
      fitMode = detected;
      btnFitWidth.classList.toggle('active', fitMode === 'width');
      btnFitPage.classList.toggle('active', fitMode === 'page');
    }
  }
  if (viewMode === 'scroll') updateScrollModeZoom();
  else renderPage();
}

/**
 * Set the zoom scale.  Alias for {@link applyScale}.
 *
 * @param newScale - The target scale value.
 */
function setScale(newScale: number): void {
  applyScale(newScale);
}

/** Zoom to fit the current page width in the container. */
function fitWidth(): void {
  if (!doc) return;
  const { width } = getPageDimensions(currentPage);
  applyScale((canvasContainer.clientWidth - 32) / width, true);
}

/** Zoom to fit the entire current page in the container. */
function fitPage(): void {
  if (!doc) return;
  const { width, height } = getPageDimensions(currentPage);
  applyScale(Math.min(
    (canvasContainer.clientWidth - 32) / width,
    (canvasContainer.clientHeight - 32) / height,
  ), true);
}

/**
 * Re-apply the current fit mode, if any.
 *
 * Called by the `ResizeObserver` when the container changes size so that
 * fit-width and fit-page modes track the new dimensions.
 */
function applyFit(): void {
  if (fitMode === 'width') fitWidth();
  else if (fitMode === 'page') fitPage();
}

/**
 * Set the active fit mode and update toolbar button states.
 *
 * @param mode - The fit mode to activate (`'none'`, `'width'`, or `'page'`).
 */
function setFitMode(mode: FitMode): void {
  fitMode = mode;
  btnFitWidth.classList.toggle('active', mode === 'width');
  btnFitPage.classList.toggle('active', mode === 'page');
}

/**
 * Execute a function and then adjust the scroll position so that a chosen
 * viewport point appears to stay fixed in place.
 *
 * Records the content coordinate under the anchor point before calling `fn`,
 * then computes how far that coordinate moved and scrolls to compensate.
 * Used to keep the area under the mouse cursor stable during zoom operations.
 *
 * @param anchorViewportX - X position of the anchor in container-relative CSS pixels.
 * @param anchorViewportY - Y position of the anchor in container-relative CSS pixels.
 * @param fn - The operation to execute (typically a scale change).
 */
function withScrollAnchor(anchorViewportX: number, anchorViewportY: number, fn: () => void): void {
  if (!doc && !preview) { fn(); return; }
  const oldScale = scale;

  const containerRect = canvasContainer.getBoundingClientRect();
  const absX = containerRect.left + anchorViewportX;
  const absY = containerRect.top + anchorViewportY;

  let anchorWrapper: HTMLElement | null = null;
  let hFraction = 0;
  let vFraction = 0;

  if (viewMode === 'scroll' && totalPages > 0) {
    for (let i = 0; i < totalPages; i++) {
      const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${i}"]`);
      if (!wrapper) continue;
      const rect = wrapper.getBoundingClientRect();
      if (absY <= rect.bottom || i === totalPages - 1) {
        anchorWrapper = wrapper;
        hFraction = rect.width  > 0 ? (absX - rect.left) / rect.width  : 0;
        vFraction = rect.height > 0 ? (absY - rect.top)  / rect.height : 0;
        break;
      }
    }
  }

  fn();

  if (scale === oldScale) return;

  if (viewMode === 'scroll' && anchorWrapper) {
    const newRect = anchorWrapper.getBoundingClientRect();
    const newAbsX = newRect.left + hFraction * newRect.width;
    const newAbsY = newRect.top  + vFraction * newRect.height;
    canvasContainer.scrollLeft += newAbsX - absX;
    canvasContainer.scrollTop  += newAbsY - absY;
  } else {
    const ratio = scale / oldScale;
    canvasContainer.scrollLeft = (canvasContainer.scrollLeft + anchorViewportX) * ratio - anchorViewportX;
    canvasContainer.scrollTop  = (canvasContainer.scrollTop  + anchorViewportY) * ratio - anchorViewportY;
  }
}

/**
 * Clear the active search, cancelling any pending idle-callback searches.
 *
 * Resets `searchQuery`, `searchHits`, `searchHitIndex`, and the info label,
 * and erases search highlights from the overlay canvas.
 */
function clearSearch(redraw = true): void {
  searchQuery = '';
  searchHits = [];
  searchHitIndex = -1;
  searchInfo.textContent = '';
  if (searchIdleHandle !== null) {
    cancelIdleCallback(searchIdleHandle);
    searchIdleHandle = null;
  }
  if (redraw) drawHighlights();
}

/** Erase all search highlights from the single-page overlay canvas. */
function clearSearchHighlights(): void {
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
}

/**
 * Start an incremental search for `query` across the document.
 *
 * Searches the current page synchronously so highlights appear immediately,
 * then schedules the remaining pages via `requestIdleCallback` to avoid
 * blocking the main thread.
 *
 * @param query - The search string.  An empty string clears the search.
 */
function startSearch(query: string): void {
  clearSearch();
  if (!query || !doc) return;
  searchQuery = query;
  searchHits = Array.from({ length: totalPages }, () => []);

  const initialPage = currentPage;
  searchPageNow(initialPage);
  updateSearchInfo();
  drawHighlights();

  let pageToSearch = 0;
  const tick = (deadline: IdleDeadline) => {
    while (deadline.timeRemaining() > 1 && pageToSearch < totalPages) {
      if (pageToSearch !== initialPage) searchPageNow(pageToSearch);
      pageToSearch++;
    }
    if (pageToSearch < totalPages) {
      searchIdleHandle = requestIdleCallback(tick);
    } else {
      searchIdleHandle = null;
    }
    updateSearchInfo();
    drawHighlights();
  };
  searchIdleHandle = requestIdleCallback(tick);
}

/**
 * Search a single page and store the results in `searchHits[pageIndex]`.
 *
 * Silently ignores errors (e.g. pages with no text layer).
 *
 * @param pageIndex - Zero-based page index to search.
 */
function searchPageNow(pageIndex: number): void {
  if (!doc || !searchQuery) return;
  const previousCount = searchHits[pageIndex]?.length ?? 0;
  const previousEnd = searchHits.slice(0, pageIndex).reduce((sum, hits) => sum + hits.length, 0) + previousCount;
  const page = doc.loadPage(pageIndex);
  try {
    searchHits[pageIndex] = page.search(searchQuery, '');
  } catch (_e) {
    searchHits[pageIndex] = [];
  } finally {
    page.destroy();
  }
  // Inserting earlier results must not move an already selected hit to another page.
  if (searchHitIndex >= previousEnd) {
    searchHitIndex += searchHits[pageIndex].length - previousCount;
  }
}

/**
 * Return the total number of search hits across all pages.
 *
 * @returns Sum of hit counts for every page.
 */
function getTotalHits(): number {
  return searchHits.reduce((s, h) => s + h.length, 0);
}

/**
 * Update the search-info label with the current hit count and active index.
 *
 * Shows `"No matches"` when the query yields no results, `"- / N"` before
 * the user has navigated to any hit, or `"M / N"` when a specific hit is active.
 */
function updateSearchInfo(): void {
  const total = getTotalHits();
  if (!searchQuery) { searchInfo.textContent = ''; return; }
  searchInfo.textContent = total === 0
    ? 'No matches'
    : searchHitIndex < 0
      ? `- / ${total}`
      : `${searchHitIndex + 1} / ${total}`;
}

/**
 * Move to the next or previous search hit, wrapping around the document.
 *
 * Navigates to the page containing the target hit and redraws overlays.
 *
 * @param dir - `1` for the next hit, `-1` for the previous hit.
 */
function navigateSearch(dir: 1 | -1): void {
  const total = getTotalHits();
  if (total === 0) return;
  const base = searchHitIndex < 0 ? (dir > 0 ? -1 : total) : searchHitIndex;
  searchHitIndex = ((base + dir) % total + total) % total;
  updateSearchInfo();

  let idx = 0;
  for (let p = 0; p < totalPages; p++) {
    const n = searchHits[p]?.length ?? 0;
    if (idx + n > searchHitIndex) {
      if (viewMode === 'scroll') {
        if (p !== currentPage) {
          currentPage = p;
          pageInput.value = String(p + 1);
          scrollToPage(p);
        }
        drawHighlights();
      } else {
        if (p !== currentPage) {
          currentPage = p;
          pageInput.value = String(p + 1);
          renderPage();
        } else {
          drawHighlights();
        }
      }
      return;
    }
    idx += n;
  }
}

/** Return pointer coordinates in MuPDF page space for either view mode. */
function pointerToPage(pageIndex: number, event: MouseEvent): { x: number; y: number } | null {
  const target = viewMode === 'single' ? canvas : scrollContainer
    .querySelector<HTMLElement>(`[data-page="${pageIndex}"]`)
    ?.querySelector<HTMLCanvasElement>('.scroll-page-canvas');
  const geometry = viewMode === 'single' ? singleTransform : scrollTransforms.get(pageIndex);
  if (!target || !geometry) return null;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return canvasPointToPage(geometry, event.clientX - rect.left, event.clientY - rect.top,
    rect.width, rect.height, target.width, target.height);
}

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  selectionPage = currentPage;
  selectionStartIdx = -1;
  selectionEndIdx = -1;
  const point = pointerToPage(currentPage, e);
  if (!point) return;
  selectionPageChars = buildCharList(currentPage);
  selectionStartIdx = findClosestChar(selectionPageChars, point.x, point.y);
  selectionEndIdx = selectionStartIdx;
  isDragging = true;
});

canvas.addEventListener('mousemove', (e) => {
  if (!isDragging) return;
  const point = pointerToPage(currentPage, e);
  if (!point) return;
  selectionEndIdx = findClosestChar(selectionPageChars, point.x, point.y);
  if (rafHandle !== null) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = null;
    clearSearchHighlights();
    drawSearchHighlights();
    drawSelectionHighlight();
  });
});

canvas.addEventListener('mouseup', (e) => {
  if (!isDragging) return;
  isDragging = false;
  if (e.button === 0 && selectionStartIdx === selectionEndIdx) {
    selectionStartIdx = -1;
    selectionEndIdx = -1;
    selectionPageChars = [];
    handlePageClick(currentPage, e);
  }
});

scrollContainer.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  const wrapper = (e.target as HTMLElement).closest('.scroll-page') as HTMLElement | null;
  if (!wrapper) return;
  const pageIndex = parseInt(wrapper.dataset.page!);
  const prevPage = selectionPage;
  selectionPage = pageIndex;
  selectionStartIdx = -1;
  selectionEndIdx = -1;
  selectionPageChars = [];
  if (prevPage !== pageIndex) refreshScrollPageOverlay(prevPage);
  const point = pointerToPage(pageIndex, e);
  if (!point) return;
  selectionPageChars = buildCharList(pageIndex);
  selectionStartIdx = findClosestChar(selectionPageChars, point.x, point.y);
  selectionEndIdx = selectionStartIdx;
  isDragging = true;
});

scrollContainer.addEventListener('mousemove', (e) => {
  if (!isDragging || viewMode !== 'scroll') return;
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${selectionPage}"]`);
  if (!wrapper) return;
  const point = pointerToPage(selectionPage, e);
  if (!point) return;
  selectionEndIdx = findClosestChar(selectionPageChars, point.x, point.y);
  if (rafHandle !== null) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = null;
    refreshScrollPageOverlay(selectionPage);
  });
});

scrollContainer.addEventListener('mouseup', (e) => {
  if (!isDragging || viewMode !== 'scroll') return;
  isDragging = false;
  if (e.button === 0 && selectionStartIdx === selectionEndIdx) {
    selectionStartIdx = -1;
    selectionEndIdx = -1;
    selectionPageChars = [];
    refreshScrollPageOverlay(selectionPage);
    handlePageClick(selectionPage, e);
  }
});

document.addEventListener('keydown', async (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'c') {
    await copySelection();
  }
});

/**
 * Copy the currently selected text to the clipboard.
 *
 * Does nothing when there is no active selection.  Shows a status message on
 * success and posts an error message to the host on failure.
 */
async function copySelection(): Promise<void> {
  if (selectionStartIdx < 0 || selectionEndIdx < 0 || selectionStartIdx === selectionEndIdx) return;
  const text = extractSelectedText(selectionPageChars, selectionStartIdx, selectionEndIdx);
  if (text.trim()) {
    try {
      await navigator.clipboard.writeText(text);
      showStatus('Copied to clipboard');
    } catch (_e) {
      vscode.postMessage({ type: 'error', message: 'Failed to copy text' });
    }
  }
}

/**
 * Return the PNG bytes of the image block that contains a given stext-space point.
 *
 * Re-parses the page with `preserve-images` to obtain image bounding boxes in
 * stext coordinates, then tests each image block against `(stextX, stextY)`.
 *
 * @param pageIndex - Zero-based page index.
 * @param stextX - X coordinate in stext space.
 * @param stextY - Y coordinate in stext space.
 * @returns PNG bytes of the first matching image, or `null` if none found.
 */
function extractImagePngAtPoint(pageIndex: number, stextX: number, stextY: number): Uint8Array | null {
  if (!doc || !mupdf) return null;
  const page = doc.loadPage(pageIndex);
  const stext = page.toStructuredText('preserve-images');
  page.destroy();
  let result: Uint8Array | null = null;
  stext.walk({
    onImageBlock(bbox: MupdfTypes.Rect, _transform: MupdfTypes.Matrix, image: MupdfTypes.Image) {
      if (result) return;
      const x0 = Math.min(bbox[0], bbox[2]);
      const y0 = Math.min(bbox[1], bbox[3]);
      const x1 = Math.max(bbox[0], bbox[2]);
      const y1 = Math.max(bbox[1], bbox[3]);
      if (stextX >= x0 && stextX <= x1 && stextY >= y0 && stextY <= y1) {
        const pixmap = image.toPixmap();
        result = pixmap.asPNG();
        pixmap.destroy();
      }
    },
  });
  stext.destroy();
  return result;
}

/**
 * Write PNG bytes to the system clipboard as an image.
 *
 * Shows a status message on success and posts an error to the host on failure.
 *
 * @param pngBytes - Raw PNG image data.
 */
async function copyPngToClipboard(pngBytes: Uint8Array): Promise<void> {
  const blob = new Blob([new Uint8Array(pngBytes)], { type: 'image/png' });
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showStatus('Image copied to clipboard');
  } catch (_e) {
    vscode.postMessage({ type: 'error', message: 'Failed to copy image' });
  }
}

/**
 * Handle a right-click on a page canvas.
 *
 * If the click lands on an image block, shows a context menu with a
 * "Copy Image" option.  Does nothing when no image is found at the point.
 *
 * @param e - The original `contextmenu` event.
 * @param pageIndex - Zero-based page index where the click occurred.
 * @param stextX - Click X in stext space.
 * @param stextY - Click Y in stext space.
 */
function handleContextMenu(e: MouseEvent, pageIndex: number, stextX: number, stextY: number): void {
  const pngBytes = extractImagePngAtPoint(pageIndex, stextX, stextY);
  if (!pngBytes) return;
  e.preventDefault();
  showContextMenu(e.clientX, e.clientY, [
    { label: 'Copy Image', action: () => copyPngToClipboard(pngBytes) },
  ]);
}

/**
 * Handle a double-click on a page canvas by selecting the word under the cursor.
 *
 * Uses {@link expandWordAtChar} to extend the selection to word boundaries and
 * then redraws the appropriate overlay.
 *
 * @param pageIndex - Zero-based page index where the double-click occurred.
 * @param devX - Click X in MuPDF page coordinates.
 * @param devY - Click Y in MuPDF page coordinates.
 * @param isScrollMode - `true` when the event originated from the scroll container.
 */
async function handleDoubleClick(
  pageIndex: number,
  devX: number, devY: number,
  isScrollMode: boolean,
): Promise<void> {
  const chars = buildCharList(pageIndex);
  const idx = findCharAt(chars, devX, devY);
  if (idx < 0) return;
  const [lo, hi] = expandWordAtChar(chars, idx);
  if (lo < 0) return;

  const prevPage = selectionPage;
  selectionPage = pageIndex;
  selectionPageChars = chars;
  selectionStartIdx = lo;
  selectionEndIdx = hi;

  if (isScrollMode) {
    if (prevPage !== pageIndex) refreshScrollPageOverlay(prevPage);
    refreshScrollPageOverlay(pageIndex);
  } else {
    drawHighlights();
  }
}

canvas.addEventListener('contextmenu', (e) => {
  if (suppressContextMenu) {
    suppressContextMenu = false;
    e.preventDefault();
    return;
  }
  if (!doc) return;
  e.preventDefault();
  const point = pointerToPage(currentPage, e);
  if (!point) return;
  handleContextMenu(e, currentPage, point.x, point.y);
});

canvas.addEventListener('dblclick', async (e) => {
  if (!doc && !preview) return;
  const point = pointerToPage(currentPage, e);
  if (!point) return;
  await handleDoubleClick(currentPage, point.x, point.y, false);
});

scrollContainer.addEventListener('contextmenu', (e) => {
  if (suppressContextMenu) {
    suppressContextMenu = false;
    e.preventDefault();
    return;
  }
  if (!doc) return;
  const wrapper = (e.target as HTMLElement).closest('.scroll-page') as HTMLElement | null;
  if (!wrapper) return;
  const pageIndex = parseInt(wrapper.dataset.page!);
  const point = pointerToPage(pageIndex, e);
  if (!point) return;
  handleContextMenu(e, pageIndex, point.x, point.y);
});

scrollContainer.addEventListener('dblclick', async (e) => {
  if (!doc && !preview) return;
  const wrapper = (e.target as HTMLElement).closest('.scroll-page') as HTMLElement | null;
  if (!wrapper) return;
  const pageIndex = parseInt(wrapper.dataset.page!);
  const point = pointerToPage(pageIndex, e);
  if (!point) return;
  await handleDoubleClick(pageIndex, point.x, point.y, true);
});

/**
 * Resolve a left-click on either view as a link activation.
 *
 * Converts the click position to MuPDF page space and tests it against every
 * link on the clicked page.  External URIs are opened in the default browser
 * via the host; internal destinations navigate to the target page.
 *
 * @param e - The original `mouseup` event.
 */
function handleLinkClick(pageIndex: number, e: MouseEvent): void {
  const pt = pointerToPage(pageIndex, e);
  if (pt) followLinkAt(pageIndex, pt);
}

/** A link on a page; `page` is the destination of an internal link, resolved ahead for a preview. */
interface PageLink { uri: string; external: boolean; page?: number }

/** Whether a point is inside a rectangle given by any two opposite corners. */
function rectContains(b: readonly number[], pt: { x: number; y: number }): boolean {
  return pt.x >= Math.min(b[0], b[2]) && pt.x <= Math.max(b[0], b[2]) &&
    pt.y >= Math.min(b[1], b[3]) && pt.y <= Math.max(b[1], b[3]);
}

/** Return the link at a point in MuPDF page space, or `null` if there is none. */
function findLinkAt(pageIndex: number, pt: { x: number; y: number }): PageLink | null {
  if (!doc) return preview?.links.get(pageIndex)?.find(link => rectContains(link.bounds, pt)) ?? null;
  const page = doc.loadPage(pageIndex);
  const links = page.getLinks();
  page.destroy();
  try {
    for (const link of links) {
      if (rectContains(link.getBounds(), pt)) {
        return { uri: link.getURI(), external: link.isExternal() };
      }
    }
    return null;
  } finally {
    for (const link of links) link.destroy();
  }
}

/** Follow the link at a point in MuPDF page space, if any. */
function followLinkAt(pageIndex: number, pt: { x: number; y: number }): void {
  const link = findLinkAt(pageIndex, pt);
  if (!link) return;
  if (link.external) {
    vscode.postMessage({ type: 'openExternal', url: link.uri });
    return;
  }
  if (!doc) {
    if (link.page !== undefined) goToPage(link.page);
    return;
  }
  try {
    const dest = doc.resolveLinkDestination(link.uri);
    goToPage(dest.page);
  } catch (_e) {
    const match = link.uri.match(/#page=(\d+)/i);
    if (match) goToPage(parseInt(match[1]) - 1);
  }
}

/**
 * Handle a plain click on a page: Ctrl+click (Cmd+click on macOS) asks the host to open the
 * TeX source at that point through SyncTeX; other clicks follow links.
 */
function handlePageClick(pageIndex: number, e: MouseEvent): void {
  // Any later click supersedes a Ctrl+click still waiting for the host.
  pendingLinkClick = null;
  if (!(e.ctrlKey || e.metaKey)) {
    handleLinkClick(pageIndex, e);
    return;
  }
  const point = pointerToPage(pageIndex, e);
  const target = point && syncTexPoint(pageIndex, point);
  if (!point || !target) return;
  const chars = buildCharList(pageIndex);
  const closest = findClosestChar(chars, point.x, point.y);
  const link = findLinkAt(pageIndex, point) !== null;
  // If there is no SyncTeX data, the host asks to follow the link instead. Remember the document
  // so the answer is ignored if the PDF has been reloaded or another click came after it.
  pendingLinkClick = link ? { token: ++linkClickToken, doc: doc!, pageIndex, point } : null;
  vscode.postMessage({
    type: 'syncTexInverse', loadId: activeLoadId, page: pageIndex + 1, x: target.x, y: target.y,
    cjk: closest >= 0 && CJK_CHAR.test(chars[closest].c),
    link, token: pendingLinkClick?.token,
  });
}

let linkClickToken = 0;
let pendingLinkClick: { token: number; doc: MupdfTypes.Document; pageIndex: number; point: { x: number; y: number } } | null = null;

/** Han, kana, Hangul, and CJK punctuation and full-width forms. */
const CJK_CHAR = /[\u1100-\u11ff\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;

/**
 * Convert a point in MuPDF page space to SyncTeX space: points from the top-left corner of the
 * MediaBox, ignoring the page's /Rotate and CropBox, which TeX knows nothing about.
 */
function syncTexPoint(pageIndex: number, point: { x: number; y: number }): { x: number; y: number } | null {
  if (!doc || !mupdf) return null;
  const page = doc.loadPage(pageIndex);
  try {
    if (!(page instanceof mupdf.PDFPage)) return point;
    // getTransform maps PDF user space (y up) to page space; invert it to undo /Rotate and CropBox.
    const toUser = mupdf.Matrix.invert(page.getTransform());
    const user = transformPoint(toUser, point.x, point.y);
    const media = mupdf.Rect.transform(page.getBounds('MediaBox'), toUser);
    return { x: user.x - Math.min(media[0], media[2]), y: Math.max(media[1], media[3]) - user.y };
  } finally {
    page.destroy();
  }
}

/** A SyncTeX rectangle: one-based page, points from the top-left corner of the MediaBox. */
interface SyncTexTarget { loadId: unknown; page: number; x: number; y: number; width: number; height: number }

/** A forward-search target for a PDF version that has not been loaded yet. */
let pendingSyncTexTarget: SyncTexTarget | null = null;
let syncTexMarker: { element: HTMLElement; page: number; timer: ReturnType<typeof setTimeout> } | null = null;
/** How long the forward-search marker stays visible. */
const SYNCTEX_MARKER_MS = 2000;

function clearSyncTexMarker(): void {
  if (!syncTexMarker) return;
  clearTimeout(syncTexMarker.timer);
  syncTexMarker.element.remove();
  syncTexMarker = null;
}

/**
 * Convert a rectangle in SyncTeX space (points from the top-left corner of the MediaBox) to
 * MuPDF page space, applying the page's /Rotate and CropBox. The inverse of {@link syncTexPoint}.
 */
function syncTexRectToPage(pageIndex: number, target: SyncTexTarget): MupdfTypes.Rect | null {
  if (!doc || !mupdf) return null;
  const page = doc.loadPage(pageIndex);
  try {
    const rect: MupdfTypes.Rect = [target.x, target.y, target.x + target.width, target.y + target.height];
    if (!(page instanceof mupdf.PDFPage)) return rect;
    const toPage = page.getTransform();
    const media = mupdf.Rect.transform(page.getBounds('MediaBox'), mupdf.Matrix.invert(toPage));
    const left = Math.min(media[0], media[2]);
    const top = Math.max(media[1], media[3]);
    // SyncTeX y grows downwards from the top of the MediaBox; PDF user space y grows upwards.
    const user: MupdfTypes.Rect = [left + rect[0], top - rect[3], left + rect[2], top - rect[1]];
    return mupdf.Rect.transform(user, toPage);
  } finally {
    page.destroy();
  }
}

/**
 * Show a forward-search target: go to its page, scroll it into view and mark it briefly.
 * A target for a newer PDF version than the one shown waits until that version has loaded.
 */
function showSyncTexTarget(target: SyncTexTarget): void {
  if (target.loadId !== activeLoadId) {
    const newer = typeof target.loadId === 'number' && (typeof activeLoadId !== 'number' || target.loadId > activeLoadId);
    if (newer) pendingSyncTexTarget = target;
    return;
  }
  if (!doc || !mupdf) {
    // The version is waiting for its password.
    pendingSyncTexTarget = target;
    return;
  }
  const { page, x, y, width, height } = target;
  if (!Number.isInteger(page) || page < 1 || page > totalPages ||
      ![x, y, width, height].every(Number.isFinite)) return;
  const pageIndex = page - 1;
  const rect = syncTexRectToPage(pageIndex, target);
  if (!rect) return;
  clearSyncTexMarker();
  goToPage(pageIndex);

  const host = viewMode === 'scroll'
    ? scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`)
    : canvasWrapper;
  if (!host) return;
  const loaded = doc.loadPage(pageIndex);
  const bounds = loaded.getBounds();
  loaded.destroy();
  // CSS pixels within the displayed page, including the viewer's rotation.
  const css = mupdf.Rect.transform(rect, createPageTransform(mupdf, bounds, scale, getRotation(pageIndex)).matrix);
  const pad = 2;
  const minSize = 8;
  let left = Math.min(css[0], css[2]) - pad;
  let top = Math.min(css[1], css[3]) - pad;
  let w = Math.abs(css[2] - css[0]) + 2 * pad;
  let h = Math.abs(css[3] - css[1]) + 2 * pad;
  if (w < minSize) { left -= (minSize - w) / 2; w = minSize; }
  if (h < minSize) { top -= (minSize - h) / 2; h = minSize; }

  const marker = document.createElement('div');
  marker.className = 'synctex-marker';
  marker.style.left = `${left}px`;
  marker.style.top = `${top}px`;
  marker.style.width = `${w}px`;
  marker.style.height = `${h}px`;
  host.appendChild(marker);
  marker.scrollIntoView({ block: 'center', inline: 'nearest' });
  syncTexMarker = { element: marker, page: pageIndex, timer: setTimeout(clearSyncTexMarker, SYNCTEX_MARKER_MS) };
}

/**
 * Initialise (or reinitialise) the thumbnail worker and sidebar panel.
 *
 * Terminates any existing worker, clears the thumbnail panel, creates
 * placeholder elements for every page, fetches the worker script as a blob URL
 * to work around VS Code webview CSP restrictions, and starts an
 * `IntersectionObserver` that dispatches render requests as thumbnails scroll
 * into view.
 *
 * @param data - Raw PDF file bytes to send to the worker.
 * @param password - Password used to authenticate the main document.
 */
function startThumbnails(data: Uint8Array, password?: string): void {
  const generation = ++thumbnailGeneration;
  if (worker) { worker.terminate(); worker = null; }
  if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
  thumbsPanel.innerHTML = '';

  for (let i = 0; i < totalPages; i++) {
    const item = document.createElement('div');
    item.className = 'thumb-item';
    item.dataset.page = String(i);
    item.dataset.rendered = 'false';
    if (i === currentPage) item.classList.add('active');

    const placeholder = document.createElement('div');
    placeholder.className = 'thumb-placeholder';
    item.appendChild(placeholder);

    const label = document.createElement('span');
    label.className = 'thumb-label';
    label.textContent = String(i + 1);
    item.appendChild(label);

    item.addEventListener('click', () => goToPage(i));
    thumbsPanel.appendChild(item);
  }

  // The closures below outlive this call; let them reach the bytes only until
  // they are posted, so a large PDF is not retained for the viewer's lifetime.
  let init: { data: Uint8Array; password?: string } | null = { data, password };
  fetch(window.WORKER_URI)
    .then((r) => r.blob())
    .then((blob) => {
      const pending = init!;
      init = null;
      if (generation !== thumbnailGeneration) return;
      const blobUrl = URL.createObjectURL(blob);
      worker = new Worker(blobUrl, { type: 'module' });
      URL.revokeObjectURL(blobUrl);
      worker.postMessage({
        type: 'init',
        mupdfUri: window.MUPDF_JS_URI,
        wasmUri: window.WASM_URI,
        data: pending.data,
        password: pending.password,
      });

      worker.addEventListener('message', (e) => {
        if (generation !== thumbnailGeneration) return;
        const msg = e.data;
        if (msg.type === 'ready') {
          thumbObserver = new IntersectionObserver((entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const el = entry.target as HTMLElement;
              if (el.dataset.rendered === 'true') continue;
              el.dataset.rendered = 'true';
              thumbObserver!.unobserve(el);
              worker!.postMessage({ type: 'render', page: parseInt(el.dataset.page!) });
            }
          }, { root: null, rootMargin: '200px' });

          for (const child of thumbsPanel.children) {
            thumbObserver.observe(child);
          }
        } else if (msg.type === 'thumb' && typeof msg.page === 'number' && typeof msg.dataUrl === 'string') {
          applyThumbnail(msg.page, msg.dataUrl);
        }
      });

      worker.addEventListener('error', (e) => {
        console.error('Thumbnail worker error:', e.message);
      });
    })
    .catch((err) => {
      console.error('[pdf-viewer] Failed to load worker:', err);
    });
}

/**
 * Replace the placeholder for a thumbnail item with the rendered image.
 *
 * @param pageIndex - Zero-based page index.
 * @param dataUrl - Base64 JPEG data URL produced by the thumbnail worker.
 */
function applyThumbnail(pageIndex: number, dataUrl: string): void {
  const item = thumbsPanel.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  if (!item) return;
  item.innerHTML = '';

  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = `Page ${pageIndex + 1}`;
  item.appendChild(img);

  const label = document.createElement('span');
  label.className = 'thumb-label';
  label.textContent = String(pageIndex + 1);
  item.appendChild(label);
}

/**
 * Update the `active` CSS class on thumbnail items to reflect `currentPage`.
 */
function syncThumbActive(): void {
  const all = thumbsPanel.querySelectorAll<HTMLElement>('.thumb-item');
  for (const el of all) {
    el.classList.toggle('active', el.dataset.page === String(currentPage));
  }
}

document.addEventListener('keydown', (e) => {
  if (
    document.activeElement === searchInput ||
    document.activeElement === pageInput
  ) return;

  switch (e.key) {
    case 'PageDown': case 'ArrowRight': goToPage(currentPage + 1); break;
    case 'PageUp':   case 'ArrowLeft':  goToPage(currentPage - 1); break;
    case '+': case '=': withScrollAnchor(0, 0, () => stepScale(1)); break;
    case '-':           withScrollAnchor(0, 0, () => stepScale(-1)); break;
  }
});

/** Set when a right-button wheel-zoom just happened, to suppress the resulting context menu. */
let suppressContextMenu = false;

window.addEventListener('wheel', (e) => {
  const rightButtonDown = (e.buttons & 2) !== 0;
  if (!e.ctrlKey && !rightButtonDown) return;
  e.preventDefault();
  if (rightButtonDown) suppressContextMenu = true;
  const rect = canvasContainer.getBoundingClientRect();
  const mouseX = e.clientX - rect.left;
  const mouseY = e.clientY - rect.top;
  withScrollAnchor(mouseX, mouseY, () => stepScale(e.deltaY > 0 ? -1 : 1));
}, { passive: false });

let pageScrollCooldown = false;
canvasContainer.addEventListener('wheel', (e) => {
  if (e.ctrlKey || (e.buttons & 2) !== 0) return;
  if (viewMode !== 'single') return;
  e.preventDefault();
  if (pageScrollCooldown) return;
  goToPage(currentPage + (e.deltaY > 0 ? 1 : -1));
  pageScrollCooldown = true;
  setTimeout(() => { pageScrollCooldown = false; }, 200);
}, { passive: false });

pageInput.addEventListener('wheel', (e) => {
  e.preventDefault();
  goToPage(currentPage + (e.deltaY > 0 ? 1 : -1));
}, { passive: false });

zoomInput.addEventListener('wheel', (e) => {
  e.preventDefault();
  withScrollAnchor(0, 0, () => stepScale(e.deltaY > 0 ? -1 : 1));
}, { passive: false });

document.getElementById('btn-prev')!.addEventListener('click', () => goToPage(currentPage - 1));
document.getElementById('btn-next')!.addEventListener('click', () => goToPage(currentPage + 1));

pageInput.addEventListener('change', () => goToPage(parseInt(pageInput.value) - 1));
pageInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') goToPage(parseInt(pageInput.value) - 1); });

document.getElementById('btn-zoom-in')!.addEventListener('click', () => withScrollAnchor(0, 0, () => stepScale(1)));
document.getElementById('btn-zoom-out')!.addEventListener('click', () => withScrollAnchor(0, 0, () => stepScale(-1)));
btnFitWidth.addEventListener('click', () => {
  setFitMode(fitMode === 'width' ? 'none' : 'width');
  applyFit();
});
btnFitPage.addEventListener('click', () => {
  setFitMode(fitMode === 'page' ? 'none' : 'page');
  applyFit();
});

let resizeTimer: ReturnType<typeof setTimeout> | null = null;
new ResizeObserver(() => {
  preview?.wake();
  if (fitMode === 'none') return;
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(applyFit, 50);
}).observe(canvasContainer);

/**
 * Parse and apply the value entered in the zoom input field.
 *
 * Accepts either a percentage string (e.g. `"150%"`) or a decimal (e.g.
 * `"1.5"`).  Values ≤ 2 are treated as scale multipliers; values > 2 are
 * treated as percentages and divided by 100.  Invalid input restores the
 * current zoom.
 */
function applyZoomInput(): void {
  const raw = zoomInput.value.trim().replace('%', '');
  const v = parseFloat(raw);
  if (!isFinite(v) || v <= 0) {
    zoomInput.value = `${Math.round(scale * 100)}%`;
    return;
  }
  withScrollAnchor(0, 0, () => setScale(v <= 2 ? v : v / 100));
}

zoomInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); applyZoomInput(); zoomInput.blur(); }
  else if (e.key === 'Escape') { zoomInput.value = `${Math.round(scale * 100)}%`; zoomInput.blur(); }
});
zoomInput.addEventListener('blur', applyZoomInput);
zoomInput.addEventListener('focus', () => {
  zoomInput.value = String(Math.round(scale * 100));
  zoomInput.select();
});

document.getElementById('btn-rotate')!.addEventListener('click', () => {
  clearSyncTexMarker();
  pageRotations.set(currentPage, (getRotation() + 90) % 360);
  pageDimensionsCache.delete(currentPage);
  stextCache.get(currentPage)?.destroy();
  stextCache.delete(currentPage);
  if (viewMode === 'scroll') {
    renderedScrollPages.delete(currentPage);
    renderScrollPage(currentPage);
  } else {
    renderPage();
  }
});

btnThumbs.addEventListener('click', () => {
  setThumbsSidebarVisible(!thumbsSidebarVisible);
});

let searchTimer: ReturnType<typeof setTimeout> | null = null;
searchInput.addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => startSearch(searchInput.value.trim()), 300);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); navigateSearch(e.shiftKey ? -1 : 1); }
});
document.getElementById('btn-search-prev')!.addEventListener('click', () => navigateSearch(-1));
document.getElementById('btn-search-next')!.addEventListener('click', () => navigateSearch(1));

btnViewMode.addEventListener('click', () => {
  setViewMode(viewMode === 'single' ? 'scroll' : 'single');
});

btnSidebar.addEventListener('click', () => {
  setSidebarVisible(!sidebarVisible);
});

/**
 * Show or hide the outline sidebar and update the toolbar button state.
 *
 * @param visible - `true` to show, `false` to hide.
 */
function setSidebarVisible(visible: boolean): void {
  sidebarVisible = visible;
  sidebar.classList.toggle('hidden', !visible);
  btnSidebar.classList.toggle('active', visible);
}

/**
 * Show or hide the thumbnails sidebar and update the toolbar button state.
 *
 * @param visible - `true` to show, `false` to hide.
 */
function setThumbsSidebarVisible(visible: boolean): void {
  thumbsSidebarVisible = visible;
  thumbsSidebar.classList.toggle('hidden', !visible);
  btnThumbs.classList.toggle('active', visible);
}

canvasWrapper.style.display = 'none';
scrollContainer.style.display = '';
canvasContainer.style.justifyContent = 'flex-start';
canvasContainer.style.alignItems = 'flex-start';
btnViewMode.classList.add('active');
btnViewMode.title = 'Switch to single page view';
sidebar.classList.add('hidden');

canvasContainer.addEventListener('scroll', () => {
  if (viewMode !== 'scroll' || (!doc && !preview)) return;
  preview?.wake();
  const containerRect = canvasContainer.getBoundingClientRect();
  const midY = containerRect.top + containerRect.height / 2;
  let bestPage = currentPage;
  let bestDist = Infinity;
  for (const child of scrollContainer.children) {
    const el = child as HTMLElement;
    const rect = el.getBoundingClientRect();
    const dist = Math.abs(rect.top + rect.height / 2 - midY);
    if (dist < bestDist) { bestDist = dist; bestPage = parseInt(el.dataset.page!); }
  }
  if (bestPage !== currentPage) {
    currentPage = bestPage;
    pageInput.value = String(bestPage + 1);
    updateOutlineHighlight();
    syncThumbActive();
  }
  if (scrollTileTimer) clearTimeout(scrollTileTimer);
  scrollTileTimer = setTimeout(checkAndRetileOnScroll, 100);
});

/**
 * Switch between single-page and continuous-scroll view modes.
 *
 * Swaps the visible container, resets observer state, and renders the current
 * page in the new mode.
 *
 * @param mode - The target view mode (`'single'` or `'scroll'`).
 */
function setViewMode(mode: ViewMode): void {
  if (viewMode === mode) return;
  clearSyncTexMarker();
  viewMode = mode;
  if (mode === 'scroll') {
    canvasWrapper.style.display = 'none';
    scrollContainer.style.display = '';
    canvasContainer.style.justifyContent = 'flex-start';
    canvasContainer.style.alignItems = 'flex-start';
    btnViewMode.classList.add('active');
    btnViewMode.title = 'Switch to single page view';
    if (doc || preview) buildScrollContainer();
    preview?.wake();
  } else {
    scrollContainer.style.display = 'none';
    canvasWrapper.style.display = '';
    canvasContainer.style.justifyContent = '';
    canvasContainer.style.alignItems = '';
    if (scrollObserver) { scrollObserver.disconnect(); scrollObserver = null; }
    renderedScrollPages.clear();
    btnViewMode.classList.remove('active');
    btnViewMode.title = 'Switch to scroll view';
    renderPage();
  }
}

/**
 * (Re)build the scroll-mode page list from scratch.
 *
 * Creates a `div.scroll-page` wrapper with a canvas and overlay for every
 * page, attaches an `IntersectionObserver` to trigger lazy rendering, and
 * restores the previous scroll position when provided.
 *
 * @param restoreScrollTop - Optional `scrollTop` to restore after building,
 *   used when reloading a document while scroll mode is active.
 */
function buildScrollContainer(restoreScrollTop?: number): void {
  scrollContainer.innerHTML = '';
  scrollTransforms.clear();
  renderedScrollPages.clear();
  pageTiles.clear();
  if (scrollObserver) { scrollObserver.disconnect(); scrollObserver = null; }

  for (let i = 0; i < totalPages; i++) {
    const { width: dimW, height: dimH } = getPageDimensions(i);
    const cssW = `${Math.round(dimW * scale)}px`;
    const cssH = `${Math.round(dimH * scale)}px`;

    const wrapper = document.createElement('div');
    wrapper.className = 'scroll-page';
    wrapper.dataset.page = String(i);
    wrapper.style.width = cssW;
    wrapper.style.height = cssH;

    const mc = document.createElement('canvas');
    mc.className = 'scroll-page-canvas';
    mc.style.position = 'absolute';
    mc.style.left = '0px'; mc.style.top = '0px';
    mc.style.width = cssW; mc.style.height = cssH;
    mc.width = Math.round(dimW);
    mc.height = Math.round(dimH);

    const oc = document.createElement('canvas');
    oc.className = 'scroll-page-overlay';
    oc.style.width = cssW; oc.style.height = cssH;
    oc.width = mc.width;
    oc.height = mc.height;

    wrapper.appendChild(mc);
    wrapper.appendChild(oc);
    scrollContainer.appendChild(wrapper);
  }

  // A preview draws from its own loop, one page at a time: see showPreview.
  if (doc) scrollObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target as HTMLElement;
      const pageIndex = parseInt(el.dataset.page!);
      if (!renderedScrollPages.has(pageIndex)) {
        renderScrollPage(pageIndex);
      }
    }
  }, { root: canvasContainer, rootMargin: '400px' });

  for (const child of scrollContainer.children) {
    scrollObserver?.observe(child as Element);
  }
  if (restoreScrollTop !== undefined) {
    canvasContainer.scrollTop = restoreScrollTop;
  } else {
    scrollToPage(currentPage);
  }
}

/**
 * Render a single scroll-mode page using a tile that covers the visible area
 * plus {@link TILE_MARGIN_CSS} pixels of margin on every side.
 *
 * Uses MuPDF's `DrawDevice` with a clipped pixmap so only the required region
 * is rasterised, keeping memory usage low at high zoom levels.  Stores
 * tile metadata in {@link pageTiles} and triggers an overlay refresh.
 *
 * @param pageIndex - Zero-based page index to render.
 */
function renderScrollPage(pageIndex: number): void {
  if (!doc || !mupdf) {
    preview?.wake();
    return;
  }
  if (!scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`)) return;

  const page = doc.loadPage(pageIndex);
  let raster: ReturnType<typeof rasterScrollTile>;
  try {
    raster = rasterScrollTile(page, pageIndex);
  } finally {
    page.destroy();
  }
  showScrollTile(pageIndex, raster);
}

/** Rasterize the tile of a page that {@link getScrollPageTileCSS} asks for. */
function rasterScrollTile(page: MupdfTypes.Page, pageIndex: number) {
  const engine = mupdf!;
  const b = page.getBounds();
  const { width: displayW, height: displayH } = getPageDimensions(pageIndex);

  const tileCSS = getScrollPageTileCSS(pageIndex, displayW, displayH);
  const tileCssW = tileCSS.right  - tileCSS.left;
  const tileCssH = tileCSS.bottom - tileCSS.top;

  const rsBase = computeRenderScale();
  const rs = Math.min(
    rsBase,
    (MAX_PIXMAP_DIM / tileCssW) * scale,
    (MAX_PIXMAP_DIM / tileCssH) * scale,
  );

  const geometry = createPageTransform(engine, b, rs, getRotation(pageIndex));
  const matrix = geometry.matrix;

  const devScale = rs / scale;
  const tileDevBbox: MupdfTypes.Rect = [
    Math.floor(tileCSS.left   * devScale),
    Math.floor(tileCSS.top    * devScale),
    Math.ceil( tileCSS.right  * devScale),
    Math.ceil( tileCSS.bottom * devScale),
  ];

  const pixels = renderTile(engine, page, matrix, tileDevBbox);
  return { pixels, transform: tileTransform(engine, geometry, tileDevBbox), tileCSS, displayW, displayH };
}

/** Put a tile from {@link rasterScrollTile} on its page and record what it covers. */
function showScrollTile(pageIndex: number, raster: ReturnType<typeof rasterScrollTile>): void {
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  if (!wrapper) return;
  const { pixels, transform, tileCSS, displayW, displayH } = raster;
  const tileCssW = tileCSS.right  - tileCSS.left;
  const tileCssH = tileCSS.bottom - tileCSS.top;
  scrollTransforms.set(pageIndex, transform);
  const { data: rgba, width: pw, height: ph } = pixels;

  const mc = wrapper.querySelector<HTMLCanvasElement>('.scroll-page-canvas')!;
  const oc = wrapper.querySelector<HTMLCanvasElement>('.scroll-page-overlay')!;

  const tileW = `${Math.round(tileCssW)}px`;
  const tileH = `${Math.round(tileCssH)}px`;
  const tileL = `${Math.round(tileCSS.left)}px`;
  const tileT = `${Math.round(tileCSS.top)}px`;

  mc.width = pw; mc.height = ph;
  mc.style.position = 'absolute';
  mc.style.left = tileL; mc.style.top = tileT;
  mc.style.width = tileW; mc.style.height = tileH;

  oc.width = pw; oc.height = ph;
  oc.style.position = 'absolute';
  oc.style.left = tileL; oc.style.top = tileT;
  oc.style.width = tileW; oc.style.height = tileH;

  wrapper.style.width  = `${Math.round(displayW * scale)}px`;
  wrapper.style.height = `${Math.round(displayH * scale)}px`;

  mc.getContext('2d')!.putImageData(new ImageData(rgba, pw, ph), 0, 0);

  pageTiles.set(pageIndex, {
    cssLeft: tileCSS.left, cssTop: tileCSS.top,
    cssRight: tileCSS.right, cssBottom: tileCSS.bottom,
    renderedAtScale: scale,
  });
  renderedScrollPages.add(pageIndex);
  refreshScrollPageOverlay(pageIndex);
}

/**
 * Redraw the search and selection highlights on a scroll-mode page's overlay canvas.
 *
 * Uses the rendered tile transform for both search and selection quads.
 *
 * @param pageIndex - Zero-based page index whose overlay to refresh.
 */
function refreshScrollPageOverlay(pageIndex: number): void {
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  if (!wrapper) return;
  const oc = wrapper.querySelector<HTMLCanvasElement>('.scroll-page-overlay')!;
  const ctx2d = oc.getContext('2d')!;
  ctx2d.clearRect(0, 0, oc.width, oc.height);

  const geometry = scrollTransforms.get(pageIndex);
  if (!geometry) return;

  if (searchQuery) {
    const hits = searchHits[pageIndex];
    if (hits?.length) {
      let globalBase = 0;
      for (let p = 0; p < pageIndex; p++) globalBase += searchHits[p]?.length ?? 0;
      for (let i = 0; i < hits.length; i++) {
        const isActive = (globalBase + i) === searchHitIndex;
        ctx2d.fillStyle = isActive ? 'rgba(255,120,0,0.45)' : 'rgba(255,200,0,0.30)';
        for (const quad of hits[i]) {
          fillQuad(ctx2d, quad, geometry.matrix);
        }
      }
    }
  }

  if (pageIndex === selectionPage && selectionStartIdx >= 0 && selectionEndIdx >= 0 && selectionStartIdx !== selectionEndIdx) {
    const chars = buildCharList(pageIndex);
    const quads = computeSelectionQuads(chars, selectionStartIdx, selectionEndIdx);
    drawCanvasQuads(ctx2d, quads, geometry.matrix);
  }
}

/**
 * Re-render any scroll-mode pages whose tile no longer covers the visible area.
 *
 * Called 100 ms after a scroll event.  For each rendered page, checks whether
 * the currently visible region extends outside the cached tile bounds and
 * triggers a fresh render if so.
 */
function checkAndRetileOnScroll(): void {
  scrollTileTimer = null;
  if (!doc) return;
  for (const pageIndex of Array.from(renderedScrollPages)) {
    if (!tileCovers(pageIndex)) {
      renderedScrollPages.delete(pageIndex);
      pageTiles.delete(pageIndex);
      renderScrollPage(pageIndex);
    }
  }
}

/** Whether a drawn page's tile still covers the part of the page in view. */
function tileCovers(pageIndex: number): boolean {
  const tileInfo = pageTiles.get(pageIndex);
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  if (!tileInfo || !wrapper) return true;
  const { width: displayW, height: displayH } = getPageDimensions(pageIndex);
  const containerRect = canvasContainer.getBoundingClientRect();
  const wrapperRect   = wrapper.getBoundingClientRect();
  const visLeft   = Math.max(0,             containerRect.left   - wrapperRect.left);
  const visTop    = Math.max(0,             containerRect.top    - wrapperRect.top);
  const visRight  = Math.min(displayW * scale, containerRect.right  - wrapperRect.left);
  const visBottom = Math.min(displayH * scale, containerRect.bottom - wrapperRect.top);
  if (visRight <= visLeft || visBottom <= visTop) return true;
  return visLeft   >= tileInfo.cssLeft  &&
         visTop    >= tileInfo.cssTop   &&
         visRight  <= tileInfo.cssRight &&
         visBottom <= tileInfo.cssBottom;
}

/** The page at the top of the view, and how far down that page the view starts. */
function scrollAnchor(): { page: number; fraction: number } | null {
  const top = canvasContainer.getBoundingClientRect().top;
  for (const child of scrollContainer.children) {
    const el = child as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > top && rect.height) return { page: parseInt(el.dataset.page!), fraction: (top - rect.top) / rect.height };
  }
  return null;
}

/** Scroll so that the view starts where {@link scrollAnchor} found it. */
function restoreScrollAnchor({ page, fraction }: { page: number; fraction: number }): void {
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${page}"]`);
  if (!wrapper) return;
  const rect = wrapper.getBoundingClientRect();
  canvasContainer.scrollTop += rect.top + fraction * rect.height - canvasContainer.getBoundingClientRect().top;
}

/**
 * Scroll the given page into view at the top of the container.
 *
 * @param pageIndex - Zero-based page index to scroll to.
 */
function scrollToPage(pageIndex: number): void {
  const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
  wrapper?.scrollIntoView({ block: 'start' });
}

/**
 * Update all scroll-page wrapper and canvas sizes after a zoom change.
 *
 * Immediately rescales the CSS dimensions of existing tile canvases proportionally
 * so the layout updates without a full re-render, then schedules a debounced
 * re-render of all pages 150 ms later to produce a sharp image at the new scale.
 */
function updateScrollModeZoom(): void {
  for (let i = 0; i < totalPages; i++) {
    const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${i}"]`);
    if (!wrapper) continue;
    const { width: dimW, height: dimH } = getPageDimensions(i);
    const cssW = `${Math.round(dimW * scale)}px`;
    const cssH = `${Math.round(dimH * scale)}px`;
    wrapper.style.width = cssW;
    wrapper.style.height = cssH;
    const mc = wrapper.querySelector<HTMLCanvasElement>('.scroll-page-canvas');
    const oc = wrapper.querySelector<HTMLCanvasElement>('.scroll-page-overlay');
    const tileInfo = pageTiles.get(i);
    if (tileInfo && mc && oc) {
      const ratio = scale / tileInfo.renderedAtScale;
      const l = `${Math.round(tileInfo.cssLeft   * ratio)}px`;
      const t = `${Math.round(tileInfo.cssTop    * ratio)}px`;
      const w = `${Math.round((tileInfo.cssRight  - tileInfo.cssLeft) * ratio)}px`;
      const h = `${Math.round((tileInfo.cssBottom - tileInfo.cssTop)  * ratio)}px`;
      mc.style.left = l; mc.style.top = t; mc.style.width = w; mc.style.height = h;
      oc.style.left = l; oc.style.top = t; oc.style.width = w; oc.style.height = h;
    } else {
      if (mc) { mc.style.width = cssW; mc.style.height = cssH; }
      if (oc) { oc.style.width = cssW; oc.style.height = cssH; }
    }
  }
  if (zoomDebounceTimer) clearTimeout(zoomDebounceTimer);
  zoomDebounceTimer = setTimeout(() => {
    zoomDebounceTimer = null;
    renderedScrollPages.clear();
    pageTiles.clear();
    if (scrollObserver) {
      scrollObserver.disconnect();
      for (const child of scrollContainer.children) {
        scrollObserver.observe(child as Element);
      }
    }
    preview?.wake();
  }, 150);
}

/** Bytes of a document waiting for its password; released once it opens. */
let pendingPassword: { loadId: unknown; data: Uint8Array } | null = null;
/** Highest host `loadId` seen; `load` messages for older file versions are ignored. */
let latestLoadId = -1;
/** Host `loadId` of the bytes being opened, echoed in `requestPassword`. */
let activeLoadId: unknown;
/** Incremented per `load` message so a slower, outdated fetch is discarded. */
let loadGeneration = 0;
let loadAbort: AbortController | null = null;

/** `loadGeneration` of the load whose preview may still draw; 0 when none. */
let previewGeneration = 0;
/** Whether a preview is on screen with no document behind it. */
let previewShown = false;
/** Pages beyond the view that a preview draws ahead, as the scroll observer's margin. */
const PREVIEW_MARGIN_CSS = 400;

/**
 * What the viewer knows of a file that is still downloading.  Event handlers
 * read only this plain data: MuPDF reads of the partial file can fail until
 * the missing bytes are fetched, so they happen in {@link showPreview} alone.
 */
interface Preview {
  /** Bounds of the pages read so far. */
  bounds: Map<number, MupdfTypes.Rect>;
  /** Text of the pages drawn so far. */
  chars: Map<number, CharInfo[]>;
  /** Links of the pages drawn so far. */
  links: Map<number, (PageLink & { bounds: number[] })[]>;
  /** Page and settings of the picture on the single-page canvas. */
  shown: string | null;
  /** Look again for something to draw, after the view has changed. */
  wake(): void;
}

/** The preview on screen, until the document opens or another load replaces it. */
let preview: Preview | null = null;

/** Forget the text selection, including deferred drag painting. */
function resetSelection(): void {
  if (rafHandle !== null) { cancelAnimationFrame(rafHandle); rafHandle = null; }
  isDragging = false;
  selectionPageChars = [];
  selectionStartIdx = -1;
  selectionEndIdx = -1;
  selectionPage = 0;
}

/** Stop interacting with a preview.  Its pictures stay until something draws over them. */
function endPreview(): void {
  if (!preview) return;
  preview = null;
  resetSelection();
  drawHighlights();
  renderedScrollPages.clear();
  pageTiles.clear();
  scrollTransforms.clear();
  singleTransform = null;
  totalPages = 0;
}

/** Remove a preview whose file did not open, so it does not pass for the document. */
function clearPreview(): void {
  if (!previewShown || doc) return;
  previewShown = false;
  endPreview();
  currentPage = 0;
  scrollContainer.innerHTML = '';
  canvas.width = 0;
  canvas.height = 0;
  overlayCanvas.width = 0;
  overlayCanvas.height = 0;
  pageCount.textContent = '1';
  pageInput.value = '1';
}

/** Pages within `margin` CSS pixels of the view, in page order. */
function pagesInView(margin: number): number[] {
  if (viewMode === 'single') return [currentPage];
  const view = canvasContainer.getBoundingClientRect();
  const pages: number[] = [];
  for (const child of scrollContainer.children) {
    const el = child as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > view.top - margin && rect.top < view.bottom + margin) pages.push(parseInt(el.dataset.page!));
  }
  return pages;
}

/** Everything that changes how a page is drawn, to tell an outdated picture. */
function drawingSettings(pageIndex: number): string {
  return `${pageIndex} ${viewMode} ${scale} ${getRotation(pageIndex)} ${computeRenderScale()}`;
}

/**
 * While a large PDF downloads for the first time, draw the pages in view as
 * soon as their bytes are in, fetching those bytes ahead of the download, and
 * then read their text and links so they can be selected and followed.
 * Scrolling, zooming and resizing draw what comes into view.
 * Search, the outline and thumbnails need the whole file: when it arrives,
 * {@link loadDocument} opens it as usual and draws over the preview.  Any
 * failure just leaves the download to finish.
 *
 * @param file - The download's buffer, filling in.
 * @param url - Webview resource URL of the PDF, for range requests.
 * @param generation - The load's {@link loadGeneration}.
 * @param signal - Aborted when the download ends or a newer load starts.
 */
async function showPreview(file: PartialFile, url: string, generation: number, signal: AbortSignal): Promise<void> {
  if (!mupdf) return;
  const engine = mupdf;
  const live = () => previewGeneration === generation && !doc && !signal.aborted;
  // Once a range request is refused, only what has already arrived can be read.
  let refused: RangesUnsupported | null = null;
  const fetchBytes = async (start: number, end: number) => {
    if (refused) throw refused;
    try {
      return await fetchRange(url, file, start, end, signal);
    } catch (err) {
      if (err instanceof RangesUnsupported) refused = err;
      throw err;
    }
  };
  const run = <T>(attempt: () => T, discard: (result: T) => void = () => {}) =>
    untilComplete(file, fetchBytes, attempt, discard, signal);
  const zoom = defaultSettings.defaultZoom;
  if (!zoomChosen && zoom && zoom > 0) {
    scale = zoom;
    zoomInput.value = `${Math.round(scale * 100)}%`;
  }
  let previewDoc: MupdfTypes.Document | null = null;

  /** Run an operation on one page, fetching what it reads. */
  const onPage = <T>(opened: MupdfTypes.Document, pageIndex: number, read: (page: MupdfTypes.Page) => T) => run(() => {
    const page = opened.loadPage(pageIndex);
    try {
      return read(page);
    } finally {
      page.destroy();
    }
  });

  const draw = async (opened: MupdfTypes.Document, state: Preview, pageIndex: number) => {
    const current = () => live() && preview === state;
    if (!state.bounds.has(pageIndex)) {
      const bounds = await onPage(opened, pageIndex, page => page.getBounds());
      if (!current()) return;
      state.bounds.set(pageIndex, bounds);
      const wrapper = scrollContainer.querySelector<HTMLElement>(`[data-page="${pageIndex}"]`);
      if (wrapper) {
        const { width, height } = getPageDimensions(pageIndex);
        wrapper.style.width = `${Math.round(width * scale)}px`;
        wrapper.style.height = `${Math.round(height * scale)}px`;
      }
    }
    const settings = drawingSettings(pageIndex);
    // Zoom, rotation, view mode or page may change while bytes are fetched.
    const outdated = () => !current() || drawingSettings(pageIndex) !== settings;
    if (viewMode === 'single') {
      const raster = await onPage(opened, pageIndex, page => rasterSinglePage(page, pageIndex));
      if (outdated() || currentPage !== pageIndex) return;
      state.shown = settings;
      showSinglePage(raster);
    } else {
      const raster = await onPage(opened, pageIndex, page => rasterScrollTile(page, pageIndex));
      if (!outdated()) showScrollTile(pageIndex, raster);
    }
  };

  const readText = async (opened: MupdfTypes.Document, state: Preview, pageIndex: number) => {
    const chars = await onPage(opened, pageIndex, page => {
      const stext = page.toStructuredText('preserve-whitespace');
      try {
        return charsOf(stext);
      } finally {
        stext.destroy();
      }
    });
    state.chars.set(pageIndex, chars);
  };

  const readLinks = async (opened: MupdfTypes.Document, state: Preview, pageIndex: number) => {
    const links = await onPage(opened, pageIndex, page => page.getLinks().map(link => {
      try {
        const uri = link.getURI();
        const external = link.isExternal();
        let destination: number | undefined;
        if (!external) {
          try {
            destination = opened.resolveLinkDestination(uri).page;
          } catch (_e) {
            const match = uri.match(/#page=(\d+)/i);
            if (match) destination = parseInt(match[1]) - 1;
          }
        }
        return { bounds: [...link.getBounds()], uri, external, page: destination };
      } finally {
        link.destroy();
      }
    }));
    state.links.set(pageIndex, links);
  };

  /** Steps that failed for a reason other than missing bytes; not tried again. */
  const failed = new Set<string>();
  /** The most useful thing to do now: what is in view first, and its picture before its text. */
  const nextStep = (opened: MupdfTypes.Document, state: Preview) => {
    for (const margin of [0, PREVIEW_MARGIN_CSS]) {
      const pages = pagesInView(margin);
      const drawn = (i: number) => viewMode === 'single'
        ? state.shown === drawingSettings(i)
        : renderedScrollPages.has(i) && tileCovers(i);
      for (const i of pages) {
        const key = `draw ${drawingSettings(i)}`;
        if (!drawn(i) && !failed.has(key)) return { key, run: () => draw(opened, state, i) };
      }
      for (const i of pages.filter(drawn)) {
        if (!state.chars.has(i) && !failed.has(`text ${i}`)) return { key: `text ${i}`, run: () => readText(opened, state, i) };
        if (!state.links.has(i) && !failed.has(`links ${i}`)) return { key: `links ${i}`, run: () => readLinks(opened, state, i) };
      }
    }
    return null;
  };

  try {
    previewDoc = await run(() => {
      const stream = new engine.Stream(file.handle());
      try {
        return engine.Document.openDocument(stream, 'application/pdf');
      } finally {
        stream.destroy();
      }
    }, opened => opened.destroy());
    const opened = previewDoc;
    if (!live() || opened.needsPassword()) return;
    const count = await run(() => opened.countPages());
    if (!live() || count === 0) return;
    const first = Math.min(currentPage, count - 1);
    const bounds = await onPage(opened, first, page => page.getBounds());
    if (!live()) return;

    let changed = false;
    let resume: (() => void) | null = null;
    const state: Preview = {
      bounds: new Map([[first, bounds]]), chars: new Map(), links: new Map(), shown: null,
      wake: () => { changed = true; resume?.(); },
    };
    preview = state;
    previewShown = true;
    totalPages = count;
    currentPage = first;
    pageInput.max = String(count);
    pageInput.value = String(first + 1);
    pageCount.textContent = String(count);
    if (viewMode === 'scroll') buildScrollContainer();
    else renderPage();

    signal.addEventListener('abort', state.wake, { once: true });
    while (live() && preview === state) {
      changed = false;
      const step = nextStep(opened, state);
      if (!step) {
        if (!changed) await new Promise<void>(resolve => { resume = resolve; });
        resume = null;
        continue;
      }
      try {
        await step.run();
        // With the bytes at hand, a step never leaves the microtask queue: let the page paint and take input.
        await new Promise(resolve => setTimeout(resolve, 0));
      } catch (err) {
        if (signal.aborted) throw err;
        // The loop goes on: pages whose bytes are in can still be redrawn and read.
        failed.add(step.key);
        console.warn(`[pdf-viewer] Preview could not ${step.key}:`, err);
      }
    }
  } catch (err) {
    if (!signal.aborted) console.warn('[pdf-viewer] Preview stopped; waiting for the full download:', err);
  } finally {
    previewDoc?.destroy();
  }
}

/**
 * Handle a `load` message: obtain the bytes from `data` or by fetching `url`,
 * then open the document.  A failed fetch asks the host to send the bytes.
 *
 * @param msg - The `load` message from the host.
 */
async function handleLoad(msg: any): Promise<void> {
  if (typeof msg.loadId === 'number') {
    if (msg.loadId < latestLoadId) return;
    latestLoadId = msg.loadId;
  }
  if (msg.defaultZoom !== undefined) defaultSettings.defaultZoom = msg.defaultZoom;
  if (msg.renderResolution !== undefined) defaultSettings.renderResolution = msg.renderResolution;
  const generation = ++loadGeneration;
  loadAbort?.abort();
  loadAbort = null;
  // A password entered for the previous file version must not open this one.
  pendingPassword = null;
  // Nor may the preview of the previous version answer clicks while this one loads.
  endPreview();

  let data: Uint8Array;
  if (typeof msg.url === 'string') {
    const abort = new AbortController();
    loadAbort = abort;
    // The preview's range requests stop with the download, however it ends.
    const previewAbort = new AbortController();
    abort.signal.addEventListener('abort', () => previewAbort.abort(), { once: true });
    try {
      // Only a first open: afterwards the previous version stays in view until the new one is in.
      const preview = !hasLoadedDocument && !doc
        ? (file: PartialFile) => {
          previewGeneration = generation;
          void showPreview(file, msg.url, generation, previewAbort.signal);
        }
        : undefined;
      data = await fetchPdf(msg.url, abort.signal, showProgress, preview);
    } catch (err) {
      if (generation !== loadGeneration) return;
      hideProgress();
      // The host may fail to read the file too; a preview must not stay as if it were the document.
      clearPreview();
      console.warn('[pdf-viewer] Fetching the PDF failed; asking the host for its bytes:', err);
      vscode.postMessage({ type: 'fetchFailed', loadId: msg.loadId });
      return;
    } finally {
      if (loadAbort === abort) loadAbort = null;
      if (previewGeneration === generation) previewGeneration = 0;
      previewAbort.abort();
    }
    if (generation !== loadGeneration) return;
    hideProgress();
  } else {
    hideProgress();
    data = toBytes(msg.data);
  }
  activeLoadId = msg.loadId;
  const result = loadDocument(data, msg.password as string | undefined);
  if (result === 'password') {
    pendingPassword = { loadId: msg.loadId, data };
  }
  if (result !== 'opened') clearPreview();
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'load') {
    return handleLoad(msg);
  }
  if (msg.type === 'followLink') {
    const click = pendingLinkClick;
    if (!click || click.token !== msg.token) return;
    pendingLinkClick = null;
    if (click.doc === doc) followLinkAt(click.pageIndex, click.point);
    return;
  }
  if (msg.type === 'syncTexForward') {
    showSyncTexTarget(msg as SyncTexTarget);
    return;
  }
  if (msg.type === 'syncTexForwardCancel') {
    // A newer forward search started; a position still waiting for its PDF version is outdated.
    pendingSyncTexTarget = null;
    return;
  }
  if (msg.type === 'password' && pendingPassword && pendingPassword.loadId === msg.loadId) {
    const { data } = pendingPassword;
    pendingPassword = null;
    // An empty password asks again, so keep the bytes for the next answer.
    if (loadDocument(data, msg.password as string) === 'password') {
      pendingPassword = { loadId: msg.loadId, data };
    }
  }
});

/**
 * Watch for device-pixel-ratio changes (e.g. moving the window to a different
 * monitor) and re-render the page when the DPR updates.
 *
 * Re-registers itself after each change so monitoring continues indefinitely.
 */
function watchDpr(): void {
  window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    .addEventListener('change', () => {
      dpr = window.devicePixelRatio || 1;
      if (doc) renderPage();
      watchDpr();
    }, { once: true });
}
watchDpr();

(async () => {
  try {
    const m = await import(/* @vite-ignore */ window.MUPDF_JS_URI) as
      { default?: typeof MupdfTypes } & typeof MupdfTypes;
    mupdf = (m.default ?? m) as typeof MupdfTypes;
    vscode.postMessage({ type: 'ready' });
  } catch (err) {
    vscode.postMessage({ type: 'error', message: `Failed to load PDF engine: ${String(err)}` });
  }
})();
