import {
  IDENTIFIER_RULES,
  type IdentifierLabel,
  type IdentifierCategory,
  rareIcdTier,
  type RareIcdTier,
  isValidNhsNumber,
} from '@/lib/identifiers';

export interface Span {
  start: number;
  end: number;
  text: string;
  label: IdentifierLabel;
  category: IdentifierCategory;
  source: 'rule' | 'ner';
  confidence?: number; // 0..1 for NER; rules default to 1.
  /** Optional captured group offset (for patterns where the identifier is a sub-capture). */
  captureStart?: number;
  captureEnd?: number;
  /** Set on RARE_DISEASE_ICD spans to carry the Orphanet prevalence tier. */
  rareTier?: RareIcdTier;
  /**
   * Overrides the label-derived priority in overlap resolution. Used for
   * downgraded spans (e.g. an NHS-shaped number that fails its checksum is
   * kept as REFERENCE_ID but must lose to an overlapping PHONE match).
   */
  priorityOverride?: number;
  /** ISO country of a national identifier (jurisdiction suggestion). */
  country?: string;
}

export interface DetectionResult {
  spans: Span[];
  /** Counts grouped by label, after dedupe. */
  counts: Record<string, number>;
  /** Quasi-identifier spans that need user confirmation before redaction. */
  quasiSpans: Span[];
  /**
   * NER-detected spans with confidence between 0.5 and 0.85 that are not yet
   * committed to the active span list. The user reviews these per-span before
   * the replace pass runs.
   */
  uncertainSpans: Span[];
}

/**
 * Run all regex rules over the text and return raw spans.
 * The engine handles overlap reconciliation downstream.
 *
 * Implementation note
 * -------------------
 * We deliberately keep the per-rule matchAll loop (rather than a combined
 * alternation regex) because it lets every rule fire INDEPENDENTLY. mergeSpans
 * then resolves overlaps by priority. A single alternation regex would advance
 * past a low-priority broad match (e.g. POSTCODE_EU swallowing "CP… ") and
 * never give a higher-priority narrow rule starting inside that span the
 * chance to fire — a correctness regression caught by the synthetic Denmark
 * CPR test. The per-rule loop remains the right shape; what was expensive
 * about the original (the IDENTIFIER_RULES.find call inside the merge inner
 * loop) is fixed below by PRIORITY_BY_LABEL.
 */
/**
 * OCR often reads digits as look-alike letters ("07700 9OO123", "2l/03/1961").
 * In tokens that are mostly digits, read O/o as 0, I/l/| as 1, S as 5 and B
 * as 8. Same length, so positions stay the same.
 */
export function repairOcrDigits(text: string): string {
  return text.replace(/[0-9OoIl|SB][0-9OoIl|SB./-]{2,}/g, (tok) => {
    const digits = (tok.match(/\d/g) ?? []).length;
    const letters = (tok.match(/[OoIl|SB]/g) ?? []).length;
    // Mostly digits, with at most one look-alike letter per two digits.
    if (digits < 2 || letters === 0 || letters * 2 > digits) return tok;
    return tok.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
  });
}

export function runRules(text: string): Span[] {
  const spans = runRulesOn(text);
  // Numbers with OCR letter slips: rules on the repaired copy; new finds are
  // kept with the original characters (same positions).
  const repaired = repairOcrDigits(text);
  if (repaired !== text) {
    for (const sp of runRulesOn(repaired)) {
      // Already found whole on the original text: nothing new.
      if (spans.some((o) => o.start <= sp.start && o.end >= sp.end)) continue;
      spans.push({ ...sp, text: text.slice(sp.start, sp.end) });
    }
  }
  return spans;
}

