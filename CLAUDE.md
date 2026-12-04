# CLAUDE.md — PrivacyScript by TekDruid

**Health Record De-identification Tool**

## Project Overview

PrivacyScript by TekDruid is a **fully client-side, browser-based** health record
de-identification tool. It allows healthcare professionals, pharma organisations,
researchers, and clinicians to pseudonymise or anonymise health records before sharing
them for analytics, research, or feeding to AI tools — without the record ever leaving
their device.

**Core compliance targets**: GDPR (Article 4(5), 9, Recital 26), HIPAA §164.514(a),
EHDS Regulation (EU) 2025/327, UK GDPR + DPA 2018, NIS2.

**Deployment**: Static site (Cloudflare Pages). Zero server-side data processing. Zero telemetry.

---

## Stack

| Layer | Choice | Reason |
|---|---|---|
| Framework | Next.js (static export) | Same stack as CareCompanion; `next export` = zero server |
| Hosting | Cloudflare Pages | Free, global CDN, zero backend |
| NER Engine | Transformers.js (ONNX) | Clinical NER in the browser, no API call |
| Rule Engine | Custom TypeScript | Presidio-equivalent regex for HIPAA 18 + EU identifiers |
| Crypto | Web Crypto API (native) | HMAC-SHA256 for pseudonym generation, no library needed |
| PDF (typed) | pdf-lib + pdf.js | Parse and rebuild PDFs with redacted text layer |
| OCR (scanned PDF) | Tesseract.js (WASM) | Runs in browser, slow on mobile — flag to user |
| FHIR parsing | fhir.js | Parse and reconstruct FHIR R4 JSON |
| Styling | Tailwind CSS | Consistent with existing TekDruid stack |
| Fonts | DM Sans + DM Mono | Consistent with CareCompanion / TekDruid design system |
| Analytics | None | Zero telemetry — deliberate compliance decision |

---

## Design System

Inherit from TekDruid / CareCompanion baseline.

```
Primary:       indigo-600   (#4F46E5)
Background:    near-black   (#0A0B14)
Surface:       slate-900    (#0F172A)
Surface-2:     slate-800    (#1E293B)
Text primary:  white        (#FFFFFF)
Text muted:    slate-400    (#94A3B8)
Success:       emerald-500  (#10B981)
Warning:       amber-500    (#F59E0B)
Danger:        red-500      (#EF4444)
Border:        slate-700    (#334155)
```

**Typography**
- Headings: DM Sans, 700
- Body: DM Sans, 400
- Code / tokens / identifiers: DM Mono
- No box-shadow. Use border + background contrast for depth.
- Pill-shaped buttons (rounded-full) for primary CTAs.

**Aesthetic direction**: Premium dark clinical. Feels like a serious compliance tool, not a
consumer app. No gradients. No decorative noise. Clean grid. Status indicators use colour
purposefully (green = safe, amber = review, red = risk).

---

## Core Concepts

### Two Output Modes

The mode is selected by the user before processing. It changes what the engine does.

**1. Pseudonymise Mode**
- Identifiers replaced with consistent HMAC-SHA256 tokens keyed to a session secret.
- Same patient maps to same pseudonym across multiple records in a session.
- Dates shifted by a per-record consistent offset (not randomised per field).
- A re-identification key file is generated at the end of the session.
- User downloads and stores the key themselves. Never persisted by the app.
- Output suitable for: analytics pipelines, research cohorts, internal data sharing.
- Compliance basis: GDPR Article 4(5) pseudonymisation. Data remains personal data.
  The key holder is the data controller.

**2. Anonymise Mode**
- One-way replacement. No key generated. No re-linkability.
- Dates generalised (year only, or suppressed if age > 89).
- Quasi-identifiers (postcode, occupation, ethnicity) suppressed or generalised.
- k-anonymity score computed. Record flagged if k < 5.
- Output suitable for: feeding to AI tools without a BAA/DPA, public research datasets.
- Compliance basis: GDPR Recital 26 anonymisation threshold (no reasonably likely
  re-identification means available to any party).

**The UI must make this distinction unmistakably clear to the user before they proceed.**

---

## Identifier Detection Catalogue

