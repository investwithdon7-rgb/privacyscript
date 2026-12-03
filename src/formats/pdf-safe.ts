/**
 * Safe PDF output: a brand-new PDF made only from page pictures.
 *
 * Why: the old rebuild drew boxes over identifiers in the ORIGINAL file, so
 * the original text, scan images and document details stayed inside it and
 * could be copied out. Here nothing is copied from the original file:
 *
 *   1. Each page is drawn to a canvas with pdf.js (in this tab only).
 *   2. An opaque box is painted into the pixels over every identifier, and
 *      the pixels under each box are read back to prove they were replaced.
 *   3. The replacement text is written into the box.
 *   4. Only those page pictures go into a new, empty PDF (pdf-lib).
 *   5. The finished bytes are reopened and checked (`verifyFinalPdf`) and,
 *      in the browser, every box region is read again with OCR
 *      (`ocrCheckFinalPdf`). Any problem blocks the download.
 *
 * Costs, told to the user: text in the cleaned PDF can't be selected or
 * searched, and files are larger than typed originals.
 *
 * Coordinates: masks are quadrilaterals in PDF user space (points, origin
 * bottom-left, before page rotation). pdf.js viewports map them to canvas
 * pixels, so rotated and cropped pages are handled by the same code.
 */

import { PDFArray, PDFDocument, PDFDict, PDFName, PDFRawStream, PDFStream, PDFRef } from 'pdf-lib';
import type { PdfIngest, PdfTextItem, RedactionStyle } from '@/formats/pdf-typed';
import type { ScannedPdfIngest, ScannedPdfPage } from '@/formats/pdf-scanned';

export type Pt = [number, number];

export interface PdfMask {
  pageIndex: number;
  /** Four corners in PDF user space. */
  quad: [Pt, Pt, Pt, Pt];
  /** Text written into the box (the code, label or fake value). */
  replacement: string;
  /** The original value, kept in memory only, for the final checks. */
  original: string;
}

/** A detail that could not be placed on the page: output must be blocked. */
export class UnplacedRedactionError extends Error {
  constructor(public readonly count: number) {
    super(
      `${count} detail${count === 1 ? '' : 's'} could not be located on the page, so no box could be drawn over ${count === 1 ? 'it' : 'them'}. No PDF was made. Copy the text into a .txt or .docx file and clean that instead.`
    );
  }
}

/* ----------------------------------------------------------------------------
 * Typed PDFs: identifier spans → quads
 * --------------------------------------------------------------------------*/

/** Width of a string relative to its run, e.g. measured with a canvas font. */
export type MeasureText = (text: string, item: PdfTextItem) => number;

/** Fallback when no canvas is available (tests): every character the same width. */
export const measureByCount: MeasureText = (text) => text.length;

/** Browser measurer: a generic font of the item's family on a scratch canvas. */
export function canvasMeasurer(): MeasureText {
  const ctx = document.createElement('canvas').getContext('2d')!;
  return (text, item) => {
    const n = (item.fontName ?? '').toLowerCase();
    const family = /mono|courier|consolas|menlo|fixed/.test(n)
      ? 'monospace'
      : /serif|times|roman|georgia|garamond|palatino|cambria|book/.test(n) && !/sans/.test(n)
        ? 'serif'
        : 'sans-serif';
    const bold = /bold|black|heavy/.test(n) ? 'bold ' : '';
    ctx.font = `${bold}100px ${family}`;
    return ctx.measureText(text).width;
  };
}

/**
 * Turn global text spans into one quad per text run they touch. A span that
 * cannot be mapped throws: a silent skip would leave the detail visible.
 */
