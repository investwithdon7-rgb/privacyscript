/**
 * Reproduction of the PDF overlay defect (engine 0.2.0) with synthetic
 * canaries only. The old typed-PDF path drew a box over each identifier but
 * left the original text, and the original metadata, inside the file.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { PdfIngest } from '@/formats/pdf-typed';

const CANARY = 'Zqxwarden Plumtree';
const META = 'Zqxmeta Titlecanary';

export async function makeCanaryPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText(`Patient: ${CANARY}`, { x: 72, y: 760, size: 12, font });
  page.drawText('Diagnosis: type 2 diabetes, metformin 500 mg.', { x: 72, y: 730, size: 12, font });
  doc.setTitle(META);
  doc.setAuthor(META);
  return doc.save();
}

/** Read a PDF the way any viewer's "copy text" does. */
export async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  let text = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    text += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
  }
  return text;
}

/** Same shape ingestPdf builds, read with the Node build of pdf.js. */
export async function ingestForTest(bytes: Uint8Array): Promise<PdfIngest> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const pages: PdfIngest['pages'] = [];
  const globalMap: PdfIngest['globalMap'] = [];
  let fullText = '';
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = (tc.items as any[]).filter((it) => 'str' in it).map((it) => ({
      str: it.str as string, transform: it.transform as number[], width: it.width as number, height: it.height as number, eol: Boolean(it.hasEOL),
    }));
    let text = '';
    const charMap: PdfIngest['pages'][number]['charMap'] = [];
    items.forEach((it, idx) => {
      for (let c = 0; c <= it.str.length; c++) charMap.push({ itemIdx: idx, offsetInItem: c });
      text += it.str + (it.eol ? '\n' : ' ');
    });
    pages.push({ pageIndex: n - 1, text, charMap, items, width: vp.width, height: vp.height });
    for (let k = 0; k < text.length + 2; k++) globalMap.push({ pageIndex: n - 1, offsetInPage: k });
    fullText += text + '\n\n';
  }
  return { pages, fullText, globalMap, originalBytes: bytes.slice().buffer, dominantFontFamily: 'sans' };
}

describe('old typed-PDF overlay (engine 0.2.0)', () => {
  it('leaves the original text and metadata in the file', async () => {
    const { unsafeLegacyOverlayPdf: reconstructPdf } = await import('@/formats/pdf-typed');
    const src = await makeCanaryPdf();
    const ingest = await ingestForTest(src);
    const start = ingest.fullText.indexOf(CANARY);
    expect(start).toBeGreaterThan(-1);
    const out = await reconstructPdf(ingest, [
      { pageIndex: 0, start, end: start + CANARY.length, replacement: '[NAME-0001]' },
    ]);
    const text = await pdfText(out);
    expect(text).toContain('[NAME-0001]'); // the replacement is drawn…
    expect(text).toContain(CANARY); // …but the original is still there
    const loaded = await PDFDocument.load(out);
    expect(loaded.getTitle()).toBe(META);
  });
});

const PNG_1PX = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0)
);

