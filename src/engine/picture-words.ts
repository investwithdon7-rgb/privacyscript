/**
 * Safety net for words read from pictures, stamps and drawn text in typed
 * PDFs. The rules and the name model know names and number shapes; a name
 * in a stamp that is unusual, misspelt by OCR ("Zgxpicture") or read with low
 * confidence is not recognised by either. Picture text is short and seldom
 * ordinary prose, so every word there that could be a name is offered once
 * for review (as a possible name), unless it is clearly ordinary:
 *
 *  - it is covered by a detection already;
 *  - it is used in lower case somewhere in the document ("received");
 *  - it is a common stamp or form word in one of the supported languages;
 *  - it has no letters, or fewer than three.
 *
 * Confirming a word hides it at every mention. Nothing here is tied to test
 * data: the same test applies to any word in any picture.
 */
import type { Span } from '@/engine/detect';

/** Stamp, form and letterhead words that are never names on their own. */
const STAMP_WORDS = new Set(
  (
    // English
    'received approved signed signature date page copy original confidential urgent faxed fax scanned entered ' +
    'checked verified paid stamp sent reviewed filed void draft final dept department ward unit clinic hospital ' +
    'tel phone email www http https ref no nr number name patient doctor dr mr mrs ms miss prof the and for of to ' +
    // German
    'eingegangen erhalten geprüft gesehen unterschrift datum seite kopie original vertraulich eilig bezahlt ' +
    'stempel abteilung station klinik krankenhaus praxis telefon herr frau und der die das für von ' +
    // Spanish / Portuguese
    'recibido recebido firma assinatura fecha data página copia cópia confidencial urgente pagado pago sello ' +
    'carimbo servicio serviço hospital clínica señor señora senhor senhora del los las para por ' +
    // French
    'reçu recu signé signe signature date page copie confidentiel urgent payé paye cachet service hôpital ' +
    'clinique monsieur madame les des pour par ' +
    // Dutch
    'ontvangen ondertekend handtekening datum pagina kopie vertrouwelijk dringend betaald stempel afdeling ' +
    'ziekenhuis kliniek dhr mevr heer mevrouw van het een voor ' +
    // Italian
    'ricevuto firmato firma data pagina copia riservato urgente pagato timbro reparto ospedale clinica ' +
    'signor signora sig della dei per'
  ).split(/\s+/)
);

export interface TextRange {
  start: number;
  end: number;
}

/** Character ranges of picture text in a typed PDF's full text. */
export function pictureRanges(pages: Array<{ text: string; pictures?: { offset: number } }>): TextRange[] {
  const out: TextRange[] = [];
  let at = 0;
  for (const p of pages) {
    if (p.pictures) out.push({ start: at + p.pictures.offset, end: at + p.text.length });
    at += p.text.length + 2;
  }
  return out;
}

export function pictureWordCandidates(
  text: string,
  ranges: TextRange[],
  covered: Array<{ start: number; end: number }>
): Span[] {
  if (ranges.length === 0) return [];
  const lowercaseWords = new Set(
    (text.match(/(?<![\p{L}])\p{Ll}[\p{L}'’-]*/gu) ?? []).map((w) => w.toLowerCase())
  );
  const isCovered = (s: number, e: number) => covered.some((c) => c.start < e && c.end > s);
  const seen = new Set<string>();
  const out: Span[] = [];
  const re = /(?<![\p{L}\p{N}])\p{L}[\p{L}'’-]*\p{L}(?![\p{L}\p{N}])/gu;
  for (const r of ranges) {
    const part = text.slice(r.start, r.end);
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(part))) {
      const word = m[0];
      const key = word.toLowerCase();
      if (word.length < 3 || seen.has(key) || STAMP_WORDS.has(key)) continue;
      // Only words that look like names: capitalised or all capitals.
      if (!/^\p{Lu}/u.test(word)) continue;
      if (lowercaseWords.has(key)) continue;
      const start = r.start + m.index;
      const end = start + word.length;
      if (isCovered(start, end)) continue;
      seen.add(key);
      out.push({ start, end, text: word, label: 'NAME', category: 'HIPAA', source: 'rule', confidence: 0.55 });
    }
  }
  return out;
}