### HIPAA Safe Harbor (18 identifiers)
1. Names (first, last, initials)
2. Geographic subdivisions smaller than state (street, city, postcode/ZIP)
3. Dates except year (DOB, admission, discharge, death, any age > 89)
4. Phone numbers
5. Fax numbers
6. Email addresses
7. Social Security Numbers
8. Medical record numbers (MRNs)
9. Health plan beneficiary numbers
10. Account numbers
11. Certificate / licence numbers
12. Vehicle identifiers and serial numbers
13. Device identifiers and serial numbers
14. Web URLs
15. IP addresses
16. Biometric identifiers (fingerprint, voice descriptions)
17. Full-face photographs and comparable images (flag only; cannot redact images in v1)
18. Any other unique identifying number or code

### EU / UK additions
- NHS Number (UK): `\d{3}[- ]\d{3}[- ]\d{4}` pattern
- National Insurance Number (UK NINO)
- EU national ID patterns: CPR (DK), BSN (NL), NIE/DNI (ES), CNS (IT), AHV (CH)
- IBAN / bank details
- EU postcode generalisation rules per member state
- Passport numbers (regex per issuing country)

### Clinical quasi-identifiers (flag, do not auto-remove)
- Rare disease codes (ICD-10 codes with prevalence < 1:1000 — flag for user review)
- Treating institution name
- Treating physician name + specialty combination
- Ethnicity / race fields
- Occupation

---

## Processing Pipeline

Every record goes through these stages in order. Each stage is independently logged.

```
[1] INGEST
    → Detect format: FHIR R4 JSON | HL7 v2 | Plain text | Typed PDF | Scanned PDF
    → Parse into internal representation (span-indexed token list for text,
      field map for FHIR/HL7)

[2] DETECT
    → Run regex rule engine (HIPAA 18 + EU catalogue) → produces span list with labels
    → Run NER model (Transformers.js / ONNX) → produces entity spans with confidence
    → Merge: union of both, with source tagged per span
    → Flag quasi-identifiers separately (user must confirm handling)

[3] REPLACE
    → Pseudonymise mode: HMAC(secret, label+originalToken) → deterministic pseudonym
    → Anonymise mode: generalise or suppress per label type
    → Date handling: shift (pseudonymise) or generalise to year (anonymise)
    → Age > 89: always render as "90+" in both modes

[4] RISK SCORE
    → Compute k-anonymity on remaining quasi-identifiers
    → Compute l-diversity if sensitive attribute fields present
    → Assign overall risk level: LOW / MEDIUM / HIGH
    → HIGH = block output and require user to confirm or suppress more fields

[5] VALIDATE
    → Re-run detection engine on the de-identified output
    → Any identifier found = leak → surface to user, do not emit output

[6] OUTPUT
    → Reconstruct in original format
    → Generate audit log (JSON): timestamp, engine version, spans found,
      replacements made, risk score, mode used
    → Pseudonymise mode only: generate re-identification key file (JSON, encrypted
      with user passphrase via AES-GCM + PBKDF2)
    → Offer download: de-identified record + audit log [+ key file]
```

---

## File Format Handling

| Format | Parse | Reconstruct | Notes |
|---|---|---|---|
| Plain text (.txt) | Direct | String replacement | Full support v1 |
| FHIR R4 JSON | fhir.js | Field-level replacement, re-serialise | Full support v1 |
| HL7 v2 | Custom parser | Pipe-delimited field replacement | Full support v1 |
| Typed PDF | pdf.js extract → process | New PDF from painted page pictures (see PDF output) | v1 |
| Scanned PDF (image) | Tesseract.js OCR → process | New PDF from painted page pictures (see PDF output) | v1 |
| DOCX | mammoth.js → text → process → reassemble OR export to MD/HTML | User chooses output format | v1 |
| HL7 FHIR XML | xml2js + FHIR logic | v2 | |
| CSV (records + survey exports) | Papa Parse | Column plan + span engine, see Survey datasets | v1 |
| XLSX (survey exports) | jszip (first worksheet) | Output as CSV | v1 |
| SPSS .sav | Custom reader (uncompressed + bytecode; not .zsav) | Output as CSV, codes kept; variable labels guide column roles | v1 |
| DICOM | Own codec (`src/formats/dicom.ts`): implicit/explicit LE, deflate, encapsulated copied | Rebuilt to PS3.15 Annex E (UIDs → 2.25.HMAC, dates shifted/year, privates removed); burned-in text OCR'd and blacked out in every frame (`dicom-ocr.ts`): uncompressed, or baseline JPEG decoded by the browser and written uncompressed. JPEG 2000/LS: warning only | v1 |
| Photos (JPEG/PNG/WebP) | `src/formats/image.ts` | All metadata removed losslessly (GPS, owner, serials, thumbnail); orientation kept. Faces found by bundled UltraFace (`faces.ts`, `public/models/`, 1.2 MB) and covered by default (re-saves the picture) | v1 |
| FHIR bulk (.ndjson) | `parseFhir` (one resource per line) | One line per resource out; lines processed together for consistent codes | v1 |

