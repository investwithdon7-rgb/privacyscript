/**
 * Text burned into DICOM pixels (ultrasound banners, screenshots): read it
 * with OCR, turn it into reviewable lines, and map redacted words back to
 * pixel boxes for formats/dicom.ts to black out.
 *
 * Every distinct frame is read (identical frames once), because an overlay
 * can appear on any frame; boxes are blacked out in all frames. Files with
 * too many distinct frames to read here are blocked, not sampled.
 */

import { frameToGrey, type PixelBox, type PixelInfo } from '@/formats/dicom';

export interface OcrWord {
  text: string;
  bbox: PixelBox;
  confidence: number;
}

export interface OcrLine {
  text: string;
  /** Words with their character range inside `text`. */
  words: Array<OcrWord & { start: number; end: number }>;
  /**
   * The whole line on the picture, including words OCR read too poorly to
   * use (below MIN_CONFIDENCE). Blacked out entirely when anything on the
   * line is identifying: an unread word next to a name is often the rest
   * of the name.
   */
  extent?: PixelBox;
}

/** Words below this confidence are noise (speckle, ultrasound texture). */
const MIN_CONFIDENCE = 40;

/** Group OCR words into reading-order lines by vertical overlap. */
export function groupOcrLines(words: OcrWord[]): OcrLine[] {
  const kept = words.filter((w) => w.text.trim() && w.confidence >= MIN_CONFIDENCE);
  kept.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  const rows: OcrWord[][] = [];
  for (const w of kept) {
    const mid = (w.bbox.y0 + w.bbox.y1) / 2;
    const row = rows.find((r) => mid >= r[0].bbox.y0 && mid <= r[0].bbox.y1);
    if (row) row.push(w);
    else rows.push([w]);
  }
  // A wide gap splits a row: banners put separate fields (name on the left,
  // hospital on the right) on the same row.
  const split = rows.flatMap((r) => {
    r.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    const height = r.reduce((n, w) => n + (w.bbox.y1 - w.bbox.y0), 0) / r.length;
    const parts: OcrWord[][] = [[r[0]]];
    for (let i = 1; i < r.length; i++) {
      if (r[i].bbox.x0 - r[i - 1].bbox.x1 > 3 * height) parts.push([]);
      parts[parts.length - 1].push(r[i]);
    }
    return parts;
  });
  const weak = words.filter((w) => w.text.trim() && w.confidence < MIN_CONFIDENCE);
  return split.map((r) => {
    const h = r.reduce((n, w) => n + (w.bbox.y1 - w.bbox.y0), 0) / r.length;
    const box = {
      x0: Math.min(...r.map((w) => w.bbox.x0)),
      y0: Math.min(...r.map((w) => w.bbox.y0)),
      x1: Math.max(...r.map((w) => w.bbox.x1)),
      y1: Math.max(...r.map((w) => w.bbox.y1)),
    };
    // Weak words on the same row, close to this line, belong to it.
    for (const w of weak) {
      const mid = (w.bbox.y0 + w.bbox.y1) / 2;
      if (mid < box.y0 || mid > box.y1) continue;
      if (w.bbox.x1 < box.x0 - 3 * h || w.bbox.x0 > box.x1 + 3 * h) continue;
      box.x0 = Math.min(box.x0, w.bbox.x0);
      box.x1 = Math.max(box.x1, w.bbox.x1);
      box.y0 = Math.min(box.y0, w.bbox.y0);
      box.y1 = Math.max(box.y1, w.bbox.y1);
    }
    let text = '';
    const lineWords = r.map((w) => {
      if (text) text += ' ';
      const start = text.length;
      text += w.text.trim();
      return { ...w, text: w.text.trim(), start, end: text.length };
    });
    return { text, words: lineWords, extent: box };
  });
}

/**
 * Pixel boxes for every OCR word touched by a redaction. `lineStarts[i]` is
 * where line i starts in the joined text the engine read; `ranges` are the
 * replaced character ranges in that text.
 */
