"""
Synthetic scanned letters for PDF regression tests (no real people).

Writes one-page scanned PDFs (200 dpi images) per language into the folder
given as the first argument (default: benchmark-data/pdf-fixtures, which is
git-ignored). Each page has: an accented / compound name, a date of birth, a
phone number or ID, a handwriting-style line, a small-font line and a rotated
block. Names starting "Zqx" are made up so any leak is easy to search for;
"Zqxwarden" and "Zqxpicture Canary" are permanent regression names.

Also writes stamp.png and scan-page.png for make_pdfs.mjs.

Needs Pillow and Windows fonts (arial, Inkfree); adjust FONT paths elsewhere.
"""
import os
import sys
from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join('benchmark-data', 'pdf-fixtures')
os.makedirs(OUT, exist_ok=True)
FONT = 'C:/Windows/Fonts/arial.ttf'
HAND = 'C:/Windows/Fonts/Inkfree.ttf'

LETTERS = {
    'de': ['ENTLASSBRIEF', 'Patientin: Zqxwarda Müller-Lüdenscheidt', 'geb. 14.03.1961', 'Telefon 040 123456789',
           'Diagnose: Diabetes mellitus Typ 2, Metformin 500 mg', 'Hamburg, 15.07.2026'],
    'es': ['INFORME DE ALTA', 'Paciente: José Zqxwardo Peñalosa de la Fuente', 'Fecha de nacimiento: 14/03/1961',
           'DNI 12345678Z', 'Diagnóstico: diabetes tipo 2, metformina 500 mg', 'Teléfono 612 345 678'],
    'fr': ['LETTRE DE SORTIE', 'Patiente : Zqxwardette Lefèvre-Desrosiers', 'née le 14/03/1961',
           'Tél. 06 12 34 56 78', 'Diagnostic : diabète de type 2, metformine 500 mg', 'Lyon, le 15/07/2026'],
    'it': ['LETTERA DI DIMISSIONE', "Paziente: Zqxwardino D'Alessandro", 'nato il 14/03/1961',
           'codice fiscale RSSMRA61C14H501Z', 'Diagnosi: diabete tipo 2, metformina 500 mg', 'Telefono 333 123 4567'],
    'pt': ['NOTA DE ALTA', "Paciente: Zqxwardão Gonçalves Sant'Ana", 'nascido em 14/03/1961',
           'telefone 912 345 678', 'Diagnóstico: diabetes tipo 2, metformina 500 mg', 'Lisboa, 15/07/2026'],
    'nl': ['ONTSLAGBRIEF', 'Patiënt: Zqxwaard van der Heijden-Bakker', 'geboren 14-03-1961',
           'telefoon 06 12345678', 'Diagnose: diabetes mellitus type 2, metformine 500 mg', 'Utrecht, 15-07-2026'],
    'en': ['CLINIC LETTER', 'Patient: Zqxwarden Plumtree', 'NHS number: 943 476 5919', 'Date of birth: 14/03/1961',
           'Diagnosis: asthma, salbutamol inhaler as needed.', 'Seen by Dr Quillon Brackwater.'],
}
# Unseen synthetic names, one per language: in the handwriting and rotated text.
EXTRA = {
    'de': ('Unterschrift: Dr. Hjalmar Quellwitz', 'Ehemann Bertolt Zqxweiler'),
    'es': ('Firma: Dra. Itzíar Quebrallo', 'Hija Nerea Zqxbarrena'),
    'fr': ('Signature : Dr Anselme Quivrelot', 'Fils Théophane Zqxmarais'),
    'it': ('Firma: Dott. Ottaviano Quercellini', 'Figlia Ludovica Zqxbellotti'),
    'pt': ('Assinatura: Dr. Joaquim Queluzinho', 'Filha Inês Zqxmourato'),
    'nl': ('Handtekening: dr. Ysbrand Quakkelaar', 'Dochter Femke Zqxhoven'),
    'en': ('Signed: Dr Ottilie Quarrington', 'Daughter Winifred Zqxbourne'),
}

W, H = 1654, 2339
f40 = ImageFont.truetype(FONT, 40)
f18 = ImageFont.truetype(FONT, 18)  # small text (~6.5 pt at 200 dpi)
hand = ImageFont.truetype(HAND, 46)

for lang, lines in LETTERS.items():
    img = Image.new('L', (W, H), 255)
    d = ImageDraw.Draw(img)
    for i, t in enumerate(lines):
        d.text((140, 200 + i * 80), t, fill=0, font=f40)
    sig, relative = EXTRA[lang]
    d.text((140, 760), sig, fill=40, font=hand)  # handwriting-like
    d.text((140, 860), 'Ref. ' + lines[1].split(':')[-1].strip() + ' — 14/03/1961', fill=0, font=f18)  # small font
    block = Image.new('L', (900, 70), 255)
    ImageDraw.Draw(block).text((10, 10), relative, fill=0, font=f40)
    img.paste(block.rotate(90, expand=True), (1450, 1000))  # rotated text
    img.save(os.path.join(OUT, f'scan-{lang}.pdf'), 'PDF', resolution=200)

# Stamp and a scanned page for the hybrid typed PDF (make_pdfs.mjs).
stamp = Image.new('RGB', (900, 180), 'white')
sd = ImageDraw.Draw(stamp)
sd.text((20, 20), 'Referral stamp: Zqxpicture Canary', fill='black', font=f40)
sd.text((20, 90), 'Tel 07700 900456', fill='black', font=f40)
stamp.save(os.path.join(OUT, 'stamp.png'))
page = Image.new('L', (W, H), 255)
pd = ImageDraw.Draw(page)
for i, t in enumerate(LETTERS['en']):
    pd.text((140, 200 + i * 80), t, fill=0, font=f40)
page.save(os.path.join(OUT, 'scan-page.png'))
page.save(os.path.join(OUT, 'scanned-canary.pdf'), 'PDF', resolution=200)
print('wrote', OUT)
