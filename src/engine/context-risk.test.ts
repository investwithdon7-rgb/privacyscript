import { describe, expect, it } from 'vitest';
import { contextRisk, documentContextFlags } from '@/engine/context-risk';

const cat = (t: string) => documentContextFlags(t).map((f) => f.category);

describe('document context flags', () => {
  it('finds each category in clinical letters, in several languages', () => {
    expect(cat('He was the first reported case of this variant in the UK.')).toEqual(['event']);
    expect(cat('Sie wurde nach dem Messerangriff am Bahnhof eingeliefert.')).toEqual(['event']);
    expect(cat('She was recruited from the memory clinic in March for the trial.')).toEqual(['recruitment']);
    expect(cat('Paciente reclutado en el centro del estudio de Valencia.')).toEqual(['recruitment']);
    expect(cat('See our letter of 3 March and the previous admission report.')).toEqual(['linkage']);
    expect(cat('Ons kenmerk staat bovenaan deze brief vermeld.')).toEqual(['linkage']);
    expect(cat('She is a widowed mother of five who cares for her brother.')).toEqual(['family']);
    expect(cat('Il travaille comme pilote de ligne depuis vingt ans.')).toEqual(['occupation']);
    expect(cat('He lives in a small village on the coast with his dog.')).toEqual(['geography']);
    expect(cat('Woont in een klein dorp bij de grens.')).toEqual(['geography']);
  });

  it('leaves ordinary clinical sentences alone', () => {
    expect(cat('Blood pressure 132/84. Continue metformin 500 mg twice daily. Review in six weeks.')).toEqual([]);
    expect(cat('The patient was born in 1950 and has type 2 diabetes.')).toEqual([]);
  });
});

describe('context risk', () => {
  it('blocks events and links to other records on their own', () => {
    expect(contextRisk(['event'], 0).mustRemove).toHaveLength(1);
    expect(contextRisk(['linkage'], 0).mustRemove).toHaveLength(1);
  });
  it('warns, but does not block, an ordinary job, place, family or study detail on its own', () => {
    for (const c of ['occupation', 'geography', 'family', 'recruitment'] as const) {
      const r = contextRisk([c], 0);
      expect(r.mustRemove).toEqual([]);
      expect(r.reasons[0]).toMatch(/^Warning/);
    }
  });
  it('blocks combinations that single someone out', () => {
    expect(contextRisk(['geography', 'family'], 0).mustRemove).toHaveLength(1);
    expect(contextRisk(['occupation', 'recruitment'], 0).mustRemove).toHaveLength(1);
    expect(contextRisk(['geography'], 1).mustRemove).toHaveLength(1);
    expect(contextRisk(['geography', 'family'], 0).reasons.every((r) => r.startsWith('Must'))).toBe(true);
  });
});
