/**
 * Bundled entry for scripts/benchmark.mjs: runs the app's rule engine on one
 * document and scores it against gold identifier spans.
 */
import { detect, type Span } from '@/engine/detect';

export type Mode = 'rules' | 'model' | 'combined' | 'combined+possible';

let pipe: unknown = null;
/** Load the default name model through the app's own code (Node, onnxruntime). */
export async function loadModel(cacheDir: string): Promise<void> {
  const tx = await import('@xenova/transformers');
  tx.env.cacheDir = cacheDir;
  const { loadNerPipeline } = await import('@/engine/ner');
  pipe = await loadNerPipeline('multilingual');
}
/** Name-model spans for a text, exactly as the app produces them. */
export async function modelSpans(text: string): Promise<Span[]> {
  const { nerOnText } = await import('@/engine/ner');
  return nerOnText(pipe as never, text, { model: 'multilingual' });
}

export type GoldClass = 'direct' | 'quasi' | 'clinical' | 'ignore';

export interface Gold {
  start: number;
  end: number;
  label: string;
  cls: GoldClass;
}

export interface DocScore {
  gold: Array<Gold & { status: 'hidden' | 'partial' | 'missed'; text: string }>;
  /** Detected spans that touch no gold identifier at all. */
  extra: Array<{ label: string; text: string }>;
  /** Detected spans that cover gold clinical content (diagnosis, drug…). */
  clinicalHit: Array<{ label: string; text: string; goldLabel: string }>;
  /** Possible names offered for review (not hidden). */
  offered: number;
  ms: number;
  /** Gold identifiers whose exact span (trimmed) is one detected span. */
  exact: number;
  /** Detected spans, and those touching a gold identifier (precision). */
  predicted: number;
  predictedTrue: number;
}

const ALNUM = /[\p{L}\p{N}]/u;

export function scoreDoc(text: string, gold: Gold[], ner: Span[] = [], mode: Mode = 'rules'): DocScore {
  const t0 = performance.now();
  const det = detect(text, mode === 'rules' ? [] : ner);
  const ms = performance.now() - t0;
  const confidentNer = ner.filter((s) => (s.confidence ?? 1) >= 0.85);
  const found: Span[] =
    mode === 'model'
      ? confidentNer
      : mode === 'combined+possible'
        ? [...det.spans, ...det.quasiSpans, ...(det.uncertainSpans ?? [])]
        : [...det.spans, ...det.quasiSpans];
  const covered = new Uint8Array(text.length);
  for (const s of found) covered.fill(1, Math.max(0, s.start), Math.min(text.length, s.end));

  const scored = gold.map((g) => {
    let need = 0;
    let got = 0;
    for (let i = g.start; i < g.end; i++) {
      if (!ALNUM.test(text[i])) continue;
      need++;
      if (covered[i]) got++;
    }
    const status: 'hidden' | 'partial' | 'missed' =
      need === 0 || got === need ? 'hidden' : got > 0 ? 'partial' : 'missed';
    return { ...g, status, text: text.slice(g.start, g.end) };
  });

  const ids = gold.filter((g) => g.cls === 'direct' || g.cls === 'quasi');
  const clinical = gold.filter((g) => g.cls === 'clinical');
  const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
    a.start < b.end && b.start < a.end;
  const extra: DocScore['extra'] = [];
  const clinicalHit: DocScore['clinicalHit'] = [];
  for (const s of found) {
    if (ids.some((g) => overlaps(s, g)) || gold.some((g) => g.cls === 'ignore' && overlaps(s, g))) continue;
    const c = clinical.find((g) => overlaps(s, g));
    if (c) clinicalHit.push({ label: s.label, text: text.slice(s.start, s.end), goldLabel: c.label });
    else extra.push({ label: s.label, text: text.slice(s.start, s.end) });
  }
  const trim = (a: number, b: number) => {
    while (a < b && !ALNUM.test(text[a])) a++;
    while (b > a && !ALNUM.test(text[b - 1])) b--;
    return a + ':' + b;
  };
  const foundKeys = new Set(found.map((s) => trim(s.captureStart ?? s.start, s.captureEnd ?? s.end)));
  const exact = ids.filter((g) => foundKeys.has(trim(g.start, g.end))).length;
  const predictedTrue = found.filter((s) => gold.some((g) => g.cls !== 'clinical' && overlaps(s, g))).length;
  return {
    gold: scored,
    extra,
    clinicalHit,
    offered: det.uncertainSpans?.length ?? 0,
    ms,
    exact,
    predicted: found.length,
    predictedTrue,
  };
}
