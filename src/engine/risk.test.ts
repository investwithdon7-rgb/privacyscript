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
    expect(r.kAnonymity).toBeGreaterThanOrEqual(5);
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