export function typedMasks(
  ingest: PdfIngest,
  spans: Array<{ start: number; end: number; replacement: string }>,
  measure: MeasureText = measureByCount
): PdfMask[] {
  const masks: PdfMask[] = [];
  let unplaced = 0;
  for (const sp of spans) {
    const original = ingest.fullText.slice(sp.start, sp.end);
    if (!original.trim()) continue;
    // Group the span's characters by (page, item).
    const runs = new Map<string, { pageIndex: number; itemIdx: number; c0: number; c1: number }>();
    for (let g = sp.start; g < sp.end; g++) {
      const gm = ingest.globalMap[g];
      if (!gm) continue;
      const page = ingest.pages[gm.pageIndex];
      const cm = page?.charMap[gm.offsetInPage];
      if (!page || !cm) continue;
      const item = page.items[cm.itemIdx];
      if (!item || cm.offsetInItem >= item.str.length) continue; // joining space
      if (!item.str[cm.offsetInItem].trim()) continue;
      const key = `${gm.pageIndex}:${cm.itemIdx}`;
      const run = runs.get(key);
      if (run) {
        run.c0 = Math.min(run.c0, cm.offsetInItem);
        run.c1 = Math.max(run.c1, cm.offsetInItem + 1);
      } else {
        runs.set(key, { pageIndex: gm.pageIndex, itemIdx: cm.itemIdx, c0: cm.offsetInItem, c1: cm.offsetInItem + 1 });
      }
    }
    if (runs.size === 0) {
      unplaced++;
      continue;
    }
    let first = true;
    for (const run of runs.values()) {
      const item = ingest.pages[run.pageIndex].items[run.itemIdx];
      const quad = itemQuad(item, run.c0, run.c1, measure);
      if (!quad) {
        unplaced++;
        continue;
      }
      masks.push({ pageIndex: run.pageIndex, quad, replacement: first ? sp.replacement : '', original });
      first = false;
    }
  }
  if (unplaced > 0) throw new UnplacedRedactionError(unplaced);
  return masks;
}

function itemQuad(item: PdfTextItem, c0: number, c1: number, measure: MeasureText): PdfMask['quad'] | null {
  const [a, b, c, d, e, f] = item.transform;
  const runLen = Math.hypot(a, b);
  const size = Math.hypot(c, d) || item.height || runLen;
  if (!isFinite(e) || !isFinite(f) || !size) return null;
  const ux = runLen ? a / runLen : 1;
  const uy = runLen ? b / runLen : 0;
  const vx = Math.hypot(c, d) ? c / Math.hypot(c, d) : -uy;
  const vy = Math.hypot(c, d) ? d / Math.hypot(c, d) : ux;

  const total = measure(item.str, item) || 1;
  const width = item.width > 0 ? item.width : (size * 0.5 * item.str.length);
  const x0 = (measure(item.str.slice(0, c0), item) / total) * width;
  const x1 = (measure(item.str.slice(0, c1), item) / total) * width;
  // Pad generously: a covered neighbouring letter is better than a visible
  // edge of the identifier. Half a character either side, plus a sliver.
  const avg = width / Math.max(1, item.str.length);
  const pad = avg * 0.5 + size * 0.05;
  const s0 = Math.max(-pad, x0 - pad);
  const s1 = Math.min(width + pad, x1 + pad);
  const below = size * 0.28; // descenders
  const above = size * 1.02; // capitals and accents
  const at = (s: number, t: number): Pt => [e + ux * s + vx * t, f + uy * s + vy * t];
  return [at(s0, -below), at(s1, -below), at(s1, above), at(s0, above)];
}

/* ----------------------------------------------------------------------------
 * Scanned PDFs: OCR word boxes → quads
 * --------------------------------------------------------------------------*/

/**
 * OCR boxes are canvas pixels at the OCR resolution. They are stored as
 * viewport pixels and converted per page when drawing (see `renderSafePdf`).
 */
export interface ScannedPixelMask {
  pageIndex: number;
  /** Pixel box at `dpi`. */
  box: { x0: number; y0: number; x1: number; y1: number };
  dpi: number;
  replacement: string;
  original: string;
}

