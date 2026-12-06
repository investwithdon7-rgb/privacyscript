/**
 * Pictures inside typed PDFs: logos, stamps, signatures, a scanned page in an
 * otherwise typed file, or text drawn as shapes. Their words are not in the
 * PDF's text layer, so the text-based detection never sees them.
 *
 * Each page is drawn at 250 dpi with the typed text painted out (it is
 * already read from the text layer); if anything is left on the page, it is
 * read with OCR. The words become part of the document text, so they go
 * through the same detection and review, and boxes for them are placed from
 * the OCR word positions (see `withPictureText`, `typedMasks`).
 *
 * Pages with nothing but typed text are skipped without OCR.
 */
import type { PdfIngest } from '@/formats/pdf-typed';
import type { ScannedPdfPage, ScannedPdfWord } from '@/formats/pdf-scanned';
import { cappedScale, itemQuad, measureByCount, withRetry } from '@/formats/pdf-safe';

export const PICTURE_DPI = 250;

export interface PictureProgress {
  page: number;
  pages: number;
}

type Vp = { width: number; height: number; convertToViewportPoint: (x: number, y: number) => number[] };
type PageProxy = {
  getViewport: (o: { scale: number }) => Vp;
  render: (o: { canvasContext: CanvasRenderingContext2D; viewport: Vp; annotationMode?: number }) => { promise: Promise<void> };
  cleanup: () => void;
};

export async function readPdfPictures(
  ingest: PdfIngest,
  recognise: (c: HTMLCanvasElement) => Promise<ScannedPdfWord[]>,
  opts: { onProgress?: (p: PictureProgress) => void; signal?: AbortSignal } = {}
): Promise<{ read: Map<number, ScannedPdfPage>; pagesWithPictures: number; uncertainPages: number[] }> {
  const pdfjs = await import('pdfjs-dist');
  const { asset } = await import('@/lib/assets');
  pdfjs.GlobalWorkerOptions.workerSrc = asset('/pdf.worker.min.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(ingest.originalBytes.slice(0)) }).promise;
  const read = new Map<number, ScannedPdfPage>();
  let pagesWithPictures = 0;
  // Pages whose pictures could not be read well (many low-confidence words:
  // handwriting, photos, faint stamps): a person has to look at them.
  const uncertainPages: number[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      opts.onProgress?.({ page: n, pages: doc.numPages });
      const page = (await doc.getPage(n)) as unknown as PageProxy;
      const scale = cappedScale(page.getViewport({ scale: 1 }), PICTURE_DPI / 72);
      const found = await withRetry(() => readPage(page, scale, ingest, n, recognise), opts.signal);
      if (found.hadInk) pagesWithPictures++;
      if (found.uncertain) uncertainPages.push(n);
      if (found.page) read.set(n - 1, found.page);
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return { read, pagesWithPictures, uncertainPages };
}

async function readPage(
  page: PageProxy,
  scale: number,
  ingest: PdfIngest,
  n: number,
  recognise: (c: HTMLCanvasElement) => Promise<ScannedPdfWord[]>
): Promise<{ hadInk: boolean; uncertain?: boolean; page?: ScannedPdfPage }> {
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 }).promise;
      ctx.setTransform(1, 0, 0, 1, 0, 0);

      // Paint out the typed text: it is read from the text layer already.
      ctx.fillStyle = '#fff';
      for (const item of ingest.pages[n - 1]?.items ?? []) {
        if (!item.str.trim()) continue;
        const quad = itemQuad(item, 0, item.str.length, measureByCount);
        if (!quad) continue;
        const pts = quad.map(([x, y]) => vp.convertToViewportPoint(x, y));
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.fill();
      }

      try {
        if (!hasInk(ctx, canvas.width, canvas.height)) return { hadInk: false };
        const all = (await recognise(canvas)).filter((w) => /[\p{L}\p{N}]/u.test(w.text));
        // Low-confidence words stay in the text (a misread name is still
        // checked by detection and offered for review); only one-character
        // noise is dropped.
        const words = all.filter((w) => w.confidence >= 40 || w.text.replace(/[^\p{L}\p{N}]/gu, '').length >= 2);
        // Any word of 3+ letters or digits that OCR could not read well, even
        // a single one (a faint name in a stamp), means the automatic checks
        // cannot vouch for this page: a person has to look at it.
        const uncertain = all.some((w) => w.confidence < 60 && w.text.replace(/[^\p{L}\p{N}]/gu, '').length >= 3);
        if (!words.length) return { hadInk: true, uncertain };
        return {
          hadInk: true,
          uncertain,
          page: {
            pageIndex: n - 1,
            text: wordsToText(words),
            words,
            width: vp.width / scale,
            height: vp.height / scale,
            ocrDpi: scale * 72,
            confidence: words.reduce((s, w) => s + w.confidence, 0) / words.length,
          },
        };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
}

/** More than 0.1% of the page is darker than mid-grey. */
function hasInk(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
  const data = ctx.getImageData(0, 0, w, h).data;
  let dark = 0;
  let seen = 0;
  for (let i = 0; i < data.length; i += 4 * 3) {
    seen++;
    if (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114 < 128) dark++;
  }
  return dark / seen > 0.001;
}

/** OCR words in reading order, one line per text line. */
function wordsToText(words: ScannedPdfWord[]): string {
  let out = '';
  let lastMid = -Infinity;
  let lastH = 0;
  for (const w of words) {
    const mid = (w.bbox.y0 + w.bbox.y1) / 2;
    const h = w.bbox.y1 - w.bbox.y0;
    if (out) out += Math.abs(mid - lastMid) > Math.max(h, lastH) * 0.6 ? '\n' : ' ';
    out += w.text.trim();
    lastMid = mid;
    lastH = h;
  }
  return out;
}