describe('safe PDF output', () => {
  it('the final-file check rejects the old overlay output', async () => {
    const { unsafeLegacyOverlayPdf: reconstructPdf } = await import('@/formats/pdf-typed');
    const { verifyFinalPdf } = await import('@/formats/pdf-safe');
    const src = await makeCanaryPdf();
    const ingest = await ingestForTest(src);
    const start = ingest.fullText.indexOf(CANARY);
    const old = await reconstructPdf(ingest, [
      { pageIndex: 0, start, end: start + CANARY.length, replacement: '[NAME-0001]' },
    ]);
    const check = await verifyFinalPdf(old, { pageCount: 1, originals: [CANARY] });
    expect(check.passed).toBe(false);
    expect(check.problems.join(' ')).toMatch(/still in the PDF's text/);
    expect(check.problems.join(' ')).toMatch(/document detail/);
    expect(check.problems.join(' ')).not.toContain('Zqx'); // problems never quote originals
  });

  it('a PDF made only of page pictures passes and carries nothing else', async () => {
    const { assembleImagePdf, verifyFinalPdf } = await import('@/formats/pdf-safe');
    const out = await assembleImagePdf([
      { widthPt: 595, heightPt: 842, bytes: PNG_1PX, kind: 'png' },
      { widthPt: 842, heightPt: 595, bytes: PNG_1PX, kind: 'png' },
    ]);
    const check = await verifyFinalPdf(out, { pageCount: 2, originals: [CANARY] });
    expect(check.problems).toEqual([]);
    expect(await pdfText(out)).toBe('\n\n');
    const loaded = await PDFDocument.load(out, { updateMetadata: false });
    expect(loaded.getTitle()).toBeUndefined();
    expect(loaded.getAuthor()).toBeUndefined();
  });

  it('a wrong page count blocks', async () => {
    const { assembleImagePdf, verifyFinalPdf } = await import('@/formats/pdf-safe');
    const out = await assembleImagePdf([{ widthPt: 100, heightPt: 100, bytes: PNG_1PX, kind: 'png' }]);
    expect((await verifyFinalPdf(out, { pageCount: 2, originals: [] })).passed).toBe(false);
  });

  it('places a box over exactly the identifier run, padded, never skipping silently', async () => {
    const { typedMasks, UnplacedRedactionError } = await import('@/formats/pdf-safe');
    const ingest = await ingestForTest(await makeCanaryPdf());
    const start = ingest.fullText.indexOf(CANARY);
    const masks = typedMasks(ingest, [{ start, end: start + CANARY.length, replacement: '[NAME-0001]' }]);
    expect(masks).toHaveLength(1);
    const xs = (masks[0] as import("@/formats/pdf-safe").PdfMask).quad.map((p: number[]) => p[0]);
    const ys = (masks[0] as import("@/formats/pdf-safe").PdfMask).quad.map((p: number[]) => p[1]);
    // "Patient: " is drawn from x=72 at 12pt; the name starts well right of it.
    expect(Math.min(...xs)).toBeGreaterThan(100);
    expect(Math.min(...ys)).toBeLessThan(760); // covers descenders below the baseline
    expect(Math.max(...ys)).toBeGreaterThan(768); // and capitals above it
    expect(() =>
      typedMasks({ ...ingest, globalMap: [] }, [{ start, end: start + 5, replacement: 'x' }])
    ).toThrow(UnplacedRedactionError);
  });

  it('reads a removed detail back from OCR text, ignoring the replacement', async () => {
    const { stillReadable, normaliseForMatch: n } = await import('@/formats/pdf-safe');
    expect(stillReadable('Anna Zqxwarden', n('[NAME-1A2B] Zqxwar'), '[NAME-1A2B]')).toBe(false);
    expect(stillReadable('Anna Zqxwarden', n('[NAME-1A2B] zqxwarden'), '[NAME-1A2B]')).toBe(true);
    expect(stillReadable('943 476 5919', n('[NHS-01] 943 476 5919'), '[NHS-01]')).toBe(true);
    expect(stillReadable('Anna Zqxwarden', n('[Person 1]'), '[Person 1]')).toBe(false);
    // A word shared with the replacement is not a leak.
    expect(stillReadable('Person Zqx', n('[Person 1]'), '[Person 1]')).toBe(false);
  });
});

describe('cleaned text layer', () => {
  it('holds only the cleaned text, and the final check accepts it', async () => {
    const { typedTextRuns, assembleImagePdf, verifyFinalPdf } = await import('@/formats/pdf-safe');
    const { runRules } = await import('@/engine/detect');
    const ingest = await ingestForTest(await makeCanaryPdf());
    const start = ingest.fullText.indexOf(CANARY);
    const runs = typedTextRuns(ingest, [{ start, end: start + CANARY.length, replacement: '[NAME-0001]' }]);
    const joined = runs.map((r) => r.text).join(' ');
    expect(joined).toContain('[NAME-0001]');
    expect(joined).toContain('metformin');
    expect(joined).not.toContain('Zqx');
    const out = await assembleImagePdf([
      {
        widthPt: 595,
        heightPt: 842,
        bytes: PNG_1PX,
        kind: 'png',
        text: runs.map((r, i) => ({ text: r.text, x: 72, y: 760 - i * 20, size: 12, angle: 0, width: 400 })),
      },
    ]);
    const text = await pdfText(out);
    expect(text).toContain('[NAME-0001]');
    expect(text).not.toContain('Zqx');
    const ok = await verifyFinalPdf(out, {
      pageCount: 1,
      originals: [CANARY],
      textLayer: true,
      replacements: ['[NAME-0001]'],
      findIdentifiers: (t) => runRules(t).filter((s) => s.category !== 'QUASI'),
    });
    expect(ok.problems).toEqual([]);
  });

  it('blocks a text layer that still holds a removed detail or a new identifier', async () => {
    const { assembleImagePdf, verifyFinalPdf } = await import('@/formats/pdf-safe');
    const { runRules } = await import('@/engine/detect');
    const out = await assembleImagePdf([
      {
        widthPt: 595,
        heightPt: 842,
        bytes: PNG_1PX,
        kind: 'png',
        text: [
          { text: 'Patient Zqxwarden Plumtree', x: 72, y: 700, size: 12, angle: 0, width: 300 },
          { text: 'Call 07700 900123', x: 72, y: 680, size: 12, angle: 0, width: 300 },
        ],
      },
    ]);
    const check = await verifyFinalPdf(out, {
      pageCount: 1,
      originals: [CANARY],
      textLayer: true,
      replacements: [],
      findIdentifiers: (t) => runRules(t).filter((s) => s.category !== 'QUASI'),
    });
    expect(check.passed).toBe(false);
    expect(check.problems.join(' ')).toMatch(/still in the PDF's text/);
    expect(check.problems.join(' ')).toMatch(/text layer/);
  });

  it('rejects an embedded font even with a text layer', async () => {
    const { verifyFinalPdf } = await import('@/formats/pdf-safe');
    // The canary PDF embeds a standard font, but also has title/author and real text.
    const check = await verifyFinalPdf(await makeCanaryPdf(), { pageCount: 1, originals: [CANARY], textLayer: true });
    expect(check.passed).toBe(false);
  });
});

describe('text read from pictures on typed pages', () => {
  it('joins the page text, gets boxes from OCR word positions, and cleans the text layer', async () => {
    const { withPictureText } = await import('@/formats/pdf-typed');
    const { typedMasks, typedTextRuns } = await import('@/formats/pdf-safe');
    const ingest = await ingestForTest(await makeCanaryPdf());
    const words = [
      { text: 'Stamp:', bbox: { x0: 100, y0: 900, x1: 220, y1: 940 }, confidence: 90 },
      { text: 'Zqxpicture', bbox: { x0: 240, y0: 900, x1: 440, y1: 940 }, confidence: 90 },
      { text: 'Canary', bbox: { x0: 460, y0: 900, x1: 580, y1: 940 }, confidence: 90 },
    ];
    const pic = { pageIndex: 0, text: 'Stamp: Zqxpicture Canary', words, width: 595, height: 842, ocrDpi: 250, confidence: 90 };
    const withPics = withPictureText(ingest, new Map([[0, pic]]));
    const start = withPics.fullText.indexOf('Zqxpicture Canary');
    expect(start).toBeGreaterThan(withPics.fullText.indexOf('metformin'));
    const target = { start, end: start + 'Zqxpicture Canary'.length, replacement: '[NAME-0002]' };
    const masks = typedMasks(withPics, [target]);
    expect(masks).toHaveLength(1);
    const m = masks[0] as import('@/formats/pdf-safe').ScannedPixelMask;
    expect(m.dpi).toBe(250);
    expect(m.box.x0).toBeLessThan(240);
    expect(m.box.x1).toBeGreaterThan(580);
    const runs = typedTextRuns(withPics, [target]);
    const all = runs.map((r) => r.text).join(' ');
    expect(all).toContain('[NAME-0002]');
    expect(all).not.toContain('Zqxpicture');
    expect(all).toContain('Stamp:');
  });

  it('takes boxed words out of the text layer', async () => {
    const { scrubRuns } = await import('@/formats/pdf-safe');
    const vp = { width: 595, height: 842, convertToViewportPoint: (x: number, y: number) => [x, 842 - y] };
    const runs = [{ pageIndex: 0, box: { x0: 0, y0: 0, x1: 300, y1: 40 }, dpi: 72, text: 'Call 07700 900999 today' }];
    const boxed = [{ pageIndex: 0, box: { x0: 50, y0: 0, x1: 200, y1: 40 }, dpi: 72, replacement: '[REMOVED]', original: '07700 900999' }];
    expect(scrubRuns(runs, boxed, [vp])[0].text).toBe('Call [REMOVED] today');
  });
});

describe('compressed page pictures', () => {
  it('embeds pre-compressed grey pixels as an image the final check accepts', async () => {
    const { deflateSync } = await import('node:zlib');
    const { assembleImagePdf, verifyFinalPdf } = await import('@/formats/pdf-safe');
    const px = new Uint8Array(40 * 20).fill(255);
    const out = await assembleImagePdf([
      { widthPt: 200, heightPt: 100, bytes: new Uint8Array(deflateSync(px)), kind: 'flate', pixelWidth: 40, pixelHeight: 20, gray: true },
    ]);
    expect((await verifyFinalPdf(out, { pageCount: 1, originals: [] })).problems).toEqual([]);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: out }).promise;
    const ops = await (await doc.getPage(1)).getOperatorList();
    expect(ops.fnArray).toContain(pdfjs.OPS.paintImageXObject);
  });
});

