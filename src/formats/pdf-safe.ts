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

import {
  PDFArray,
  PDFDocument,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFStream,
  PDFRef,
  StandardFonts,
  degrees,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  drawObject,
  PDFOperator,
  PDFNumber,
} from 'pdf-lib';

/** PDF text operator Tz (horizontal scaling, percent); pdf-lib has no helper. */
const setHorizontalScaling = (pct: number) => PDFOperator.of('Tz' as never, [PDFNumber.of(Math.round(pct * 100) / 100)]);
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
): Array<PdfMask | ScannedPixelMask> {
  const masks: Array<PdfMask | ScannedPixelMask> = [];
  let unplaced = 0;
  for (const sp of spans) {
    const original = ingest.fullText.slice(sp.start, sp.end);
    if (!original.trim()) continue;
    // Group the span's characters by (page, item); characters read from
    // pictures (itemIdx -1) by page, as a range of that page's picture text.
    const runs = new Map<string, { pageIndex: number; itemIdx: number; c0: number; c1: number }>();
    const pictureRuns = new Map<number, { c0: number; c1: number }>();
    for (let g = sp.start; g < sp.end; g++) {
      const gm = ingest.globalMap[g];
      if (!gm) continue;
      const page = ingest.pages[gm.pageIndex];
      const cm = page?.charMap[gm.offsetInPage];
      if (!page || !cm) continue;
      if (cm.itemIdx === -1) {
        if (cm.offsetInItem < 0) continue;
        const r = pictureRuns.get(gm.pageIndex);
        if (r) {
          r.c0 = Math.min(r.c0, cm.offsetInItem);
          r.c1 = Math.max(r.c1, cm.offsetInItem + 1);
        } else pictureRuns.set(gm.pageIndex, { c0: cm.offsetInItem, c1: cm.offsetInItem + 1 });
        continue;
      }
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
    let first = true;
    for (const [pageIndex, r] of pictureRuns) {
      const pic = ingest.pages[pageIndex].pictures?.page;
      const boxes = pic ? wordBoxesForRange(pic, r.c0, r.c1) : [];
      if (!pic || boxes.length === 0) {
        unplaced++;
        continue;
      }
      for (const box of boxes) {
        const padX = (box.y1 - box.y0) * 0.25;
        const padY = (box.y1 - box.y0) * 0.2;
        masks.push({
          pageIndex,
          box: { x0: box.x0 - padX, y0: box.y0 - padY, x1: box.x1 + padX, y1: box.y1 + padY },
          dpi: pic.ocrDpi,
          replacement: first ? sp.replacement : '',
          original,
        });
        first = false;
      }
    }
    if (runs.size === 0 && pictureRuns.size === 0) {
      unplaced++;
      continue;
    }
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

export function itemQuad(item: PdfTextItem, c0: number, c1: number, measure: MeasureText): PdfMask['quad'] | null {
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
  /** For words added by the final read-back: which check found them (type only). */
  why?: string;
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
 * Assemble: page pictures (+ cleaned text layer) → a new PDF (pure pdf-lib)
 * --------------------------------------------------------------------------*/

/** One run of cleaned text, placed on the output page (points, origin bottom-left). */
export interface PlacedText {
  text: string;
  x: number;
  y: number;
  size: number;
  /** Degrees, anticlockwise. */
  angle: number;
  /** Width the run should fill. */
  width: number;
}

export interface PagePicture {
  /** Page size in points, as displayed (after rotation). */
  widthPt: number;
  heightPt: number;
  bytes: Uint8Array;
  /** png/jpg: encoded file; flate: zlib-compressed raw pixels (see deflatePixels). */
  kind: 'png' | 'jpg' | 'flate';
  /** For 'flate' pictures. */
  pixelWidth?: number;
  pixelHeight?: number;
  gray?: boolean;
  /** Invisible, selectable text made only from the cleaned text. */
  text?: PlacedText[];
}

/**
 * Compress a page's pixels at once (zlib, what PDF's FlateDecode reads), as
 * one grey channel when the page has no colour. pdf-lib's own PNG embedding
 * keeps every page decoded until the file is saved (~6 MB a page); this
 * keeps only the compressed bytes.
 */
async function deflatePixels(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): Promise<{ bytes: Uint8Array; kind: 'flate'; pixelWidth: number; pixelHeight: number; gray: boolean }> {
  const rgba = ctx.getImageData(0, 0, w, h).data;
  let gray = true;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) {
      gray = false;
      break;
    }
  }
  const raw = new Uint8Array(w * h * (gray ? 1 : 3));
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    raw[j++] = rgba[i];
    if (!gray) {
      raw[j++] = rgba[i + 1];
      raw[j++] = rgba[i + 2];
    }
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return { bytes, kind: 'flate', pixelWidth: w, pixelHeight: h, gray };
}

/** The fixed font of the text layer: a standard PDF font, nothing embedded. */
const TEXT_LAYER_FONT = StandardFonts.Helvetica;

export async function assembleImagePdf(pictures: PagePicture[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const needsFont = pictures.some((p) => p.text?.length);
  const font = needsFont ? await doc.embedFont(TEXT_LAYER_FONT) : null;
  const charset = font ? new Set(font.getCharacterSet()) : null;
  for (const pic of pictures) {
    const page = doc.addPage([pic.widthPt, pic.heightPt]);
    if (pic.kind === 'flate') {
      // Already-compressed pixels go in as they are: no decoding, no copy.
      const ref = doc.context.register(
        doc.context.stream(pic.bytes, {
          Type: 'XObject',
          Subtype: 'Image',
          Width: pic.pixelWidth!,
          Height: pic.pixelHeight!,
          ColorSpace: pic.gray ? 'DeviceGray' : 'DeviceRGB',
          BitsPerComponent: 8,
          Filter: 'FlateDecode',
        })
      );
      const name = page.node.newXObject('Im', ref);
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(pic.widthPt, 0, 0, pic.heightPt, 0, 0),
        drawObject(name),
        popGraphicsState()
      );
    } else {
      const img = pic.kind === 'png' ? await doc.embedPng(pic.bytes) : await doc.embedJpg(pic.bytes);
      page.drawImage(img, { x: 0, y: 0, width: pic.widthPt, height: pic.heightPt });
    }
    if (!font || !charset) continue;
    for (const run of pic.text ?? []) {
      // Characters the standard font can't encode become "?" (the picture
      // still shows them; only the copyable text is simplified).
      const text = Array.from(run.text)
        .map((ch) => (charset.has(ch.codePointAt(0)!) ? ch : '?'))
        .join('')
        .trim();
      if (!text || !(run.size > 0.5)) continue;
      // Keep the height, and stretch or squeeze the run horizontally (PDF
      // "Tz") so selecting text lines up with the words in the picture.
      const size = run.size;
      const natural = font.widthOfTextAtSize(text, size);
      const stretch = run.width > 1 && natural > 0 ? Math.max(40, Math.min(250, (100 * run.width) / natural)) : 100;
      page.pushOperators(setHorizontalScaling(stretch));
      page.drawText(text, { x: run.x, y: run.y, size, font, rotate: degrees(run.angle), opacity: 0 });
      page.pushOperators(setHorizontalScaling(100));
    }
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
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const ALLOWED_CATALOG = new Set(['Type', 'Pages']);
const ALLOWED_PAGE = new Set(['Type', 'Parent', 'MediaBox', 'Resources', 'Contents']);
const ALLOWED_INFO = new Set(['Producer', 'Creator']);
const STANDARD_FONTS = new Set(Object.values(StandardFonts) as string[]);

/** A standard (non-embedded) font dictionary: no font program can hide data. */
function isStandardFont(obj: unknown): boolean {
  if (!(obj instanceof PDFDict)) return false;
  const keys = obj.keys().map((k) => k.decodeText());
  if (!keys.every((k) => ['Type', 'Subtype', 'BaseFont', 'Encoding'].includes(k))) return false;
  const base = obj.get(PDFName.of('BaseFont'));
  return base instanceof PDFName && STANDARD_FONTS.has(base.decodeText());
}
/** Graphics state used only for transparency (the invisible text layer). */
function isOpacityState(obj: unknown): boolean {
  return obj instanceof PDFDict && obj.keys().every((k) => ['Type', 'ca', 'CA'].includes(k.decodeText()));
}

export async function verifyFinalPdf(
  bytes: Uint8Array,
  expect: {
    pageCount: number;
    originals: string[];
    /** A text layer was added: its text must be clean, not absent. */
    textLayer?: boolean;
    /** Replacement strings written in place of details (codes, shifted dates). */
    replacements?: string[];
    /** Detection rules, run on the text layer: anything they find must be a replacement. */
    findIdentifiers?: (text: string) => Array<{ start: number; end: number }>;
  }
): Promise<FinalPdfCheck> {
  const problems: string[] = [];
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    return { passed: false, problems: ['The cleaned PDF could not be reopened.'] };
  }
  const ctx = doc.context;

  for (const key of doc.catalog.keys()) {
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
    if (!res) continue;
    for (const key of res.keys()) {
      const k = key.decodeText();
      if (k === 'XObject' || k === 'ProcSet') continue;
      const sub = ctx.lookup(res.get(key));
      if (isEmpty(sub)) continue;
      if (expect.textLayer && sub instanceof PDFDict && (k === 'Font' || k === 'ExtGState')) {
        const ok = sub.keys().every((n) => {
          const v = ctx.lookup(sub.get(n));
          return k === 'Font' ? isStandardFont(v) : isOpacityState(v);
        });
        if (ok) continue;
      }
      problems.push(`Unexpected page resource: ${k}.`);
    }
  }

  // Every object must be a page-tree node, the info dictionary, a page's
  // drawing instructions, a picture, or (with a text layer) a standard font
  // and an opacity setting. Anything else (embedded fonts, forms,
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
      const ok =
        type === PDFName.of('Catalog') ||
        type === PDFName.of('Pages') ||
        type === PDFName.of('Page') ||
        (expect.textLayer && type === PDFName.of('Font') && isStandardFont(obj)) ||
        (expect.textLayer && isOpacityState(obj));
      if (!ok) problems.push(`Unexpected object in the cleaned PDF (${type ? String(type) : 'untyped'}).`);
    }
  }

  // Read the text any viewer would let someone copy.
  try {
    const text = await extractPdfText(bytes);
    if (!expect.textLayer && text.trim()) problems.push('The cleaned PDF still contains selectable text.');
    const norm = normaliseForMatch(text);
    const found = expect.originals.filter((o) => {
      const n = normaliseForMatch(o);
      return n.length >= 3 && norm.includes(n);
    }).length;
    if (found) problems.push(`${found} removed detail${found === 1 ? ' is' : 's are'} still in the PDF's text.`);
    if (expect.textLayer && expect.findIdentifiers) {
      const repl = (expect.replacements ?? []).map(normaliseForMatch).filter(Boolean);
      const strayHits = expect.findIdentifiers(text).filter((h) => {
        const n = normaliseForMatch(text.slice(h.start, h.end));
        return n.length >= 3 && !repl.some((r) => r.includes(n) || n.includes(r));
      });
      const stray = strayHits.length;
      // Types only (never the values), e.g. "PHONE, DATE".
      const kinds = [...new Set(strayHits.map((h) => (h as { label?: string }).label).filter(Boolean))].join(', ');
      if (stray) problems.push(`${stray} possible identifier${stray === 1 ? ' is' : 's are'} in the PDF's text layer${kinds ? ` (${kinds})` : ''}.`);
    }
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
  /** Cleaned text to lay invisibly over the pictures (selectable, searchable). */
  textRuns?: TextRun[];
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
      const vp1 = page.getViewport({ scale: 1 });
      viewports.push(vp1);
      // Very large pages are drawn at a lower scale so one page never needs
      // more than MAX_PAGE_PIXELS (the boxes scale with it).
      const scale = cappedScale(vp1, opts.scale);
      // Form fields, comments, stamps and other annotations are NOT drawn:
      // their words are not part of the text that was checked, so drawing
      // them would put unchecked details into the picture. Count them so the
      // user is told what was left out.
      leftOut += (await page.getAnnotations()).filter((a) => a.subtype !== 'Link').length;
      const pageMasks = masks.filter((m) => m.pageIndex === n - 1);
      // A failed draw (out of memory, a lost canvas) is retried once with a
      // fresh canvas; a second failure stops the file.
      const { vp, pic } = await withRetry(async () => {
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        try {
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) throw new Error('No drawing surface');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 /* DISABLE */ }).promise;
          // Don't trust drawing state left by the renderer.
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
          ctx.filter = 'none';
          // All boxes first, then all replacement text: an overlapping box
          // painted later must not hide the code written in an earlier one.
          const polys = pageMasks.map((m) => toCanvas(m, vp, scale));
          polys.forEach((poly) => paintAndProve(ctx, poly, style.fill));
          pageMasks.forEach((m, i) => {
            if (m.replacement) writeReplacement(ctx, polys[i], m.replacement, style.ink);
          });
          if (opts.kind === 'png') {
            // Lossless, compressed right away (grey when the page has no
            // colour): only compressed bytes are kept between pages.
            const pic = await deflatePixels(ctx, canvas.width, canvas.height);
            return { vp, pic };
          }
          const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.88));
          if (!blob) throw new Error('A page picture could not be made.');
          return { vp, pic: { bytes: new Uint8Array(await blob.arrayBuffer()), kind: 'jpg' as const } };
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }, opts.signal);
      pictures.push({
        widthPt: vp.width / scale,
        heightPt: vp.height / scale,
        ...pic,
        text: opts.textRuns ? placeRuns(opts.textRuns.filter((r) => r.pageIndex === n - 1), vp1) : undefined,
      });
      page.cleanup();
    }
    return { bytes: await assembleImagePdf(pictures), pageCount: src.numPages, viewports, leftOut };
  } finally {
    await src.destroy();
  }
}

