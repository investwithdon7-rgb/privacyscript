/**
 * Identifier rule catalogue. Each rule pairs a label with a RegExp.
 * Rules are tagged with a category so the engine can decide per-mode behaviour.
 *
 * Regex notes:
 *  - All patterns use the 'gi' flags so the engine can iterate matchAll().
 *  - Patterns are written to minimise false positives in clinical text. When in
 *    doubt we prefer a labelled-context pattern (e.g. "MRN: 12345") over a bare
 *    digit-count match.
 *  - Patterns that overlap will be reconciled by the engine using priority
 *    (higher = wins). Names are intentionally NOT regex-detected — that is the
 *    NER model's responsibility.
 */

export type IdentifierCategory =
  | 'HIPAA' // one of the 18 Safe Harbor identifiers
  | 'EU' // EU/UK national identifiers
  | 'QUASI'; // quasi-identifier — flag, do not auto-redact

export type IdentifierLabel =
  // HIPAA 18
  | 'NAME' // Detected by NER only — no reliable regex pattern for names.
  | 'DATE'
  | 'PHONE'
  | 'FAX'
  | 'EMAIL'
  | 'SSN'
  | 'MRN'
  | 'INSURANCE_ID'
  | 'ACCOUNT_NUMBER'
  | 'LICENSE'
  | 'VEHICLE_VIN'
  | 'DEVICE_ID'
  | 'REFERENCE_ID'    // HIPAA #18 — any other unique identifying number/code
  | 'URL'
  | 'IP'
  | 'BIOMETRIC'
  | 'POSTCODE_US'
  | 'ADDRESS_LINE'
  // EU / UK
  | 'NHS_NUMBER'
  | 'UK_NINO'
  | 'POSTCODE_UK'
  | 'POSTCODE_EU'
  | 'NATIONAL_ID_DK_CPR'
  | 'NATIONAL_ID_NL_BSN'
  | 'NATIONAL_ID_ES'
  | 'NATIONAL_ID_IT_CF'
  | 'NATIONAL_ID_CH_AHV'
  | 'IBAN'
  | 'PASSPORT'
  | 'NATIONAL_ID' // other national IDs (EU countries, Mexico): see identifiers-eu.ts
  // Quasi-identifiers
  | 'RARE_DISEASE_ICD'
  | 'INSTITUTION'
  | 'ETHNICITY'
  | 'OCCUPATION'
  | 'AGE_OVER_89';

export interface IdentifierRule {
  label: IdentifierLabel;
  category: IdentifierCategory;
  description: string;
  pattern: RegExp;
  /** Higher priority wins on overlap. */
  priority: number;
  /** Checksum / plausibility check on the matched value (capture if any). */
  validate?: (value: string) => boolean;
  /** ISO country the identifier belongs to (for the jurisdiction suggestion). */
  country?: string;
}

/* ----------------------------------------------------------------------------
 * HIPAA Safe Harbor identifiers
 * --------------------------------------------------------------------------*/

// Dates: matches DOB-like and admission-like dates in many common formats.
// Examples caught: 01/02/2024, 1-2-24, 2024-01-02, 2 Jan 2024, Jan 2, 2024.
// Numeric dates keep ONE separator throughout: with a mixed class "3.0/10"
// (a pain score) and "40-0-40" (a dosing schedule) looked like dates.
// validDateShape then rejects impossible days and months.
const DATE_PATTERN =
  /\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}-\d{1,2}-\d{2,4}|\d{1,2}\.\d{1,2}\.\d{2,4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{2,4})\b/gi;

/**
 * Numeric dates must be possible: day 1–31 and month 1–12 in either order
 * (d/m/y or m/d/y), or y-m-d. Dates with a month name pass unchanged.
 */
export function validDateShape(value: string): boolean {
  const nums = value.match(/\d+/g);
  if (!nums || /[A-Za-z]/.test(value) || nums.length !== 3) return true;
  const [a, b, c] = nums.map(Number);
  if (nums[0].length === 4) return b >= 1 && b <= 12 && c >= 1 && c <= 31;
  const dayMonth = a >= 1 && a <= 31 && b >= 1 && b <= 12;
  const monthDay = a >= 1 && a <= 12 && b >= 1 && b <= 31;
  return dayMonth || monthDay;
}

