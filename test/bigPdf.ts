import mupdf from 'mupdf';

/**
 * Build a PDF of incompressible page images, with the images first and the
 * pages, page index and cross-reference table after them, so a page's image
 * is far from the page that draws it.
 *
 * @param pages - Number of pages.
 * @param side - Image width and height in pixels; each image is about `3 * side²` bytes.
 * @param pageWidth - Width in points of each page, by index.
 * @param links - Adds two links to page 1: to page `links.target` (one-based)
 *   over `[50, 50, 150, 100]` and to example.com over `[50, 120, 150, 170]`,
 *   in page space.
 * @returns The file.
 */
export function bigPdf(pages = 12, side = 400, pageWidth = (_page: number) => 612, links?: { target: number }): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Times-Roman'));
  let seed = 12345;
  const images = [];
  for (let i = 0; i < pages; i++) {
    const samples = new Uint8Array(3 * side * side);
    for (let j = 0; j < samples.length; j++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      samples[j] = seed >>> 24;
    }
    images.push(doc.addStream(samples, {
      Type: 'XObject', Subtype: 'Image', Width: side, Height: side, ColorSpace: 'DeviceRGB', BitsPerComponent: 8,
    }));
  }
  for (let i = 0; i < pages; i++) {
    const resources = doc.addObject({ XObject: { Im0: images[i] }, Font: { F1: font } });
    const contents = `q 400 0 0 400 100 300 cm /Im0 Do Q BT /F1 36 Tf 100 150 Td (Page ${i + 1}) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, pageWidth(i), 792], 0, resources, contents));
  }
  if (links) {
    const page = doc.loadPage(0);
    page.createLink([50, 50, 150, 100], doc.formatLinkURI({ type: 'Fit', chapter: 0, page: links.target - 1 })).destroy();
    page.createLink([50, 120, 150, 170], 'https://example.com/').destroy();
    page.destroy();
  }
  const buffer = doc.saveToBuffer('compress');
  const bytes = new Uint8Array(buffer.asUint8Array());
  buffer.destroy();
  doc.destroy();
  return bytes;
}
