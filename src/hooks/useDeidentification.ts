'use client';

import { detect, type Span } from '@/engine/detect';
import { getNerStatus, modelsFor, NER_MODELS, NerCancelledError, runClinicalNER } from '@/engine/ner';
import { ruleCoveredLeaves, runNerOnLeaves } from '@/engine/ner-leaves';
import { currentWordList, wordListSpans } from '@/engine/wordlist';
import { surrogateRegistry } from '@/engine/surrogate';
import { replaceSpans, type ReplacementResult } from '@/engine/replace';
import { assessRisk, type RiskAssessment } from '@/engine/risk';
import { validate } from '@/engine/validate';
import { buildAuditLog } from '@/engine/output';
import { detectFormat, IMAGE_EXTENSIONS, readFileAsText, type RecordFormat } from '@/engine/ingest';
import { parseFhir, reconstructFhir, forcedLabelForFhirPath } from '@/formats/fhir';
import { parseHL7, reconstructHL7, forcedLabelForHl7Leaf, type HL7Leaf } from '@/formats/hl7';
import type { DocxIngestResult } from '@/formats/docx';
import type { PdfIngest } from '@/formats/pdf-typed';
import type { CsvIngest, CsvLeaf } from '@/formats/csv';
import type { DicomIngest, DicomRebuildResult, PixelBox } from '@/formats/dicom';
import type { OcrLine } from '@/formats/dicom-ocr';
import type { ImageFinding, ImageIngest } from '@/formats/image';
import type { IdentifierLabel } from '@/lib/identifiers';
import type { ScannedPdfIngest, ScanProgress } from '@/formats/pdf-scanned';
import { generateSessionSecret } from '@/engine/crypto';
import {
  COMPLIANCE_PROFILES,
  K_ANONYMITY_THRESHOLD,
  type ComplianceProfileId,
  type Mode,
} from '@/lib/constants';
import {
  assessCompliance,
  type ComplianceJurisdiction,
} from '@/engine/compliance';
import { getSession, updateSession } from '@/state/session';
import { assessScriptCoverage } from '@/engine/script-coverage';
import {
  analyseTranscript,
  contextualFlags,
  detectTranscript,
  nameMentionSpans,
  passageSpan,
  transcriptLabeller,
  type TranscriptState,
} from '@/engine/transcript';
import {
  applyPlans,
  detectPlatform,
  GENERALISER_LABELS,
  ROLE_LABELS,
  displayName,
  measureRisk,
  questionRow,
  suggestPlans,
  usesEngineOutput,
  type ApplyResult,
  type TabularRisk,
  type TabularState,
} from '@/engine/tabular';

/**
 * Non-printable U+001F UNIT SEPARATOR. Used as the leaf delimiter when we
 * synthesise a flat text body from a structured input. No regex rule in the
 * catalogue matches across this character, so spans cannot leak between
 * leaves.
 */
const LEAF_DELIM = '\u001F';

/**
 * Build forced detection spans from structural knowledge of the source format.
 * Structured formats tell us outright which leaves are names/addresses (FHIR
 * paths, HL7 field positions, CSV headers) — those leaves are redacted even
 * when regex and NER produce no evidence. Offsets are computed against the
 * LEAF_DELIM-joined text the detect stage runs on.
 */
/** Leaves of a structured input, kept for name detection (runNerOnLeaves). */
interface LeafInfo {
  values: string[] | null;
  /** Leaves whose whole value is already a forced identifier. */
  forced: Set<number>;
}

function buildForcedSpans(
  leaves: LeafInfo,
  values: string[],
  labelForIndex: (i: number) => IdentifierLabel | null
): Span[] {
  const spans: Span[] = [];
  let offset = 0;
  leaves.values = values;
  values.forEach((v, i) => {
    const label = labelForIndex(i);
    if (label && v.trim().length > 0) {
      leaves.forced.add(i);
      spans.push({
        start: offset,
        end: offset + v.length,
        text: v,
        label,
        category: 'HIPAA',
        source: 'rule',
        confidence: 1,
      });
    }
    offset += v.length + LEAF_DELIM.length;
  });
  return spans;
}

/**
 * Burned-in text often repeats the patient's name in another order or only
 * in part ("Zqxframe Plumtree" for PN "Plumtree^Zqxframe"). Every part of
 * every person-name header value (2+ letters) is hidden wherever it appears
 * in the text read from the pixels.
 */
