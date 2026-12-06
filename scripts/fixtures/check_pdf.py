"""Independent check of cleaned PDFs with pypdf (not used by the app).
Usage: python scripts/fixtures/check_pdf.py [--ocr] <cleaned.pdf>...  -> one JSON line per file.
--ocr: also extract every page picture with pypdf and read it with the OCR engine
built into Windows (winocr.ps1; a different engine from the app's Tesseract).
Canaries found in the pictures are problems, as in the text layer."""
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
def fuzzy_in(word, text):
    """word appears in text exactly, or (7+ letters) with one OCR slip."""
    w = word.lower(); t = text.lower()
    if w in t: return True
    if len(w) < 7 or not w.isalpha(): return False
    for tok in re.findall(r"[^\W\d_]+", t):
        if abs(len(tok) - len(w)) > 1: continue
        # edit distance <= 1
        if len(tok) == len(w):
            if sum(a != b for a, b in zip(tok, w)) <= 1: return True
        else:
            a, b = (tok, w) if len(tok) < len(w) else (w, tok)
            if any(b[:i] + b[i+1:] == a for i in range(len(b))): return True
    return False

def ocr_pages(paths, results):
    import os, subprocess, tempfile
    tmp = tempfile.mkdtemp(prefix='pscheck-')
    owner = {}
    for path, res in zip(paths, results):
        for i, page in enumerate(PdfReader(path).pages):
            for j, img in enumerate(page.images):
                f = os.path.join(tmp, f'{len(owner)}.png')
                img.image.convert('L').save(f)
                owner[f] = (res, i + 1)
    if not owner: return
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'winocr.ps1')
    files = list(owner)
    for k in range(0, len(files), 40):
        out = subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'en-GB', *files[k:k+40]],
                             capture_output=True)
        stdout = out.stdout.decode('utf-8', 'replace'); stderr = out.stderr.decode('utf-8', 'replace')
        if out.returncode != 0 or stderr.strip(): raise SystemExit('Windows OCR failed: ' + stderr[:600])
        for line in stdout.splitlines():
            line = line.strip()
            if not line.startswith('{'): continue
            d = json.loads(line)
            res, page = owner[d['file']]
            text = d['text'] or ''
            res['ocr_chars'] = res.get('ocr_chars', 0) + len(text)
            squash = re.sub(r'[\s./-]', '', text).lower()
            hits = [c for c in CANARIES if c not in KNOWN_UNDETECTED and (fuzzy_in(c, text) or (len(re.sub(r'\D', '', c)) >= 6 and re.sub(r'[\s./-]', '', c).lower() in squash))]
            if hits: res['problems'].append(f'page {page} picture shows {hits}')
            ku = [c for c in KNOWN_UNDETECTED if fuzzy_in(c, text)]
            if ku: res['known_undetected_in_picture'] = sorted(set(res.get('known_undetected_in_picture', []) + ku))
    for res in results: res['ok'] = not res['problems']

args = [a for a in sys.argv[1:] if a != '--ocr']
results = [check(p) for p in args]
if '--ocr' in sys.argv: ocr_pages(args, results)
for r in results:
    print(json.dumps(r))
