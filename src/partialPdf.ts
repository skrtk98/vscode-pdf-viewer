/**
 * Showing a large PDF before it has finished downloading.
 *
 * The full download fills one buffer from the start of the file.  Meanwhile
 * MuPDF reads the same buffer through a stream; when it asks for bytes that
 * have not arrived, the read fails (MuPDF throws "TRYLATER"), the position is
 * recorded, and those ranges are fetched on their own before trying again.
 * Most PDFs keep their page index at the end of the file, so this shows the
 * first pages after a few megabytes instead of after the whole file.
 */

/** Granularity of the record of which bytes are present. */
export const BLOCK_SIZE = 64 * 1024;
/** Minimum length of an on-demand fetch, so a run of small reads costs one round trip. */
export const READAHEAD = 1024 * 1024;
/** Files smaller than this are simply downloaded first. */
export const PROGRESSIVE_MIN_BYTES = 4 * 1024 * 1024;
/** Attempts before giving up on an operation; the full download still finishes it. */
export const MAX_ROUNDS = 40;

/** Raised when the server does not answer range requests as expected. */
export class RangesUnsupported extends Error {}

/** The stream handle MuPDF.js reads from (`new mupdf.Stream(handle)`). */
export interface StreamHandle {
  fileSize(): number;
  read(memory: Uint8Array, offset: number, length: number, position: number): number;
  close(): void;
}

/**
 * A file whose bytes arrive out of order: from the start by the full download
 * and anywhere by on-demand range fetches, all written into one buffer.
 */
export class PartialFile {
  readonly size: number;
  private readonly present: Uint8Array;
  private received = 0;
  private missing: [number, number][] = [];

  /**
   * @param bytes - The full download's buffer, sized to the whole file.
   * @param version - The download's `ETag` or `Last-Modified`, which range
   *   answers must repeat to be from the same version of the file.
   */
  constructor(readonly bytes: Uint8Array, readonly version: string) {
    this.size = bytes.byteLength;
    this.present = new Uint8Array(Math.ceil(this.size / BLOCK_SIZE));
  }

  /** Reads that failed since the last {@link takeMissing}. */
  get misses(): number {
    return this.missing.length;
  }

  /** Whether the full download has delivered every byte. */
  get complete(): boolean {
    return this.received >= this.size;
  }

  /**
   * Note that the full download has written bytes `[0, received)`.
   *
   * @param received - Bytes written so far from the start of the file.
   */
  setReceived(received: number): void {
    if (received > this.received) this.received = Math.min(received, this.size);
  }

  /**
   * Whether bytes `[start, end)` are available.
   *
   * @param start - First byte.
   * @param end - One past the last byte.
   */
  has(start: number, end: number): boolean {
    if (end <= this.received) return true;
    for (let block = Math.floor(Math.max(start, this.received) / BLOCK_SIZE); block * BLOCK_SIZE < end; block++) {
      if (!this.present[block]) return false;
    }
    return true;
  }

  /**
   * Store bytes fetched on demand.  Bytes the full download has already
   * written are left alone, and the full download overwrites the rest when it
   * reaches them, so the finished buffer holds only its own bytes.
   *
   * @param start - Offset of `chunk`, a multiple of {@link BLOCK_SIZE}.
   * @param chunk - The bytes; whole blocks, except the file's last block.
   */
  store(start: number, chunk: Uint8Array): void {
    const end = start + chunk.byteLength;
    const from = Math.max(start, this.received);
    if (from < end) this.bytes.set(chunk.subarray(from - start), from);
    for (let block = start / BLOCK_SIZE; block * BLOCK_SIZE < end; block++) {
      if (Math.min((block + 1) * BLOCK_SIZE, this.size) <= end) this.present[block] = 1;
    }
  }

  /**
   * Byte ranges to fetch so the failed reads would succeed: block-aligned,
   * at least {@link READAHEAD} long, merged, and skipping blocks already
   * present.  Clears the record of failed reads.
   *
   * @returns Half-open `[start, end)` ranges in file order.
   */
  takeMissing(): [number, number][] {
    const wanted = this.missing
      .map(([start, end]): [number, number] => {
        const from = Math.floor(start / BLOCK_SIZE) * BLOCK_SIZE;
        return [from, Math.min(this.size, Math.ceil(Math.max(end, from + READAHEAD) / BLOCK_SIZE) * BLOCK_SIZE)];
      })
      .sort((a, b) => a[0] - b[0]);
    this.missing = [];
    const ranges: [number, number][] = [];
    for (const [start, end] of wanted) {
      // Fetch only blocks that are still missing, in runs.
      for (let block = start / BLOCK_SIZE; block * BLOCK_SIZE < end; block++) {
        const from = block * BLOCK_SIZE;
        if (this.has(from, Math.min(from + BLOCK_SIZE, this.size))) continue;
        const last = ranges.at(-1);
        if (last && last[1] >= from) last[1] = Math.max(last[1], Math.min(from + BLOCK_SIZE, this.size));
        else ranges.push([from, Math.min(from + BLOCK_SIZE, this.size)]);
      }
    }
    return ranges;
  }