function runRulesOn(text: string): Span[] {
  const spans: Span[] = [];
  for (const rule of IDENTIFIER_RULES) {
    // Reset lastIndex so the same rule can be reused safely.
    rule.pattern.lastIndex = 0;
    const matches = text.matchAll(rule.pattern);
    for (const m of matches) {
      if (m.index === undefined) continue;

      // If the rule captures a sub-group, prefer the capture as the redaction
      // target (e.g. "MRN: 12345" -> redact only "12345"). Some patterns
      // alternate between capture groups (e.g. AGE_OVER_89 has both
      // "age: X" and "X years old" forms) — pick the first non-undefined.
      const capture = m.slice(1).find((g) => g !== undefined);
      const captureIdx = capture
        ? (m[0].lastIndexOf(capture) >= 0 ? m[0].lastIndexOf(capture) : m[0].indexOf(capture))
        : -1;
      let captureStart =
        capture && captureIdx >= 0 ? m.index + captureIdx : undefined;
      let captureEnd =
        capture && captureIdx >= 0 ? captureStart! + capture.length : undefined;
      let spanEnd = m.index + m[0].length;
      // Checksummed identifiers (PESEL, BSN, NIR…): a number of the right
      // shape that fails its check is not that identifier.
      if (rule.validate && !rule.validate(capture ?? m[0])) continue;

      // Special filter: NAME captures — case-insensitive rules ('gi') lose
      // the capitalisation guard baked into the pattern, so "specialist nurse
      // home visit" captures "home visit" as a name. Trim the capture to the
      // leading run of plausible name words; drop the span if none remain.
      // Case-sensitive NAME rules keep their guard and are left alone (the
      // FHIR JSON rule's capture legitimately starts with a quote character).
      if (
        rule.label === 'NAME' &&
        rule.pattern.flags.includes('i') &&
        capture &&
        captureStart !== undefined
      ) {
        const keptLen = trimNameCapture(capture);
        if (keptLen === null) continue;
        if (keptLen < capture.length) {
          const newCaptureEnd = captureStart + keptLen;
          // The capture sits at the tail of these matches — shrink the span
          // with it so trailing non-name words are not redacted.
          if (captureEnd === spanEnd) spanEnd = newCaptureEnd;
          captureEnd = newCaptureEnd;
        }
      }

      // Special filter: NHS number — the 3-3-4 digit shape also matches phone
      // numbers; only label it NHS_NUMBER when the mod-11 checksum holds.
      // Checksum failures are still redacted (leak beats mislabel) but as
      // REFERENCE_ID with a priority below PHONE, so a phone number that
      // happens to have the NHS shape resolves to its correct PHONE label
      // while a bare 10-digit code the phone rule can't see stays covered.
      let label = rule.label;
      let category = rule.category;
      let priorityOverride: number | undefined;
      if (rule.label === 'NHS_NUMBER' && !isValidNhsNumber(m[0])) {
        label = 'REFERENCE_ID';
        category = 'HIPAA';
        priorityOverride = 65; // below PHONE (70)
      }

      // Special filter: ICD-10 — only flag if it's a rare-disease code.
      let rareTier: RareIcdTier | undefined;
      if (rule.label === 'RARE_DISEASE_ICD') {
        rareTier = rareIcdTier(m[0]) ?? undefined;
        if (!rareTier) continue;
      }

      // Special filter: AGE_OVER_89 — only flag if the number is >= 90.
      // AGE_OVER_89_PATTERN has two mutually exclusive capture groups:
      //   group 1: "age: 95"  → digit string in m[1]
      //   group 2: "95 years old" → digit string in m[2]
      if (rule.label === 'AGE_OVER_89') {
        const ageStr = m[1] ?? m[2] ?? m[0].match(/\d+/)?.[0] ?? '0';
        const num = parseInt(ageStr, 10);
        if (num < 90 || num > 130) continue;
      }

      spans.push({
        start: m.index,
        end: spanEnd,
        text: text.slice(m.index, spanEnd),
        label,
        category,
        source: 'rule',
        confidence: 1,
        captureStart,
        captureEnd,
        rareTier,
        priorityOverride,
        country: rule.country,
      });
    }
  }
  return [...spans, ...addressBlockSpans(text, spans)];
}

const NAME_TITLES = new Set(
  ('dr dr. mr mrs ms miss prof prof. professor sir dame nurse rev dhr mevr mw mevrouw meneer herr herrn frau sr sra srta ' +
    'dra señor señora mme mlle madame monsieur sig signor signora pt pat patient patientin arzt ärztin oberarzt ' +
    'oberärztin assistenzarzt assistenzärztin chefarzt chefärztin vertretungsarzt vertretungsärztin stationsarzt ' +
    'stationsärztin physiotherapeut physiotherapeutin angehöriger angehörige').split(' ')
);
// Drug-name endings and abstract-noun endings that no name part has.
const NOT_A_NAME_PART =
  /(?:cillin|cilline|mycin|mycine|azole|prazol|prazole|statin|statine|sartan|pril|olol|mab|nib|platin|platine|asone|tidine|apine|oxacin|oxacine|cycline|heit|keit|ation|tät|schaft|dienst|ción|logie|logía|ismus)$/u;

