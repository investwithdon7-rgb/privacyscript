/**
 * Line-aware detection (synthetic text only): institution names stop at line
 * breaks, their neighbouring name/town lines get their own spans, letter
 * place-and-date lines, and names repeated across the document.
 */
import { describe, it, expect } from 'vitest';
import { detect, exactMentions } from '@/engine/detect';

const hidden = (text: string, needle: string) => {
  const d = detect(text);
  const at = text.indexOf(needle);
  return [...d.spans, ...d.quasiSpans].some((s) => s.start <= at && s.end >= at + needle.length);
};
const hiddenDirect = (text: string, needle: string, from = 0) => {
  const d = detect(text);
  const at = text.indexOf(needle, from);
  return d.spans.some((s) => (s.captureStart ?? s.start) <= at && (s.captureEnd ?? s.end) >= at + needle.length);
};

describe('institution names stop at line breaks', () => {
  it('does not run "…Hospital" into the next line', () => {
    const text = 'DISCHARGE SUMMARY - Riverside General Hospital\nPatient: Zqxwarden Plumtree\n';
    const d = detect(text);
    for (const s of d.quasiSpans.filter((q) => q.label === 'INSTITUTION')) {
      expect(text.slice(s.start, s.end)).not.toContain('\n');
    }
    // …so the patient line is not swallowed into one giant name.
    const name = d.spans.find((s) => s.label === 'NAME')!;
    expect(text.slice(name.start, name.end)).not.toContain('Hospital');
  });
});

describe('address blocks', () => {
  it('hides the writer above a hospital line and the town below it', () => {
    const text = 'Yours sincerely,\nConsultant: Quillon Brackwater\nLeicester General Hospital\nLeicester, LE1 5WW\n';
    expect(hiddenDirect(text, 'Quillon Brackwater')).toBe(true);
    expect(hiddenDirect(text, 'Leicester', text.indexOf('\nLeicester,') + 1)).toBe(true);
  });

  it('finds the town under a heading that ends with a hospital word, across a blank line', () => {
    const text = 'Siloah St. Trudpert Klinikum\n\nPforzheim\n\nSehr geehrter Herr Dr. Speer,\n';
    expect(hiddenDirect(text, 'Pforzheim')).toBe(true);
  });

  it('leaves department and section headings alone', () => {
    const text = 'Zentrale Notaufnahme\nKlinikum Nord\nAbteilung für Kardiologie\nCENTRO EMISOR\nHospital General\nSALUD LABORAL\n';
    expect(hiddenDirect(text, 'Zentrale Notaufnahme')).toBe(false);
    expect(hiddenDirect(text, 'Abteilung')).toBe(false);
    expect(hiddenDirect(text, 'CENTRO EMISOR')).toBe(false);
  });
});

describe("letter place-and-date line", () => {
  it('hides the town', () => {
    expect(hidden('Gießen, 15.07.2026\n\nVerlegungsbrief', 'Gießen')).toBe(true);
    expect(hidden('Granada, 26-01-2026\n', 'Granada')).toBe(true);
    expect(hidden('Hamburg, den 2. Mai 2024\n', 'Hamburg')).toBe(true);
  });
  it('does not hide doses or measurements', () => {
    expect(hidden('Latanoprost, 1 Tropfen täglich\n', 'Latanoprost')).toBe(false);
    expect(hidden('Sinusrhythmus, 78/min\n', 'Sinusrhythmus')).toBe(false);
  });
});

describe('names repeated across the document', () => {
  it('hides later mentions of a found name, including its parts', () => {
    const text =
      'Patient: Zqxwarden Plumtree\nDiagnosis: asthma.\n\nRef: Zqxwarden Plumtree, email on file.\n' +
      'Rotated page. Patient Zqxwarden seen on review.\n';
    expect(hiddenDirect(text, 'Zqxwarden Plumtree', text.indexOf('Ref:'))).toBe(true);
    expect(hiddenDirect(text, 'Zqxwarden', text.indexOf('Rotated'))).toBe(true);
  });

  it('does not spread a word that is also used in lower case, or a drug', () => {
    const text = 'Patient: Rose Quillfeather\nA rose rash.\nNaam: Dexamethasone\nGave Dexamethasone 4 mg.\n';
    expect(hiddenDirect(text, 'Rose', text.indexOf('rash') - 6)).toBe(false);
    expect(hiddenDirect(text, 'Dexamethasone', text.indexOf('Gave'))).toBe(false);
  });

  it('repeats what the user confirmed, exactly', () => {
    const text = 'Seen by Plumtree. Plumtree agreed. plumtree tea.';
    const spans = exactMentions(text, [{ text: 'Plumtree', label: 'NAME', category: 'HIPAA' }], [{ start: 8, end: 16 }]);
    expect(spans.map((s) => s.start)).toEqual([18]);
  });
});