export function boxesForRedactions(
  lines: OcrLine[],
  lineStarts: number[],
  ranges: Array<{ start: number; end: number }>,
  pad = 2
): PixelBox[] {
  const boxes: PixelBox[] = [];
  lines.forEach((line, i) => {
    const L = lineStarts[i];
    for (const w of line.words) {
      const ws = L + w.start;
      const we = L + w.end;
      if (ranges.some((r) => r.start < we && r.end > ws)) {
        boxes.push({ x0: w.bbox.x0 - pad, y0: w.bbox.y0 - pad, x1: w.bbox.x1 + pad, y1: w.bbox.y1 + pad });
      }
    }
    // Anything identifying on the line: the whole line goes, unread words too.
    const hit = line.words.some((w) => ranges.some((r) => r.start < L + w.end && r.end > L + w.start));
    if (hit && line.extent) {
      const e = line.extent;
      const lp = Math.max(pad, Math.round((e.y1 - e.y0) * 0.25));
      boxes.push({ x0: e.x0 - lp, y0: e.y0 - lp, x1: e.x1 + lp, y1: e.y1 + lp });
    }
  });
  return boxes;
}

/** Same length and at most one character different (OCR reads 9 as 8). */
function nearlyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length !== b.length || a.length < 5) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 1) return false;
  return true;
}

const INSTITUTION_WORD = /^(?:hospitals?|clinics?|infirmary|cent(?:er|re)|medical|health|trust|surgery|university|institute|imaging|radiology|nhs)$/i;

/**
 * Words in the picture blacked out whatever the text engine decided,
 * because OCR misreads and banners reprint the header:
 *  - parts of the patient's name or ID from the header, allowing one
 *    misread character;
 *  - any number of 5+ digits (IDs, accession and phone numbers);
 *  - a line naming an institution ("ST MARY'S HOSPITAL"): the header copy is
 *    removed by Annex E, so the burned-in copy goes too.
 */
export function safetyNetRanges(
  lines: OcrLine[],
  lineStarts: number[],
  headerValues: string[]
): Array<{ start: number; end: number }> {
  const tokens = headerValues
    .flatMap((v) => v.split(/[\\^\s,]+/))
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 3);
  const ranges: Array<{ start: number; end: number }> = [];
  lines.forEach((line, i) => {
    const institution = line.words.some((w) => INSTITUTION_WORD.test(w.text.replace(/[^\p{L}]/gu, '')));
    for (const w of line.words) {
      const bare = w.text.replace(/[^\p{L}\p{N}-]/gu, '').toLowerCase();
      if (institution || /\d{5,}/.test(bare.replace(/-/g, '')) || tokens.some((t) => nearlyEqual(bare, t))) {
        ranges.push({ start: lineStarts[i] + w.start, end: lineStarts[i] + w.end });
      }
    }
  });
  return ranges;
}

/**
 * Decode JPEG frames with the browser's own decoder (no library, no
 * download) into 8-bit pixels: interleaved RGB, or grey for monochrome
 * images. Browser only.
 */