function burnedNameParts(dicom: DicomWithOcr, values: string[], nearlySame: (a: string, b: string) => boolean): Span[] {
  const parts = new Set<string>();
  for (const l of dicom.leaves) {
    if (l.label !== 'NAME') continue;
    for (const p of l.value.split(/[\^=\s,]+/)) if (/\p{L}{2,}/u.test(p) && p.length >= 2) parts.add(p.toLowerCase());
  }
  if (parts.size === 0) return [];
  const spans: Span[] = [];
  let offset = 0;
  values.forEach((v, i) => {
    if (i >= dicom.leaves.length) {
      // An OCR line: find each name part as a whole word.
      for (const m of v.matchAll(/\p{L}[\p{L}'-]*/gu)) {
        const w = m[0].toLowerCase();
        // Exact, or with an OCR slip or two (pixel text is often misread).
        if (m.index === undefined || !(parts.has(w) || [...parts].some((p) => nearlySame(w, p)))) continue;
        const start = offset + m.index;
        spans.push({ start, end: start + m[0].length, text: m[0], label: 'NAME', category: 'HIPAA', source: 'rule', confidence: 1 });
      }
    }
    offset += v.length + LEAF_DELIM.length;
  });
  return spans;
}

/**
 * Run the ingest + detect stages for a staged file. Pipeline is split here so
 * the user can review quasi-identifiers on Screen 2 before stages 3-6 run.
 */
export async function ingestAndDetect(file: File): Promise<void> {
  updateSession({ error: null, stageIndex: 0 });
  try {
    const format = detectInitialFormat(file);

    // Stage 1: INGEST
    // Re-detect format now that we can read a content preview.
    // (detectInitialFormat returns a fast extension-only guess so the process
    //  page can render immediately; we confirm the real format here before
    //  the switch.)
    const confirmedFormat = await confirmFormat(file, format);

    let text: string;
    let parsedOriginal: unknown = null;
    let sourceBytes: ArrayBuffer | null = null;
    let forcedSpans: Span[] = [];
    const leafInfo: LeafInfo = { values: null, forced: new Set() };
    // The typed-PDF case can re-route to the scanned pipeline; the format the
    // rest of the pipeline sees (output reconstruction switches on it!) must
    // reflect that, not the pre-ingest guess.
    let effectiveFormat: RecordFormat = confirmedFormat;

    switch (confirmedFormat) {
      case 'FHIR_R4': {
        const raw = await readFileAsText(file);
        const { resource, leaves, ndjson } = parseFhir(raw);
        parsedOriginal = { resource, leaves, ndjson };
        text = leaves.map((l) => l.value).join(LEAF_DELIM);
        forcedSpans = buildForcedSpans(
          leafInfo,
          leaves.map((l) => l.value),
          (i) => forcedLabelForFhirPath(leaves[i].path)
        );
        break;
      }
      case 'HL7_V2': {
        const raw = await readFileAsText(file);
        const { doc, leaves } = parseHL7(raw);
        parsedOriginal = { doc, leaves };
        text = leaves.map((l) => l.value).join(LEAF_DELIM);
        forcedSpans = buildForcedSpans(
          leafInfo,
          leaves.map((l) => l.value),
          (i) => forcedLabelForHl7Leaf(doc, leaves[i])
        );
        break;
      }
      case 'TEXT': {
        text = await readFileAsText(file);
        break;
      }
      case 'DOCX': {
        sourceBytes = await file.arrayBuffer();
        const { ingestDocx } = await import('@/formats/docx');
        const docxResult = await ingestDocx(sourceBytes);
        parsedOriginal = docxResult;
        text = docxResult.text;
        break;
      }
      case 'PDF_TYPED': {
        sourceBytes = await file.arrayBuffer();
        const { ingestPdf } = await import('@/formats/pdf-typed');
        const typedResult = await ingestPdf(sourceBytes);

        // Heuristic: scanned PDFs return very little text per page.
        // A document is treated as scanned when:
        //   - it has pages, AND
        //   - average chars/page < 60  (almost no text layer on average), AND
        //   - max chars on any single page < 120 (no page has meaningful text)
        // A pure image scan extracts ZERO text — that is the strongest scan
        // signal of all, so no minimum-content guard: requiring some text
        // used to route all-image PDFs down the typed path, producing an
        // empty document with 0 identifiers detected.
        const textLengths = typedResult.pages.map((p) => p.text.trim().length);
        const avgPerPage =
          typedResult.pages.length === 0
            ? 0
            : textLengths.reduce((s, l) => s + l, 0) / typedResult.pages.length;
        const maxPerPage = textLengths.reduce((m, l) => Math.max(m, l), 0);

        if (typedResult.pages.length > 0 && avgPerPage < 60 && maxPerPage < 120) {
          // Treat as scanned.
          const onProg = (p: ScanProgress) => {
            updateSession({
              scanProgress: p,
            });
          };
          const { result: scanned } = await scanWithLanguage(sourceBytes, onProg);
          parsedOriginal = scanned;
        updateSession({
          pictureReviewPages: scanned.pages.filter((pg) => pg.confidence < 60).map((pg) => pg.pageIndex + 1),
          pictureReviewAck: false,
        });
          text = scanned.fullText;
          effectiveFormat = 'PDF_SCANNED';
        } else {
          // Pictures, stamps and shapes on typed pages: read them with OCR so
          // their words go through detection and review like the text layer.
          const { readPdfPictures } = await import('@/formats/pdf-pictures');
          const { recogniseCanvas, setOcrLanguages } = await import('@/formats/pdf-scanned');
          const { planOcrLanguages } = await import('@/engine/ocr-languages');
          const plan = planOcrLanguages(getSession().ocrChoice, typedResult.fullText);
          setOcrLanguages(plan.codes);
          updateSession({ ocrPlan: plan });
          const { withPictureText } = await import('@/formats/pdf-typed');
          const { read, uncertainPages } = await readPdfPictures(typedResult, recogniseCanvas, {
            signal: newPdfSignal(),
            onProgress: (p) =>
              updateSession({
                scanProgress: {
                  pagesDone: p.page - 1,
                  pagesTotal: p.pages,
                  currentPage: p.page,
                  message: `Looking for text in pictures, page ${p.page} of ${p.pages}`,
                },
              }),
          });
          updateSession({ scanProgress: null });
          updateSession({ pictureReviewPages: uncertainPages, pictureReviewAck: false });
          const withPictures = withPictureText(typedResult, read);
          parsedOriginal = withPictures;
          text = withPictures.fullText;
        }
        break;
      }
      case 'CSV': {
        const ext = file.name.split('.').pop()?.toLowerCase();
        // SPSS variable labels act as question text for column suggestions.
        let questions: Record<string, string> = {};
        let raw: string;
        if (ext === 'xlsx') {
          raw = await (await import('@/formats/xlsx')).xlsxToCsv(await file.arrayBuffer());
        } else if (ext === 'sav') {
          const sav = (await import('@/formats/sav')).readSav(await file.arrayBuffer());
          raw = sav.csv;
          questions = sav.labels;
        } else {
          raw = await readFileAsText(file);
        }
        const { parseCsv, forcedLabelForCsvColumn } = await import('@/formats/csv');
        const csv = parseCsv(raw);
        parsedOriginal = csv;
        updateSession({ tabular: buildTabularState(csv, getSession().mode ?? 'PSEUDONYMISE', questions) });
        text = csv.leaves.map((l) => l.value).join(LEAF_DELIM);
        forcedSpans = buildForcedSpans(
          leafInfo,
          csv.leaves.map((l) => l.value),
          (i) => forcedLabelForCsvColumn(csv.leaves[i].column)
        );
        break;
      }
      case 'PDF_SCANNED': {
        // Direct route — user uploaded a known scanned PDF or the typed path
        // detected one and re-routed (handled above).
        sourceBytes = await file.arrayBuffer();
        const onProg = (p: ScanProgress) => {
          updateSession({ scanProgress: p });
        };
        const { result: scanned } = await scanWithLanguage(sourceBytes, onProg);
        parsedOriginal = scanned;
        updateSession({
          pictureReviewPages: scanned.pages.filter((pg) => pg.confidence < 60).map((pg) => pg.pageIndex + 1),
          pictureReviewAck: false,
        });
        text = scanned.fullText;
        break;
      }
      case 'DICOM': {
        // Header values the span engine reads (names, IDs, free text) become
        // leaves, like FHIR. UIDs, dates and removals are applied by the DICOM
        // profile itself when the file is rebuilt (formats/dicom.ts).
        sourceBytes = await file.arrayBuffer();
        const { ingestDicom, nativePixels, encapsulatedFrames, BROWSER_DECODABLE_TS } = await import('@/formats/dicom');
        const dicom: DicomWithOcr = { ...(await ingestDicom(sourceBytes)), ocrLines: [] };
        // Text burned into the picture: read it so it goes through the same
        // review as every other field. Uncompressed images are read directly;
        // baseline JPEG is decoded by the browser itself. Every distinct frame is read.
        const burned = dicom.burnedIn === 'YES' || dicom.burnedIn === 'LIKELY';
        dicom.pixelCheck = burned ? 'unreadable' : 'not-needed';
        if (burned && typeof document !== 'undefined') {
          try {
            const ocr = await import('@/formats/dicom-ocr');
            let pixels = nativePixels(dicom.file);
            if (!pixels && BROWSER_DECODABLE_TS.has(dicom.file.transferSyntax)) {
              const frames = encapsulatedFrames(dicom.file);
              const samplesEl = dicom.file.dataset.find((e) => e.tag === 0x00280002)?.value;
              const samples: 1 | 3 = samplesEl?.[0] === 3 ? 3 : 1;
              if (frames?.length) {
                pixels = await ocr.decodeJpegFrames(frames, samples);
                dicom.jpegSamples = samples;
              }
            }
            if (pixels) {
              // Every distinct frame is read; a sample is never a full check.
              dicom.ocrLines = await ocr.readBurnedInTextFrames(pixels, (done, total) =>
                updateSession({
                  scanProgress: {
                    pagesDone: done,
                    pagesTotal: total,
                    currentPage: done + 1,
                    message: `Reading text burned into frame ${done + 1} of ${total}`,
                  },
                })
              );
              updateSession({ scanProgress: null });
              dicom.pixelCheck = 'checked';
            }
          } catch (e) {
            updateSession({ scanProgress: null });
            dicom.ocrLines = []; // OCR failed: the pixels stay unverified (export blocked)
            dicom.pixelCheck = (e as Error)?.name === 'TooManyFramesError' || /different frames/.test(String((e as Error)?.message)) ? 'too-many' : 'unreadable';
          }
        }
        parsedOriginal = dicom;
        const values = [...dicom.leaves.map((l) => l.value), ...dicom.ocrLines.map((l) => l.text)];
        text = values.join(LEAF_DELIM);
        forcedSpans = buildForcedSpans(leafInfo, values, (i) => dicom.leaves[i]?.label ?? null);
        const { nearlySame } = await import('@/formats/pdf-safe');
        forcedSpans = [...forcedSpans, ...burnedNameParts(dicom, values, nearlySame)];
        break;
      }
      case 'IMAGE': {
        // Photo metadata: every block is removed on output; the values are
        // shown for review and forced so they count as found.
        sourceBytes = await file.arrayBuffer();
        const { ingestImage } = await import('@/formats/image');
        const img = ingestImage(sourceBytes);
        // Faces (HIPAA identifier 17), with the small bundled model.
        if (typeof document !== 'undefined') {
          try {
            const { detectFaces } = await import('@/formats/faces');
            img.faces = await detectFaces(await createImageBitmap(new Blob([sourceBytes])));
          } catch {
            img.faces = undefined; // could not check: the user is still asked to look
          }
        }
        parsedOriginal = img;
        const values = img.findings.map((f) => f.value || f.field);
        text = values.join(LEAF_DELIM);
        forcedSpans = buildForcedSpans(leafInfo, values, (i) => imageFindingLabel(img.findings[i]));
        // Every field is removed whatever it says: no need for the name model
        // to ask about "Apple" (the camera make).
        values.forEach((_, i) => leafInfo.forced.add(i));
        break;
      }
      default:
        throw new Error(`Unknown format for ${file.name}.`);
    }

    updateSession({
      filename: file.name,
      format: effectiveFormat,
      originalText: text,
      originalSize: file.size,
      parsedOriginal,
      sourceBytes,
      stageIndex: 1,
    });

    // Interview / focus-group transcripts (plain text, captions, Word).
    const transcriptInfo =
      effectiveFormat === 'TEXT' || effectiveFormat === 'DOCX' ? analyseTranscript(text) : null;

    // Stage 2: DETECT
    // Forced spans (structural PII from FHIR paths / HL7 fields / CSV headers)
    // carry confidence 1, so they always land in the auto-accepted bucket.
    // The model reads only what people wrote or said: caption timings, cue
    // IDs and speaker labels are masked (speakers are handled by rules).
    const nerModels = modelsFor(text);
    updateSession({ nerModels: nerModels.map((m) => NER_MODELS[m].id) });
    // Study word list: terms the user knows identify someone.
    forcedSpans = [...forcedSpans, ...wordListSpans(text, currentWordList())];
    const onNerProgress = (done: number, total: number) =>
      updateSession({ nerProgress: { phase: 'detect', done, total } });
    // Structured inputs: each distinct field value is read once.
    if (leafInfo.values) {
      for (const i of ruleCoveredLeaves(leafInfo.values, LEAF_DELIM.length, text)) leafInfo.forced.add(i);
    }
    const nerSpans = leafInfo.values
      ? await runNerOnLeaves(leafInfo.values, LEAF_DELIM.length, leafInfo.forced, {
          models: nerModels,
          onProgress: onNerProgress,
        })
      : await runClinicalNER(text, {
          models: nerModels,
          skip: transcriptInfo ? [...transcriptInfo.structuralSpans, ...transcriptInfo.labelSpans] : [],
          onProgress: onNerProgress,
        });
    updateSession({ nerProgress: null });
    let detection = transcriptInfo
      ? detectTranscript(text, transcriptInfo, nerSpans, forcedSpans)
      : detect(text, [...nerSpans, ...forcedSpans]);
    // Words in pictures and stamps that could be names the rules and the
    // model do not know: offered once each for review.
    const pics = (parsedOriginal as { pages?: Array<{ text: string; pictures?: { offset: number } }> } | null)?.pages;
    if (effectiveFormat === 'PDF_TYPED' && pics?.some((p) => p.pictures)) {
      const { pictureRanges, pictureWordCandidates } = await import('@/engine/picture-words');
      const extra = pictureWordCandidates(text, pictureRanges(pics), [
        ...detection.spans,
        ...detection.quasiSpans,
        ...detection.uncertainSpans,
      ]);
      if (extra.length) detection = { ...detection, uncertainSpans: [...detection.uncertainSpans, ...extra] };
    }
    let transcript: TranscriptState | null = null;
    if (transcriptInfo) {
      transcript = {
        info: transcriptInfo,
        readable: true,
        flags: contextualFlags(text, transcriptInfo),
        flagDecisions: {},
        confirmed: false,
      };
    }

    // Default-on suppression for quasi-identifiers.
    const autoRedact = new Set<string>();
    const session = getSession();
    const { COMPLIANCE_PROFILES } = await import('@/lib/constants');
    const profile = COMPLIANCE_PROFILES[session.complianceProfile ?? 'GDPR_PSEUDO'];

    if (profile?.suppressAllQuasi) {
      for (const q of detection.quasiSpans) {
        autoRedact.add(q.label);
      }
    } else {
      for (const q of detection.quasiSpans) {
        if (q.label === 'RARE_DISEASE_ICD' && q.rareTier === 'auto') {
          autoRedact.add('RARE_DISEASE_ICD');
        }
      }
    }

    // The detectors are Latin-script only: text they cannot read yields no
    // spans and would look clean. Flag it so output is never emitted silently.
    const scriptWarning = assessScriptCoverage(text);
    const { suggestOrigin } = await import('@/engine/jurisdiction');
    const origin = suggestOrigin(text, [...detection.spans, ...forcedSpans]);

    // Letters, reports and PDFs: sentences that may identify someone without
    // a name (decided by a person before anonymised release).
    const { documentContextFlags } = await import('@/engine/context-risk');
    const freeText = ['TEXT', 'DOCX', 'PDF_TYPED', 'PDF_SCANNED'].includes(effectiveFormat);
    const contextFlags = !transcriptInfo && freeText ? documentContextFlags(text) : [];

    updateSession({
      detection,
      transcript,
      contextFlags,
      contextDecisions: {},
      origin,
      scriptWarning,
      scriptAcknowledged: false,
      quasiToRedact: autoRedact,
      stageIndex: 2,
    });
  } catch (err) {
    // A cancelled run is not an error; the page that cancelled resets itself.
    if (err instanceof NerCancelledError) return;
    updateSession({ error: friendlyReadError(err as Error), nerProgress: null, scanProgress: null });
  }
}

export async function runComplianceCheck(
  file: File,
  jurisdiction: ComplianceJurisdiction
): Promise<void> {
  updateSession({
    mode: null,
    complianceJurisdiction: jurisdiction,
    complianceCheck: null,
    uploadedFile: file,
    filename: file.name,
    format: null,
    originalText: null,
    originalSize: 0,
    detection: null,
    parsedOriginal: null,
    sourceBytes: null,
    scanProgress: null,
    tabular: null,
    transcript: null,
    scriptWarning: null,
    scriptAcknowledged: false,
    quasiConfirmed: false,
    quasiToRedact: new Set(),
    uncertainSpanDecisions: {},
    userAddedSpans: [],
    userDismissedSpanKeys: new Set(),
    replacement: null,
    risk: null,
    validation: null,
    audit: null,
    deidentifiedOutput: null,
    deidentifiedBytes: null,
    error: null,
  });

  await ingestAndDetect(file);

  const s = getSession();
  if (s.error || !s.detection || s.originalText === null) return;

  const complianceCheck = assessCompliance({
    jurisdiction,
    text: s.originalText,
    detection: s.detection,
  });

  updateSession({
    complianceJurisdiction: jurisdiction,
    complianceCheck,
    stageIndex: 2,
  });
}

export async function startDeidentificationFromCompliance(
  mode: Mode
): Promise<void> {
  const s = getSession();
  if (!s.detection || s.originalText === null) return;

  const complianceProfile = profileForComplianceAction(
    s.complianceJurisdiction,
    mode
  );
  const profile = COMPLIANCE_PROFILES[complianceProfile];
  const quasiToRedact = new Set<string>();

  if (profile.suppressAllQuasi || mode === 'ANONYMISE') {
    for (const q of s.detection.quasiSpans) {
      quasiToRedact.add(q.label);
    }
  } else {
    for (const q of s.detection.quasiSpans) {
      if (q.label === 'RARE_DISEASE_ICD' && q.rareTier === 'auto') {
        quasiToRedact.add(q.label);
      }
    }
  }

  // Column suggestions depend on the mode (e.g. date shifting is only offered
  // when pseudonymising), so re-suggest now that the mode is known.
  const tabular =
    s.format === 'CSV' && s.parsedOriginal
      ? buildTabularState(
          s.parsedOriginal as CsvIngest,
          mode,
          Object.fromEntries((s.tabular?.plans ?? []).filter((p) => p.question).map((p) => [p.column, p.question!]))
        )
      : s.tabular;

  updateSession({
    mode,
    complianceProfile,
    tabular,
    quasiToRedact,
    quasiConfirmed: false,
    replacement: null,
    risk: null,
    validation: null,
    audit: null,
    deidentifiedOutput: null,
    deidentifiedBytes: null,
    stageIndex: 2,
    error: null,
  });
}

/** Data rows of a parsed CSV, i.e. without platform header/meta rows. */
export function tabularDataRows(csv: CsvIngest, tabular: TabularState): Record<string, string>[] {
  return csv.rows.slice(tabular.platform.metaRowCount);
}

function buildTabularState(
  csv: CsvIngest,
  mode: Mode,
  /** Extra question text per column (e.g. SPSS variable labels). */
  questions: Record<string, string> = {}
): TabularState {
  const platform = detectPlatform(csv.headers, csv.rows);
  const dataRows = csv.rows.slice(platform.metaRowCount);
  return {
    platform,
    plans: suggestPlans(csv.headers, dataRows, mode, { ...questionRow(platform, csv.rows), ...questions }),
    suppressedRows: [],
    fixNotes: [],
    confirmed: false,
  };
}

/** Map an offset in the LEAF_DELIM-joined text to its CSV leaf index. */
function leafIndexFinder(leaves: CsvLeaf[]): (pos: number) => number {
  const starts: number[] = [];
  let offset = 0;
  for (const l of leaves) {
    starts.push(offset);
    offset += l.value.length + LEAF_DELIM.length;
  }
  return (pos) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
}

/**
 * For a tabular run: keep only spans that fall in columns whose output comes
 * from the span engine. Spans inside identifier / quasi columns are handled
 * by the column plan and would otherwise be double-reported.
 */
export function spansInEngineColumns<T extends { start: number }>(spans: T[]): T[] {
  const s = getSession();
  if (s.format !== 'CSV' || !s.tabular || !s.parsedOriginal) return spans;
  const csv = s.parsedOriginal as CsvIngest;
  const find = leafIndexFinder(csv.leaves);
  const planBy = new Map(s.tabular.plans.map((p) => [p.column, p]));
  const meta = s.tabular.platform.metaRowCount;
  return spans.filter((sp) => {
    const leaf = csv.leaves[find(sp.start)];
    if (!leaf || leaf.row < meta) return true;
    const plan = planBy.get(leaf.column);
    return !plan || usesEngineOutput(plan);
  });
}

function profileForComplianceAction(
  jurisdiction: ComplianceJurisdiction,
  mode: Mode
): ComplianceProfileId {
  if (mode === 'PSEUDONYMISE') return 'GDPR_PSEUDO';
  if (jurisdiction === 'US') return 'HIPAA_SAFE_HARBOR';
  if (jurisdiction === 'EU') return 'EHDS_SECONDARY';
  return 'GDPR_ANON';
}

/**
 * Fast extension-only guess — used to set the format on the process page
 * immediately so the redirect guard doesn't fire. Binary formats (PDF, DOCX)
 * are fully determined by extension; text formats need a content preview to
 * distinguish FHIR vs HL7 vs plain text (see confirmFormat below).
 */
function detectInitialFormat(file: File): RecordFormat {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext ?? '')) return 'IMAGE';
  if (ext === 'pdf') return 'PDF_TYPED';
  if (ext === 'docx') return 'DOCX';
  if (ext === 'hl7') return 'HL7_V2';
  if (ext === 'csv' || ext === 'tsv' || ext === 'xlsx' || ext === 'sav') return 'CSV';
  // JSON and TXT/unknown: return TEXT as a placeholder; confirmFormat will
  // upgrade to FHIR_R4 or HL7_V2 after reading the content preview.
  return 'TEXT';
}