function toCanvas(m: Geometry, vp: Viewport, scale: number): Pt[] {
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
 * Final-file check 2 (browser): read every finished page back with OCR
 * --------------------------------------------------------------------------*/

export type RecogniseFn = (
  canvas: HTMLCanvasElement
) => Promise<Array<{ text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }>>;

/** OCR resolution of the check: 216 dpi, sharper than the page pictures. */
export const CHECK_SCALE = 3;

export interface PageReadResult {
  /** Boxes whose own area still shows part of the removed detail. */
  boxLeaks: number;
  /** Words outside every box that are (part of) a removed detail, or that
   *  the detection rules flag: new boxes, as pixels at CHECK_SCALE. */
  residual: ScannedPixelMask[];
}

/**
 * Reopen the finished PDF and read every page with OCR (full page, not just
 * the boxes). Three checks per page:
 *   1. each box area: no word of the removed detail is still readable;
 *   2. the rest of the page: no word of any removed detail appears;
 *   3. the rest of the page: the detection rules find nothing new (a phone
 *      number, ID or date the first scan missed).
 * Text written inside boxes (codes, shifted dates) is ignored, and so are
 * values the user marked as "not an identifier" (`allowed`).
 */
export async function readBackFinalPdf(
  bytes: Uint8Array,
  masks: Array<PdfMask | ScannedPixelMask>,
  viewports: Viewport[],
  recognise: RecogniseFn,
  opts: {
    allowed?: string[];
    /** The cleaned document text: words in it are meant to stay. */
    keptText?: string;
    /** Rules and the name model, run on each page's text outside the boxes. */
    findIdentifiers?: (
      text: string
    ) => Promise<Array<{ start: number; end: number; label: string }>> | Array<{ start: number; end: number; label: string }>;
    onProgress?: (p: SafePdfProgress) => void;
    signal?: AbortSignal;
  } = {}
): Promise<PageReadResult> {
  const pdfjs = await loadPdfjsAny();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const allowed = new Set((opts.allowed ?? []).map(normaliseForMatch).filter((s) => s.length >= 3));
  const keptWords = new Set((opts.keptText ?? '').split(/[^\p{L}\p{N}]+/u).map(normaliseForMatch).filter(Boolean));
  const removedWords = new Set<string>();
  for (const m of masks) {
    for (const w of m.original.split(/[^\p{L}\p{N}]+/u)) {
      const n = normaliseForMatch(w);
      if (keptWords.has(n)) continue; // also used elsewhere and deliberately kept
      if (/^\d+$/.test(n) ? n.length >= 4 : n.length >= 4 && !COMMON_WORDS.has(n)) removedWords.add(n);
    }
  }
  let boxLeaks = 0;
  const residual: ScannedPixelMask[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      opts.onProgress?.({ stage: 'checking', page: n, pages: doc.numPages });
      const srcVp = viewports[n - 1];
      if (!srcVp) throw new Error('A page of the cleaned PDF could not be matched to the original. No PDF was made.');
      const page = (await doc.getPage(n)) as unknown as PageProxy;
      const sc = cappedScale(srcVp, CHECK_SCALE);
      const words = await withRetry(async () => {
        const vp = page.getViewport({ scale: sc });
        const canvas = document.createElement('canvas');
        try {
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) throw new Error('No drawing surface');
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          return (await recognise(canvas)).filter((w) => w.text.trim());
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }, opts.signal);
      page.cleanup();
      // A page with boxes always shows at least their codes. Nothing readable
      // means the page came out blank or unreadable, and an empty read proves
      // nothing: stop.
      if (words.length === 0 && masks.some((m) => m.pageIndex === n - 1 && m.replacement)) {
        throw new Error(`Page ${n} of the cleaned PDF could not be read back for checking. No PDF was made.`);
      }

      // Box areas on this page, in check pixels (output pages are the source
      // pages as displayed, so scale is the only difference).
      const boxes = masks
        .filter((m) => m.pageIndex === n - 1)
        .map((m) => {
          const poly = toCanvas(m, srcVp, 1).map(([x, y]) => [x * sc, y * sc] as Pt);
          const xs = poly.map((p) => p[0]);
          const ys = poly.map((p) => p[1]);
          return { m, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
        });
      const inBox = (b: { x0: number; y0: number; x1: number; y1: number }) =>
        boxes.some((r) => {
          const cx = (b.x0 + b.x1) / 2;
          const cy = (b.y0 + b.y1) / 2;
          return cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1;
        });

      // 1. Each box area, with a margin of half its height.
      for (const r of boxes) {
        const margin = (r.y1 - r.y0) * 0.5;
        const near = words.filter(
          (w) => w.bbox.x1 > r.x0 - margin && w.bbox.x0 < r.x1 + margin && w.bbox.y1 > r.y0 && w.bbox.y0 < r.y1
        );
        if (stillReadable(r.m.original, normaliseForMatch(near.map((w) => w.text).join(' ')), r.m.replacement)) boxLeaks++;
      }

      // 2 + 3. Everything outside the boxes is checked, including words a box
      // partly covers (a clipped fragment is still read: boxing it extends the
      // cover) and one-letter pieces (rules need them to see a whole number).
      // The only words left out are our own codes, and only where they touch
      // a box (the code drawn in it spilling over): text away from every box
      // is never assumed to be ours, whatever it looks like.
      const overlapShare = (b: { x0: number; y0: number; x1: number; y1: number }) => {
        const area = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
        let covered = 0;
        for (const r of boxes) {
          const w = Math.min(b.x1, r.x1) - Math.max(b.x0, r.x0);
          const h = Math.min(b.y1, r.y1) - Math.max(b.y0, r.y0);
          if (w > 0 && h > 0) covered += w * h;
        }
        return covered / area;
      };
      const outside = words.filter((w) => !inBox(w.bbox) && !(overlapShare(w.bbox) > 0 && isOwnToken(w.text)));
      const flag = (ws: typeof outside, why: string) => {
        for (const w of ws) {
          residual.push({ pageIndex: n - 1, box: padBox(w.bbox), dpi: sc * 72, replacement: '[REMOVED]', original: w.text, why });
        }
        return why;
      };
      for (const w of outside) {
        const nw = normaliseForMatch(w.text);
        if (allowed.has(nw)) continue;
        if (removedWords.has(nw)) flag([w], 'removed word');
        // The same word with an OCR slip or two ("Zqxwardettc"): OCR of small
        // or faint print rarely reads a removed name exactly the same twice.
        else if (!keptWords.has(nw) && [...removedWords].some((r) => nearlySame(nw, r))) flag([w], 'removed word (OCR spelling)');
        // A clipped piece of a removed word beside its box ("Plumtr").
        else if (nw.length >= 3 && overlapShare(w.bbox) > 0 && [...removedWords].some((r) => r.includes(nw))) {
          flag([w], 'part of a removed word');
        }
      }
      if (opts.findIdentifiers) {
        let text = '';
        const at: number[] = [];
        for (const w of outside) {
          at.push(text.length);
          text += w.text + ' ';
        }
        for (const hit of await opts.findIdentifiers(text)) {
          const hitText = normaliseForMatch(text.slice(hit.start, hit.end));
          if (hitText.length < 3 || allowed.has(hitText)) continue;
          const ws = outside.filter((w, i) => at[i] < hit.end && at[i] + w.text.length > hit.start);
          flag(ws, hit.label);
        }
      }
    }
  } finally {
    await doc.destroy();
  }
  // One box per word, however many checks flagged it.
  const seen = new Set<string>();
  const unique = residual.filter((r) => {
    const k = `${r.pageIndex}:${Math.round(r.box.x0)}:${Math.round(r.box.y0)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { boxLeaks, residual: unique };
}

/**
 * Two words that differ only by OCR slips: at most one edit for 5–8
 * characters, two for longer words; never for numbers or short words.
 */
export function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n < 5 || /^\d+$/.test(a) || /^\d+$/.test(b)) return false;
  const max = n >= 9 ? 2 : 1;
  if (Math.abs(a.length - b.length) > max) return false;
  // Levenshtein distance with an early exit.
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}

/**
 * Our bracketed codes ("[NAME-3F7A91B2]", "[REMOVED]") or pieces of them, as
 * OCR reads them. Never plain capitals: an all-caps name must still be checked.
 */
export function isOwnToken(t: string): boolean {
  return /\[REMOVED\]?|^REMOVED\]$|^\[[A-Z_]{3,}|^[A-Z_]{3,}-[0-9A-F]{4,}\]?/.test(t.trim());
}

function padBox(b: { x0: number; y0: number; x1: number; y1: number }) {
  const p = (b.y1 - b.y0) * 0.25;
  return { x0: b.x0 - p, y0: b.y0 - p, x1: b.x1 + p, y1: b.y1 + p };
}

// Words too common to treat as part of a removed detail when they appear
// elsewhere on the page ("General" from "Riverside General Hospital").
const COMMON_WORDS = new Set(
  ('hospital general clinic clinique klinik klinikum krankenhaus street road lane avenue strasse straße weg ' +
    'centre center medical university health trust patient patientin date phone email address ' +
    'royal saint').split(' ')
);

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

/* ----------------------------------------------------------------------------
 * Text layer: cleaned text runs, placed where the original text was
 * --------------------------------------------------------------------------*/

/** Where something sits on a source page: a quad in PDF space, or OCR pixels. */
export type Geometry =
  | { pageIndex: number; quad: [Pt, Pt, Pt, Pt] }
  | { pageIndex: number; box: { x0: number; y0: number; x1: number; y1: number }; dpi: number };

export type TextRun = Geometry & { text: string };

export interface TextTarget {
  start: number;
  end: number;
  replacement: string;
}

/** Global offset where each page's text starts (from the ingest's globalMap). */
function pageStarts(globalMap: Array<{ pageIndex: number; offsetInPage: number }>): Map<number, number> {
  const starts = new Map<number, number>();
  globalMap.forEach((gm, g) => {
    if (gm.offsetInPage === 0 && !starts.has(gm.pageIndex)) starts.set(gm.pageIndex, g);
  });
  return starts;
}

/**
 * Each character of the document text as it reads after cleaning: itself,
 * nothing (inside a removed detail), or the whole replacement (at the first
 * character of a removed detail).
 */
function cleanedChars(length: number, targets: TextTarget[]) {
  const cover = new Int32Array(length).fill(-1);
  targets.forEach((t, i) => cover.fill(i, Math.max(0, t.start), Math.min(length, t.end)));
  const written = new Set<number>();
  const clean = (g: number, ch: string) => {
    const i = cover[g];
    if (i < 0) return ch;
    if (written.has(i)) return '';
    written.add(i);
    return targets[i].replacement || '';
  };
  /** An OCR word with any removed character: its box hides the whole word, so
   *  the text layer drops the whole word too (keeping only replacements). */
  const word = (from: number, to: number, ch: (g: number) => string) => {
    let any = false;
    for (let g = from; g < to; g++) if (cover[g] >= 0) any = true;
    let out = '';
    for (let g = from; g < to; g++) {
      const c = clean(g, ch(g));
      if (!any || cover[g] >= 0) out += c;
    }
    return out;
  };
  return Object.assign(clean, { word });
}

/** OCR words with their character range in the page text (same walk as wordBoxesForRange). */
function wordRanges(page: { text: string; words: Array<{ text: string; bbox: { x0: number; y0: number; x1: number; y1: number } }> }) {
  const out: Array<{ s: number; e: number; bbox: { x0: number; y0: number; x1: number; y1: number } }> = [];
  let cursor = 0;
  for (const w of page.words) {
    const token = w.text.trim();
    if (!token) continue;
    const s = page.text.indexOf(token, cursor);
    if (s < 0) continue;
    cursor = s + token.length;
    out.push({ s, e: cursor, bbox: w.bbox });
  }
  return out;
}

/** Cleaned text runs for a typed PDF: one per text item, one per picture word. */
export function typedTextRuns(ingest: PdfIngest, targets: TextTarget[]): TextRun[] {
  const clean = cleanedChars(ingest.fullText.length, targets);
  const starts = pageStarts(ingest.globalMap);
  const runs: TextRun[] = [];
  for (const page of ingest.pages) {
    const base = starts.get(page.pageIndex);
    if (base === undefined) continue;
    const itemText = page.items.map(() => '');
    const pic = page.pictures;
    for (let k = 0; k < page.text.length; k++) {
      const cm = page.charMap[k];
      // Picture text (itemIdx -1) is handled per OCR word below.
      if (!cm || cm.itemIdx < 0) continue;
      const out = clean(base + k, page.text[k]);
      if (cm.offsetInItem < page.items[cm.itemIdx].str.length || out !== page.text[k]) itemText[cm.itemIdx] += out;
    }
    page.items.forEach((item, i) => {
      const text = itemText[i].replace(/\s+/g, ' ').trim();
      const quad = text && item.str.trim() ? itemQuad(item, 0, item.str.length, measureByCount) : null;
      if (quad) runs.push({ pageIndex: page.pageIndex, quad, text });
    });
    if (pic) {
      const picBase = base + pic.offset;
      for (const r of wordRanges(pic.page)) {
        const text = clean.word(picBase + r.s, picBase + r.e, (g) => pic.page.text[g - picBase]).trim();
        if (text) runs.push({ pageIndex: page.pageIndex, box: r.bbox, dpi: pic.page.ocrDpi, text });
      }
    }
  }
  return runs;
}

/** Cleaned text runs for a scanned PDF: one per OCR word. */
export function scannedTextRuns(ingest: ScannedPdfIngest, targets: TextTarget[]): TextRun[] {
  const clean = cleanedChars(ingest.fullText.length, targets);
  const starts = pageStarts(ingest.globalMap);
  const runs: TextRun[] = [];
  for (const page of ingest.pages) {
    const base = starts.get(page.pageIndex);
    if (base === undefined) continue;
    for (const r of wordRanges(page)) {
      const text = clean.word(base + r.s, base + r.e, (g) => page.text[g - base]).trim();
      if (text) runs.push({ pageIndex: page.pageIndex, box: r.bbox, dpi: page.ocrDpi, text });
    }
  }
  return runs;
}

/** Turn runs into positions on the output page (points, origin bottom-left). */
function placeRuns(runs: TextRun[], vp1: Viewport | undefined): PlacedText[] {
  if (!vp1) return [];
  const out: PlacedText[] = [];
  for (const run of runs) {
    const [p0, p1, , p3] = toCanvas(run, vp1, 1); // bottom-left, bottom-right, top-right, top-left
    const width = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const height = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    if (!(width > 0) || !(height > 0)) continue;
    const typed = 'quad' in run;
    // Typed quads reach 0.28 em below the baseline and 1.02 em above it.
    const size = typed ? height / 1.3 : height * 0.85;
    const drop = typed ? size * 0.28 : height * 0.2;
    const ux = (p3[0] - p0[0]) / height;
    const uy = (p3[1] - p0[1]) / height;
    const bx = p0[0] + ux * drop;
    const by = p0[1] + uy * drop;
    out.push({
      text: run.text,
      x: bx,
      y: vp1.height - by,
      size,
      angle: (Math.atan2(-(p1[1] - p0[1]), p1[0] - p0[0]) * 180) / Math.PI,
      width,
    });
  }
  return out;
}

/**
 * After the read-back check boxed extra words: take those words out of the
 * text layer too (the run that overlaps each new box).
 */
export function scrubRuns(runs: TextRun[], boxed: ScannedPixelMask[], viewports: Viewport[]): TextRun[] {
  const rect = (g: Geometry) => {
    const vp = viewports[g.pageIndex];
    if (!vp) return null;
    const pts = toCanvas(g, vp, 1);
    return {
      x0: Math.min(...pts.map((p) => p[0])),
      y0: Math.min(...pts.map((p) => p[1])),
      x1: Math.max(...pts.map((p) => p[0])),
      y1: Math.max(...pts.map((p) => p[1])),
    };
  };
  return runs.map((run) => {
    const r = rect(run);
    if (!r) return run;
    let text = run.text;
    for (const b of boxed) {
      if (b.pageIndex !== run.pageIndex) continue;
      const q = rect(b);
      if (!q || q.x1 < r.x0 || q.x0 > r.x1 || q.y1 < r.y0 || q.y0 > r.y1) continue;
      const word = b.original.trim();
      const i = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
      text = i >= 0 ? text.slice(0, i) + '[REMOVED]' + text.slice(i + word.length) : '[REMOVED]';
    }
    return text === run.text ? run : { ...run, text };
  });
}

/* ----------------------------------------------------------------------------
 * Resource limits and recovery
 * --------------------------------------------------------------------------*/

/** Largest page drawn at once (~96 MB of pixels): A4 at 216 dpi is ~4.5 M. */
export const MAX_PAGE_PIXELS = 24_000_000;

/** The scale to draw a page at, lowered only for very large pages. */
export function cappedScale(vp1: { width: number; height: number }, scale: number): number {
  const max = Math.sqrt(MAX_PAGE_PIXELS / Math.max(1, vp1.width * vp1.height));
  return Math.min(scale, max);
}

/**
 * Run once more after a failure that may be temporary (a canvas the browser
 * could not allocate, a lost worker). Cancellation is never retried; a
 * second failure is reported as a plain-language error.
 */
export async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (signal?.aborted || (e as Error)?.name === 'AbortError') throw e;
    await new Promise((r) => setTimeout(r, 100));
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    try {
      return await fn();
    } catch {
      throw new Error(
        'A page could not be drawn or read on this device (the browser ran out of memory or a worker stopped). No PDF was made. Close other tabs and try again, or split the PDF into smaller files.'
      );
    }
  }
}