export function scannedMasks(
  ingest: ScannedPdfIngest,
  spans: Array<{ pageIndex: number; start: number; end: number; replacement: string; original: string }>
): ScannedPixelMask[] {
  const out: ScannedPixelMask[] = [];
  let unplaced = 0;
  for (const sp of spans) {
    const page = ingest.pages.find((p) => p.pageIndex === sp.pageIndex);
    if (!page) {
      unplaced++;
      continue;
    }
    const boxes = wordBoxesForRange(page, sp.start, sp.end);
    if (boxes.length === 0) {
      if (sp.original.trim()) unplaced++;
      continue;
    }
    // One box per OCR line so a two-line span does not paint the gap between.
    boxes.forEach((box, i) => {
      const padX = (box.y1 - box.y0) * 0.25;
      const padY = (box.y1 - box.y0) * 0.2;
      out.push({
        pageIndex: sp.pageIndex,
        box: { x0: box.x0 - padX, y0: box.y0 - padY, x1: box.x1 + padX, y1: box.y1 + padY },
        dpi: page.ocrDpi,
        replacement: i === 0 ? sp.replacement : '',
        original: sp.original,
      });
    });
  }
  if (unplaced > 0) throw new UnplacedRedactionError(unplaced);
  return out;
}

function wordBoxesForRange(page: ScannedPdfPage, start: number, end: number) {
  let cursor = 0;
  const lines: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const word of page.words) {
    const token = word.text.trim();
    if (!token) continue;
    const ws = page.text.indexOf(token, cursor);
    if (ws < 0) continue;
    const we = ws + token.length;
    cursor = we;
    if (we <= start || ws >= end) continue;
    const bb = word.bbox;
    const mid = (bb.y0 + bb.y1) / 2;
    const line = lines.find((l) => mid > l.y0 && mid < l.y1);
    if (line) {
      line.x0 = Math.min(line.x0, bb.x0);
      line.x1 = Math.max(line.x1, bb.x1);
      line.y0 = Math.min(line.y0, bb.y0);
      line.y1 = Math.max(line.y1, bb.y1);
    } else lines.push({ ...bb });
  }
  return lines;
}

/* ----------------------------------------------------------------------------
 * Assemble: page pictures → a new PDF (pure pdf-lib; testable in Node)
 * --------------------------------------------------------------------------*/

export interface PagePicture {
  /** Page size in points, as displayed (after rotation). */
  widthPt: number;
  heightPt: number;
  bytes: Uint8Array;
  kind: 'png' | 'jpg';
}