/**
 * Read the first 4 KB of a text file and re-run format detection with real
 * content. Returns the initial guess unchanged for binary formats.
 */
async function confirmFormat(file: File, initial: RecordFormat): Promise<RecordFormat> {
  if (initial === 'PDF_TYPED' || initial === 'DOCX' || initial === 'CSV' || initial === 'HL7_V2' || initial === 'IMAGE') {
    return initial;
  }
  // Read up to 4 KB for sniffing (avoids reading a potentially large file twice).
  const preview = await file.slice(0, 4096).text();
  return detectFormat(file.name, preview);
}

export async function finalise(): Promise<void> {
  const s = getSession();
  if (!s.detection || s.originalText === null || !s.mode) return;

  if (s.scriptWarning?.severity === 'UNREADABLE') {
    updateSession({ error: s.scriptWarning.message });
    return;
  }
  if (s.scriptWarning?.severity === 'PARTIAL' && !s.scriptAcknowledged) return;

  try {
    // New output: it must be read again before release.
    // Every confirmation belongs to one output: a rebuilt file is checked again.
    updateSession({
      error: null,
      stageIndex: 2,
      finalReviewAck: false,
      pictureReviewAck: false,
      anonReview: null,
      outputVersion: getSession().outputVersion + 1,
    });

    // Stage 3: REPLACE
    let secret = s.secret;
    if (s.mode === 'PSEUDONYMISE' && !secret) {
      secret = await generateSessionSecret();
      updateSession({ secret });
    }

    // Merge HITL edits into the active span lists before replacement.
    // 1. Remove spans the user dismissed as false positives.
    const activeSpans = s.detection.spans.filter(
      (sp) => !s.userDismissedSpanKeys.has(`${sp.start}:${sp.end}:${sp.label}`)
    );
    const activeQuasi = s.detection.quasiSpans.filter(
      (sp) => !s.userDismissedSpanKeys.has(`${sp.start}:${sp.end}:${sp.label}`)
    );

    // 2. Add spans the user confirmed from the uncertain NER panel.
    const confirmedUncertain = (s.detection.uncertainSpans ?? []).filter(
      (sp) => s.uncertainSpanDecisions[`${sp.start}:${sp.end}:${sp.label}`] === true
    );

    // 3. Merge in spans the user manually drew in the span editor.
    // 4. Transcript passages the user chose to remove.
    const tr = s.transcript;
    const removedFlags = tr ? tr.flags.filter((f) => tr.flagDecisions[f.id] === 'remove') : [];
    const passageSpans = removedFlags.map((f) => passageSpan(s.originalText!, f));
    // Letters and reports (anonymise mode): context passages the user removed.
    if (s.mode === 'ANONYMISE') {
      for (const f of s.contextFlags) {
        if (s.contextDecisions[f.id] === 'remove') passageSpans.push(passageSpan(s.originalText!, f));
      }
    }
    // Passages in a script PrivacyScript cannot read: removed whole (the user
    // chose this; ticking a box alone no longer releases unchecked text).
    if (s.scriptWarning?.severity === 'PARTIAL' && s.scriptAcknowledged) {
      const { unreadableRuns } = await import('@/engine/script-coverage');
      for (const r of unreadableRuns(s.originalText!)) passageSpans.push(passageSpan(s.originalText!, { ...r, id: -1 } as never));
    }

    // 5. Transcripts: a name the user confirmed (from the uncertain list or by
    //    marking it) is replaced at every mention, not just the one reviewed.
    const confirmedNameSpans = tr
      ? nameMentionSpans(
          s.originalText,
          [...confirmedUncertain, ...s.userAddedSpans]
            .filter((sp) => sp.label === 'NAME')
            .map((sp) => s.originalText!.slice(sp.start, sp.end)),
          tr.info,
          [...activeSpans, ...activeQuasi, ...s.userAddedSpans, ...confirmedUncertain, ...passageSpans]
        )
      : [];

    // 6. Other formats: whatever the user confirmed or marked is hidden at
    //    every other mention too (a name on page 1 and again on page 3).
    const { exactMentions } = await import('@/engine/detect');
    const confirmedMentionSpans = tr
      ? []
      : exactMentions(
          s.originalText,
          [...confirmedUncertain, ...s.userAddedSpans].map((sp) => ({
            text: s.originalText!.slice(sp.start, sp.end),
            label: sp.label,
            category: sp.category,
          })),
          [...activeSpans, ...activeQuasi, ...s.userAddedSpans, ...confirmedUncertain, ...passageSpans]
        );

    const allSpans = [
      ...activeSpans,
      ...s.userAddedSpans,
      ...confirmedUncertain,
      ...passageSpans,
      ...confirmedNameSpans,
      ...confirmedMentionSpans,
    ];

    // Realistic fakes: text formats only (photos and DICOM pixels are not text;
    // DICOM header names would not fit their fields as reliably as codes).
    const realistic = s.replacementStyle === 'realistic' && s.format !== 'IMAGE' && s.format !== 'DICOM';
    const replacement = await replaceSpans(
      s.originalText,
      allSpans,
      activeQuasi,
      {
        mode: s.mode,
        secret: secret ?? undefined,
        quasiToRedact: s.quasiToRedact,
        labeller: tr
          ? transcriptLabeller(tr.info, tr.readable, removedFlags.map((f) => f.text))
          : undefined,
        surrogates: realistic
          ? (label, original) => surrogateRegistry(s.mode === 'PSEUDONYMISE' ? secret?.rawKey : undefined).get(label, original)
          : undefined,
      }
    );
    const { COMPLIANCE_PROFILES } = await import('@/lib/constants');
    const profile = COMPLIANCE_PROFILES[s.complianceProfile ?? 'GDPR_PSEUDO'];
    const kThreshold = profile?.kThreshold ?? K_ANONYMITY_THRESHOLD;

    // Survey / spreadsheet runs: apply the confirmed column plan on top of
    // the span engine's per-cell output.
    const tab = s.format === 'CSV' && s.tabular ? s.tabular : null;
    let tabularOut: Awaited<ReturnType<typeof applyPlans>> | null = null;
    let finalReplacement = replacement;
    if (tab) {
      const csv = s.parsedOriginal as CsvIngest;
      const parts = replacement.text.split(LEAF_DELIM);
      const engineRows = csv.rows.map((r) => ({ ...r }));
      csv.leaves.forEach((leaf, i) => {
        engineRows[leaf.row][leaf.column] = parts[i] ?? leaf.value;
      });
      tabularOut = await applyPlans({
        headers: csv.headers,
        originalRows: csv.rows,
        engineRows,
        metaRowCount: tab.platform.metaRowCount,
        plans: tab.plans,
        suppressedRows: tab.suppressedRows,
        mode: s.mode,
        secret: secret ?? undefined,
        kThreshold,
        dateShiftDays: replacement.dateShiftDays,
      });
      // DIRECT-column pseudonyms belong in the re-identification key too.
      finalReplacement = {
        ...replacement,
        mapping: { ...replacement.mapping, ...tabularOut.mapping },
      };
    }
    // DICOM: rebuild the file now (UIDs, dates and removals are applied by the
    // profile); pseudonymised UIDs belong in the re-identification key.
    let dicomOut: DicomRebuildResult | null = null;
    if (s.format === 'DICOM') {
      const { rebuildDicom } = await import('@/formats/dicom');
      const dicom = s.parsedOriginal as DicomWithOcr;
      const pixelBoxes = await burnedInBoxes(dicom, allSpans, activeQuasi, s.quasiToRedact);
      // Compressed (JPEG) image with text to remove: decode every frame,
      // black out, write uncompressed. Nothing to remove: keep it as it was.
      let replacePixels: { data: Uint8Array; samples: 1 | 3 } | undefined;
      if (dicom.jpegSamples && pixelBoxes.length) {
        const { encapsulatedFrames, blackOutPixels } = await import('@/formats/dicom');
        const { decodeJpegFrames } = await import('@/formats/dicom-ocr');
        const decoded = await decodeJpegFrames(encapsulatedFrames(dicom.file)!, dicom.jpegSamples);
        replacePixels = { data: blackOutPixels(decoded, pixelBoxes), samples: dicom.jpegSamples };
      }
      dicomOut = await rebuildDicom(dicom, replacement.text.split(LEAF_DELIM), {
        mode: s.mode,
        secret: secret ?? undefined,
        dateShiftDays: replacement.dateShiftDays,
        pixelBoxes,
        replacePixels,
      });
      finalReplacement = {
        ...replacement,
        mapping: { ...replacement.mapping, ...dicomOut.uidMapping },
      };
    }
    // Photos: drop every metadata block (lossless).
    let imageOut: Uint8Array | null = null;
    let facesCovered = 0;
    if (s.format === 'IMAGE') {
      const img = s.parsedOriginal as ImageIngest;
      if (img.faces?.length && s.coverFaces && s.sourceBytes) {
        // Covering faces means re-saving the picture (the canvas output has
        // no metadata, and the orientation is applied to the pixels).
        const { coverFaces } = await import('@/formats/faces');
        const { IMAGE_MIME } = await import('@/formats/image');
        imageOut = await coverFaces(await createImageBitmap(new Blob([s.sourceBytes])), img.faces, IMAGE_MIME[img.kind]);
        facesCovered = img.faces.length;
      } else {
        const { stripImage } = await import('@/formats/image');
        imageOut = stripImage(img);
      }
    }
    updateSession({ replacement: finalReplacement, stageIndex: 3 });

    // Stage 4: RISK
    const retainedQuasi = activeQuasi.filter(
      (q) => !s.quasiToRedact.has(q.label)
    );
    let risk = assessRisk({
      detectedSpans: s.detection.spans,
      // In a survey, quasi spans inside identifier/quasi columns are governed
      // by the column plan; only free-text mentions feed the heuristic.
      retainedQuasiSpans: tab ? spansInEngineColumns(retainedQuasi) : retainedQuasi,
      recordCount: 1,
      kThreshold,
    });
    if (tab && tabularOut) {
      const csv = s.parsedOriginal as CsvIngest;
      risk = mergeTabularRisk(
        risk,
        measureRisk(tabularDataRows(csv, tab), tab.plans, kThreshold, tab.suppressedRows),
        tab,
        kThreshold,
        s.mode
      );
    }
    if (s.mode === 'ANONYMISE' && s.contextFlags.length > 0) {
      const { contextRisk } = await import('@/engine/context-risk');
      const kept = s.contextFlags.filter((f) => s.contextDecisions[f.id] !== 'remove').map((f) => f.category);
      const ctx = contextRisk(kept, new Set(retainedQuasi.map((q) => q.label)).size);
      const mustRemove = [...risk.mustRemove, ...ctx.mustRemove];
      risk = {
        ...risk,
        mustRemove,
        reasons: [...risk.reasons.filter((r) => !(kept.length && /^All quasi-identifiers/.test(r))), ...ctx.reasons],
        level: mustRemove.length > 0 ? 'HIGH' : risk.level === 'LOW' && kept.length > 0 ? 'MEDIUM' : risk.level,
      };
    }
    if (dicomOut) risk = withBurnedInRisk(risk, s.parsedOriginal as DicomWithOcr);
    if (imageOut) {
      risk = {
        ...risk,
        level: 'HIGH',
        reasons: [
          facesCovered
            ? `Hidden details were removed and ${facesCovered} face(s) were covered. Face detection can miss small or turned faces: check the picture shows no face, name, wristband, screen or document before sharing.`
            : (s.parsedOriginal as ImageIngest).faces?.length
            ? `${(s.parsedOriginal as ImageIngest).faces!.length} face(s) are visible in the picture (you chose to keep them). A full-face photograph identifies a person (HIPAA identifier 17).`
            : 'Hidden details (location, names, camera serial numbers, thumbnail) were removed, but the picture itself was not changed. Check it shows no face, name, wristband, screen or document before sharing.',
          ...risk.reasons,
        ],
      };
    }
    updateSession({ risk, stageIndex: 4 });

    // Stage 5: VALIDATE
    let validationText = replacement.text;
    let originalIdentifiers = Object.keys(replacement.mapping);
    if (tab && tabularOut) {
      // Quasi columns hold deliberately kept / generalised values (governed by
      // k-anonymity above), so the verbatim leak check runs on every other
      // column. Direct-identifier originals are checked there too.
      const planBy = new Map(tab.plans.map((p) => [p.column, p]));
      const checked = tabularOut.headers.filter((h) => planBy.get(h)?.role !== 'QUASI');
      validationText = tabularOut.rows
        .flatMap((r) => checked.map((h) => r[h] ?? ''))
        .filter(Boolean)
        .join(LEAF_DELIM);
      const inEngineCols = new Set(
        spansInEngineColumns(replacement.replacements.map((r) => ({ start: r.span.start, original: r.original })))
          .map((r) => r.original)
      );
      const inPlanCols = new Set(
        replacement.replacements.map((r) => r.original).filter((o) => !inEngineCols.has(o))
      );
      originalIdentifiers = [
        ...Object.keys(replacement.mapping).filter((o) => !inPlanCols.has(o)),
        ...tabularOut.directOriginals,
      ];
    }
    // No second model pass over the output: it is the same model on almost
    // the same text, so it repeats the first pass's answers and doubled the
    // time for long transcripts. The warning it produced is derived directly
    // instead: possible names from the first pass that the user chose to keep
    // and that still appear in the output.
    const validation = await validate(validationText, {
      mode: s.mode,
      originalIdentifiers: Array.from(new Set(originalIdentifiers)),
      ownValues: realistic ? Object.values(replacement.mapping) : undefined,
    });
    if (dicomOut) {
      // Validate the bytes that will be downloaded: the engine's fields get the
      // usual checks, and no original name, ID, UID or date may survive in ANY
      // text field of the written file.
      const { dicomTextValues } = await import('@/formats/dicom');
      const values = await dicomTextValues(dicomOut.bytes);
      const fieldCheck = await validate(values.engine.join(LEAF_DELIM), {
        mode: s.mode,
        originalIdentifiers: Array.from(new Set(originalIdentifiers)),
      });
      const fileCheck = await validate(values.all.join(LEAF_DELIM), {
        mode: 'PSEUDONYMISE', // verbatim originals only; UIDs would trip the regex scan
        originalIdentifiers: Array.from(new Set([...originalIdentifiers, ...dicomOut.originals])),
      });
      validation.leaks = fieldCheck.leaks;
      validation.originalsLeaked = Array.from(new Set([...fieldCheck.originalsLeaked, ...fileCheck.originalsLeaked]));
      validation.passed = validation.originalsLeaked.length === 0;
    }
    if (imageOut) {
      // Validate the bytes that will be downloaded: no metadata may remain
      // (a kept orientation is not a finding).
      const { ingestImage } = await import('@/formats/image');
      const left = ingestImage(imageOut.slice().buffer).findings;
      validation.originalsLeaked = left.map((f) => f.field);
      validation.passed = left.length === 0;
    }
    validation.nerLeaks = keptPossibleNames(s, validationText);
    // Verify the removal of unreadable-script passages on the cleaned text.
    let scriptRemovalVerified = false;
    if (s.scriptWarning?.severity === 'PARTIAL' && s.scriptAcknowledged) {
      const { unreadableRuns } = await import('@/engine/script-coverage');
      scriptRemovalVerified = unreadableRuns(replacement.text).length === 0;
    }
    updateSession({ validation, scriptRemovalVerified, stageIndex: 5 });

    // Stage 6: OUTPUT
    const { textOutput, bytesOutput, notes: outputNotes }: ReconstructOutput = dicomOut
      ? { textOutput: undefined, bytesOutput: dicomOut.bytes }
      : imageOut
      ? { textOutput: undefined, bytesOutput: imageOut }
      : tabularOut
      ? {
          textOutput: (await import('papaparse')).default.unparse(tabularOut.rows, {
            columns: tabularOut.headers,
          }),
          bytesOutput: undefined,
        }
      : await reconstructOutput(s.format!, replacement);
    const tabularNotes = tab && tabularOut ? tabularAuditNotes(tab, tabularOut) : [];
    if (tr) tabularNotes.push(...transcriptAuditNotes(tr));
    if (realistic) {
      tabularNotes.push(
        `Replacement style: realistic fake values (names, places, numbers in reserved fictional ranges)${s.mode === 'PSEUDONYMISE' ? '; the key file maps them back' : ''}.`
      );
    }
    if (dicomOut) tabularNotes.push(...dicomOut.notes);
    if (outputNotes) tabularNotes.push(...outputNotes);
    if (s.ocrPlan && (s.format === 'PDF_TYPED' || s.format === 'PDF_SCANNED')) {
      tabularNotes.push(`Text in scans and pictures read with OCR language data: ${s.ocrPlan.codes} (${s.ocrPlan.how}).`);
    }
    if (s.origin?.languageName) {
      tabularNotes.push(
        `Language detected: ${s.origin.languageName}.${s.origin.confident ? ` Likely origin: ${s.origin.countryName} (${s.origin.reasons.join(', ')}).` : ''} Rules applied: ${COMPLIANCE_PROFILES[s.complianceProfile ?? 'GDPR_PSEUDO'].label}.`
      );
    }
    const wordList = currentWordList();
    if (wordList.length) {
      // Counts only: the terms themselves identify people.
      tabularNotes.push(
        `Study word list: ${wordList.length} term(s), ${wordListSpans(s.originalText, wordList).length} match(es) hidden.`
      );
    }
    if (imageOut) {
      const img = s.parsedOriginal as ImageIngest;
      // Field names only, never values.
      tabularNotes.push(
        img.findings.length
          ? `Photo: removed ${img.findings.map((f) => f.field).join(', ')}. Picture data copied unchanged${img.orientation && img.orientation !== 1 ? '; orientation kept' : ''}.`
          : 'Photo: no hidden details found. Picture data copied unchanged.'
      );
      if (img.faces === undefined) tabularNotes.push('Photo: faces could not be checked automatically.');
      else if (img.faces.length) {
        tabularNotes.push(
          facesCovered
            ? `Photo: ${facesCovered} face(s) found and covered; the picture was re-saved.`
            : `Photo: ${img.faces.length} face(s) found and kept by the user.`
        );
      } else tabularNotes.push('Photo: no faces found by the face detector.');
    }
    tabularNotes.push(
      getNerStatus().error
        ? `Name detection: model could not load (${getNerStatus().error}); rules ran alone.`
        : `Name detection models: ${s.nerModels.join(' + ') || 'none'}.`
    );
    if (s.scriptWarning) {
      tabularNotes.push(
        `Unreadable script (${s.scriptWarning.scripts.join(', ') || 'non-Latin'}): ${Math.round(s.scriptWarning.unreadableRatio * 100)}% of letters could not be checked automatically, so those passages were removed whole (removal verified on the cleaned text: ${getSession().scriptRemovalVerified ? "yes" : "no"})`
      );
    }
    const outputSize = bytesOutput?.byteLength ?? textOutput?.length ?? 0;
    const audit = buildAuditLog({
      mode: s.mode,
      inputFormat: s.format ?? 'TEXT',
      inputSize: s.originalSize,
      outputSize,
      detectedSpans: s.detection.spans,
      replacementsMade: replacement.replacements.length,
      risk,
      validationPassed: validation.passed,
      complianceProfile: s.complianceProfile ?? 'GDPR_PSEUDO',
      notes: [
        ...tabularNotes,
        ...possibleNameNotes(s),
        ...contextAuditNotes(s),
        ...(validation.passed
          ? []
          : [`${validation.leaks.length} potential leak(s) detected — review before sharing.`]),
      ],
    });

    updateSession({
      deidentifiedOutput: textOutput ?? null,
      deidentifiedBytes: bytesOutput ?? null,
      audit,
      stageIndex: 6,
    });
  } catch (err) {
    updateSession({ error: friendlyReadError(err as Error) });
  }
}