/**
 * NAME spans for further mentions of names already found: the full name
 * (any spacing, any case) and each distinctive part on its own (4+ letters,
 * written with a capital, never used in lower case in this text, not a
 * title or heading word). Positions already covered are skipped.
 */
export function nameMentions(
  text: string,
  names: string[],
  existing: Array<{ start: number; end: number }>
): Span[] {
  if (names.length === 0) return [];
  const covered = new Uint8Array(text.length);
  for (const r of existing) covered.fill(1, Math.max(0, r.start), Math.min(text.length, r.end));
  const hits = (s: number, e: number) => {
    for (let i = s; i < e; i++) if (covered[i]) return true;
    return false;
  };
  const lower = new Set(text.match(/(?<![\p{L}])\p{Ll}[\p{L}'’]+/gu) ?? []);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = new Map<string, RegExp>();
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, ' ');
    const words = name
      .split(' ')
      .map((w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
      .filter((w) => w && !NAME_TITLES.has(w.toLowerCase()));
    if (words.length === 0) continue;
    const full = words.join(' ');
    if (words.length > 1 && full.length >= 5) {
      patterns.set('F' + full.toLowerCase(), new RegExp(`(?<![\\p{L}\\p{N}])${words.map(esc).join('[\\s\\-]+')}(?![\\p{L}\\p{N}])`, 'giu'));
    }
    // A part alone only from a full name (first + last): a single word
    // captured by a "Name:" field is too often a drug or a role.
    if (words.length < 2) continue;
    for (const w of words) {
      if (w.length < 4 || !/^\p{Lu}/u.test(w) || w === w.toUpperCase()) continue;
      const lw = w.toLowerCase();
      if (lower.has(lw) || HEADING_WORDS.has(lw) || NAME_TITLES.has(lw) || NOT_A_NAME_PART.test(lw)) continue;
      patterns.set('P' + w, new RegExp(`(?<![\\p{L}\\p{N}])${esc(w)}(?![\\p{L}\\p{N}])`, 'gu'));
    }
  }
  const out: Span[] = [];
  // Longest first, so a full name wins over its parts.
  for (const re of Array.from(patterns.values()).sort((a, b) => b.source.length - a.source.length)) {
    for (const m of text.matchAll(re)) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      if (hits(s, e)) continue;
      covered.fill(1, s, e);
      out.push({ start: s, end: e, text: m[0], label: 'NAME', category: 'HIPAA', source: 'rule', confidence: 1 });
    }
  }
  return out;
}

/**
 * Every other mention of details the user confirmed or marked by hand
 * ("Plumtree" confirmed once → hidden on every page), matched exactly (same
 * capitals, whole words), with the confirmed span's label.
 */
export function exactMentions(
  text: string,
  confirmed: Array<{ text: string; label: IdentifierLabel; category: IdentifierCategory }>,
  existing: Array<{ start: number; end: number }>
): Span[] {
  const covered = new Uint8Array(text.length);
  for (const r of existing) covered.fill(1, Math.max(0, r.start), Math.min(text.length, r.end));
  const out: Span[] = [];
  const done = new Set<string>();
  for (const c of [...confirmed].sort((a, b) => b.text.length - a.text.length)) {
    const t = c.text.trim();
    if (t.length < 3 || done.has(t)) continue;
    done.add(t);
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`,
      'gu'
    );
    for (const m of text.matchAll(re)) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      let hit = false;
      for (let i = s; i < e && !hit; i++) hit = covered[i] === 1;
      if (hit) continue;
      covered.fill(1, s, e);
      out.push({ start: s, end: e, text: m[0], label: c.label, category: c.category, source: 'rule', confidence: 1 });
    }
  }
  return out;
}

// Words that belong to an institution or letter heading, never to a person
// or town on the neighbouring line.
const HEADING_WORDS = new Set(
  (
    'hospital hospitals clinic clinics klinik klinikum kliniken krankenhaus department abteilung unit service services ' +
    'administration centre center health healthcare nhs trust foundation medical university universität universitätsklinikum ' +
    'hôpital clinique ziekenhuis ospedale station ambulanz praxis main campus site locations location contact kontakt ' +
    'standorte telefon telephone tel fax email e-mail betreff subject re dear sehr guten liebe geachte estimado estimada ' +
    'madame monsieur objet asunto referral reason report summary letter brief arztbrief entlassbrief notes clinical ' +
    'nursing outpatient inpatient radiology cardiology neurology oncology pharmacy farmacia administrator consultant ' +
    // departments, roles and section headings seen in letter heads
    'nurse specialist technician doctor surgery laboratory diagnostic diagnostics information details status issue ' +
    'building pharmacist junior registrar secretary receptionist coordinator therapist notaufnahme dienst labor ' +
    'diagnostik versorgung einheit verwaltung patientenverwaltung befundbericht fachabteilung funktionsdiagnostik ' +
    'einrichtung afdeling consultas externas medicina cirugía servicio centro laboratoire unité établissement ' +
    'chirurgie pédiatrie pädiatrie dermatologie dermatologie kardiologie radiologie neurologie onkologie urologie ' +
    'psychiatrie gynäkologie orthopädie innere'
  ).split(' ')
);
const CAP_WORD = String.raw`\p{Lu}[\p{L}'’\-]+`;
const INSTITUTION_WORDS = String.raw`(?:Klinikum|Krankenhaus|Klinik|Kliniken|Universitätsklinikum|Hospital|Hospitals|Clinic|Clinique|Hôpital|Ziekenhuis|Ospedale|Infirmary|Medical\s+Cent(?:er|re))`;
const INSTITUTION_WORD_START = new RegExp(String.raw`^${INSTITUTION_WORDS}(?![\p{L}])`, 'u');
const INSTITUTION_WORD_END = new RegExp(String.raw`(?:^|[\s\-])${INSTITUTION_WORDS}$`, 'u');
const LINE_TAIL_RE = new RegExp(String.raw`((?:${CAP_WORD}[ \t]+){1,3}${CAP_WORD})[ \t]*$`, 'u');
const LINE_HEAD_RE = new RegExp(
  String.raw`^[ \t]*((?:${CAP_WORD}[ \t]+){0,3}${CAP_WORD})(?=[ \t]*(?:$|,|\d|\(|(?:Tel|Telefon|Phone|Fax)\b))`,
  'u'
);

/**
 * Address blocks: a hospital line is often preceded by the writer's name and
 * followed by the town ("Consultant: Garry Thompson ⏎ Leicester General
 * Hospital ⏎ Leicester, LE1 5WW"). Institution rules stop at line breaks
 * (so they can't swallow the next field in a PDF), and these neighbours get
 * their own spans instead: two to four capitalised words ending the nearest
 * line before → a name; capitalised words starting the nearest line after
 * and followed by nothing, a comma, a number or a phone label → a place (or
 * a name, when two or more words fill the line). Blank lines between are
 * skipped (up to two).
 */
function addressBlockSpans(text: string, spans: Span[]): Span[] {
  const out: Span[] = [];
  const seen = new Set<number>();
  const isHeading = (run: string) =>
    run.split(/[ \t]+/).some((w) => HEADING_WORDS.has(w.toLowerCase().replace(/[.:,]$/, '')));
  const push = (start: number, run: string, label: IdentifierLabel) => {
    // ALL-CAPS runs here are section headings ("CENTRO EMISOR"), not people.
    if (seen.has(start) || isHeading(run) || (/\s/.test(run) && run === run.toUpperCase())) return;
    seen.add(start);
    out.push({ start, end: start + run.length, text: run, label, category: 'HIPAA', source: 'rule', confidence: 1 });
  };

  const lines: Array<{ start: number; text: string }> = [];
  for (let i = 0; i <= text.length; ) {
    const nl = text.indexOf('\n', i);
    const end = nl < 0 ? text.length : nl;
    lines.push({ start: i, text: text.slice(i, end).replace(/\r$/, '') });
    if (nl < 0) break;
    i = nl + 1;
  }
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lines[mid].start <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // Lines that open (start) or close (end) with an institution.
  const opens = new Set<number>();
  const closes = new Set<number>();
  for (const sp of spans) {
    if (sp.label !== 'INSTITUTION') continue;
    const li = lineOf(sp.start);
    if (!lines[li].text.slice(0, sp.start - lines[li].start).trim()) opens.add(li);
    const le = lineOf(Math.max(sp.start, sp.end - 1));
    if (!lines[le].text.slice(sp.end - lines[le].start).trim()) closes.add(le);
  }
  // Short heading lines that start or end with a hospital word, even when no
  // institution rule matched ("Siloah St. Trudpert Klinikum").
  lines.forEach((L, li) => {
    const t = L.text.trim();
    if (!t || /[.!?;]$/.test(t) || t.split(/\s+/).length > 8) return;
    if (INSTITUTION_WORD_START.test(t)) opens.add(li);
    if (INSTITUTION_WORD_END.test(t)) closes.add(li);
  });
  const neighbour = (li: number, dir: -1 | 1) => {
    for (let k = li + dir, blanks = 0; k >= 0 && k < lines.length; k += dir) {
      if (lines[k].text.trim()) return k;
      if (++blanks > 2) return -1;
    }
    return -1;
  };
  for (const li of Array.from(opens)) {
    const k = neighbour(li, -1);
    if (k < 0 || opens.has(k) || closes.has(k)) continue;
    const m = LINE_TAIL_RE.exec(lines[k].text);
    if (m) push(lines[k].start + m.index + (m[0].length - m[0].trimStart().length), m[1], 'NAME');
  }
  for (const li of Array.from(closes)) {
    const k = neighbour(li, 1);
    if (k < 0 || opens.has(k) || closes.has(k)) continue;
    const next = lines[k].text;
    const m = LINE_HEAD_RE.exec(next);
    if (!m) continue;
    const lead = m[0].length - m[0].trimStart().length;
    const words = m[1].split(/[ \t]+/).length;
    const endsLine = !next.slice(lead + m[1].length).trim();
    push(lines[k].start + lead, m[1], words >= 2 && endsLine ? 'NAME' : 'ADDRESS_LINE');
  }
  return out;
}

// Lowercase words that may legitimately lead into a capitalised name word
// ("al-Hashimi", "van der Berg", "della Rovere").
const NAME_PARTICLES = new Set([
  'al', 'el', 'bin', 'binti', 'van', 'von', 'der', 'den', 'de', 'del',
  'della', 'di', 'da', 'ter', 'ten', 'la', 'le',
]);

/**
 * Length (in characters of the original capture) of the leading run of
 * plausible name words, or null when the capture contains none. A word
 * qualifies when it starts with a capital, or is a lowercase particle
 * (possibly hyphenated into a capitalised remainder, e.g. "al-Hashimi").
 * Trailing bare particles are dropped; at least one capitalised word must
 * survive.
 */
export function trimNameCapture(capture: string): number | null {
  const wordRe = /\S+/g;
  const words: Array<{ text: string; end: number }> = [];
  let wm: RegExpExecArray | null;
  while ((wm = wordRe.exec(capture))) {
    words.push({ text: wm[0], end: wm.index + wm[0].length });
  }

  let kept = 0;
  for (const w of words) {
    if (/^\p{Lu}/u.test(w.text)) {
      kept++;
      continue;
    }
    const base = w.text.split(/[-']/, 1)[0].toLowerCase();
    if (NAME_PARTICLES.has(base)) {
      kept++;
      continue;
    }
    break;
  }
  // Strip trailing words with no capital letter (bare particles).
  while (kept > 0 && !/\p{Lu}/u.test(words[kept - 1].text)) kept--;
  if (kept === 0) return null;
  return words[kept - 1].end;
}

/**
 * Merge overlapping spans into a union bounding box.
 *
 * When two spans overlap, we keep the span whose label has the higher priority
 * (or the longer span / NER preference on tie) BUT we expand its start/end to
 * cover the union of both spans.  This is critical: the old "pick winner and
 * discard loser" approach dropped the non-overlapping prefix of the lower-
 * priority span, leaving that text unredacted (PII leak).
 *
 * Example:
 *   Span A: start=0, end=10, priority=70 (PHONE)
 *   Span B: start=8, end=15, priority=88 (MRN)
 *   Old result → [8..15] — characters 0-7 leaked!
 *   New result → [0..15] with MRN label.
 */
export function mergeSpans(spans: Span[]): Span[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];

  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (!last || s.start >= last.end) {
      merged.push(s);
      continue;
    }
    // Overlap — pick the winning label/source; the span covers the full
    // union, and the part to REPLACE is the union of each span's own
    // replaced part. A context rule ("her daughter Amira", "PATIENT NAME:
    // JOHN BAKER") replaces only the name even when it merges with a model
    // detection of that name; the context words stay.
    const winner = pickWinner(last, s);
    const start = Math.min(last.start, s.start);
    const end = Math.max(last.end, s.end);
    const cs = Math.min(last.captureStart ?? last.start, s.captureStart ?? s.start);
    const ce = Math.max(last.captureEnd ?? last.end, s.captureEnd ?? s.end);
    merged[merged.length - 1] = {
      ...winner,
      start,
      end,
      captureStart: cs === start && ce === end ? undefined : cs,
      captureEnd: cs === start && ce === end ? undefined : ce,
    };
  }
  return merged;
}

function pickWinner(a: Span, b: Span): Span {
  const pa = priorityOf(a);
  const pb = priorityOf(b);
  if (pa !== pb) return pa > pb ? a : b;
  const la = a.end - a.start;
  const lb = b.end - b.start;
  if (la !== lb) return la > lb ? a : b;
  // Tie — prefer NER (it has semantic context).
  return a.source === 'ner' ? a : b;
}

/**
 * Precomputed label→priority map. The previous implementation called
 * IDENTIFIER_RULES.find(...) inside mergeSpans's inner loop, making span merge
 * O(spans × rules). With ~30 rules and hundreds of spans on a long document
 * that adds up. Computed once at module load.
 *
 * Note: a label can appear on multiple rules (e.g. IP has IPv4 and IPv6 at the
 * same priority, NAME has 4 context-anchored patterns at different priorities).
 * Keep the FIRST (highest) priority seen — matches the old .find() behaviour
 * because IDENTIFIER_RULES is ordered priority-descending per-label cluster.
 */
const PRIORITY_BY_LABEL: Map<IdentifierLabel, number> = (() => {
  const m = new Map<IdentifierLabel, number>();
  for (const r of IDENTIFIER_RULES) {
    if (!m.has(r.label)) m.set(r.label, r.priority);
  }
  return m;
})();

function priorityOf(span: Span): number {
  return span.priorityOverride ?? PRIORITY_BY_LABEL.get(span.label) ?? 50;
}

/**
 * Full detection pass for a text string. Combines rule output (and NER output
 * if provided), reconciles overlaps, and separates direct from quasi spans.
 *
 * NER confidence bucketing:
 *  ≥ 0.85 → auto-accepted (merged with rule spans)
 *  0.5 – 0.84 → uncertain (returned separately for per-span user review)
 *  < 0.5 → silently dropped (too noisy)
 */
export function detect(text: string, nerSpans: Span[] = []): DetectionResult {
  const NER_CONFIDENT_THRESHOLD = 0.85;
  const NER_UNCERTAIN_THRESHOLD = 0.5;

  // Split NER spans by confidence tier.
  const confidentNer = nerSpans.filter(
    (s) => (s.confidence ?? 1) >= NER_CONFIDENT_THRESHOLD
  );
  const uncertainNer = nerSpans.filter(
    (s) =>
      (s.confidence ?? 1) >= NER_UNCERTAIN_THRESHOLD &&
      (s.confidence ?? 1) < NER_CONFIDENT_THRESHOLD
  );

  const ruleSpans = runRules(text);
  const all = [...ruleSpans, ...confidentNer];
  // Names found with confidence are hidden at every other mention too
  // ("Patient: Anna Weber" … "Ref: Weber"), taken from the unmerged spans
  // so a name keeps its own boundaries.
  const confidentNames = all
    .filter((s) => s.label === 'NAME' && (s.source === 'rule' || (s.confidence ?? 1) >= 0.9))
    .map((s) => text.slice(s.captureStart ?? s.start, s.captureEnd ?? s.end));
  const merged = mergeSpans([...all, ...nameMentions(text, confidentNames, all)]);

  const direct = merged.filter((s) => s.category !== 'QUASI');
  const quasi = merged.filter((s) => s.category === 'QUASI');

  const counts: Record<string, number> = {};
  for (const s of merged) {
    counts[s.label] = (counts[s.label] ?? 0) + 1;
  }

  return {
    spans: direct,
    counts,
    quasiSpans: quasi,
    uncertainSpans: uncertainNer,
  };
}
