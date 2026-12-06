/**
 * Batch de-identification for research studies (many interviews / notes).
 *
 * Two phases, so a person reviews before anything is released:
 *
 *  1. prepareFile  — ingest + detect every file; transcripts get their
 *                    speakers and context-flagged passages.
 *     assignStudySpeakers (transcript.ts) then gives each named speaker ONE
 *     label across the whole study.
 *  2. finaliseFile — after the user has decided on every flagged passage:
 *                    replace (with a study-wide label registry, so "[Person
 *                    3]" is the same person in every file), rebuild the
 *                    output, validate THE OUTPUT ITSELF, score risk, and hold
 *                    the file back if it fails a non-negotiable check.
 *
 * Formats that need their own review screen (surveys: column plan; PDFs:
 * page pipeline; DICOM) are skipped with a plain reason, never faked.
 */

import { detect, type DetectionResult, type Span } from '@/engine/detect';
import { replaceSpans } from '@/engine/replace';
import { assessRisk, type RiskAssessment } from '@/engine/risk';
import { validate, type ValidationResult } from '@/engine/validate';
import { buildAuditLog, type AuditLog } from '@/engine/output';
import { detectFormat, readFileAsText, type RecordFormat } from '@/engine/ingest';
import type { SessionSecret } from '@/engine/crypto';
import type { NerRunOptions } from '@/engine/ner';
import {
  analyseTranscript,
  contextualFlags,
  detectTranscript,
  passageSpan,
  transcriptLabeller,
  type ContextFlag,
  type LabelRegistry,
  type TranscriptInfo,
} from '@/engine/transcript';
import { COMPLIANCE_PROFILES, type ComplianceProfileId, type Mode } from '@/lib/constants';
import { assessScriptCoverage, type ScriptWarning } from '@/engine/script-coverage';
import { currentWordList, wordListSpans } from '@/engine/wordlist';
import { contextRisk, documentContextFlags, type DocumentContextFlag } from '@/engine/context-risk';

export type NerRunner = (text: string, opts?: NerRunOptions) => Promise<Span[]>;

export interface PreparedFile {
  id: string;
  name: string;
  size: number;
  format: RecordFormat;
  /** Set when the file cannot be handled in batch; shown to the user. */
  skipReason?: string;
  text: string;
  detection?: DetectionResult;
  transcript?: { info: TranscriptInfo; flags: ContextFlag[] };
  /** Letters and notes: sentences that may identify by context (anonymise mode). */
  contextFlags?: DocumentContextFlag[];
  /** Original bytes for DOCX in-place rebuild. */
  docxBytes?: ArrayBuffer;
  /** Part of the text is in a script the engine cannot read (PARTIAL). */
  scriptWarning?: ScriptWarning;
}

export interface FinalisedFile {
  id: string;
  name: string;
  outputName: string;
  output: string | Uint8Array;
  mime: string;
  audit: AuditLog;
  risk: RiskAssessment;
  validation: ValidationResult;
  mapping: Record<string, string>;
  /** Why the file is NOT released (validation failure, k below threshold). */
  heldBack?: string;
}

const SKIP_REASONS: Partial<Record<RecordFormat, string>> = {
  CSV: 'Surveys and spreadsheets need their column review. Open this file on its own.',
  PDF_TYPED: 'PDFs go through the page-by-page pipeline. Open this file on its own.',
  PDF_SCANNED: 'PDFs go through the page-by-page pipeline. Open this file on its own.',
  DICOM: 'DICOM images need the imaging pipeline. Open this file on its own.',
  IMAGE: 'Photos need their own check (what the picture shows). Open this file on its own.',
};

function extensionOf(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? '';
}