/**
 * The user's decisions on possible names, as counts only (the words are
 * personal data and never go into the audit log).
 */
function possibleNameNotes(s: ReturnType<typeof getSession>): string[] {
  const offered = s.detection?.uncertainSpans ?? [];
  if (offered.length === 0) return [];
  const key = (sp: { start: number; end: number; label: string }) => `${sp.start}:${sp.end}:${sp.label}`;
  const redacted = offered.filter((sp) => s.uncertainSpanDecisions[key(sp)] === true).length;
  return [`Possible names offered for review: ${offered.length}; user redacted ${redacted}, kept ${offered.length - redacted}.`];
}

/**
 * Possible names (uncertain model detections) the user did not redact and
 * that still appear in the output. Surfaced as warnings, never a block.
 */
function keptPossibleNames(s: ReturnType<typeof getSession>, output: string) {
  const uncertain = s.detection?.uncertainSpans ?? [];
  const kept = uncertain.filter(
    (sp) =>
      (sp.label === 'NAME' || sp.label === 'ADDRESS_LINE') &&
      s.uncertainSpanDecisions[`${sp.start}:${sp.end}:${sp.label}`] !== true
  );
  const seen = new Set<string>();
  return kept.filter((sp) => {
    const word = sp.text.trim();
    if (word.length < 3 || seen.has(word)) return false;
    seen.add(word);
    return new RegExp(`(?<![\\p{L}\\d])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\d])`, 'u').test(output);
  });
}