export async function assembleImagePdf(pictures: PagePicture[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (const pic of pictures) {
    const img = pic.kind === 'png' ? await doc.embedPng(pic.bytes) : await doc.embedJpg(pic.bytes);
    const page = doc.addPage([pic.widthPt, pic.heightPt]);
    page.drawImage(img, { x: 0, y: 0, width: pic.widthPt, height: pic.heightPt });
  }
  doc.setProducer('PrivacyScript');
  doc.setCreator('PrivacyScript');
  return doc.save({ useObjectStreams: false });
}

/* ----------------------------------------------------------------------------
 * Final-file check 1: structure and text (Node-testable)
 * --------------------------------------------------------------------------*/

export interface FinalPdfCheck {
  passed: boolean;
  /** Plain-language problems; never contain the original values. */
  problems: string[];
}

/** Lower-case letters and digits only, so spacing and punctuation can't hide a match. */
export function normaliseForMatch(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const ALLOWED_CATALOG = new Set(['Type', 'Pages']);
const ALLOWED_PAGE = new Set(['Type', 'Parent', 'MediaBox', 'Resources', 'Contents']);
const ALLOWED_INFO = new Set(['Producer', 'Creator']);

export async function verifyFinalPdf(
  bytes: Uint8Array,
  expect: { pageCount: number; originals: string[] }
): Promise<FinalPdfCheck> {
  const problems: string[] = [];
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    return { passed: false, problems: ['The cleaned PDF could not be reopened.'] };
  }
  const ctx = doc.context;

  const catalog = doc.catalog;
  for (const key of catalog.keys()) {
    if (!ALLOWED_CATALOG.has(key.decodeText())) problems.push(`Unexpected document part: ${key.decodeText()}.`);
  }

  const infoRef = ctx.trailerInfo.Info;
  const info = infoRef ? ctx.lookup(infoRef) : undefined;
  if (info instanceof PDFDict) {
    for (const key of info.keys()) {
      if (!ALLOWED_INFO.has(key.decodeText())) problems.push(`Unexpected document detail: ${key.decodeText()}.`);
    }
  }

  const pages = doc.getPages();
  if (pages.length !== expect.pageCount) {
    problems.push(`The cleaned PDF has ${pages.length} pages; ${expect.pageCount} were expected.`);
  }
  for (const page of pages) {
    for (const key of page.node.keys()) {
      const k = key.decodeText();
      // pdf-lib adds an empty Annots array to new pages; empty is fine.
      if (k === 'Annots' && isEmpty(ctx.lookup(page.node.get(key)))) continue;
      if (!ALLOWED_PAGE.has(k)) problems.push(`Unexpected page part: ${k}.`);
    }
    const res = page.node.Resources();
    if (res) {
      for (const key of res.keys()) {
        const k = key.decodeText();
        if (k === 'XObject' || k === 'ProcSet') continue;
        // …and empty Font / ExtGState dictionaries.
        if (isEmpty(ctx.lookup(res.get(key)))) continue;
        problems.push(`Unexpected page resource: ${k}.`);
      }
    }
  }

  // Every object must be a page-tree node, the info dictionary, a page's
  // drawing instructions or a picture. Anything else (fonts, forms,
  // attachments, metadata streams…) means something was carried over.
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (infoRef instanceof PDFRef && ref === infoRef) continue;
    if (obj instanceof PDFStream || obj instanceof PDFRawStream) {
      const sub = obj.dict.get(PDFName.of('Subtype'));
      const type = obj.dict.get(PDFName.of('Type'));
      const isImage = sub === PDFName.of('Image');
      const isContent = !sub && !type;
      if (!isImage && !isContent) problems.push('The cleaned PDF holds a stream that is not a page picture.');
    } else if (obj instanceof PDFDict) {
      const type = obj.get(PDFName.of('Type'));
      const ok = type === PDFName.of('Catalog') || type === PDFName.of('Pages') || type === PDFName.of('Page');
      if (!ok) problems.push(`Unexpected object in the cleaned PDF (${type ? String(type) : 'untyped'}).`);
    }
  }

  // Read the text any viewer would let someone copy. There should be none.
  try {
    const text = await extractPdfText(bytes);
    if (text.trim()) problems.push('The cleaned PDF still contains selectable text.');
    const norm = normaliseForMatch(text);
    const found = expect.originals.filter((o) => {
      const n = normaliseForMatch(o);
      return n.length >= 3 && norm.includes(n);
    }).length;
    if (found) problems.push(`${found} removed detail${found === 1 ? ' is' : 's are'} still in the PDF's text.`);
  } catch {
    problems.push('The text of the cleaned PDF could not be read back for checking.');
  }

  return { passed: problems.length === 0, problems: [...new Set(problems)] };
}

function isEmpty(obj: unknown): boolean {
  if (obj instanceof PDFArray) return obj.size() === 0;
  if (obj instanceof PDFDict) return obj.keys().length === 0;
  return false;
}

async function loadPdfjsAny() {
  if (typeof window === 'undefined') return import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdfjs = await import('pdfjs-dist');
  const { asset } = await import('@/lib/assets');
  pdfjs.GlobalWorkerOptions.workerSrc = asset('/pdf.worker.min.mjs');
  return pdfjs;
}