/** Phase 1: ingest and detect one file. Never throws for unsupported types. */
export async function prepareFile(file: File, id: string, ner: NerRunner): Promise<PreparedFile> {
  const ext = extensionOf(file.name);
  const format: RecordFormat =
    ext === 'xlsx' ? 'CSV' : detectFormat(file.name, await file.slice(0, 4096).text().catch(() => ''));
  const base = { id, name: file.name, size: file.size, format, text: '' };
  const skip = SKIP_REASONS[format];
  if (skip) return { ...base, skipReason: skip };

  let text: string;
  let docxBytes: ArrayBuffer | undefined;
  if (format === 'DOCX') {
    docxBytes = await file.arrayBuffer();
    const { ingestDocx } = await import('@/formats/docx');
    text = (await ingestDocx(docxBytes)).text;
  } else {
    text = await readFileAsText(file);
  }

  // Latin-script detectors find nothing in other scripts; that must never
  // look like a clean file.
  const scriptWarning = assessScriptCoverage(text) ?? undefined;
  if (scriptWarning?.severity === 'UNREADABLE') {
    const scripts = scriptWarning.scripts.join(', ') || 'a script';
    return {
      ...base,
      skipReason: `Mostly written in ${scripts}, which PrivacyScript cannot read, so it cannot be checked. De-identify it by hand.`,
    };
  }

  const info = format === 'TEXT' || format === 'DOCX' ? analyseTranscript(text) : null;
  const nerSpans = await ner(text, {
    skip: info ? [...info.structuralSpans, ...info.labelSpans] : [],
  });
  // Study word list: terms the user knows identify someone, in every file.
  const listSpans = wordListSpans(text, currentWordList());
  if (info) {
    return {
      ...base,
      text,
      docxBytes,
      scriptWarning,
      detection: detectTranscript(text, info, nerSpans, listSpans),
      transcript: { info, flags: contextualFlags(text, info) },
    };
  }
  return {
    ...base,
    text,
    docxBytes,
    scriptWarning,
    detection: detect(text, [...nerSpans, ...listSpans]),
    contextFlags: format === 'TEXT' || format === 'DOCX' ? documentContextFlags(text) : [],
  };
}

/** The flags a person must decide for this file in this mode. */
export function reviewFlags(p: PreparedFile, mode: Mode | null): ContextFlag[] {
  if (p.transcript) return p.transcript.flags;
  return mode === 'ANONYMISE' ? p.contextFlags ?? [] : [];
}

export interface FinaliseOptions {
  mode: Mode;
  profileId: ComplianceProfileId;
  secret?: SessionSecret;
  /** Readable labels ("[Person 1]") for transcripts. */
  readable: boolean;
  /** Flag id → decision for THIS file's flags. */
  decisions: Record<number, 'keep' | 'remove'>;
  /** Shared across the batch for study-wide numbering. */
  registry: LabelRegistry;
  ner?: NerRunner;
  /** Study-level reviewer sign-off: needed to release single documents as anonymised. */
  anonReview?: import('@/engine/anon-review').AnonReviewRecord | null;
}

const TEXT_MIME: Record<string, string> = {
  vtt: 'text/vtt',
  srt: 'application/x-subrip',
  json: 'application/json',
  hl7: 'application/hl7-v2',
  md: 'text/markdown',
};

