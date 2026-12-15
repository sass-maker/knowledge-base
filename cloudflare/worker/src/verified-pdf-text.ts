import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
// The worker bundle has no separate web worker. PDF.js uses its in-process transport.
import { WorkerMessageHandler } from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { MAX_VERIFIED_PDF_BYTES, MAX_VERIFIED_PDF_PAGES, MAX_VERIFIED_PDF_TEXT_CHARS } from './verified-pdf-limits';

const pdfGlobal: typeof globalThis & { pdfjsWorker?: { WorkerMessageHandler: unknown } } = globalThis;
pdfGlobal.pdfjsWorker = { WorkerMessageHandler };

export async function extractVerifiedPdfPages(bytes: ArrayBuffer): Promise<readonly string[] | null> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_VERIFIED_PDF_BYTES) return null;
  const task = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages === 0 || pdf.numPages > MAX_VERIFIED_PDF_PAGES) return null;
    const pages: string[] = [];
    let extractedChars = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = content.items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      page.cleanup();
      extractedChars += text.length;
      if (extractedChars > MAX_VERIFIED_PDF_TEXT_CHARS) return null;
      // Keep empty pages in sequence so later page numbers always retain their original positions.
      pages.push(text);
    }
    return pages;
  } catch {
    // Parser messages can contain private document text or filenames.
    console.error('Verified PDF page extraction failed');
    return null;
  } finally {
    await task.destroy();
  }
}