export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await loadPdfjsAny();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  let text = '';
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      text += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
    }
  } finally {
    await doc.destroy();
  }
  return text;
}

/* ----------------------------------------------------------------------------
 * Browser: render, paint, prove, assemble
 * --------------------------------------------------------------------------*/

export interface SafePdfProgress {
  stage: 'drawing' | 'checking';
  page: number;
  pages: number;
}

export type Viewport = {
  width: number;
  height: number;
  convertToViewportPoint: (x: number, y: number) => number[];
};
type PageProxy = {
  getViewport: (o: { scale: number }) => Viewport;
  render: (o: {
    canvasContext: CanvasRenderingContext2D;
    viewport: Viewport;
    annotationMode?: number;
  }) => { promise: Promise<void> };
  getAnnotations: () => Promise<Array<{ subtype?: string }>>;
  cleanup: () => void;
};

const FILL: Record<RedactionStyle, { fill: [number, number, number]; ink: string }> = {
  invisible: { fill: [255, 255, 255], ink: 'rgb(13,13,26)' },
  highlight: { fill: [237, 235, 252], ink: 'rgb(13,13,26)' },
  blackbar: { fill: [0, 0, 0], ink: 'rgb(255,255,255)' },
};

export interface RenderOptions {
  /** Pixels per point. 2 ≈ 144 dpi (typed); 200/72 for scans. */
  scale: number;
  kind: 'png' | 'jpg';
  style?: RedactionStyle;
  onProgress?: (p: SafePdfProgress) => void;
  signal?: AbortSignal;
}

/**
 * Draw every page, paint the boxes into the pixels and build the new PDF.
 * Pages are handled one at a time so memory stays at one page.
 */
export async function renderSafePdf(
  originalBytes: ArrayBuffer,
  masks: Array<PdfMask | ScannedPixelMask>,
  opts: RenderOptions
): Promise<{ bytes: Uint8Array; pageCount: number; viewports: Viewport[]; leftOut: number }> {
  const style = FILL[opts.style ?? 'invisible'];
  const pdfjs = await loadPdfjsAny();
  const src = await pdfjs.getDocument({ data: new Uint8Array(originalBytes.slice(0)) }).promise;
  const pictures: PagePicture[] = [];
  const viewports: Viewport[] = [];
  let leftOut = 0;
  try {
    for (let n = 1; n <= src.numPages; n++) {
      if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      opts.onProgress?.({ stage: 'drawing', page: n, pages: src.numPages });
      const page = (await src.getPage(n)) as unknown as PageProxy;
      const vp = page.getViewport({ scale: opts.scale });
      viewports.push(page.getViewport({ scale: 1 }));
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // Form fields, comments, stamps and other annotations are NOT drawn:
      // their words are not part of the text that was checked, so drawing
      // them would put unchecked details into the picture. Count them so the
      // user is told what was left out.
      leftOut += (await page.getAnnotations()).filter((a) => a.subtype !== 'Link').length;
      await page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 /* DISABLE */ }).promise;
      // Don't trust drawing state left by the renderer.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';

      for (const m of masks) {
        if (m.pageIndex !== n - 1) continue;
        const poly = toCanvas(m, vp, opts.scale);
        paintAndProve(ctx, poly, style.fill);
        if (m.replacement) writeReplacement(ctx, poly, m.replacement, style.ink);
      }

      const blob = await new Promise<Blob | null>((res) =>
        canvas.toBlob(res, opts.kind === 'png' ? 'image/png' : 'image/jpeg', 0.88)
      );
      if (!blob) throw new Error('A page picture could not be made. No PDF was made.');
      pictures.push({
        widthPt: vp.width / opts.scale,
        heightPt: vp.height / opts.scale,
        bytes: new Uint8Array(await blob.arrayBuffer()),
        kind: opts.kind,
      });
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
    }
    return { bytes: await assembleImagePdf(pictures), pageCount: src.numPages, viewports, leftOut };
  } finally {
    await src.destroy();
  }
}

