import { K_ANONYMITY_THRESHOLD, type RiskLevel } from '@/lib/constants';
import type { Span } from '@/engine/detect';

export interface RiskAssessment {
  level: RiskLevel;
  /** Smallest group of matching records; null = not applicable (one record). */
  kAnonymity: number | null;
  /** Kept details that must be removed before a record can be anonymised. */
  mustRemove: string[];
  /**
   * l-diversity: number of distinct sensitive attribute label types retained in
   * the output. If 0 quasi-identifiers are retained, l = Infinity. A value of
   * l < 2 means an attacker who knows the quasi-identifier combination can infer
   * the sensitive attribute (e.g. diagnosis) with certainty.
   *
   * For single-record mode this is necessarily estimated from the label count.
   */
  lDiversity: number;
  reasons: string[];
  /** Identifier-type breakdown for display. */
  breakdown: Array<{
    label: string;
    count: number;
    action: string;
  }>;
}

// Sensitive attribute labels — these carry inherent health information that
// should not be disclosed even if the quasi-identifier combination is retained.
const SENSITIVE_LABELS = new Set<string>([
  'RARE_DISEASE_ICD',
  'ETHNICITY',
  // Future: add DIAGNOSIS, MEDICATION, LAB_VALUE when biomedical NER ships
]);

interface RiskInput {
  /** Identifier spans found in the input (pre-replacement). */
  detectedSpans: Span[];
  /** Quasi-identifier spans the user chose NOT to redact. */
  retainedQuasiSpans: Span[];
  /** Number of records being processed in this batch (single-record default). */
  recordCount: number;
  /**
   * Optional k-threshold override from compliance profile.
   * When absent, falls back to K_ANONYMITY_THRESHOLD from constants.
   */
  kThreshold?: number;
}

/**
 * Risk for ONE record (a letter, transcript, PDF). k-anonymity needs a group
 * of records, so for one record it is not applicable (`kAnonymity: null`):
 * no number is made up. What can be said:
 *
 *  - Kept quasi-identifiers that are known to single people out (a rare
 *    disease code; institution together with occupation) must be removed
 *    before the record can be anonymised (`mustRemove`, level HIGH).
 *  - Two or more kept quasi-identifier types: MEDIUM (their combination
 *    may be unique; a person must judge it).
 *  - l-diversity is reported when sensitive attributes are present.
 *
 * Anonymisation of a single record is then decided by a reviewer's
 * structured assessment (anon-review.ts), never by a score. Datasets
 * (surveys) get an empirical k from tabular.ts instead.
 */
export function assessRisk(input: RiskInput): RiskAssessment {
  const reasons: string[] = [];
  const mustRemove: string[] = [];
  const retainedLabels = new Set(input.retainedQuasiSpans.map((s) => s.label));
  const retainedCount = retainedLabels.size;
  void (input.kThreshold ?? K_ANONYMITY_THRESHOLD);

  if (retainedCount >= 2) {
    reasons.push(`${retainedCount} quasi-identifier types kept: their combination may single someone out.`);
  }
  if (retainedLabels.has('RARE_DISEASE_ICD')) {
    reasons.push('Exact rare-disease code kept: high re-identification risk.');
    mustRemove.push('the exact rare-disease code (generalise it to its category, or remove it)');
  }
  if (retainedLabels.has('INSTITUTION') && retainedLabels.has('OCCUPATION')) {
    reasons.push('Institution and occupation kept together: likely to identify someone.');
    mustRemove.push('the institution or the occupation (remove or generalise one of them)');
  }

  // ── l-diversity ──────────────────────────────────────────────────────────
  // Count distinct sensitive attribute types still present in the retained set.
  // A low l value means the quasi-identifiers already narrow the sensitive
  // attribute to near-certainty.
  const retainedSensitive = new Set<string>(
    input.retainedQuasiSpans
      .filter((s) => SENSITIVE_LABELS.has(s.label))
      .map((s) => s.label)
  );
  // Also check detected (pre-replacement) spans that weren't suppressed.
  const detectedSensitive = new Set<string>(
    input.detectedSpans
      .filter((s) => SENSITIVE_LABELS.has(s.label) && !retainedLabels.has(s.label))
      .map((s) => s.label)
  );
  // l-diversity is about sensitive attributes: with none present it does not
  // apply (it is not "0"), so it must not lower k. Before this, keeping one
  // institution name with no sensitive attribute scored HIGH risk.
  const sensitiveCount = retainedSensitive.size + detectedSensitive.size;
  const lValue = retainedCount === 0 || sensitiveCount === 0 ? Infinity : sensitiveCount;

  if (isFinite(lValue) && lValue < 2) {
    reasons.push(
      `l-diversity = ${lValue} — sensitive attribute type is nearly deterministic from quasi-identifiers.`
    );
  }

  const level: RiskLevel =
    mustRemove.length > 0 ? 'HIGH' : retainedCount >= 2 || (isFinite(lValue) && lValue < 2) ? 'MEDIUM' : 'LOW';

  if (level === 'LOW' && reasons.length === 0) {
    reasons.push('All quasi-identifiers suppressed or generalised.');
  }

  // Breakdown for display
  const counts: Record<string, number> = {};
  for (const s of input.detectedSpans) {
    counts[s.label] = (counts[s.label] ?? 0) + 1;
  }
  for (const s of input.retainedQuasiSpans) {
    counts[s.label] = (counts[s.label] ?? 0) + 1;
  }
  const breakdown = Object.entries(counts).map(([label, count]) => ({
    label,
    count,
    action: retainedLabels.has(label as Span['label']) ? 'kept (quasi)' : 'redacted',
  }));

  return {
    level,
    kAnonymity: null,
    mustRemove,
    lDiversity: isFinite(lValue) ? lValue : 99,
    reasons,
    breakdown,
  };
}
