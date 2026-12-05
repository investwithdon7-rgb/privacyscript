"""Independent check of cleaned PDFs with pypdf (not used by the app).
Usage: python scripts/fixtures/check_pdf.py <cleaned.pdf>...  -> one JSON line per file."""
import sys, json, re
from pypdf import PdfReader
CANARIES = ['Zqxwarden','Zgxwarden','Plumtree','Pflaumbaum','Zqxwarda','Ciruelo','Zqxwardo','Pruimboom','Zqxwaard','Quillon','Quillón',
  'Brackwater','Brackwasser','Bracagua','Brakwater','9434765919','943 476 5919','07700 900123','07700900123','900123','900456',
  '14/03/1961','14.03.1961','14-03-1961','Larkspur','Lerchenweg','Alondra','Leeuweriklaan','zq.plumtree','z.pflaumbaum',
  '12345678Z','612 345 678','111222333','040 123456789','06 12345678','EX4 6QJ','20095','28013','1012 AB',
  'Zqxformfield','Zqxattached','Zqxmeta','Titlecanary','Authorcanary',
  # multilingual scans: accented / compound names, IDs, unseen names
  'Lüdenscheidt','Peñalosa','Desrosiers',"D'Alessandro",'Gonçalves','Heijden','Zqxwardette','Zqxwardino','Zqxwardão',
  'RSSMRA61C14H501Z','040 123456789','06 12 34 56 78','333 123 4567','912 345 678','06 12345678',
  'Quellwitz','Zqxweiler','Quebrallo','Zqxbarrena','Quivrelot','Zqxmarais','Quercellini','Zqxbellotti',
  'Queluzinho','Zqxmourato','Quakkelaar','Zqxhoven','Quarrington','Zqxbourne']
KNOWN_UNDETECTED = ['Zqxpicture', 'Zgxpicture']   # made-up name in a picture; not a known name
CLINICAL = ['diabetes', 'diabète', 'diabete', 'etformin', 'asthma', 'salbutamol', 'HbA1c']
def check(path):
    r = PdfReader(path)
    out = {'file': __import__('os').path.basename(path), 'pages': len(r.pages), 'problems': []}
    cat = r.trailer['/Root']
    extra = [k for k in cat.keys() if k not in ('/Type', '/Pages')]
    if extra: out['problems'].append(f'catalog keys {extra}')
    info = r.trailer.get('/Info')
    if info is not None:
        ik = [k for k in info.get_object().keys() if k not in ('/Producer', '/Creator')]
        if ik: out['problems'].append(f'info keys {ik}')
    text = ''
    images = 0
    for i, p in enumerate(r.pages):
        res = p.get('/Resources', {}) or {}
        for k in res.keys():
            if k not in ('/XObject', '/ProcSet', '/Font', '/ExtGState'): out['problems'].append(f'page {i+1} resource {k}')
        for name, f in (res.get('/Font') or {}).items():
            f = f.get_object()
            if any(x in f for x in ('/FontDescriptor', '/FontFile', '/FontFile2', '/FontFile3')): out['problems'].append(f'page {i+1} embedded font')
        for name, x in (res.get('/XObject') or {}).items():
            x = x.get_object()
            if x.get('/Subtype') != '/Image': out['problems'].append(f'page {i+1} xobject {x.get("/Subtype")}')
            else: images += 1
        if p.get('/Annots'): out['problems'].append(f'page {i+1} annotations')
        text += (p.extract_text() or '') + '\n'
    out['images'] = images
    flat = re.sub(r'\s+', ' ', text)
    squash = re.sub(r'[\s./-]', '', text).lower()
    leaks = [c for c in CANARIES if c.lower() in flat.lower() or re.sub(r'[\s./-]', '', c).lower() in squash and len(re.sub(r'\D','',c))>=6]
    if leaks: out['problems'].append(f'text layer holds {leaks}')
    out['known_undetected'] = [c for c in KNOWN_UNDETECTED if c.lower() in flat.lower()]
    out['clinical_kept'] = [c for c in CLINICAL if c.lower() in flat.lower()]
    out['text_chars'] = len(flat.strip())
    out['ok'] = not out['problems']
    return out
for p in sys.argv[1:]:
    print(json.dumps(check(p)))