Cross-format options:
- **Study word list** (`src/engine/wordlist.ts`): user terms hidden in every file; in tab memory only, saved/loaded as a text file by the user.
- **Realistic replacements** (`src/engine/surrogate.ts`): optional fake names/places/numbers (reserved fictional ranges); same person = same fake across the session; key file maps them back in pseudonymise mode. Codes stay the default.
- **Connections panel** (`NetworkLedger.tsx`): hosts the tab fetched from, read from the browser's resource timing.
- **Names repeated across the document** (`detect.ts` `nameMentions`): a name found by a rule or the
  model at ≥ 90% is hidden at every other mention, plus distinctive parts of a full name (4+
  letters, capitalised, never lower case in the text, not a title/heading/drug ending). What
  the user confirms or marks is repeated exactly (`exactMentions`). Transcripts keep their own.
- **Line-aware address blocks** (`addressBlockSpans`): institution rules stop at line breaks;
  the name line above a hospital line, the town line below it and a letter's place-and-date
  line ("Gießen, 15.07.2026") get their own spans.

### Survey datasets (CSV / XLSX) — `src/engine/tabular.ts`

Each row is a person, so risk is measured across rows, not per record.

- **Platform recognition**: Qualtrics (2 meta header rows; question text used for
  classification), REDCap, SurveyMonkey (1 meta row), Microsoft Forms. Platform
  metadata (IP address, GPS, recipient name/email, response IDs) is pre-marked.
- **Column roles**: Identifies a person (anonymise: column removed; pseudonymise:
  HMAC code, added to the key file) · Could identify in combination (generalised:
  age bands, month/year, postcode district/area, rare answers → Other, date shift
  in pseudonymise only) · Sensitive (l-diversity) · Written answer · Safe answer.
  Every cell still goes through the span engine as a safety net.
- **Risk**: empirical k-anonymity and l-diversity across rows, live in the UI.
  "Fix automatically" escalates generalisation greedily, then hides quasi values
  (`*`) for up to 10% of rows. It never removes a column without the user.
- Anonymise mode cannot continue past the column step while k < threshold.

### Interview transcripts (TXT / DOCX / VTT / SRT) — `src/engine/transcript.ts`

- **Structure**: WebVTT voice tags, SRT, Teams/Otter "Name   0:03" headers, "Name:" lines,
  Zoom/Teams chat logs ("10:02:33 From X to Y:"; direct-message recipients are names too).
  Timestamps, cue IDs and the WEBVTT header are excluded from detection; .vtt/.srt
  download in their own format.
- **Speakers**: real-name labels → "[Interviewer]" / "[Participant n]" (editable) at
  every mention, case-insensitively; generic labels (P01, Interviewer) kept.
- **Readable labels** (default): "[Person n]", "[Organisation n]"… via the
  `labeller` option of `replaceSpans`; partial names join the fuller name's number.
- **Speech**: phone numbers read aloud, spoken dates, spoken ages over 89. Names
  found once (model, or "my daughter Amira") are replaced at every mention.
- **Context**: sentences that identify without a name are flagged; the user must
  keep or remove each before continuing. Free text is never auto-declared anonymous.

### Batch processing (studies) — `src/engine/batch.ts`