describe('text layer for partly removed OCR words', () => {
  it('drops the whole word, as its box hides the whole word in the picture', async () => {
    const { scannedTextRuns } = await import('@/formats/pdf-safe');
    const bb = { x0: 0, y0: 0, x1: 10, y1: 10 };
    const text = 'DNI 12345678Z ok';
    const ingest = {
      pages: [{ pageIndex: 0, text, words: [{ text: 'DNI', bbox: bb, confidence: 90 }, { text: '12345678Z', bbox: bb, confidence: 90 }, { text: 'ok', bbox: bb, confidence: 90 }], width: 1, height: 1, ocrDpi: 200, confidence: 90 }],
      fullText: text + '\n\n',
      globalMap: Array.from({ length: text.length + 2 }, (_, k) => ({ pageIndex: 0, offsetInPage: k })),
      originalBytes: new ArrayBuffer(0),
    };
    // A detection that covers only part of the OCR word "12345678Z".
    const runs = scannedTextRuns(ingest as never, [{ start: 4, end: 9, replacement: '[X-1]' }]);
    expect(runs.map((r) => r.text)).toEqual(['DNI', '[X-1]', 'ok']);
  });
});

describe('read-back word matching', () => {
  it('treats OCR slips of a removed word as the same word, never numbers or short words', async () => {
    const { nearlySame } = await import('@/formats/pdf-safe');
    expect(nearlySame('zqxwardette', 'zqxwardettc')).toBe(true);
    expect(nearlySame('zqxwardette', 'zgxwardete')).toBe(true);
    expect(nearlySame('plumtree', 'plumtrec')).toBe(true);
    expect(nearlySame('plumtree', 'plumbing')).toBe(false);
    expect(nearlySame('anna', 'anne')).toBe(false);
    expect(nearlySame('123456', '123457')).toBe(false);
  });

  it('only counts bracketed codes as our own, never plain capitals', async () => {
    const { isOwnToken } = await import('@/formats/pdf-safe');
    expect(isOwnToken('[NAME-3F7A91B2]')).toBe(true);
    expect(isOwnToken('[REMOVED]')).toBe(true);
    expect(isOwnToken('SMITH')).toBe(false);
    expect(isOwnToken('Zqxwardette')).toBe(false);
  });
});