export async function decodeJpegFrames(frames: Uint8Array[], samples: 1 | 3): Promise<PixelInfo> {
  let rows = 0;
  let cols = 0;
  const decoded: Uint8Array[] = [];
  for (const f of frames) {
    const bitmap = await createImageBitmap(new Blob([f], { type: 'image/jpeg' }), {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    cols = bitmap.width;
    rows = bitmap.height;
    const canvas = document.createElement('canvas');
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const rgba = ctx.getImageData(0, 0, cols, rows).data;
    const out = new Uint8Array(rows * cols * samples);
    for (let p = 0; p < rows * cols; p++) {
      if (samples === 3) {
        out[p * 3] = rgba[p * 4];
        out[p * 3 + 1] = rgba[p * 4 + 1];
        out[p * 3 + 2] = rgba[p * 4 + 2];
      } else out[p] = rgba[p * 4];
    }
    decoded.push(out);
  }
  const frameBytes = rows * cols * samples;
  const value = new Uint8Array(frameBytes * decoded.length);
  decoded.forEach((d, i) => value.set(d, i * frameBytes));
  return {
    rows,
    cols,
    frames: decoded.length,
    samples,
    bitsAllocated: 8,
    signed: false,
    photometric: samples === 3 ? 'RGB' : 'MONOCHROME2',
    planar: 0,
    frameBytes,
    value,
  };
}

/**
 * OCR the first frame (browser only). The frame is scaled up 2x, made dark
 * text on white (burned-in text is usually light on a dark image) and
 * thresholded, which is what Tesseract reads best. Boxes come back in the
 * image's own pixel coordinates.
 */
export async function readBurnedInText(info: PixelInfo, frame = 0): Promise<OcrLine[]> {
  const SCALE = 2;
  const grey = frameToGrey(info, frame);
  let sum = 0;
  for (const g of grey) sum += g;
  const darkBackground = sum / grey.length < 128;

  const src = document.createElement('canvas');
  src.width = info.cols;
  src.height = info.rows;
  const sctx = src.getContext('2d')!;
  const img = sctx.createImageData(info.cols, info.rows);
  for (let p = 0; p < grey.length; p++) {
    let g = darkBackground ? 255 - grey[p] : grey[p];
    g = g > 128 ? 255 : 0;
    img.data[p * 4] = img.data[p * 4 + 1] = img.data[p * 4 + 2] = g;
    img.data[p * 4 + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);

  const big = document.createElement('canvas');
  big.width = info.cols * SCALE;
  big.height = info.rows * SCALE;
  const bctx = big.getContext('2d')!;
  bctx.imageSmoothingEnabled = false;
  bctx.drawImage(src, 0, 0, big.width, big.height);

  const { recogniseCanvas } = await import('@/formats/pdf-scanned');
  const words = await recogniseCanvas(big);
  return groupOcrLines(
    words.map((w) => ({
      text: w.text,
      confidence: w.confidence,
      bbox: { x0: w.bbox.x0 / SCALE, y0: w.bbox.y0 / SCALE, x1: w.bbox.x1 / SCALE, y1: w.bbox.y1 / SCALE },
    }))
  );
}

/** Most distinct frames read in the browser; more blocks the file. */
export const MAX_OCR_FRAMES = 300;

export class TooManyFramesError extends Error {
  constructor(public frames: number) {
    super(`This image has ${frames} different frames; at most ${MAX_OCR_FRAMES} can be checked here.`);
    this.name = 'TooManyFramesError';
  }
}

/**
 * Burned-in text from every frame. Frames whose pixels are identical to one
 * already read are skipped (same pixels, same text); every other frame is
 * read, because an overlay can appear on any frame. A file with more than
 * MAX_OCR_FRAMES distinct frames cannot be fully checked in the browser and
 * throws TooManyFramesError (the caller blocks release): checking a sample of
 * frames is never treated as a complete check.
 */
export async function readBurnedInTextFrames(
  info: PixelInfo,
  onProgress?: (done: number, total: number) => void
): Promise<OcrLine[]> {
  const distinct: number[] = [];
  const hashes = new Set<string>();
  for (let f = 0; f < info.frames; f++) {
    const h = frameHash(info, f);
    if (hashes.has(h)) continue;
    hashes.add(h);
    distinct.push(f);
  }
  if (distinct.length > MAX_OCR_FRAMES) throw new TooManyFramesError(distinct.length);
  const out: OcrLine[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < distinct.length; i++) {
    onProgress?.(i, distinct.length);
    for (const line of await readBurnedInText(info, distinct[i])) {
      const key = line.text.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;
}

/** FNV-1a over a frame's bytes, plus its length (exact-duplicate test only). */
function frameHash(info: PixelInfo, f: number): string {
  const start = f * info.frameBytes;
  const end = Math.min(start + info.frameBytes, info.value.length);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = start; i < end; i++) {
    h1 = Math.imul(h1 ^ info.value[i], 0x01000193);
    h2 = Math.imul(h2 ^ info.value[i], 0x5bd1e995);
  }
  return `${end - start}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}