- Scan all files → one review screen (study-wide speaker labels, every flagged
  passage decided) → release. A shared label registry keeps "[Person 3]" the
  same person in every file.
- Each output is validated as released (DOCX: re-extracted from the rebuilt
  file). Files failing the leak check, or anonymised with k < threshold, are
  held back and excluded from the ZIP.
- The re-identification key is one passphrase-encrypted file, downloaded
  separately — never inside the ZIP.
- Surveys, PDFs, DICOM and photos are skipped with a reason (they need their own review).

### Rule benchmark (public synthetic datasets) — `scripts/benchmark.mjs`

- Scores the rule engine (no name model) against five labelled, synthetic, openly
  licensed corpora (German letters, MEDDOCAN, two Dutch sets, a 5-language set) kept in
  git-ignored `benchmark-data/`; download steps are in the script header. Never shipped.
- Reports hidden / partly hidden / missed per label, plus text hidden that is no
  identifier and clinical content hidden by mistake. Years alone and ages ≤ 89 are
  not counted as misses (Safe Harbor policy).
- Tune on the default split; `--split test` (1 in 5 documents, MEDDOCAN's own test set)
  is for final scores only. MDeID is not used (CC BY-NC).

### Scanned PDF optimisation strategy

Tesseract.js is the bottleneck. To make it usable, the v1 pipeline uses these techniques:

1. **Web Worker offload** — OCR runs in a Web Worker so the UI stays responsive.
2. **Page parallelisation** — multiple Tesseract workers run concurrent pages
   (cap at `navigator.hardwareConcurrency - 1` to leave a core for UI).
3. **Resolution downsampling** — render pages at 200 DPI (not 300) for OCR. Sufficient
   for clinical document text in most cases. Fall back to 300 DPI if confidence < 80%.
4. **Pre-processing** — convert to greyscale and apply binarisation before OCR. Removes
   noise from scan artefacts and speeds recognition.
5. **Language pack scoping** — load only English + relevant LATEX traineddata, not the
   full multi-language pack. Saves ~30MB and speeds initialisation.
6. **Streaming output** — display redacted pages as they complete, do not wait for full
   document.
7. **Cancellation** — user can abort a slow OCR run without losing already-processed pages.

### PDF output (typed and scanned) — `src/formats/pdf-safe.ts`

Never draw over the original file: until 3 Dec 2026 the overlay rebuild left the original
text, scans and document details inside the PDF (reproduced in `pdf-leak.test.ts`; users are
told on the start page and with every PDF that older cleaned PDFs are unsafe). Never fall back
to it.

- **Ingest**: text layer from pdf.js (lines end with `
`). Pictures, stamps and drawn text on
  typed pages (`pdf-pictures.ts`): the page is drawn with typed text painted out; if ink is
  left, it is OCR'd at 250 dpi and appended to the page text (`withPictureText`, chars map to
  `itemIdx -1`), so it goes through detection and review. Mostly-empty text layers route to
  the scanned pipeline.
- **Output**: each page drawn to pixels, opaque boxes painted in (pixels read back to prove
  it; all boxes before any code text), brand-new PDF from those pictures only (PNG typed,
  JPEG scans). Form fields/comments are not drawn; the audit log counts them. Invisible
  selectable text layer built only from the cleaned text (standard Helvetica, nothing
  embedded; unencodable chars → "?").
- **Final checks before any download**: structure (only pages, pictures, standard fonts,
  opacity states; no metadata, forms, attachments, embedded fonts); text layer holds no
  removed detail and no rule hit that isn't a replacement; every page read back with OCR at
  216 dpi: no box shows its detail, no removed word appears elsewhere, the rules find
  nothing new. New finds are boxed as [REMOVED] once and the file rebuilt; a second find,
  an unplaceable detail or any failure blocks the file.
- **Resources**: pages one at a time; 24 M pixel cap per page; failed draw/OCR retried once
  with fresh resources; crashed OCR worker restarted; Cancel aborts all PDF work.

### DOCX dual output

User selects one of two output formats on the output screen:

**Option A — DOCX (similar to input)**
- mammoth.js extracts text, identifier replacement runs, then docx library rebuilds.
- Formatting is approximate: headings preserved, basic paragraph structure preserved,
  complex layouts (tables, images, comments) flattened or lost.