/** Forced label for a photo metadata field (for counting; all are removed). */
function imageFindingLabel(f: ImageFinding): IdentifierLabel | null {
  if (f.field === 'GPS location') return 'ADDRESS_LINE';
  if (/owner|artist|author|creator/i.test(f.field)) return 'NAME';
  if (/date/i.test(f.field)) return 'DATE';
  if (/serial|unique image id/i.test(f.field)) return 'DEVICE_ID';
  if (/comment|description|title|subject|keywords|^text:/i.test(f.field)) return 'REFERENCE_ID';
  return null;
}

/** A DICOM file plus the text read from its pixels (one leaf per line, after the header leaves). */
type DicomWithOcr = DicomIngest & {
  ocrLines: OcrLine[];
  /** Set when the image is baseline JPEG that the browser decoded for OCR. */
  jpegSamples?: 1 | 3;
  /**
   * Burned-in text check of the pixels: 'checked' (read with OCR, words
   * blacked out), 'unreadable' (likely burned-in text but the pixels could
   * not be decoded or read: export is blocked), 'not-needed' (the file and
   * modality give no sign of burned-in text).
   */
  pixelCheck?: 'checked' | 'unreadable' | 'too-many' | 'not-needed';
};

/**
 * Pixel boxes to black out: every image word inside a redacted span, and,
 * as a safety net, any image word equal to a part of the patient's name or
 * ID from the header (burned-in banners usually reprint them).
 */
