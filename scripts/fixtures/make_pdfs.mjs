// Synthetic typed and hybrid PDFs for regression tests (no real people).
// Usage: node scripts/fixtures/make_pdfs.mjs <dir>   (run make_scans.py first:
// it writes stamp.png and scan-page.png used here). Default dir:
// benchmark-data/pdf-fixtures (git-ignored).
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const D = process.argv[2] || 'benchmark-data/pdf-fixtures';
const letters = {
  en: () => ['DISCHARGE SUMMARY - Riverside General Hospital', 'Patient: Zqxwarden Plumtree    NHS number: 943 476 5919',
    'Date of birth: 14/03/1961    Phone: 07700 900123', 'Address: 12 Larkspur Lane, Exeter EX4 6QJ',
    'Diagnosis: type 2 diabetes mellitus. Metformin 500 mg twice daily.', 'Follow-up with Dr Quillon Brackwater in 6 weeks.'],
  de: () => ['Entlassbrief - Klinikum Nordhafen', 'Patientin: Zqxwarda Pflaumbaum, geb. 14.03.1961', 'Anschrift: Lerchenweg 12, 20095 Hamburg',
    'Telefon: 040 123456789, E-Mail: z.pflaumbaum@example.de', 'Diagnose: Diabetes mellitus Typ 2. Metformin 500 mg 1-0-1.', 'Mit freundlichen Grüßen, Dr. med. Quillon Brackwasser'],
  es: () => ['Informe de alta - Hospital General de Ribera', 'Paciente: Zqxwardo Ciruelo, DNI 12345678Z', 'Fecha de nacimiento: 14/03/1961, teléfono 612 345 678',
    'Domicilio: Calle Alondra 12, 28013 Madrid', 'Diagnóstico: diabetes mellitus tipo 2. Metformina 500 mg cada 12 horas.', 'Firmado: Dr. Quillón Bracagua'],
  nl: () => ['Ontslagbrief - Ziekenhuis Rivierland', 'Patiënt: Zqxwaard Pruimboom, geboren 14-03-1961, BSN 111222333', 'Adres: Leeuweriklaan 12, 1012 AB Amsterdam',
    'Telefoon: 06 12345678', 'Diagnose: diabetes mellitus type 2. Metformine 500 mg 2 dd.', 'Met vriendelijke groet, dr. Quillon Brakwater'],
};
async function letterDoc(lang, pages) {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.TimesRoman);
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([595, 842]);
    letters[lang]().forEach((t, i) => page.drawText(t, { x: 60, y: 780 - i * 22, size: 12, font: f }));
    for (let k = 0; k < 20; k++) page.drawText(`Clinical note line ${k + 1}: stable, no new symptoms, continue current plan.`, { x: 60, y: 620 - k * 18, size: 11, font: f });
  }
  return doc.save();
}
for (const lang of Object.keys(letters)) writeFileSync(join(D, `letter-${lang}.pdf`), await letterDoc(lang, 1));
for (const n of [10, 50, 100]) writeFileSync(join(D, `pages-${n}.pdf`), await letterDoc('en', n));
// Context that identifies without a name (anonymise mode must flag each line).
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.TimesRoman);
  const page = doc.addPage([595, 842]);
  ['CLINIC LETTER', 'Patient: Zqxwarden Plumtree, NHS number: 943 476 5919',
    'He was the first reported case of this variant in the region.',
    'He works as a lighthouse keeper on a small island.',
    'He is a widowed father of seven.',
    'He was recruited from the memory clinic for the trial.',
    'See our letter of 3 March and the previous admission report.',
    'Diagnosis: type 2 diabetes mellitus. Metformin 500 mg twice daily.']
    .forEach((t, i) => page.drawText(t, { x: 60, y: 780 - i * 22, size: 12, font: f }));
  writeFileSync(join(D, 'letter-context.pdf'), await doc.save());
}
{
  // Hybrid: picture with text, a table, a rotated page, a 6 pt line, a form
  // field, an attachment, metadata, and a scanned page inside a typed PDF.
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.TimesRoman);
  const p1 = doc.addPage([595, 842]);
  letters.en().forEach((t, i) => p1.drawText(t, { x: 60, y: 780 - i * 22, size: 12, font: f }));
  p1.drawText('Ref: Zqxwarden Plumtree, email zq.plumtree@example.com', { x: 60, y: 600, size: 6, font: f });
  p1.drawImage(await doc.embedPng(readFileSync(join(D, 'stamp.png'))), { x: 60, y: 450, width: 300, height: 60 });
  [['Test', 'Result', 'Date'], ['HbA1c', '58 mmol/mol', '02/05/2024'], ['eGFR', '72', '02/05/2024']].forEach((r, i) => r.forEach((c, j) => {
    p1.drawRectangle({ x: 60 + j * 120, y: 380 - i * 20, width: 120, height: 20, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
    p1.drawText(c, { x: 64 + j * 120, y: 386 - i * 20, size: 10, font: f });
  }));
  const p2 = doc.addPage([595, 842]);
  p2.setRotation(degrees(90));
  p2.drawText('Rotated page. Patient Zqxwarden Plumtree seen on 02/05/2024.', { x: 60, y: 700, size: 12, font: f });
  const tf = doc.getForm().createTextField('patient');
  tf.setText('Zqxformfield Canary');
  tf.addToPage(p2, { x: 60, y: 600, width: 200, height: 20 });
  const p3 = doc.addPage([595, 842]);
  p3.drawImage(await doc.embedPng(readFileSync(join(D, 'scan-page.png'))), { x: 0, y: 0, width: 595, height: 842 });
  doc.setTitle('Zqxmeta Titlecanary');
  doc.setAuthor('Zqxmeta Authorcanary');
  await doc.attach(new TextEncoder().encode('Zqxattached Canary'), 'notes.txt', { mimeType: 'text/plain' });
  writeFileSync(join(D, 'hybrid-canary.pdf'), await doc.save());
}
const ok = readFileSync(join(D, 'letter-en.pdf'));
writeFileSync(join(D, 'broken.pdf'), ok.subarray(0, Math.floor(ok.length / 3)));
console.log('wrote', D);