- Best for: handing back to the same workflow the original came from.

**Option B — Markdown or HTML (more readable)**
- mammoth.js converts DOCX to clean Markdown or styled HTML.
- Identifier replacement runs on the converted text.
- Output is more readable, easier to feed to AI tools, easier to view in any tool.
- Best for: research, AI ingestion, sharing for review.

Default selection: Option A. User can toggle on the output screen before download.

---

## NER Model

**Default model**: `Xenova/distilbert-base-multilingual-cased-ner-hrl` (~135 MB, quantised)
for PER / LOC / ORG in English, Dutch, German, Spanish, French, Italian, Portuguese and more.
It replaced the English-only `Xenova/bert-base-NER`, which mis-tagged ordinary Spanish words
as names. Its DATE label is ignored (exact dates come from rules).

**Optional "thorough check" (English only, off by default)**: `onnx-community/deid_bert_i2b2-ONNX`
(obi/deid_bert_i2b2, MIT, ~110 MB), trained on the i2b2 2014 de-identification corpus
(patients, staff, hospitals, locations, IDs). Its findings are added to the default model's;
on test notes the two miss different names. `d4data/biomedical-ner-all` was NOT used: it tags
diseases and drugs, not identifiers. Lightness rule: one model by default.

- ALL-CAPS lines are read in title case (`softenCaps`, positions unchanged).
- Structured inputs (surveys, FHIR, HL7, DICOM) go through `runNerOnLeaves`
  (`src/engine/ner-leaves.ts`): each distinct value once; numbers, codes, forced columns
  and rule-matched cells skipped.
- Multi-threaded WASM where the page is cross-origin isolated (production `_headers`).

**Runs in a Web Worker** (`src/workers/ner.worker.ts`): the page never freezes, progress is
reported per chunk and runs can be cancelled. Implementation notes that matter:
- transformers.js v2 returns entity `start`/`end` as null; offsets are rebuilt from token
  indices (`wordPieceOffsets`). Never trust the library's offsets.
- Chunks are sized by real token count (`fitToModel`, ≤ 500 tokens): caption timing
  lines are ~20 tokens each and silently overflowed the 512-token window.
- Transcripts mask timings, cue IDs and speaker labels before the model reads them.
- No second model pass during validation (same model, same answers); kept "possible
  names" still in the output are reported instead.
- Transcripts add a language-independent safety net: mid-sentence capitalised words
  never used in lower case are offered once each as possible names.

**Model loading strategy**:
- Lazy-load on first use. Show download progress (this will be the first-load bottleneck).
- Cache in IndexedDB via Transformers.js built-in caching after first download.
- Show user a one-time "downloading clinical model (~120MB)" notice on first session.
- Subsequent sessions load from cache in under 2 seconds.

**Inference performance budget**:
- Plain text record (2-3 pages): under 5 seconds on modern desktop
- Long discharge summary (10+ pages): under 20 seconds
- If a record exceeds budget, chunk by paragraph and run sequentially with progress bar.

---

## Crypto Design

```typescript
// Pseudonym generation
// secret = 32-byte random key generated at session start, stored in memory only
async function generatePseudonym(secret: CryptoKey, label: string, token: string): Promise<string> {
  const data = new TextEncoder().encode(`${label}:${token}`);
  const sig = await crypto.subtle.sign('HMAC', secret, data);
  const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `[${label.toUpperCase()}-${hex.slice(0, 8).toUpperCase()}]`;
  // Output example: [NAME-3F7A91B2]
}

// Re-identification key file encryption
// Passphrase → PBKDF2 → AES-GCM → encrypted key blob → user downloads as .privacyscript.key
```

Session secret lives in memory only. On tab close it is gone.
The key file download is the only persistence mechanism. The user owns it entirely.

---

## UI / UX Flow

### Screen 1: Landing / Upload
- Headline: "De-identify health records. In your browser. Nothing leaves your device."
- Two large mode cards: **Pseudonymise** / **Anonymise** with plain-English explanation
  of the legal difference and when to use each.