async function burnedInBoxes(
  dicom: DicomWithOcr,
  spans: Span[],
  quasi: Span[],
  quasiToRedact: Set<string>
): Promise<PixelBox[]> {
  if (dicom.ocrLines.length === 0) return [];
  const { boxesForRedactions } = await import('@/formats/dicom-ocr');
  const starts: number[] = [];
  let offset = 0;
  for (const l of dicom.leaves) offset += l.value.length + LEAF_DELIM.length;
  for (const line of dicom.ocrLines) {
    starts.push(offset);
    offset += line.text.length + LEAF_DELIM.length;
  }
  const { safetyNetRanges } = await import('@/formats/dicom-ocr');
  const ranges = [...spans, ...quasi.filter((q) => quasiToRedact.has(q.label))].map((sp) => ({
    start: sp.captureStart ?? sp.start,
    end: sp.captureEnd ?? sp.end,
  }));
  const headerValues = dicom.leaves.filter((l) => l.label).map((l) => l.value);
  ranges.push(...safetyNetRanges(dicom.ocrLines, starts, headerValues));
  return boxesForRedactions(dicom.ocrLines, starts, ranges);
}

/**
 * Text burned into the pixels is not removed. When the file says it is there,
 * or the kind of image usually has it, the user must confirm they checked.
 */
function withBurnedInRisk(risk: RiskAssessment, dicom: DicomWithOcr): RiskAssessment {
  if (dicom.burnedIn !== 'YES' && dicom.burnedIn !== 'LIKELY') return risk;
  const reason =
    dicom.ocrLines.length > 0
      ? 'Text burned into the picture was read and identifying words were blacked out in every frame. Reading text from images is not perfect: check the picture shows no name, date or ID before sharing.'
      : dicom.burnedIn === 'YES'
      ? 'The image has text burned into the pixels (the file says so). The picture was not changed: check it shows no name, date or ID before sharing.'
      : 'This kind of image (ultrasound, screenshot or scanned document) often has names or dates burned into the picture. The picture was not changed: check it before sharing.';
  return { ...risk, level: 'HIGH', reasons: [reason, ...risk.reasons] };
}

/**
 * Replace the single-record k-anonymity estimate with the empirical value
 * measured across all survey responses (keeping the free-text heuristic as a
 * floor), and describe each column decision in the breakdown table.
 */
function mergeTabularRisk(
  base: RiskAssessment,
  tabRisk: TabularRisk,
  tab: TabularState,
  kThreshold: number,
  mode: Mode
): RiskAssessment {
  // Empirical k across rows (no kept quasi columns: everyone is one group).
  const k = isFinite(tabRisk.k) ? tabRisk.k : tabRisk.totalRows;
  const reasons = base.reasons.filter((r) => r !== 'All quasi-identifiers suppressed or generalised.');
  if (tabRisk.quasiColumns.length > 0) {
    reasons.unshift(
      `Measured across ${tabRisk.totalRows} responses: the smallest group sharing the same ${tabRisk.quasiColumns.join(', ')} has ${isFinite(tabRisk.k) ? tabRisk.k : tabRisk.totalRows} ${tabRisk.k === 1 ? 'person' : 'people'}.`
    );
  }
  if (tabRisk.rowsAtRisk > 0) {
    reasons.push(`${tabRisk.rowsAtRisk} responses are in groups smaller than ${kThreshold}.`);
  }
  if (tab.suppressedRows.length > 0) {
    reasons.push(`Identifying details hidden for ${tab.suppressedRows.length} responses.`);
  }
  let l = base.lDiversity;
  if (tabRisk.l !== null) {
    l = tabRisk.l;
    if (tabRisk.l < 2) {
      reasons.push('In at least one group, everyone gave the same sensitive answer — it can be inferred about them.');
    }
  }
  if (reasons.length === 0) reasons.push('No combination of kept columns singles anyone out.');

  const breakdown = [...base.breakdown];
  for (const p of tab.plans) {
    if (p.role === 'DIRECT') {
      breakdown.push({
        label: `Column: ${displayName(p)}`,
        count: tabRisk.totalRows,
        action: mode === 'ANONYMISE' ? 'column removed' : 'replaced with codes',
      });
    } else if (p.role === 'QUASI') {
      breakdown.push({
        label: `Column: ${displayName(p)}`,
        count: tabRisk.totalRows,
        action: p.generaliser === 'suppress' ? 'column removed' : GENERALISER_LABELS[p.generaliser].toLowerCase(),
      });
    }
  }

  const level: RiskAssessment['level'] = k >= kThreshold ? 'LOW' : k >= 3 ? 'MEDIUM' : 'HIGH';
  return { ...base, level, kAnonymity: k, lDiversity: l, reasons, breakdown };
}

/** Context passages in letters and reports: counts per category only, no text. */
function contextAuditNotes(s: ReturnType<typeof getSession>): string[] {
  if (s.mode !== 'ANONYMISE' || s.contextFlags.length === 0) return [];
  const by = new Map<string, { removed: number; kept: number }>();
  for (const f of s.contextFlags) {
    const e = by.get(f.category) ?? { removed: 0, kept: 0 };
    if (s.contextDecisions[f.id] === 'remove') e.removed++;
    else e.kept++;
    by.set(f.category, e);
  }
  const parts = Array.from(by, ([c, e]) => `${c}: removed ${e.removed}, kept ${e.kept}`);
  return [`Passages flagged for possible identification by context: ${s.contextFlags.length} (${parts.join('; ')}). Each was decided by the user.`];
}

function transcriptAuditNotes(tr: TranscriptState): string[] {
  const decisions = Object.values(tr.flagDecisions);
  const named = tr.info.speakers.filter((sp) => sp.isName).length;
  return [
    `Source recognised as: ${tr.info.kindLabel} (${tr.info.speakers.length} speakers, ${tr.info.turnCount} turns).`,
    `Speaker names replaced with role labels: ${named}.`,
    `Replacement style: ${tr.readable ? 'readable labels ([Person 1])' : 'codes'}.`,
    `Passages flagged for possible identification by context: ${tr.flags.length}; reviewed by user: removed ${decisions.filter((d) => d === 'remove').length}, kept ${decisions.filter((d) => d === 'keep').length}.`,
  ];
}

function tabularAuditNotes(tab: TabularState, out: ApplyResult): string[] {
  const notes = [`Source recognised as: ${tab.platform.label}.`];
  if (out.removedColumns.length) notes.push(`Columns removed: ${out.removedColumns.length}.`);
  notes.push(`Cells generalised: ${out.generalisedCells}.`);
  if (tab.suppressedRows.length) notes.push(`Responses with identifying details hidden: ${tab.suppressedRows.length}.`);
  // Column names only — never values.
  for (const p of tab.plans) {
    if (p.role === 'DIRECT' || p.role === 'QUASI') {
      notes.push(`Column “${p.column}”: ${ROLE_LABELS[p.role]} → ${p.role === 'QUASI' ? GENERALISER_LABELS[p.generaliser] : 'removed or coded'}.`);
    }
  }
  return notes;
}

interface ReconstructOutput {
  textOutput?: string;
  bytesOutput?: Uint8Array;
  /** Plain-language notes for the audit log (counts only, no identifiers). */
  notes?: string[];
}

/**
 * What to cover on a PDF page: the identifier value itself (a capture group
 * when the rule matched a label such as "MRN:"), with the replacement text
 * written once. Overlapping detections still get a box, without text.
 */
function pdfTargets(replacement: ReplacementResult) {
  const sorted = [...replacement.replacements].sort(
    (a, b) => (a.span.captureStart ?? a.span.start) - (b.span.captureStart ?? b.span.start)
  );
  let cursor = 0;
  return sorted.map((r) => {
    const start = r.span.captureStart ?? r.span.start;
    const end = r.span.captureEnd ?? r.span.end;
    const overlaps = start < cursor;
    cursor = Math.max(cursor, end);
    return { start, end, replacement: overlaps ? '' : r.replacement, original: r.original };
  });
}

/**
 * Draw the safe PDF, then check the finished file twice before it can be
 * downloaded: its structure and text (nothing carried over, no original
 * words), and an OCR read of every box region. Any problem throws, so no
 * bytes reach the session and the output screen shows the reason.
 */
