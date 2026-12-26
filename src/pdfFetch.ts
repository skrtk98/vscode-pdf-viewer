/** Getting the PDF bytes into the webview. */

/**
 * Normalize PDF bytes posted by the host, which may arrive as a typed array
 * or, depending on the transport, as a plain array or object of numbers.
 *
 * @param raw - The `data` field of a `load` message.
 * @returns The bytes as a `Uint8Array`.
 */
export function toBytes(raw: any): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (Array.isArray(raw)) return new Uint8Array(raw);
  if (raw && raw.type === 'Buffer' && Array.isArray(raw.data)) return new Uint8Array(raw.data as number[]);
  return new Uint8Array(Object.values(raw as Record<string, number>));
}

/**
 * Format a byte count in megabytes for progress messages.
 *
 * @param bytes - Number of bytes.
 * @returns For example `"23.4 MB"`.
 */
export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Stream the PDF from its webview URL, reporting progress as it arrives.
 *
 * @param url - Webview resource URL of the PDF.
 * @param signal - Aborts the download when a newer load supersedes it.
 * @param onProgress - Receives a status message and the completed fraction, or `null` when the size is unknown.
 * @returns The complete file contents.
 */
export async function fetchPdf(
  url: string, signal: AbortSignal, onProgress: (message: string, fraction: number | null) => void,
): Promise<Uint8Array> {
  // VS Code's webview service worker caches plain GETs, validated only by size
  // and mtime, but streams range requests straight from disk without caching.
  const response = await fetch(url, { cache: 'no-store', headers: { Range: 'bytes=0-' }, signal });
  if (response.status !== 200 && response.status !== 206) throw new Error(`HTTP ${response.status}`);
  const contentRange = response.headers.get('Content-Range');
  if (response.status === 206 && !contentRange?.startsWith('bytes 0-')) throw new Error(`Unexpected range ${contentRange}`);
  const total = Number(contentRange?.match(/\/(\d+)$/)?.[1] ?? response.headers.get('Content-Length')) || 0;
  if (!response.body) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  // Write into one buffer when the size is known, avoiding a second full copy.
  const buffer = total ? new Uint8Array(total) : null;
  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastReport = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // A newer load may have started while this read was pending; it owns the status now.
      signal.throwIfAborted();
      if (done) break;
      if (buffer) {
        if (received + value.byteLength > total) throw new Error('Response is longer than its declared size');
        buffer.set(value, received);
      } else {
        chunks.push(value);
      }
      received += value.byteLength;
      const now = Date.now();
      if (now - lastReport >= 100) {
        lastReport = now;
        onProgress(total
          ? `Loading PDF… ${formatMegabytes(received)} / ${formatMegabytes(total)}`
          : `Loading PDF… ${formatMegabytes(received)}`, total ? received / total : null);
      }
    }
  } catch (err) {
    // Stop the transfer instead of leaving the rest of the file streaming in.
    reader.cancel().catch(() => {});
    throw err;
  }
  if (buffer) {
    if (received !== total) throw new Error(`Received ${received} of ${total} bytes`);
    return buffer;
  }
  const data = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}