- File drop zone: accepts .txt, .json (FHIR), .hl7, .pdf, .docx
- "No data is uploaded. Processing happens entirely on this device." — persistent notice.

### Screen 2: Processing
- Progress bar across the 6 pipeline stages.
- Live count: "X identifiers detected"
- Quasi-identifier review panel: list of flagged quasi-identifiers with suppress / keep toggle.
  User must confirm before pipeline proceeds past stage 3.

### Screen 3: Risk Assessment
- Risk level badge (LOW / MEDIUM / HIGH) with explanation.
- Table: identifier type | count found | action taken.
- k-anonymity score with brief explanation.
- HIGH risk: red banner, must confirm to proceed.

### Screen 4: Output
- Download buttons:
  - De-identified record (original format, or alternate format for DOCX inputs)
  - Audit log (.json)
  - Re-identification key (pseudonymise mode only, requires passphrase)
- **DOCX-specific**: format toggle (Rebuild as DOCX | Convert to Markdown | Convert to HTML)
- Preview panel: side-by-side diff view (original left, de-identified right).
  Redacted spans highlighted in indigo.
- "What can I do with this output?" — expandable guidance per mode.

### No account. No login. No history. Every session starts clean.

---

## Compliance Mapping

| Control | Regulation | Implementation |
|---|---|---|
| Special category data protection | GDPR Article 9 | Client-side processing; no transmission |
| Pseudonymisation definition met | GDPR Article 4(5) | HMAC with separate key; key stays with controller |
| Anonymisation threshold | GDPR Recital 26 | k-anonymity score + validation pass |
| HIPAA Safe Harbor path | §164.514(b) | All 18 identifiers detected and removed |
| Secondary use de-identification | EHDS Art. 50 | Anonymise mode output compliant with secondary use requirements |
| Audit trail | GDPR Article 30, HIPAA Accountability | Audit log generated per session |
| Age suppression | HIPAA §164.514(b)(2)(i) | Ages > 89 always rendered as "90+" |
| No data processor relationship | GDPR Article 28 | Client-side only; no DPA required between user and tool |
| Supply chain security | NIS2 Article 21 | Open source; no third-party API calls; auditable pipeline |
| Research ethics / data management plan | REC / IRB conditions; funder DMP requirements | Audit log per file and batch summary record what was changed (no identifiers); user decisions on context-flagged transcript passages are logged. Supports, does not replace, the approving body's review |
| Unreadable scripts | Accuracy of any "safe" claim | Detectors are Latin-script only. Mostly non-Latin text: Check says "Cannot be checked" and de-identify/batch produce no output. Partly non-Latin: single-file needs user acknowledgement (audit-logged); batch holds the file back |
| Anonymisation of free text | GDPR Recital 26; UK ICO "motivated intruder" test | Transcripts require a person to keep/remove each flagged passage; output guidance prompts a final motivated-intruder read. Never auto-declared anonymous |

---

## Project Structure

```
privacyscript/
├── CLAUDE.md                        ← this file
├── public/
│   └── models/                      ← cached ONNX model files (gitignored if large)
├── src/
│   ├── app/
│   │   ├── page.tsx                 ← landing + upload (Screen 1)
│   │   ├── process/page.tsx         ← processing (Screen 2)
│   │   ├── review/page.tsx          ← risk assessment (Screen 3)
│   │   └── output/page.tsx          ← download (Screen 4)
│   ├── engine/
│   │   ├── ingest.ts                ← format detection and parsing
│   │   ├── detect.ts                ← regex rule engine (HIPAA 18 + EU)
│   │   ├── ner.ts                   ← Transformers.js NER wrapper
│   │   ├── replace.ts               ← pseudonymise / anonymise logic
│   │   ├── risk.ts                  ← k-anonymity, l-diversity scoring
│   │   ├── validate.ts              ← post-processing leak detection
│   │   ├── output.ts                ← format reconstruction
│   │   └── crypto.ts                ← HMAC pseudonym gen, AES-GCM key encryption
│   ├── formats/
│   │   ├── fhir.ts                  ← FHIR R4 parser / reconstructor
│   │   ├── hl7.ts                   ← HL7 v2 parser / reconstructor
│   │   ├── pdf-typed.ts             ← pdf.js + pdf-lib pipeline for typed PDFs
│   │   ├── pdf-scanned.ts           ← Tesseract.js OCR pipeline with Web Worker
│   │   └── docx.ts                  ← mammoth.js with dual output (rebuild or convert)
│   ├── components/
│   │   ├── ModeSelector.tsx
│   │   ├── DropZone.tsx
│   │   ├── PipelineProgress.tsx
│   │   ├── QuasiIdentifierReview.tsx
│   │   ├── RiskBadge.tsx
│   │   ├── DiffViewer.tsx
│   │   └── DownloadPanel.tsx
│   ├── hooks/
│   │   ├── useDeidentification.ts   ← orchestrates the pipeline
│   │   └── useSessionKey.ts         ← manages in-memory session secret
│   ├── workers/
│   │   └── ocr.worker.ts            ← Tesseract.js Web Worker for scanned PDF OCR
│   └── lib/
│       ├── identifiers.ts           ← full regex catalogue
│       └── constants.ts             ← k-anonymity thresholds, model URLs, etc.
├── next.config.js                   ← output: 'export', no server-side features
├── tailwind.config.js
└── package.json
```

