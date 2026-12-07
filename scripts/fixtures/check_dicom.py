"""Independent check of a cleaned DICOM (not the app's code): parses the file,
looks for the synthetic identifiers in every header value, writes every frame
as a picture and reads it with Windows' own OCR (winocr.ps1).

Handles explicit VR little endian with uncompressed 8-bit pixels (the app's
output for native input). Usage: python check_dicom.py <cleaned.dcm>
"""
import json, os, re, struct, subprocess, sys, tempfile
from PIL import Image

CANARIES = ['Zqxframe', 'Plumtree', '943 476 5919', '9434765919', '4471902', '14/03/1961', '19610314', 'Riverside']
LONG = {'OB', 'OW', 'SQ', 'UN', 'UT', 'OF', 'OD', 'OL', 'UC', 'UR'}


def walk(b, i, end, out, stop_at_delim=False):
    """Explicit VR little endian; handles undefined-length sequences and items."""
    while i < end:
        g, e = struct.unpack_from('<HH', b, i)
        if g == 0xFFFE:  # item / delimiters (no VR)
            ln = struct.unpack_from('<I', b, i + 4)[0]
            if e in (0xE00D, 0xE0DD):
                return i + 8
            if ln == 0xFFFFFFFF:
                i = walk(b, i + 8, end, out, True)
            else:
                walk(b, i + 8, i + 8 + ln, out)
                i = i + 8 + ln
            continue
        vr = b[i + 4:i + 6].decode('ascii', 'replace')
        if vr in LONG:
            ln = struct.unpack_from('<I', b, i + 8)[0]; v = i + 12
        else:
            ln = struct.unpack_from('<H', b, i + 6)[0]; v = i + 8
        if ln == 0xFFFFFFFF:
            if vr != 'SQ':
                raise SystemExit('encapsulated pixel data not supported by this checker')
            i = walk(b, v, end, out, True)
            continue
        if vr != 'SQ':
            out.append(((g, e), vr, b[v:v + ln]))
        else:
            walk(b, v, v + ln, out)
        i = v + ln
    return i


def main(path):
    b = open(path, 'rb').read()
    assert b[128:132] == b'DICM'
    els = []
    walk(b, 132, len(b), els)
    get = lambda g, e: next((v for (t, vr, v) in els if t == (g, e)), None)
    problems = []
    for (t, vr, v) in els:
        if t == (0x7FE0, 0x0010):
            continue
        s = v.decode('latin-1', 'replace')
        hits = [c for c in CANARIES if c.lower() in s.lower()]
        if hits:
            problems.append(f'header {t[0]:04X},{t[1]:04X} holds {hits}')
    rows = struct.unpack('<H', get(0x0028, 0x0010))[0]
    cols = struct.unpack('<H', get(0x0028, 0x0011))[0]
    frames = int((get(0x0028, 0x0008) or b'1').decode().strip('\0 ') or 1)
    px = get(0x7FE0, 0x0010)
    size = rows * cols
    tmp = tempfile.mkdtemp(prefix='psdcm-')
    files = []
    for f in range(frames):
        img = Image.frombytes('L', (cols, rows), px[f * size:(f + 1) * size]).resize((cols * 2, rows * 2))
        p = os.path.join(tmp, f'{f}.png'); img.save(p); files.append(p)
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'winocr.ps1')
    out = subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'en-GB', *files], capture_output=True)
    texts = {}
    for line in out.stdout.decode('utf-8', 'replace').splitlines():
        if line.strip().startswith('{'):
            d = json.loads(line)
            texts[int(os.path.basename(d['file']).split('.')[0])] = d['text'] or ''
    for f, t in sorted(texts.items()):
        flat = re.sub(r'\s+', ' ', t)
        hits = [c for c in CANARIES if c.lower() in flat.lower() or re.sub(r'\D', '', c) and len(re.sub(r'\D', '', c)) >= 6 and re.sub(r'\D', '', c) in re.sub(r'\D', '', flat)]
        if hits:
            problems.append(f'frame {f} pixels show {hits}')
    print(json.dumps({'file': os.path.basename(path), 'frames': frames, 'ocr_frames': len(texts),
                      'frame_text': {k: v[:80] for k, v in texts.items()}, 'problems': problems, 'ok': not problems and len(texts) == frames}))


for p in sys.argv[1:]:
    main(p)