function toCanvas(m: PdfMask | ScannedPixelMask, vp: Viewport, scale: number): Pt[] {
  if ('quad' in m) return m.quad.map(([x, y]) => vp.convertToViewportPoint(x, y) as Pt);
  // OCR pixels were measured on a viewport at m.dpi; same orientation, other scale.
  const k = scale / (m.dpi / 72);
  const { x0, y0, x1, y1 } = m.box;
  // Same corner order as typed quads: bottom-left, bottom-right, top-right, top-left.
  return [
    [x0 * k, y1 * k],
    [x1 * k, y1 * k],
    [x1 * k, y0 * k],
    [x0 * k, y0 * k],
  ];
}

/**
 * Fill the box, then read the pixels back. Every pixel whose centre is
 * inside the box must now be the fill colour; otherwise stop.
 */
function paintAndProve(ctx: CanvasRenderingContext2D, poly: Pt[], fill: [number, number, number]) {
  const path = new Path2D();
  poly.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
  path.closePath();
  ctx.save();
  ctx.fillStyle = `rgb(${fill.join(',')})`;
  ctx.fill(path);
  // A 3 px stroke along the edge: any pixel whose centre is inside the box
  // is then fully covered by the stroke or the fill, so anti-aliasing can't
  // leave a half-blended pixel showing part of a letter.
  ctx.lineWidth = 3;
  ctx.lineJoin = 'miter';
  ctx.strokeStyle = ctx.fillStyle;
  ctx.stroke(path);
  ctx.restore();

  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const bx = Math.max(0, Math.floor(Math.min(...xs)));
  const by = Math.max(0, Math.floor(Math.min(...ys)));
  const bw = Math.min(ctx.canvas.width, Math.ceil(Math.max(...xs))) - bx;
  const bh = Math.min(ctx.canvas.height, Math.ceil(Math.max(...ys))) - by;
  if (bw <= 0 || bh <= 0) return; // box lies outside the visible page
  const data = ctx.getImageData(bx, by, bw, bh).data;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!ctx.isPointInPath(path, bx + x + 0.5, by + y + 0.5)) continue;
      const i = (y * bw + x) * 4;
      if (data[i] !== fill[0] || data[i + 1] !== fill[1] || data[i + 2] !== fill[2]) {
        throw new Error('A box over a removed detail did not cover the page fully. No PDF was made.');
      }
    }
  }
}

function writeReplacement(ctx: CanvasRenderingContext2D, poly: Pt[], text: string, ink: string) {
  const [p0, p1, , p3] = poly; // bottom-left, bottom-right, top-right, top-left
  const w = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  const h = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
  if (w < 4 || h < 4) return;
  const angle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
  ctx.save();
  ctx.translate(p0[0], p0[1]);
  ctx.rotate(angle);
  let size = h * 0.62;
  ctx.font = `${size}px sans-serif`;
  const tw = ctx.measureText(text).width;
  if (tw > w * 0.96) {
    size *= (w * 0.96) / tw;
    ctx.font = `${size}px sans-serif`;
  }
  ctx.fillStyle = ink;
  ctx.textBaseline = 'alphabetic';
  // Quads are built bottom-up in page space; on canvas "up" is negative y.
  const flip = p3[1] < p0[1] ? -1 : 1;
  ctx.fillText(text, w * 0.02, flip * h * 0.24);
  ctx.restore();
}

/* ----------------------------------------------------------------------------
 * Final-file check 2 (browser): read every box region back with OCR
 * --------------------------------------------------------------------------*/

export type RecogniseFn = (canvas: HTMLCanvasElement) => Promise<Array<{ text: string; confidence: number }>>;