// Phone: lenient, international + US shapes. Requires 10+ digits total to avoid
// matching short clinical codes. Skips obvious non-phone shapes.
const PHONE_PATTERN =
  /(?<!\d)(?:\+\d{1,3}[\s\-\.]?)?(?:\(\d{2,4}\)[\s\-\.]?|\d{2,4}[\s\-\.])\d{2,4}[\s\-\.]?\d{2,4}(?:[\s\-\.]?\d{2,4})?(?!\d)/g;

// UK numbers in their usual groupings — 07700 900123, 0113 496 0000,
// 020 7946 0000, +44 (0)7700 900123. The generic pattern above misses the
// 5+6 mobile grouping (its first group is at most 4 digits), which let the
// US ZIP rule claim the first five digits and leak the rest.
const UK_PHONE_PATTERN =
  /(?<![\d+])(?:\+44\s?(?:\(0\)\s?)?|0)(?:\d{4}[\s\-.]?\d{6}|\d{3}[\s\-.]?\d{3}[\s\-.]?\d{4}|\d{2}[\s\-.]?\d{4}[\s\-.]?\d{4})(?!\d)/g;

// Fax: only when explicitly labelled (otherwise indistinguishable from phone).
const FAX_PATTERN =
  /\bfax(?:\s*(?:no|number|#))?\s*[:.\-]?\s*(?:\+\d{1,3}[\s\-\.]?)?(?:\(\d{2,4}\)[\s\-\.]?|\d{2,4}[\s\-\.])?\d{2,4}[\s\-\.]?\d{2,4}(?:[\s\-\.]?\d{2,4})?/gi;

const EMAIL_PATTERN = /[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi;

// US SSN: 3-2-4 digits. Excludes obviously invalid blocks (000, 666, 9xx area).
const SSN_PATTERN = /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;

// Medical record numbers — labelled context only (very high false-positive risk
// otherwise; clinical numbers like lab values look identical).
const MRN_PATTERN =
  /\b(?:MRN|medical\s+record\s+(?:no|number|#)|patient\s+(?:id|no|number|#)|hospital\s+(?:no|number|#))(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{4,20})/gi;

// Health plan beneficiary numbers — labelled context.
const INSURANCE_PATTERN =
  /\b(?:member\s+id|policy\s+(?:no|number|#)|insurance\s+(?:id|no|number|#)|plan\s+(?:id|no|number|#)|subscriber\s+(?:id|no|number|#)|beneficiary\s+(?:id|no|number|#))(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{4,20})/gi;

// Account numbers — labelled context.
const ACCOUNT_PATTERN =
  /\b(?:account\s+(?:no|number|#)|acct\s*(?:no|number|#)?)(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{4,20})/gi;

// Certificate / licence numbers — labelled context.
const LICENSE_PATTERN =
  /\b(?:licen[sc]e|cert(?:ificate)?|registration|DEA|NPI)\s+(?:no|number|#|id)(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{4,20})/gi;

// VIN: 17-char, no I/O/Q.
const VIN_PATTERN = /\b[A-HJ-NPR-Z0-9]{17}\b/g;

// Device identifier — labelled context (serial number / device ID / bleep).
// Bleep codes are typically 4 digits; {2,30} covers that and longer device serials.
const DEVICE_PATTERN =
  /\b(?:device\s+(?:id|no|number|#|serial)|serial\s+(?:no|number|#)|UDI|bleep|pager\s*(?:no|number)?)(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{2,30})/gi;

const URL_PATTERN =
  /\bhttps?:\/\/[^\s<>"]+|\bwww\.[A-Z0-9.\-]+\.[A-Z]{2,}(?:\/[^\s<>"]*)?/gi;

const IPV4_PATTERN =
  /\b(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\b/g;

const IPV6_PATTERN = /\b(?:[A-F0-9]{1,4}:){7}[A-F0-9]{1,4}\b/gi;

// Biometric (descriptive — flag, do not redact image). Patterns like "left
// thumbprint" or "voice sample on file".
const BIOMETRIC_PATTERN =
  /\b(?:fingerprint|thumbprint|retina(?:l)?\s+scan|iris\s+scan|voice\s+(?:sample|print|recording)|biometric)\b/gi;

// US ZIP — 5-digit or 9-digit. The lookbehind excludes standards designations
// ("ISO/IEC 42001", "ISO 27001", "IEEE 29148") that share the 5-digit shape.
const US_ZIP_PATTERN =
  /(?<!(?:ISO|IEC|RFC|DIN|ANSI|IEEE|NIST|EN|BS|SP)[\s\/\-])\b\d{5}(?:-\d{4})?\b/g;

// Address line — heuristic: number + street name + suffix. Unicode-aware
// street-name words ("Dún Laoghaire Quay").
const ADDRESS_PATTERN = new RegExp(
  String.raw`\b\d{1,6}\s+\p{Lu}[\p{L}'.\-]*(?:\s+\p{Lu}[\p{L}'.\-]*)*\s+(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Lane|Ln\.?|Drive|Dr\.?|Court|Ct\.?|Way|Place|Pl\.?|Square|Sq\.?|Crescent|Cres\.?|Close|Terrace|Parade|Causeway|Row|Walk|Grove|Gardens|Mews|Rise|Quay|Wharf|Gate|Green|Hill|View|Park)\b`,
  'gu'
);

/* ----------------------------------------------------------------------------
 * EU / UK identifiers
 * --------------------------------------------------------------------------*/

// NHS Number (UK): 10 digits, often grouped 3-3-4.
const NHS_PATTERN = /\b\d{3}[\s\-]?\d{3}[\s\-]?\d{4}\b/g;

// UK NINO: 2 letters + 6 digits + 1 letter (some prefixes excluded by regs).
const UK_NINO_PATTERN =
  /\b(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b/gi;

// UK postcode: full alphanumeric pattern.
const UK_POSTCODE_PATTERN =
  /\b(?:GIR\s?0AA|[A-PR-UWYZ](?:[0-9]{1,2}|[A-HK-Y][0-9]|[A-HK-Y][0-9][0-9ABEHMNPRV-Y]|[0-9][A-HJKPS-UW])\s?[0-9][ABD-HJLNP-UW-Z]{2})\b/gi;

// EU postcodes (common shapes: DE/FR/IT/ES 5 digits, DK/AT/CH/NL 4 digits,
// NL "1012 AB", PL "12-345", PT "1234-567"). Requires BOTH a labelled context
// and a value that starts with a digit. The abbreviations are case-sensitive
// (pattern is 'g', not 'gi') — a 'gi' match on CAP/CP made prose words like
// "capable" and "capability" trigger this rule and swallow the following text.
const EU_POSTCODE_PATTERN =
  /\b(?:[Pp]ost\s?code|[Pp]ostal\s+code|PLZ|CP|CAP|ZIP)\b\s*[:.\-]?\s*(\d{2}-\d{3}|\d{4}-\d{3}|\d{4}\s?[A-Za-z]{2}|\d{3,5})\b/g;

// Denmark CPR: ddmmyy-xxxx (10 digits with dash).
const CPR_PATTERN = /\b\d{6}-\d{4}\b/g;

// Netherlands BSN: 8-9 digits (11-check). Labelled-context to reduce FPs.
const BSN_PATTERN = /\b(?:BSN|burgerservicenummer)\s*[:.\-]?\s*(\d{8,9})\b/gi;

// Spain DNI/NIE: 8 digits + letter, or [XYZ] + 7 digits + letter.
const ES_ID_PATTERN = /\b(?:[XYZ]\d{7}|\d{8})[\-\s]?[A-Z]\b/g;

// Italy Codice Fiscale: 16 alphanumeric.
const IT_CF_PATTERN = /\b[A-Z]{6}\d{2}[A-EHLMPR-T]\d{2}[A-Z]\d{3}[A-Z]\b/g;

// Switzerland AHV: 756.XXXX.XXXX.XX (13 digits).
const CH_AHV_PATTERN = /\b756[\.\s]?\d{4}[\.\s]?\d{4}[\.\s]?\d{2}\b/g;

// IBAN: country code (2) + check digits (2) + up to 30 alphanumeric.
const IBAN_PATTERN = /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g;

// Passport: heuristic — labelled context only.
const PASSPORT_PATTERN =
  /\b(?:passport|paspoort|passeport|reisepass|pasaporte|passaporto)(?:\s*(?:no|number|nummer|nr|num[eé]ro|n[º°]))?\.?(?![A-Za-z])\s*[:.\-#]?\s*(?=[A-Z]*\d)([A-Z0-9]{6,12})\b/gi;

/* ----------------------------------------------------------------------------
 * Quasi-identifiers (flag, do not auto-remove)
 * --------------------------------------------------------------------------*/

// Rare disease ICD-10 codes — pattern matches the code shape; the engine cross
// references against a prevalence list to decide whether to flag.
const ICD10_PATTERN = /\b[A-TV-Z][0-9][A-Z0-9](?:\.[A-Z0-9]{1,4})?\b/g;

// INSTITUTION_PATTERN — matches treating-institution names.
// "General" requires "Hospital" to follow; standalone "General" is too broad
// and false-positives on "General Medicine / Cardiology" specialty strings.
const INSTITUTION_PATTERN =
  /\b(?:[A-Z][a-z]+[ \t]+){0,4}(?:Hospitals?|Clinic|Medical\s+Centers?|Medical\s+Centres?|Infirmary|NHS\s+(?:Trust|Greater\s+\w+(?:\s+and\s+\w+)?|Lothian|Borders)|Health(?:\s+(?:System|Network|Trust))?|Healthcare|Memorial|UMC|University\s+Medical\s+Center|Universit(?:ätsmedizin|y\s+Hospitals?)|Charit[éeè]|General\s+Hospital)\b/g;

const ETHNICITY_PATTERN =
  /\b(?:White|Black|Asian|Hispanic|Latino|Latina|Latinx|Caucasian|African[\s\-]?American|Native[\s\-]?American|Pacific[\s\-]?Islander|Mixed[\s\-]?race|Arab|Indigenous)\b/gi;

// Value class excludes newlines — with \s the capture ran across the line
// break and swallowed the next field's label ("retired schoolteacher\nEthnicity").
const OCCUPATION_PATTERN =
  /\b(?:occupation|job|profession|employed\s+as)(?![A-Za-z])[ \t]*[:.\-]?[ \t]*([A-Za-z][A-Za-z \t\-]{2,40})/gi;

// "Age 92", "age: 95", "94 years old" — require explicit context to avoid
// matching unrelated 2-3 digit numbers (postcodes, ICD codes, lab values).
const AGE_OVER_89_PATTERN =
  /\b(?:age(?:d)?\s*[:.\-]?\s*(\d{2,3})|(\d{2,3})\s*(?:y\.?o\.?\b|years?\s+old\b|years?\s+of\s+age\b))/gi;

/* ----------------------------------------------------------------------------
 * UK / EU clinical professional registration numbers
 * --------------------------------------------------------------------------*/

// GMC (General Medical Council), NMC (Nursing), GDC (Dental), HCPC, etc.
// Matches "GMC: 6184472", "NMC pin: 12A3456B", "HCPC 09012345" etc.
// Registered as LICENSE (HIPAA #11 — certificate / licence number).
const REGISTRATION_PATTERN =
  /\b(?:GMC|NMC|GDC|HCPC|GPhC|GOC|GOsC)\s*(?:pin\s*#?|no\.?|number|registration(?:\s+(?:no\.?|number))?|reg\.?(?![a-z]))?\s*[:.\-#]?\s*(?=[A-Z\-]*\d)([A-Z0-9\-]{5,12})\b/gi;

/* ----------------------------------------------------------------------------
 * Trust / document / referral reference codes  (HIPAA #18)
 * --------------------------------------------------------------------------*/

// Matches labelled reference codes: "Trust Reference: NWGH-DSC-2024-118429",
// "Document ID: DS-7724831-A", "reference WHR-CR-2024-0331".
// Code shape: 2-6 uppercase letters + digit-or-hyphen + alphanumeric tail.
const REFERENCE_PATTERN =
  /\b(?:trust\s+ref(?:erence)?|document\s+(?:id|ref(?:erence)?|no\.?)|referral\s+(?:ref(?:erence)?|no|code)|record\s+(?:ref|id|no)|ref(?:erence)?)\s*[:.\-#]?\s*([A-Z]{2,6}[0-9\-][A-Z0-9\-\.\/]{3,35})\b/gi;

/* ----------------------------------------------------------------------------
 * Context-anchored name detection  (NER fallback)
 *
 * Names are the #1 HIPAA identifier but cannot be reliably detected by a
 * content-agnostic regex alone. These patterns use strong contextual anchors
 * (honorifics, professional credentials, labelled fields, staff-role keywords)
 * to catch names in clearly-structured positions with a low false-positive rate.
 *
 * When the NER model is loaded it produces higher-confidence PER spans that
 * win any overlap through the priority merge. These patterns are an essential
 * fallback for the first-load case where the NER model has not yet downloaded.
 * --------------------------------------------------------------------------*/

// Note: word joins inside the captured name use [ \t]+ (not \s+) so a name
// cannot run across a line break and swallow the next line's field label
// ("Eveline Achterberg\nDOB" was captured as a single name).

// One name word: a capitalised word (Unicode-aware — "Hövding", "Ó Murchadha")
// or an initial ("S."), optionally led by lowercase particles so
// "Yusuf al-Hashimi" and "Anna van der Berg" are captured whole.
// IMPORTANT: patterns built on this that carry the 'i' flag lose the
// capitalisation guard — the detect stage re-imposes it by trimming captures
// to the leading run of plausible name words (see trimNameCapture).
const NAME_WORD = String.raw`(?:(?:al|el|bin|binti|van|von|der|den|de|del|della|di|da|ter|ten|la|le)[-' ]){0,2}(?:\p{Lu}\.|\p{Lu}[\p{L}\-']{1,30})`;

// 1. Honorific prefix: "Dr Marcus Holloway", "Mrs Achterberg", "Prof Singh".
//    Capture group = name only (honorific is not part of the identifier).
const NAME_HONORIFIC_PATTERN = new RegExp(
  String.raw`\b(?:Dr\.?|Prof\.?|Mr\.?|Mrs\.?|Ms\.?|Miss|Sister)[ \t]+(${NAME_WORD}(?:[ \t]+${NAME_WORD}){0,2})\b`,
  'gu'
);

// 2. Professional credential suffix: "Bernadette Aikens, RN" / "Holloway, FRCP".
//    Capture = name before the comma; credentials left intact.
const NAME_CREDENTIAL_PATTERN = new RegExp(
  String.raw`\b(${NAME_WORD}(?:[ \t]+${NAME_WORD}){1,3})[ \t]*,[ \t]*(?:FRCP(?:E|CH)?|MRCP(?:CH)?|FRCPsych|MRCPsych|FRCGP|MRCGP|FRCS|FRCR|FRCOG|RN|RGN|MBChB|MBBS)\b`,
  'gu'
);

// 3. Labelled name field: "Patient name: Eveline Achterberg", "Next of kin: Pieter…",
//    "Completed by: Dr Priya Iyer", "typed by S. Roussakov".
const NAME_FIELD_PATTERN = new RegExp(
  String.raw`\b(?:patient(?:'s)?\s+name|name\s+of\s+patient|next\s+of\s+kin|completed\s+by|on\s+behalf\s+of|signed\s+by|typed\s+by|dictated\s+by|checked\s+by|reported\s+by)\s*[:=\-]?\s*(?:Dr\.?[ \t]+|Prof\.?[ \t]+)?(${NAME_WORD}(?:[ \t]+${NAME_WORD}){1,3})`,
  'giu'
);

// 4. Clinical staff role + name: "specialist nurse Karoline Stenberg",
//    "Caldicott Guardian: Dr Faisal Rehman", "secretary Maureen Pollock".
const NAME_STAFF_ROLE_PATTERN = new RegExp(
  String.raw`\b(?:specialist\s+nurse|heart\s+failure\s+nurse|clinical\s+nurse|charge\s+nurse|ward\s+sister|caldicott\s+guardian|named\s+nurse|clinical\s+lead|case\s+coordinator|(?:medical\s+)?secretary)[ \t]*[:.\-]?[ \t]*(?:Dr\.?[ \t]+)?(${NAME_WORD}(?:[ \t]+${NAME_WORD}){0,2})\b`,
  'giu'
);

// 5. Relationship context: "his wife Asma al-Hashimi", "her daughter, Dr
//    Layla al-Hashimi", "their son Pieter". Clinical letters routinely name
//    relatives this way and the bare forename otherwise has no anchor.
const NAME_RELATION_PATTERN = new RegExp(
  String.raw`\b(?:his|her|their)[ \t]+(?:wife|husband|partner|daughter|son|mother|father|brother|sister|carer|guardian)[ \t]*,?[ \t]*(?:Dr\.?[ \t]+|Mrs?\.?[ \t]+|Ms\.?[ \t]+)?(${NAME_WORD}(?:[ \t]+${NAME_WORD}){0,2})\b`,
  'giu'
);

// 6. FHIR JSON name fields in RAW json text (batch mode and pasted bundles
//    process the JSON as plain text, where the main flow's path-based forcing
//    does not apply). `"family": "Achterberg"` / `"given": ["Eveline"]`.
const FHIR_JSON_NAME_PATTERN =
  /"(?:family|maidenName|prefix|suffix)"\s*:\s*"([^"\n]{1,60})"|"given"\s*:\s*\[([^\]\n]{1,200})\]|"given"\s*:\s*"([^"\n]{1,60})"/g;

/* ----------------------------------------------------------------------------
 * Rule list
 * --------------------------------------------------------------------------*/

export const IDENTIFIER_RULES: IdentifierRule[] = [
  // High-confidence direct identifiers first
  { label: 'EMAIL', category: 'HIPAA', description: 'Email address', pattern: EMAIL_PATTERN, priority: 95 },
  { label: 'URL', category: 'HIPAA', description: 'Web URL', pattern: URL_PATTERN, priority: 92 },
  { label: 'IP', category: 'HIPAA', description: 'IP address', pattern: IPV4_PATTERN, priority: 90 },
  { label: 'IP', category: 'HIPAA', description: 'IPv6 address', pattern: IPV6_PATTERN, priority: 90 },

  { label: 'SSN', category: 'HIPAA', description: 'US Social Security Number', pattern: SSN_PATTERN, priority: 100 },
  { label: 'NHS_NUMBER', category: 'EU', description: 'UK NHS Number', pattern: NHS_PATTERN, priority: 88 },
  { label: 'UK_NINO', category: 'EU', description: 'UK National Insurance Number', pattern: UK_NINO_PATTERN, priority: 100 },
  { label: 'NATIONAL_ID_DK_CPR', category: 'EU', description: 'Denmark CPR', pattern: CPR_PATTERN, priority: 98 },
  { label: 'NATIONAL_ID_ES', category: 'EU', description: 'Spain DNI/NIE', pattern: ES_ID_PATTERN, priority: 95 },
  { label: 'NATIONAL_ID_IT_CF', category: 'EU', description: 'Italy Codice Fiscale', pattern: IT_CF_PATTERN, priority: 98 },
  { label: 'NATIONAL_ID_CH_AHV', category: 'EU', description: 'Switzerland AHV', pattern: CH_AHV_PATTERN, priority: 98 },
  { label: 'NATIONAL_ID_NL_BSN', category: 'EU', description: 'Netherlands BSN', pattern: BSN_PATTERN, priority: 95 },
  { label: 'IBAN', category: 'EU', description: 'IBAN bank account', pattern: IBAN_PATTERN, priority: 95 },
  { label: 'PASSPORT', category: 'EU', description: 'Passport number', pattern: PASSPORT_PATTERN, priority: 95 },

  { label: 'PHONE', category: 'HIPAA', description: 'Phone number', pattern: PHONE_PATTERN, priority: 70 },
  { label: 'PHONE', category: 'EU', description: 'UK phone number', pattern: UK_PHONE_PATTERN, priority: 70 },
  { label: 'FAX', category: 'HIPAA', description: 'Fax number', pattern: FAX_PATTERN, priority: 75 },

  // Labelled-context identifiers
  { label: 'MRN', category: 'HIPAA', description: 'Medical record number', pattern: MRN_PATTERN, priority: 92 },
  { label: 'INSURANCE_ID', category: 'HIPAA', description: 'Health plan beneficiary number', pattern: INSURANCE_PATTERN, priority: 92 },
  { label: 'ACCOUNT_NUMBER', category: 'HIPAA', description: 'Account number', pattern: ACCOUNT_PATTERN, priority: 88 },
  { label: 'LICENSE', category: 'HIPAA', description: 'Certificate or licence number', pattern: LICENSE_PATTERN, priority: 88 },
  { label: 'LICENSE', category: 'HIPAA', description: 'UK/EU professional registration number (GMC, NMC, GDC, HCPC…)', pattern: REGISTRATION_PATTERN, priority: 92 },
  { label: 'DEVICE_ID', category: 'HIPAA', description: 'Device identifier / serial / bleep', pattern: DEVICE_PATTERN, priority: 88 },
  { label: 'VEHICLE_VIN', category: 'HIPAA', description: 'Vehicle VIN', pattern: VIN_PATTERN, priority: 85 },
  { label: 'REFERENCE_ID', category: 'HIPAA', description: 'Trust / document / referral reference code', pattern: REFERENCE_PATTERN, priority: 87 },

  // Geography
  { label: 'POSTCODE_UK', category: 'EU', description: 'UK postcode', pattern: UK_POSTCODE_PATTERN, priority: 85 },
  { label: 'POSTCODE_EU', category: 'EU', description: 'EU postcode (labelled)', pattern: EU_POSTCODE_PATTERN, priority: 80 },
  { label: 'POSTCODE_US', category: 'HIPAA', description: 'US ZIP code', pattern: US_ZIP_PATTERN, priority: 60 },
  { label: 'ADDRESS_LINE', category: 'HIPAA', description: 'Street address', pattern: ADDRESS_PATTERN, priority: 78 },

  // Dates and biometric — DATE > PHONE so ISO dates don't get mislabelled.
  { label: 'DATE', category: 'HIPAA', description: 'Date', pattern: DATE_PATTERN, priority: 82, validate: validDateShape },
  { label: 'BIOMETRIC', category: 'HIPAA', description: 'Biometric descriptor', pattern: BIOMETRIC_PATTERN, priority: 70 },

  // Context-anchored name detection (NER fallback — see comments above).
  // Priority 83-86 puts these below structured-code rules (88-92) but well
  // above quasi-identifiers (30-55), so they are not shadowed by date/phone spans.
  { label: 'NAME', category: 'HIPAA', description: 'Name (honorific context: Dr, Mrs, Prof…)', pattern: NAME_HONORIFIC_PATTERN, priority: 86 },
  { label: 'NAME', category: 'HIPAA', description: 'Name (labelled field: patient name, next of kin…)', pattern: NAME_FIELD_PATTERN, priority: 85 },
  { label: 'NAME', category: 'HIPAA', description: 'Name (professional credential suffix: FRCP, RN…)', pattern: NAME_CREDENTIAL_PATTERN, priority: 84 },
  { label: 'NAME', category: 'HIPAA', description: 'Name (clinical staff role context: specialist nurse, Caldicott Guardian…)', pattern: NAME_STAFF_ROLE_PATTERN, priority: 83 },
  { label: 'NAME', category: 'HIPAA', description: 'Name (relationship context: his wife, her daughter…)', pattern: NAME_RELATION_PATTERN, priority: 83 },
  { label: 'NAME', category: 'HIPAA', description: 'Name (FHIR JSON field: family, given…)', pattern: FHIR_JSON_NAME_PATTERN, priority: 86 },

  // Quasi-identifiers (flagged, not auto-redacted by default)
  { label: 'RARE_DISEASE_ICD', category: 'QUASI', description: 'ICD-10 code (review for rare disease)', pattern: ICD10_PATTERN, priority: 40 },
  { label: 'INSTITUTION', category: 'QUASI', description: 'Treating institution name', pattern: INSTITUTION_PATTERN, priority: 50 },
  { label: 'ETHNICITY', category: 'QUASI', description: 'Ethnicity / race', pattern: ETHNICITY_PATTERN, priority: 45 },
  { label: 'OCCUPATION', category: 'QUASI', description: 'Occupation', pattern: OCCUPATION_PATTERN, priority: 55 },
  { label: 'AGE_OVER_89', category: 'HIPAA', description: 'Age that may exceed 89', pattern: AGE_OVER_89_PATTERN, priority: 30 },

  // German, French, Spanish, Italian, Dutch, Portuguese records; EU national IDs.
  ...EU_RULES,
];

/**
 * ICD-10 rare-disease catalogue.
 *
 * The authoritative source is Orphanet/Orphadata (INSERM US14), licensed
 * CC BY 4.0 — see scripts/build-rare-icd.js for how `rare-icd10.json` is
 * generated. Until that script has been run with `--refresh`, we fall back to
 * the conservative starter list below.
 *
 * Tiers:
 *   'flag' — disease prevalence ≤ 1:10,000. Surface for user review.
 *   'auto' — disease prevalence ≤ 1:100,000. Recommend suppressing by default.
 *
 * Attribution required under CC BY 4.0:
 *   "Rare disease ICD-10 catalogue derived from Orphanet/Orphadata
 *    (INSERM US14), licensed under CC BY 4.0, orphadata.com."
 */

import { EU_RULES } from '@/lib/identifiers-eu';
import rareCatalogue from './rare-icd10.json';

export type RareIcdTier = 'flag' | 'auto';

const ORPHANET_CODES = rareCatalogue.codes as Record<string, RareIcdTier>;

const STARTER_PREFIXES = new Set<string>([
  'E70', 'E71', 'E72', 'E74', 'E75', 'E76', 'E77', 'E78', 'E79', 'E80', 'E83', 'E84', 'E85', 'E88',
  'G10', 'G11', 'G12', 'G23', 'G24', 'G35', 'G36', 'G37', 'G60', 'G61', 'G71', 'G72',
  'D55', 'D56', 'D57', 'D58', 'D59', 'D60', 'D61', 'D66', 'D67', 'D68', 'D69',
  'Q00', 'Q01', 'Q02', 'Q03', 'Q04', 'Q05', 'Q06', 'Q07', 'Q77', 'Q78', 'Q79', 'Q87', 'Q90', 'Q91', 'Q92', 'Q93', 'Q95', 'Q96', 'Q97', 'Q98', 'Q99',
  'C81', 'C82', 'C83', 'C84', 'C85', 'C88', 'C91', 'C92', 'C93', 'C94', 'C95', 'C96',
]);

export function rareIcdTier(code: string): RareIcdTier | null {
  const upper = code.replace(/\s+/g, '').toUpperCase();
  if (Object.keys(ORPHANET_CODES).length > 0) {
    // Try the most specific match first (e.g. "Q90.0"), then progressively
    // shorter parents (e.g. "Q90"). 'auto' beats 'flag' on tie.
    let tier: RareIcdTier | null = null;
    if (ORPHANET_CODES[upper]) tier = ORPHANET_CODES[upper];
    const head = upper.slice(0, 3);
    if (ORPHANET_CODES[head] && (!tier || ORPHANET_CODES[head] === 'auto')) {
      tier = ORPHANET_CODES[head];
    }
    return tier;
  }
  return STARTER_PREFIXES.has(upper.slice(0, 3)) ? 'flag' : null;
}

export function isRareICD(code: string): boolean {
  return rareIcdTier(code) !== null;
}

/**
 * NHS number mod-11 check digit (NHS Data Dictionary). Any 3-3-4 digit group
 * matches the NHS regex shape — including most phone numbers — so the engine
 * only labels a candidate NHS_NUMBER when the checksum holds. Invalid
 * candidates are downgraded to REFERENCE_ID by the detect engine (still
 * redacted; an overlapping PHONE match wins the label).
 */
export function isValidNhsNumber(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, '');
  if (digits.length !== 10) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += parseInt(digits[i], 10) * (10 - i);
  }
  const remainder = sum % 11;
  let check = 11 - remainder;
  if (check === 11) check = 0;
  if (check === 10) return false; // 10 is never a valid check digit
  return check === parseInt(digits[9], 10);
}