async function safePdfOutput(
  originalBytes: ArrayBuffer,
  masks: Array<import('@/formats/pdf-safe').PdfMask | import('@/formats/pdf-safe').ScannedPixelMask>,
  opts: { scale: number; kind: 'png' | 'jpg' },
  /** Values the user marked as not identifying: never re-boxed by the check. */
  allowed: string[] = [],
  /** Cleaned text for the invisible, selectable text layer. */
  textRuns: import('@/formats/pdf-safe').TextRun[] = [],
  /** The cleaned document text (what the PDF should say). */
  cleanedText = ''
): Promise<{ bytes: Uint8Array; notes: string[] }> {
  const { renderSafePdf, verifyFinalPdf, readBackFinalPdf, scrubRuns, normaliseForMatch } = await import('@/formats/pdf-safe');
  const { recogniseCanvas } = await import('@/formats/pdf-scanned');
  const progress = (p: { stage: 'drawing' | 'checking'; page: number; pages: number }) =>
    updateSession({
      scanProgress: {
        pagesDone: p.page - 1,
        pagesTotal: p.pages,
        currentPage: p.page,
        message: p.stage === 'drawing' ? `Drawing cleaned page ${p.page} of ${p.pages}` : `Checking cleaned page ${p.page}`,
      },
    });
  const signal = newPdfSignal();
  const { runRules } = await import('@/engine/detect');
  // Rules, and the same name model used for detection, on each finished
  // page's text outside the boxes: not only repeats of found values or
  // rule-shaped numbers. Institutions and other quasi-identifiers count too,
  // unless the user kept that very text (it is then in the cleaned text).
  const keptNorm = normaliseForMatch(cleanedText);
  const notKept = (text: string, sp: { start: number; end: number; category?: string; label: string }) => {
    if (sp.category !== 'QUASI' && sp.label !== 'INSTITUTION') return true;
    const t = normaliseForMatch(text.slice(sp.start, sp.end));
    return !(t.length >= 3 && keptNorm.includes(t));
  };
  const findRules = (text: string) => runRules(text).filter((sp) => sp.category !== 'QUASI');
  const findIdentifiers = async (text: string) => {
    const rules = runRules(text).filter((sp) => notKept(text, sp));
    if (!text.trim()) return rules;
    const named = await runClinicalNER(text).catch(() => {
      throw new Error('The name-detection model could not check the finished pages. No PDF was made.');
    });
    return [...rules, ...named.filter((sp) => (sp.confidence ?? 1) >= 0.85 && notKept(text, sp))];
  };
  try {
    let all = masks;
    let runs = textRuns;
    let made = await renderSafePdf(originalBytes, all, { ...opts, textRuns: runs, onProgress: progress, signal });
    const replacements = [...new Set(masks.map((m) => m.replacement).filter(Boolean)), '[REMOVED]'];
    let autoBoxed = 0;
    // Read every finished page back. Anything found outside the boxes is
    // boxed and the file rebuilt once; a second finding blocks the file.
    for (let attempt = 0; ; attempt++) {
      // 1. Read every finished page back. Misses found there are covered (and
      //    scrubbed from the text layer) and the file rebuilt, once.
      const read = await readBackFinalPdf(made.bytes, all, made.viewports, recogniseCanvas, {
        allowed,
        keptText: cleanedText,
        findIdentifiers,
        onProgress: progress,
        signal,
      });
      if (read.boxLeaks > 0) {
        throw new Error(
          `${read.boxLeaks} removed detail${read.boxLeaks === 1 ? ' can' : 's can'} still be read on the cleaned page. No PDF was made.`
        );
      }
      if (read.residual.length > 0) {
        // Up to two rebuilds (boxes added on a pass can change how OCR reads
        // their neighbours); still finding words after that blocks the file.
        if (attempt >= 2) {
          const why = [...new Set(read.residual.map((r) => r.why).filter(Boolean))].join(', ');
          throw new Error(
            `After three passes, ${read.residual.length} word${read.residual.length === 1 ? '' : 's'} that may identify someone could still be read on the cleaned pages${why ? ` (found by: ${why})` : ''}. No PDF was made. Mark them on the review screen and try again.`
          );
        }
        autoBoxed += read.residual.length;
        all = [...all, ...read.residual];
        runs = scrubRuns(runs, read.residual, made.viewports);
        made = await renderSafePdf(originalBytes, all, { ...opts, textRuns: runs, onProgress: progress, signal });
        continue;
      }
      // 2. Then the file itself: structure, and a text layer holding no
      //    removed detail and nothing the rules flag. Anything left blocks.
      //    (A word removed in one place and deliberately kept elsewhere is the
      //    detection's decision, not a leak of the PDF.)
      const cleanNorm = normaliseForMatch(cleanedText);
      const originals = [...new Set(masks.map((m) => m.original))].filter((o) => !cleanNorm.includes(normaliseForMatch(o)));
      const structure = await verifyFinalPdf(made.bytes, {
        pageCount: made.pageCount,
        originals,
        textLayer: runs.length > 0,
        replacements,
        findIdentifiers: findRules,
      });
      if (!structure.passed) throw new Error(`No PDF was made: the final check failed. ${structure.problems.join(' ')}`);
      break;
    }
    const notes = [
      'PDF rebuilt from page pictures: nothing was copied from the original file. Its selectable text layer was written only from the cleaned text (characters the standard PDF font cannot show become "?").',
      'Final file checked: no original text, document details, attachments or form fields inside; every page was read back with OCR: no removed detail was readable in or outside its box, and the detection rules found nothing new. Words the rules and the name model cannot recognise are not covered by this check.',
    ];
    if (autoBoxed > 0) {
      notes.push(
        `${autoBoxed} more word${autoBoxed === 1 ? ' was' : 's were'} found when the finished pages were read back (a repeat of a removed detail, or a number, date or contact detail the first scan missed) and covered as [REMOVED]. They are not in the key file.`
      );
    }
    const n = made.leftOut;
    if (n > 0) {
      notes.push(
        `${n} form field${n === 1 ? '' : 's'} or comment${n === 1 ? ' was' : 's were'} left out of the cleaned PDF, because ${n === 1 ? 'its' : 'their'} words were not checked.`
      );
    }
    return { bytes: made.bytes, notes };
  } finally {
    updateSession({ scanProgress: null });
  }
}

async function reconstructOutput(
  format: RecordFormat,
  replacement: ReplacementResult
): Promise<ReconstructOutput> {
  const s = getSession();
  switch (format) {
    case 'TEXT':
      return { textOutput: replacement.text };
    case 'FHIR_R4': {
      const parsed = s.parsedOriginal as {
        resource: unknown;
        leaves: Array<{ path: string; value: string; referencePrefix?: string }>;
        ndjson?: boolean;
      };
      const parts = replacement.text.split(LEAF_DELIM);
      const replaced = parsed.leaves.map((leaf, i) => ({
        path: leaf.path,
        replacement: parts[i] ?? leaf.value,
        referencePrefix: leaf.referencePrefix,
      }));
      return { textOutput: reconstructFhir(parsed.resource, replaced, parsed.ndjson) };
    }
    case 'HL7_V2': {
      const parsed = s.parsedOriginal as {
        doc: Parameters<typeof reconstructHL7>[0];
        leaves: HL7Leaf[];
      };
      const parts = replacement.text.split(LEAF_DELIM);
      const replaced = parsed.leaves.map((leaf, i) => ({
        leaf,
        replacement: parts[i] ?? leaf.value,
      }));
      return { textOutput: reconstructHL7(parsed.doc, replaced) };
    }
    case 'DOCX': {
      const parsed = s.parsedOriginal as DocxIngestResult;
      const { applyMappingToBody, rebuildDocxInPlace } = await import('@/formats/docx');
      switch (s.docxFormat) {
        case 'MARKDOWN':
          return {
            textOutput: applyMappingToBody(parsed.markdown, replacement.mapping),
          };
        case 'HTML':
          return {
            textOutput: applyMappingToBody(parsed.html, replacement.mapping),
          };
        case 'DOCX':
        default: {
          // In-place rebuild from the ORIGINAL .docx ZIP: preserves every byte
          // of formatting, styles, tables, images and theme. The mapping
          // (original→replacement) is applied inside `<w:t>` text runs only.
          const bytes = await rebuildDocxInPlace(parsed.originalBytes, replacement.mapping);
          return { bytesOutput: bytes };
        }
      }
    }
    case 'CSV': {
      const parsed = s.parsedOriginal as CsvIngest;
      const parts = replacement.text.split(LEAF_DELIM);
      const replaced: Array<{ leaf: CsvLeaf; replacement: string }> = parsed.leaves.map((leaf, i) => ({
        leaf,
        replacement: parts[i] ?? leaf.value,
      }));
      const { reconstructCsv } = await import('@/formats/csv');
      return { textOutput: reconstructCsv(parsed, replaced) };
    }
    case 'PDF_TYPED': {
      // A new PDF made only of page pictures with the boxes painted into the
      // pixels; nothing is copied from the original file (see pdf-safe.ts).
      const parsed = s.parsedOriginal as PdfIngest;
      const { typedMasks, canvasMeasurer, typedTextRuns } = await import('@/formats/pdf-safe');
      const targets = pdfTargets(replacement);
      const masks = typedMasks(parsed, targets, canvasMeasurer());
      const out = await safePdfOutput(parsed.originalBytes, masks, { scale: 2, kind: 'png' }, userKeptTexts(), typedTextRuns(parsed, targets), replacement.text);
      return { bytesOutput: out.bytes, notes: out.notes };
    }
    case 'PDF_SCANNED': {
      const parsed = s.parsedOriginal as ScannedPdfIngest;
      const { scannedMasks, scannedTextRuns } = await import('@/formats/pdf-safe');
      const targets = pdfTargets(replacement).flatMap((t) => {
        const gm = parsed.globalMap[t.start];
        if (!gm) return [{ pageIndex: -1, start: 0, end: 0, replacement: t.replacement, original: t.original }];
        const pageEnd = parsed.globalMap[t.end - 1];
        return [{
          pageIndex: gm.pageIndex,
          start: gm.offsetInPage,
          end: pageEnd && pageEnd.pageIndex === gm.pageIndex ? pageEnd.offsetInPage + 1 : gm.offsetInPage + (t.end - t.start),
          replacement: t.replacement,
          original: t.original,
        }];
      });
      const masks = scannedMasks(parsed, targets);
      // Scans are photographs of paper: JPEG keeps the file a sensible size.
      const out = await safePdfOutput(parsed.originalBytes, masks, { scale: 200 / 72, kind: 'jpg' }, userKeptTexts(), scannedTextRuns(parsed, pdfTargets(replacement)), replacement.text);
      return { bytesOutput: out.bytes, notes: out.notes };
    }
    default:
      return { textOutput: replacement.text };
  }
}

