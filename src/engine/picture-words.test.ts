import { describe, expect, it } from 'vitest';
import { pictureRanges, pictureWordCandidates } from '@/engine/picture-words';

describe('picture word safety net', () => {
  const typed = 'Dear colleague, the patient was received in clinic today.';
  const picture = 'RECEIVED 12 MAR\nZgxpicture Canary\nDr Quellwitz signed';
  const text = typed + '\n' + picture + '\n\n';
  const ranges = pictureRanges([{ text: typed + '\n' + picture, pictures: { offset: typed.length + 1 } }]);

  it('offers unknown capitalised words in pictures once, however OCR spelt them', () => {
    const got = pictureWordCandidates(text, ranges, []).map((s) => s.text);
    expect(got).toEqual(expect.arrayContaining(['Zgxpicture', 'Canary', 'Quellwitz']));
    // "RECEIVED" is used in lower case in the letter; "Dr" and "signed" are stamp words / lower case.
    expect(got).not.toContain('RECEIVED');
    expect(got).not.toContain('MAR'.toLowerCase());
    expect(got).not.toContain('signed');
  });

  it('skips words already covered by a detection and ignores typed text', () => {
    const start = text.indexOf('Quellwitz');
    const got = pictureWordCandidates(text, ranges, [{ start, end: start + 9 }]).map((s) => s.text);
    expect(got).not.toContain('Quellwitz');
    expect(got).not.toContain('Dear');
  });
});