/** Phase 2: replace, rebuild, validate the real output, score, decide release. */
export async function finaliseFile(p: PreparedFile, opts: FinaliseOptions): Promise<FinalisedFile> {
  if (!p.detection) throw new Error(`${p.name} was not prepared.`);
  const profile = COMPLIANCE_PROFILES[opts.profileId];
  const { detection } = p;

  const quasiToRedact = new Set<string>(
    profile.suppressAllQuasi || opts.mode === 'ANONYMISE'
      ? detection.quasiSpans.map((q) => q.label)
      : detection.quasiSpans
          .filter((q) => q.label === 'RARE_DISEASE_ICD' && q.rareTier === 'auto')
          .map((q) => q.label)
  );

  const flags = reviewFlags(p, opts.mode);
  const removed = flags.filter((f) => opts.decisions[f.id] === 'remove');
  // Batch has no per-name review screen, so the model's possible names are
  // redacted by default: over-redacting is the safe direction.
  const possibleNames = (detection.uncertainSpans ?? []).filter(
    (sp) => sp.label === 'NAME' || sp.label === 'ADDRESS_LINE'
  );
  const spans = [...detection.spans, ...possibleNames, ...removed.map((f) => passageSpan(p.text, f))];

  const replacement = await replaceSpans(p.text, spans, detection.quasiSpans, {
    mode: opts.mode,
    secret: opts.secret,
    quasiToRedact,
    labeller: p.transcript
      ? transcriptLabeller(p.transcript.info, opts.readable, removed.map((f) => f.text), opts.registry)
      : undefined,
  });

  // Rebuild the output, then validate what will actually be released.
  const ext = extensionOf(p.name);
  let output: string | Uint8Array;
  let outputText: string;
  let mime: string;
  let outExt: string;
  if (p.format === 'DOCX' && p.docxBytes) {
    const { rebuildDocxInPlace, ingestDocx } = await import('@/formats/docx');
    output = await rebuildDocxInPlace(p.docxBytes, replacement.mapping);
    outputText = (await ingestDocx(output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength) as ArrayBuffer)).text;
    mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    outExt = 'docx';
  } else {
    output = replacement.text;
    outputText = replacement.text;
    outExt = ext || 'txt';
    mime = TEXT_MIME[outExt] ?? 'text/plain';
  }

  const validation = await validate(outputText, {
    mode: opts.mode,
    originalIdentifiers: Object.keys(replacement.mapping),
  });

  const retainedQuasi = detection.quasiSpans.filter((q) => !quasiToRedact.has(q.label));
  let risk = assessRisk({
    detectedSpans: detection.spans,
    retainedQuasiSpans: retainedQuasi,
    recordCount: 1,
    kThreshold: profile.kThreshold,
  });
  if (opts.mode === 'ANONYMISE' && !p.transcript && (p.contextFlags?.length ?? 0) > 0) {
    const kept = p.contextFlags!.filter((f) => opts.decisions[f.id] !== 'remove').map((f) => f.category);
    const ctx = contextRisk(kept, new Set(retainedQuasi.map((q) => q.label)).size);
    const mustRemove = [...risk.mustRemove, ...ctx.mustRemove];
    risk = { ...risk, mustRemove, reasons: [...risk.reasons.filter((r) => !(kept.length && /^All quasi-identifiers/.test(r))), ...ctx.reasons], level: mustRemove.length ? 'HIGH' : risk.level };
  }

  let heldBack: string | undefined;
  if (p.scriptWarning) {
    heldBack = `Part of this file is in ${p.scriptWarning.scripts.join(', ') || 'a script'} that cannot be checked automatically. Open it on its own to review those passages.`;
  } else if (!validation.passed) {
    heldBack = `Original identifiers still appear in the output (${validation.originalsLeaked.length}). Open this file on its own to fix it.`;
  } else if (opts.mode === 'ANONYMISE' && risk.kAnonymity !== null && risk.kAnonymity < profile.kThreshold) {
    heldBack = `Too identifiable to count as anonymous (k = ${risk.kAnonymity}, needs ${profile.kThreshold}).`;
  } else if (flags.some((f) => opts.decisions[f.id] === undefined)) {
    heldBack = 'Some sentences that could identify someone were not decided.';
  } else if (opts.mode === 'ANONYMISE' && risk.kAnonymity === null && risk.mustRemove.length > 0) {
    heldBack = `Kept details single someone out: remove ${risk.mustRemove.join(' and ')}, then try again.`;
  } else if (opts.mode === 'ANONYMISE' && risk.kAnonymity === null && opts.anonReview?.outcome !== 'approved') {
    heldBack =
      opts.anonReview?.outcome === 'not-anonymous'
        ? 'The reviewer found that people could still be identified: not released as anonymised. Use Pseudonymise instead.'
        : 'Needs a reviewer assessment before release as anonymised.';
  }

  const notes: string[] = [];
  if (p.transcript) {
    const decided = Object.values(opts.decisions);
    notes.push(
      `Transcript: ${p.transcript.info.kindLabel}; ${p.transcript.info.speakers.filter((s) => s.isName).length} speaker names replaced with study-wide role labels.`,
      `Passages flagged for possible identification by context: ${p.transcript.flags.length}; reviewed by user: removed ${decided.filter((d) => d === 'remove').length}, kept ${decided.filter((d) => d === 'keep').length}.`
    );
  }
  if (heldBack) notes.push(`Held back: ${heldBack}`);

  const audit = buildAuditLog({
    mode: opts.mode,
    inputFormat: p.format,
    inputSize: p.size,
    outputSize: typeof output === 'string' ? output.length : output.byteLength,
    detectedSpans: detection.spans,
    replacementsMade: replacement.replacements.length,
    risk,
    validationPassed: validation.passed,
    complianceProfile: opts.profileId,
    notes,
  });

  return {
    id: p.id,
    name: p.name,
    // Named by the run's random ID: original filenames often carry a name.
    outputName: `${audit.fileId}.deidentified.${outExt}`,
    output,
    mime,
    audit: opts.mode === 'ANONYMISE' && risk.kAnonymity === null && opts.anonReview ? { ...audit, reviewerAssessment: opts.anonReview } : audit,
    risk,
    validation,
    mapping: replacement.mapping,
    heldBack,
  };
}