---

## Build Sessions (Claude Code Plan)

| Session | Deliverable |
|---|---|
| 1 | Project scaffold, Next.js static export config, Tailwind + DM Sans/Mono, design tokens, TekDruid branding shell |
| 2 | `identifiers.ts` — full regex catalogue for HIPAA 18 + EU identifiers with unit tests |
| 3 | `detect.ts` — rule engine, span merging, quasi-identifier flagging |
| 4 | `ner.ts` — Transformers.js integration with `d4data/biomedical-ner-all`, ONNX loading, IndexedDB caching, generic NER fallback |
| 5 | `crypto.ts` — session key generation, HMAC pseudonym, AES-GCM key file encryption |
| 6 | `replace.ts` + `risk.ts` — pseudonymise/anonymise logic, k-anonymity scoring |
| 7 | `validate.ts` + `output.ts` — leak detection, audit log generation |
| 8 | Text formats: `fhir.ts`, `hl7.ts`, plain text |
| 9 | PDF pipeline: typed PDF via pdf.js + pdf-lib |
| 10 | Scanned PDF pipeline: Tesseract.js with Web Worker, parallel pages, downsampling, streaming |
| 11 | DOCX pipeline: mammoth.js with dual output (DOCX rebuild + MD/HTML export option) |
| 12 | Full UI: all 4 screens, DiffViewer, QuasiIdentifierReview, DownloadPanel, mode toggle |
| 13 | Integration: `useDeidentification.ts` hook wiring pipeline to UI |
| 14 | End-to-end testing with synthetic records (FHIR, HL7, plain text, typed PDF, scanned PDF, DOCX) |
| 15 | Compliance audit pass, README, Cloudflare Pages deployment |

---

## Resolved Decisions

1. **NER model**: `d4data/biomedical-ner-all` (clinical) as primary, `Xenova/bert-base-NER`
   as generic fallback. Both run, results unioned. Quantised to INT8 for browser delivery.
2. **Scanned PDF**: in v1. Optimised via Web Worker, parallel pages, downsampling,
   binarisation, streaming output, and cancellation. Slow on weak hardware — user warned.
3. **DOCX output**: user chooses between DOCX rebuild (approximate) or Markdown/HTML
   (more readable, AI-friendly). Default is DOCX rebuild.
4. **Branding**: PrivacyScript by TekDruid.

## Open Decisions

None blocking. v2 considerations (CSV support, HL7 FHIR XML, fine-tuned clinical model
retraining on a labelled dataset) deferred until v1 is shipped and tested.

---

## Non-negotiables (never compromise these)

- The original record must never be transmitted to any server, API, or third-party service.
- No analytics, no error tracking, no session logging of any kind.
- The re-identification key must never be stored by the app. Download only.
- If k-anonymity score is below 5, the tool must block output with a clear explanation.
- The compliance mode labels (Pseudonymise / Anonymise) must match their legal definitions
  under GDPR. Do not use them interchangeably in the UI.
- Audit log must be generated for every processing run and offered for download.
