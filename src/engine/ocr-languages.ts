/**
 * Which OCR language data to load for scanned pages and pictures.
 *
 * Seven languages ship with the site (public/tesseract/lang/). Only what a
 * document needs is loaded: its main language plus English (clinical
 * documents mix in English terms and names; English data is always there).
 * "Automatic" recommends the language from the document's own text: the
 * text layer for typed PDFs, a quick English read of the first page for
 * scans. The user can override it on the upload screen.
 */
import { detectLanguage, LANGUAGE_NAMES, type Lang } from '@/engine/language';

export const OCR_CODES: Record<Lang, string> = {
  en: 'eng',
  de: 'deu',
  fr: 'fra',
  es: 'spa',
  it: 'ita',
  nl: 'nld',
  pt: 'por',
};

export type OcrChoice = 'auto' | Lang;

export const OCR_CHOICES: Array<{ id: OcrChoice; label: string }> = [
  { id: 'auto', label: 'Automatic (recommended)' },
  ...(Object.keys(OCR_CODES) as Lang[]).map((l) => ({ id: l, label: LANGUAGE_NAMES[l] })),
];

export interface OcrLanguagePlan {
  /** Tesseract language string, e.g. "deu+eng". */
  codes: string;
  /** The main language used. */
  lang: Lang;
  /** How it was chosen, for the audit log. */
  how: 'automatic' | 'chosen by the user' | 'default (too little text to tell)';
}

export function planOcrLanguages(choice: OcrChoice, sampleText: string): OcrLanguagePlan {
  if (choice !== 'auto') return { codes: codesFor(choice), lang: choice, how: 'chosen by the user' };
  const guess = detectLanguage(sampleText);
  if (!guess.lang) return { codes: 'eng', lang: 'en', how: 'default (too little text to tell)' };
  return { codes: codesFor(guess.lang), lang: guess.lang, how: 'automatic' };
}

function codesFor(lang: Lang): string {
  return lang === 'en' ? 'eng' : `${OCR_CODES[lang]}+eng`;
}