export async function rerenderDocxOutput(): Promise<void> {
  const s = getSession();
  if (s.format !== 'DOCX' || !s.replacement) return;
  const { textOutput, bytesOutput } = await reconstructOutput(
    'DOCX',
    s.replacement
  );
  updateSession({
    deidentifiedOutput: textOutput ?? null,
    deidentifiedBytes: bytesOutput ?? null,
  });
}

export function canEmitOutput(): boolean {
  return releaseBlockReason() === null;
}

/**
 * Why the cleaned file may not be released, or null if it may. Mandatory
 * checks come first: a reviewer's sign-off never overrides them.
 */
/**
 * The user found something in the cleaned document that still identifies
 * someone: hide it at every mention in the original and rebuild the file
 * (optionally adding it to this tab's word list for later files). Returns a
 * plain message when it cannot be placed, or null.
 */
export async function markMissed(value: string, rememberForSession: boolean): Promise<string | null> {
  const s = getSession();
  const text = s.originalText;
  if (!text || !s.detection) return 'There is no document to change.';
  const v = value.trim();
  const at = text.toLowerCase().indexOf(v.toLowerCase());
  if (at < 0) {
    // Seen by the user but not placeable: this file cannot be cleaned safely here.
    updateSession({ unplaceableMark: v, finalReviewAck: false });
    return `“${v}” was not found in the text we read from this file. If it is in a picture or handwriting we could not read, this file cannot be cleaned safely here: remove it at the source, or do not share the file.`;
  }
  const isNumberLike = /\d/.test(v) && !/\p{L}{3,}/u.test(v.replace(/\d+/g, ''));
  const span: Span = {
    start: at,
    end: at + v.length,
    text: text.slice(at, at + v.length),
    label: isNumberLike ? 'REFERENCE_ID' : 'NAME',
    category: 'HIPAA',
    source: 'rule',
    confidence: 1,
  };
  if (rememberForSession) {
    const { getWordListText, setWordListText } = await import('@/engine/wordlist');
    const line = (isNumberLike ? 'id: ' : '') + v;
    const cur = getWordListText();
    if (!cur.split(/\r?\n/).includes(line)) setWordListText(cur ? `${cur}\n${line}` : line);
  }
  updateSession({
    userAddedSpans: [...s.userAddedSpans, span],
    finalReviewAck: false,
    anonReview: null,
    audit: s.audit,
  });
  await finalise();
  const after = getSession();
  // Counted (never the text) for the audit.
  if (after.audit) {
    updateSession({
      audit: {
        ...after.audit,
        notes: [
          ...(after.audit.notes ?? []).filter((n) => !n.startsWith('Final read-through:')),
          `Final read-through: the user marked ${after.userAddedSpans.length} more item(s) to hide; the file was rebuilt and checked again.`,
        ],
      },
    });
  }
  return after.error ?? null;
}

export function releaseBlockReason(s = getSession()): string | null {
  if (s.error) return s.error;
  if (!s.risk || !s.validation) return 'The checks have not finished.';
  if (s.scriptWarning?.severity === 'UNREADABLE') return 'Most of this file is in a script PrivacyScript cannot read, so it could not be checked.';
  if (s.scriptWarning?.severity === 'PARTIAL' && (!s.scriptAcknowledged || !s.scriptRemovalVerified)) {
    return 'Parts of this file are in a script PrivacyScript cannot check, and they were not all removed.';
  }
  if (!s.validation.passed) return 'An original identifier was found in the cleaned file.';
  if ((s.format === 'PDF_TYPED' || s.format === 'PDF_SCANNED') && s.pictureReviewPages.length > 0 && !s.pictureReviewAck) {
    return `Some text on page${s.pictureReviewPages.length === 1 ? '' : 's'} ${s.pictureReviewPages.join(', ')} could not be read clearly (handwriting, a photo or a faint stamp). Look at ${s.pictureReviewPages.length === 1 ? 'it' : 'them'} on the review screen first.`;
  }
  // Rules alone miss many names: never release a rules-only result as if the
  // full check had run. (Photos need no name model: every field is removed.)
  if (s.format !== 'IMAGE' && getNerStatus().error) {
    return 'The name-detection model could not be loaded on this device, so names were only partly checked. Nothing was released. Open PrivacyScript once while online (the model is then kept for offline use) and try again.';
  }
  if (s.format === 'DICOM' && (s.parsedOriginal as DicomWithOcr | null)?.pixelCheck === 'too-many') {
    return 'This image probably has names or dates burned into the picture, and it has more different frames than can be checked here (300). Checking only some frames is not enough, so it cannot be released. Remove the text with your imaging software, or split the series, first.';
  }
  if (s.format === 'DICOM' && (s.parsedOriginal as DicomWithOcr | null)?.pixelCheck === 'unreadable') {
    return 'This image probably has names or dates burned into the picture, and its pixels could not be read here (for example JPEG 2000 or JPEG-LS compression). It cannot be released. Convert it to uncompressed DICOM, or remove the text with your imaging software first.';
  }
  if (s.unplaceableMark) {
    return 'You marked text that could not be found in what was read from this file (for example in a picture or handwriting that could not be read), so it cannot be removed here. This file cannot be released. Remove it at the source.';
  }
  // Pictures (photos, DICOM) have their own look-at-the-picture confirmation.
  if (s.format !== 'IMAGE' && s.format !== 'DICOM' && !s.finalReviewAck) {
    return 'Read the whole cleaned document and confirm, or mark what still identifies someone.';
  }
  if (s.mode === 'ANONYMISE' && s.contextFlags.some((f) => s.contextDecisions[f.id] === undefined)) {
    return 'Some sentences that could identify someone have not been decided yet. Go back and choose Keep or Remove for each.';
  }
  if (s.mode === 'ANONYMISE') {
    const threshold = COMPLIANCE_PROFILES[s.complianceProfile ?? 'GDPR_ANON']?.kThreshold ?? K_ANONYMITY_THRESHOLD;
    if (s.risk.kAnonymity !== null) {
      // Datasets: empirical k across rows.
      if (s.risk.kAnonymity < threshold) return `Too identifiable to count as anonymous (k = ${s.risk.kAnonymity}, needs ${threshold}).`;
    } else {
      // One record: no k; kept high-risk details must go, then a reviewer signs off.
      if (s.risk.mustRemove.length > 0) return `Remove ${s.risk.mustRemove.join(' and ')} before anonymising.`;
      if (s.anonReview?.outcome === 'not-anonymous') return 'The review found that the person could still be identified, so this cannot be released as anonymised. Use Pseudonymise instead.';
      if (s.anonReview?.outcome !== 'approved') return 'A reviewer assessment is needed before an anonymised file can be released.';
    }
  }
  return null;
}
/** Errors from the PDF reader, in plain language (they reach the user). */
function friendlyReadError(err: Error): string {
  const name = err?.name ?? '';
  const msg = err?.message ?? String(err);
  if (name === 'PasswordException' || /password/i.test(msg)) {
    return 'This PDF is protected with a password, so it cannot be read here. Open it in your PDF reader, save a copy without the password, and clean that copy.';
  }
  if (name === 'InvalidPDFException' || /Invalid PDF|PDF header|Bad XRef|Missing PDF/i.test(msg)) {
    return 'This PDF is damaged or is not a real PDF, so it could not be read. Nothing was made. Try saving it again from the program that created it.';
  }
  if (name === 'AbortError') return 'Cancelled. Nothing was made.';
  if (/importScripts|tesseract|traineddata|Worker/i.test(msg)) {
    return 'The text-recognition engine could not start on this device (its files did not load). Nothing was made. Reload the page and try again; if it keeps happening, the browser may be blocking background workers.';
  }
  return msg;
}

/**
 * Scan a PDF with OCR in the right language: the user's choice, or a
 * recommendation from a quick English read of page 1. Only the needed
 * language data (main language + English) is loaded.
 */
async function scanWithLanguage(bytes: ArrayBuffer, onProg: (p: ScanProgress) => void) {
  const { ingestScannedPdf, sampleFirstPageText, setOcrLanguages } = await import('@/formats/pdf-scanned');
  const { planOcrLanguages } = await import('@/engine/ocr-languages');
  const choice = getSession().ocrChoice;
  let sample = '';
  if (choice === 'auto') {
    onProg({ pagesDone: 0, pagesTotal: 0, message: 'Checking the language of the scan…' });
    sample = await sampleFirstPageText(bytes).catch(() => '');
  }
  const plan = planOcrLanguages(choice, sample);
  setOcrLanguages(plan.codes);
  updateSession({ ocrPlan: plan });
  return ingestScannedPdf(bytes, onProg, plan.codes);
}

/** One switch for the slow PDF work (reading pictures, building and checking the output). */
let pdfAbort: AbortController | null = null;
function newPdfSignal(): AbortSignal {
  pdfAbort?.abort();
  pdfAbort = new AbortController();
  return pdfAbort.signal;
}
/** Stop PDF work in progress: nothing partial is kept or offered. */
export function cancelPdfWork(): void {
  pdfAbort?.abort();
  pdfAbort = null;
}

/** Text the user said is not identifying (dismissed or kept): the read-back check leaves it alone. */
function userKeptTexts(): string[] {
  const s = getSession();
  const text = s.originalText ?? '';
  const fromKey = (k: string) => {
    const [a, b] = k.split(':').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) ? text.slice(a, b) : '';
  };
  const kept = Object.entries(s.uncertainSpanDecisions).filter(([, v]) => v === false).map(([k]) => fromKey(k));
  return [...Array.from(s.userDismissedSpanKeys).map(fromKey), ...kept].filter(Boolean);
}


