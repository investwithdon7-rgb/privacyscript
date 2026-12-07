/**
 * In-memory session state. Holds the current job between screens.
 * Backed by a simple subscribe/emit store — no external library.
 *
 * Nothing here is persisted. Closing the tab clears everything.
 */

import type { Mode } from '@/lib/constants';
import type { ComplianceProfileId } from '@/lib/constants';
import type { RecordFormat } from '@/engine/ingest';
import type { DetectionResult } from '@/engine/detect';
import type { ReplacementResult } from '@/engine/replace';
import type { RiskAssessment } from '@/engine/risk';
import type { ValidationResult } from '@/engine/validate';
import type { AuditLog } from '@/engine/output';
import type { SessionSecret } from '@/engine/crypto';
import type { DocxOutputFormat } from '@/formats/docx';
import type { ScanProgress } from '@/formats/pdf-scanned';
import type { TabularState } from '@/engine/tabular';
import type { TranscriptState } from '@/engine/transcript';
import type { ScriptWarning } from '@/engine/script-coverage';
import type {
  ComplianceJurisdiction,
  ComplianceReport,
} from '@/engine/compliance';

export interface SessionState {
  mode: Mode | null;
  complianceProfile: ComplianceProfileId;
  complianceJurisdiction: ComplianceJurisdiction;
  complianceCheck: ComplianceReport | null;
  uploadedFile: File | null;
  filename: string | null;
  format: RecordFormat | null;
  originalText: string | null;
  originalSize: number;
  detection: DetectionResult | null;
  quasiToRedact: Set<string>;
  /** OCR language for scans and pictures: 'auto' or a language the user chose. */
  ocrChoice: import('@/engine/ocr-languages').OcrChoice;
  /** The OCR languages actually used for this file (audit log). */
  ocrPlan: import('@/engine/ocr-languages').OcrLanguagePlan | null;
  /** PDF pages with text OCR could not read clearly (1-based): a person must look. */
  pictureReviewPages: number[];
  pictureReviewAck: boolean;
  /** A person read the whole cleaned document (FinalDocumentReview). */
  finalReviewAck: boolean;
  /** Bumped on every rebuild: every confirmation is tied to one output. */
  outputVersion: number;
  /** The user marked text that could not be found to hide: the file is blocked. */
  unplaceableMark: string | null;
  /** Passages that may identify someone by context (letters, reports, PDFs). */
  contextFlags: import('@/engine/context-risk').DocumentContextFlag[];
  /** flag id → decision; required for every flag before anonymised release. */
  contextDecisions: Record<number, 'keep' | 'remove'>;
  /** Reviewer sign-off for anonymising one document (anon-review.ts). */
  anonReview: import('@/engine/anon-review').AnonReviewRecord | null;
  /**
   * Per-span decisions for uncertain NER detections (confidence 0.5–0.85).
   * true = user confirmed (include in redaction), false = dismissed (skip).
   * Key = `${span.start}:${span.end}:${span.label}`.
   */
  uncertainSpanDecisions: Record<string, boolean>;
  /**
   * Spans the user manually added via the span editor.
   * These are merged into the active span list before the replace pass.
   */
  userAddedSpans: import('@/engine/detect').Span[];
  /**
   * Keys of detected spans the user manually dismissed (false-positive removal).
   * Key = `${span.start}:${span.end}:${span.label}`.
   */
  userDismissedSpanKeys: Set<string>;
  replacement: ReplacementResult | null;
  risk: RiskAssessment | null;
  validation: ValidationResult | null;
  audit: AuditLog | null;
  secret: SessionSecret | null;
  /** For FHIR / HL7 reconstruction: the original parsed structure. */
  parsedOriginal: unknown;
  /** Reconstructed de-identified output in original format (text formats). */
  deidentifiedOutput: string | null;
  /** Binary output (PDF / DOCX). */
  deidentifiedBytes: Uint8Array | null;
  /** Source bytes for binary formats (held in memory only for re-render). */
  sourceBytes: ArrayBuffer | null;
  /** DOCX output format choice on screen 4. */
  docxFormat: DocxOutputFormat;
  /** Live scanned-PDF OCR progress (PDF_SCANNED ingest only). */
  scanProgress: ScanProgress | null;
  /** Survey / spreadsheet column plan (CSV + XLSX only). */
  tabular: TabularState | null;
  /** Interview / focus-group transcript structure and review (text + DOCX). */
  transcript: TranscriptState | null;
  /** Set when part or all of the text is in a script the engine cannot read. */
  scriptWarning: ScriptWarning | null;
  /** Live progress of the background name detection (null when idle). */
  nerProgress: { phase: 'detect' | 'validate'; done: number; total: number } | null;
  /** Name-detection models run on this file (for the audit log). */
  nerModels: string[];
  /** How replaced details look: codes ([NAME-3F7A91B2]) or realistic fakes. */
  replacementStyle: 'codes' | 'realistic';
  /** Photos: cover faces found in the picture (default on). */
  coverFaces: boolean;
  /** Detected language and likely country (a suggestion the user confirms). */
  origin: import('@/engine/jurisdiction').OriginSuggestion | null;
  /** User confirmed they will review the unreadable passages themselves (PARTIAL only). */
  /** PARTIAL script: the user chose to remove the unreadable passages. */
  scriptAcknowledged: boolean;
  /** …and the cleaned text was checked to contain none of them. */
  scriptRemovalVerified: boolean;
  /** Progress within the 6 pipeline stages, 0–6. */
  stageIndex: number;
  /** True once user has confirmed quasi-identifier handling on screen 2. */
  quasiConfirmed: boolean;
  error: string | null;
}