/**
 * Reopen the finished PDF, draw each page, and OCR the area of every box
 * (with a margin). If any word of a removed detail can still be read there,
 * the box missed part of it.
 */
export async function ocrCheckFinalPdf(
  bytes: Uint8Array,
  masks: Array<PdfMask | ScannedPixelMask>,
  /** Source page viewports at scale 1, from `renderSafePdf`. */
  viewports: Viewport[],
  recognise: RecogniseFn,
  opts: { onProgress?: (p: SafePdfProgress) => void; signal?: AbortSignal } = {}
): Promise<FinalPdfCheck> {
  const problems: string[] = [];
  const pdfjs = await loadPdfjsAny();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const SCALE = 3; // the check reads at 216 dpi, sharper than the output
  let leaks = 0;
  try {
    const pageNums = [...new Set(masks.map((m) => m.pageIndex + 1))].sort((a, b) => a - b);
    for (const n of pageNums) {
      if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      opts.onProgress?.({ stage: 'checking', page: n, pages: doc.numPages });
      const page = (await doc.getPage(n)) as unknown as PageProxy;
      const vp = page.getViewport({ scale: SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      // The output page has no rotation and its size in points equals the
      // displayed source page, so a mask's position on the source page at
      // scale 1 maps here by scale alone.
      const srcVp = viewports[n - 1];
      if (!srcVp) {
        problems.push('A page of the cleaned PDF could not be matched to the original.');
        continue;
      }
      for (const m of masks) {
        if (m.pageIndex !== n - 1) continue;
        const poly = toCanvas(m, srcVp, 1).map(([x, y]) => [x * SCALE, y * SCALE] as Pt);
        const xs = poly.map((p) => p[0]);
        const ys = poly.map((p) => p[1]);
        const h = Math.max(...ys) - Math.min(...ys);
        const margin = Math.max(6, h * 0.6);
        const x0 = Math.max(0, Math.floor(Math.min(...xs) - margin));
        const y0 = Math.max(0, Math.floor(Math.min(...ys) - margin * 0.5));
        const x1 = Math.min(canvas.width, Math.ceil(Math.max(...xs) + margin));
        const y1 = Math.min(canvas.height, Math.ceil(Math.max(...ys) + margin * 0.5));
        if (x1 - x0 < 4 || y1 - y0 < 4) continue;
        const crop = document.createElement('canvas');
        crop.width = x1 - x0;
        crop.height = y1 - y0;
        crop.getContext('2d')!.drawImage(canvas, x0, y0, crop.width, crop.height, 0, 0, crop.width, crop.height);
        const words = await recognise(crop);
        const seen = normaliseForMatch(words.map((w) => w.text).join(' '));
        if (stillReadable(m.original, seen, m.replacement)) leaks++;
        crop.width = 0;
      }
      canvas.width = 0;
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  if (leaks) {
    problems.push(
      `${leaks} removed detail${leaks === 1 ? ' can' : 's can'} still be read on the cleaned page. No PDF was made.`
    );
  }
  return { passed: problems.length === 0, problems };
}

/**
 * Whether OCR text from a box region still shows the removed value: the
 * whole value, a number of 4+ digits from it, or any word of 3+ letters from
 * it that is not part of the replacement written in the box.
 */
export function stillReadable(original: string, seenNorm: string, replacement: string): boolean {
  const whole = normaliseForMatch(original);
  if (whole.length >= 3 && seenNorm.includes(whole)) return true;
  const repl = normaliseForMatch(replacement);
  const digits = original.replace(/\D/g, '');
  if (digits.length >= 4 && seenNorm.replace(/\D/g, '').includes(digits)) return true;
  for (const word of original.split(/[^\p{L}\p{N}]+/u)) {
    const w = normaliseForMatch(word);
    if (w.length < 3 || /^\d+$/.test(w)) continue;
    if (repl.includes(w)) continue;
    if (seenNorm.includes(w)) return true;
  }
  return false;
}
