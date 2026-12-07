import { describe, it, expect } from 'vitest';
import { assessRisk } from '@/engine/risk';
import type { Span } from '@/engine/detect';

const q = (label: Span['label']): Span => ({
  start: 0,
  end: 5,
  text: 'x',
  label,
  category: 'QUASI',
  source: 'rule',
  confidence: 1,
});

describe('single-record risk', () => {
  it('one kept institution, no sensitive attribute: not HIGH (l-diversity does not apply)', () => {
    const r = assessRisk({ detectedSpans: [], retainedQuasiSpans: [q('INSTITUTION')], recordCount: 1 });
    expect(r.level).toBe('LOW');
    expect(r.kAnonymity).toBeNull(); // one record: not applicable, never a made-up number
    expect(r.mustRemove).toEqual([]);
  });

  it('a kept rare-disease code is still HIGH', () => {
    const r = assessRisk({ detectedSpans: [], retainedQuasiSpans: [q('RARE_DISEASE_ICD')], recordCount: 1 });
    expect(r.level).toBe('HIGH');
  });

  it('institution plus occupation is still HIGH', () => {
    const r = assessRisk({
      detectedSpans: [],
      retainedQuasiSpans: [q('INSTITUTION'), q('OCCUPATION')],
      recordCount: 1,
    });
    expect(r.level).toBe('HIGH');
  });
});

describe('reviewer sign-off and the release gate', () => {
  it('approves only when every answer is no, recipients are set and outside information was considered', async () => {
    const { reviewOutcome, reviewRecord } = await import('@/engine/anon-review');
    const all = { direct: 'no', context: 'no', singling: 'no', linking: 'no', inference: 'no' } as const;
    expect(reviewOutcome({ answers: all, recipients: 'partner', externalInfoConsidered: false })).toBe('incomplete');
    expect(reviewOutcome({ answers: { ...all, context: 'yes' }, recipients: 'partner', externalInfoConsidered: true })).toBe('not-anonymous');
    const rec = reviewRecord({ answers: all, recipients: 'public', externalInfoConsidered: true })!;
    expect(rec.outcome).toBe('approved');
    expect(Object.keys(rec)).toEqual(['answers', 'recipients', 'externalInfoConsidered', 'outcome', 'at']);
  });

  it('blocks anonymised release of one record without sign-off, and never lets sign-off override a failed check', async () => {
    const { releaseBlockReason } = await import('@/hooks/useDeidentification');
    const { getSession } = await import('@/state/session');
    const risk = assessRisk({ detectedSpans: [], retainedQuasiSpans: [], recordCount: 1 });
    const approved = { answers: { direct: 'no', context: 'no', singling: 'no', linking: 'no', inference: 'no' }, recipients: 'partner', externalInfoConsidered: true, outcome: 'approved', at: 'x' } as const;
    const base = { ...getSession(), mode: 'ANONYMISE' as const, risk, validation: { passed: true, leaks: [], originalsLeaked: [] } as never, error: null, finalReviewAck: true };
    expect(releaseBlockReason(base)).toMatch(/reviewer assessment/);
    expect(releaseBlockReason({ ...base, anonReview: approved })).toBeNull();
    expect(releaseBlockReason({ ...base, anonReview: { ...approved, outcome: 'not-anonymous' } })).toMatch(/Pseudonymise/);
    // A failed leak check blocks even with sign-off.
    expect(releaseBlockReason({ ...base, anonReview: approved, validation: { passed: false, leaks: [], originalsLeaked: ['x'] } as never })).toMatch(/original identifier/);
    // A kept rare-disease code blocks even with sign-off.
    const rare = assessRisk({ detectedSpans: [], retainedQuasiSpans: [q('RARE_DISEASE_ICD')], recordCount: 1 });
    expect(releaseBlockReason({ ...base, risk: rare, anonReview: approved })).toMatch(/Remove/);
    // Pseudonymise needs no sign-off.
    expect(releaseBlockReason({ ...base, mode: 'PSEUDONYMISE' })).toBeNull();
    // Both modes need the final read-through of the cleaned document.
    expect(releaseBlockReason({ ...base, mode: 'PSEUDONYMISE', finalReviewAck: false })).toMatch(/Read the whole cleaned document/);
  });
});

describe('DICOM pixel gate', () => {
  it('blocks a DICOM whose likely burned-in text could not be read, in both modes, whatever was acknowledged', async () => {
    const { releaseBlockReason } = await import('@/hooks/useDeidentification');
    const { getSession } = await import('@/state/session');
    const risk = assessRisk({ detectedSpans: [], retainedQuasiSpans: [], recordCount: 1 });
    const base = { ...getSession(), format: 'DICOM' as const, risk, validation: { passed: true, leaks: [], originalsLeaked: [] } as never, error: null, finalReviewAck: true };
    for (const mode of ['PSEUDONYMISE', 'ANONYMISE'] as const) {
      expect(releaseBlockReason({ ...base, mode, parsedOriginal: { pixelCheck: 'unreadable' } as never })).toMatch(/burned into the picture/);
    }
    expect(releaseBlockReason({ ...base, mode: 'PSEUDONYMISE', parsedOriginal: { pixelCheck: 'checked' } as never })).toBeNull();
  });
});

describe('reviewer sign-off never overrides a mandatory check', () => {
  it('every technical failure blocks an approved anonymised release', async () => {
    const { releaseBlockReason } = await import('@/hooks/useDeidentification');
    const { getSession } = await import('@/state/session');
    const risk = assessRisk({ detectedSpans: [], retainedQuasiSpans: [], recordCount: 1 });
    const approved = { answers: { direct: 'no', context: 'no', singling: 'no', linking: 'no', inference: 'no' }, recipients: 'partner', externalInfoConsidered: true, outcome: 'approved', at: 'x' } as const;
    const ok = { passed: true, leaks: [], originalsLeaked: [] } as never;
    const base = { ...getSession(), mode: 'ANONYMISE' as const, risk, validation: ok, error: null, anonReview: approved, finalReviewAck: true };
    expect(releaseBlockReason(base)).toBeNull();
    const failing: Array<[string, Record<string, unknown>]> = [
      ['pipeline error', { error: 'OCR failed' }],
      ['checks not run', { validation: null as never }],
      ['leak', { validation: { passed: false, leaks: [], originalsLeaked: ['x'] } as never }],
      ['unreadable script', { scriptWarning: { severity: 'UNREADABLE', scripts: ['Thai'] } as never }],
      ['partial script not removed', { scriptWarning: { severity: 'PARTIAL', scripts: ['Thai'] } as never, scriptAcknowledged: true, scriptRemovalVerified: false }],
      ['unclear PDF text not looked at', { format: 'PDF_TYPED', pictureReviewPages: [2], pictureReviewAck: false }],
      ['DICOM pixels unreadable', { format: 'DICOM', parsedOriginal: { pixelCheck: 'unreadable' } as never }],
      ['DICOM too many frames', { format: 'DICOM', parsedOriginal: { pixelCheck: 'too-many' } as never }],
      ['context sentence undecided', { contextFlags: [{ id: 0, start: 0, end: 5, text: 'x', reason: 'r', category: 'family' }], contextDecisions: {} }],
      ['final read-through not confirmed', { finalReviewAck: false }],
      ['user marked text that cannot be placed', { unplaceableMark: 'x' }],
      ['must-remove detail kept', { risk: { ...risk, mustRemove: ['the passage about an unusual event or first/only case'], level: 'HIGH' } }],
    ];
    for (const [why, patch] of failing) {
      expect(releaseBlockReason({ ...base, ...patch } as never), why).not.toBeNull();
    }
  });
});