const INITIAL: SessionState = {
  mode: null,
  complianceProfile: 'GDPR_PSEUDO',
  complianceJurisdiction: 'GENERAL',
  complianceCheck: null,
  uploadedFile: null,
  filename: null,
  format: null,
  originalText: null,
  originalSize: 0,
  detection: null,
  quasiToRedact: new Set(),
  contextFlags: [],
  contextDecisions: {},
  anonReview: null,
  ocrChoice: 'auto',
  ocrPlan: null,
  pictureReviewPages: [],
  pictureReviewAck: false,
  finalReviewAck: false,
  outputVersion: 0,
  unplaceableMark: null,
  uncertainSpanDecisions: {},
  userAddedSpans: [],
  userDismissedSpanKeys: new Set(),
  replacement: null,
  risk: null,
  validation: null,
  audit: null,
  secret: null,
  parsedOriginal: null,
  deidentifiedOutput: null,
  deidentifiedBytes: null,
  sourceBytes: null,
  docxFormat: 'DOCX',
  scanProgress: null,
  tabular: null,
  transcript: null,
  scriptWarning: null,
  scriptAcknowledged: false,
  scriptRemovalVerified: false,
  nerProgress: null,
  nerModels: [],
  replacementStyle: 'codes',
  coverFaces: true,
  origin: null,
  stageIndex: 0,
  quasiConfirmed: false,
  error: null,
};

let state: SessionState = { ...INITIAL };
const listeners = new Set<(s: SessionState) => void>();

export function getSession(): SessionState {
  return state;
}

// Dev-only inspection hook so QA can read pipeline state (e.g. which values
// validation flagged) from the browser console. Stripped from production.
if (process.env.NODE_ENV !== 'production' && typeof window !== 'undefined') {
  (window as unknown as { __psSession: () => SessionState }).__psSession = getSession;
}

export function updateSession(patch: Partial<SessionState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l(state);
}

export function resetSession(): void {
  state = {
    ...INITIAL,
    ocrChoice: state.ocrChoice, // a preference, not data
    quasiToRedact: new Set(),
    uncertainSpanDecisions: {},
    userAddedSpans: [],
    userDismissedSpanKeys: new Set(),
    complianceCheck: null,
    uploadedFile: null,
  };
  for (const l of listeners) l(state);
}

export function subscribe(fn: (s: SessionState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