  /** A fresh stream handle for `new mupdf.Stream(...)`. */
  handle(): StreamHandle {
    return {
      fileSize: () => this.size,
      read: (memory, offset, length, position) => {
        if (position >= this.size || length <= 0) return 0;
        const end = Math.min(this.size, position + length);
        if (!this.has(position, end)) {
          this.missing.push([position, end]);
          // Negative tells MuPDF the data is not here yet; it throws "TRYLATER".
          return -1;
        }
        memory.set(this.bytes.subarray(position, end), offset);
        return end - position;
      },
      close: () => {},
    };
  }
}

/**
 * Whether an error from MuPDF means it read past the data that has arrived.
 *
 * @param err - What MuPDF threw.
 */
export function isTryLater(err: unknown): boolean {
  return String(err instanceof Error ? err.message : err) === 'TRYLATER';
}

/**
 * The version of the file a response is from, as VS Code labels it.
 *
 * @param response - A response for the PDF's URL.
 * @returns Its `ETag`, else its `Last-Modified`, else `null`.
 */
export function responseVersion(response: Response): string | null {
  return response.headers.get('ETag') ?? response.headers.get('Last-Modified');
}

/**
 * Fetch bytes `[start, end)` of a partial file with a range request.
 *
 * @param url - Webview resource URL of the PDF.
 * @param file - The file being filled, for its size and version.
 * @param start - First byte.
 * @param end - One past the last byte.
 * @param signal - Aborts the request.
 * @returns The bytes.
 * @throws {RangesUnsupported} When the answer is not exactly that range of
 *   the same version of the file, for example after the file changed on disk.
 */
export async function fetchRange(url: string, file: PartialFile, start: number, end: number, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${start}-${end - 1}` }, signal });
  const range = response.headers.get('Content-Range');
  const version = responseVersion(response);
  if (response.status !== 206 || range !== `bytes ${start}-${end - 1}/${file.size}` || version !== file.version) {
    response.body?.cancel().catch(() => {});
    throw new RangesUnsupported(`Range ${start}-${end - 1}: HTTP ${response.status} ${range} ${version}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== end - start) throw new RangesUnsupported(`Range ${start}-${end - 1}: got ${bytes.byteLength} bytes`);
  return bytes;
}

/**
 * Run a MuPDF operation on a partial file until it completes without reading
 * missing bytes, fetching what it missed between attempts.
 *
 * MuPDF does not always report missing data: while rendering it may skip an
 * image or font and return an incomplete result.  So a result counts only if
 * no read failed during the attempt.
 *
 * @param file - The partial file the operation reads.
 * @param fetchBytes - Fetches a range; see {@link fetchRange}.
 * @param attempt - The operation; it may throw "TRYLATER".
 * @param discard - Releases the result of an attempt that is thrown away.
 * @param signal - Stops between attempts.
 * @returns The result of the first attempt that read only present bytes.
 */
export async function untilComplete<T>(
  file: PartialFile,
  fetchBytes: (start: number, end: number) => Promise<Uint8Array>,
  attempt: () => T,
  discard: (result: T) => void,
  signal: AbortSignal,
): Promise<T> {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    signal.throwIfAborted();
    file.takeMissing();
    let result: T | undefined;
    let failed: unknown;
    let ok = false;
    try {
      result = attempt();
      ok = true;
    } catch (err) {
      failed = err;
    }
    if (file.misses === 0) {
      if (ok) return result as T;
      // Not about missing data: a real error in the file.
      if (!isTryLater(failed)) throw failed;
    }
    if (ok) discard(result as T);
    const ranges = file.takeMissing();
    // A miss on bytes that arrived since (from the full download) needs no fetch.
    if (ranges.length === 0) continue;
    const chunks = await Promise.all(ranges.map(([start, end]) => fetchBytes(start, end)));
    signal.throwIfAborted();
    ranges.forEach(([start], i) => file.store(start, chunks[i]));
  }
  throw new Error('Gave up reading the partial file');
}
