"""Synthetic multi-frame DICOM for the browser regression tests (no real people).

Writes an uncompressed (explicit VR little endian) 8-bit ultrasound cine with
12 frames. Burned-in text appears ONLY on intermediate frames (5 and 6), so a
check that reads the first, middle and last frames alone would miss frame 5.
Header fields carry the same synthetic identifiers.

Usage: python scripts/fixtures/make_dicom.py <out_dir>
"""
import os, struct, sys
from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1] if len(sys.argv) > 1 else 'benchmark-data/pdf-fixtures'
os.makedirs(OUT, exist_ok=True)
W, H, N = 640, 480, 12
FONT = ImageFont.truetype('C:/Windows/Fonts/arial.ttf', 26)


def frame(i):
    img = Image.new('L', (W, H), 0)
    d = ImageDraw.Draw(img)
    d.ellipse((170, 120, 470, 420), fill=70 + i * 5)  # the "anatomy"
    d.text((20, 20), 'ECHO 2D', fill=255, font=FONT)  # not an identifier
    if i == 5:
        d.text((20, 420), 'Zqxframe Plumtree 943 476 5919', fill=255, font=FONT)
    if i == 6:
        d.text((300, 20), 'DOB 14/03/1961', fill=255, font=FONT)
    return img.tobytes()


def el(group, elem, vr, value):
    if isinstance(value, str):
        value = value.encode('ascii')
        if len(value) % 2:
            value += b'\0' if vr == 'UI' else b' '
    head = struct.pack('<HH', group, elem) + vr.encode('ascii')
    if vr in ('OB', 'OW', 'SQ', 'UN', 'UT'):
        return head + b'\0\0' + struct.pack('<I', len(value)) + value
    return head + struct.pack('<H', len(value)) + value


TS = '1.2.840.10008.1.2.1'
SOP_CLASS = '1.2.840.10008.5.1.4.1.1.3.1'  # Ultrasound Multi-frame Image
SOP_UID = '1.2.826.0.1.3680043.2.1125.99.1.1'
meta_body = (el(0x0002, 0x0001, 'OB', b'\0\x01') + el(0x0002, 0x0002, 'UI', SOP_CLASS)
             + el(0x0002, 0x0003, 'UI', SOP_UID) + el(0x0002, 0x0010, 'UI', TS))
meta = el(0x0002, 0x0000, 'UL', struct.pack('<I', len(meta_body))) + meta_body
pixels = b''.join(frame(i) for i in range(N))
ds = b''.join([
    el(0x0008, 0x0016, 'UI', SOP_CLASS),
    el(0x0008, 0x0018, 'UI', SOP_UID),
    el(0x0008, 0x0020, 'DA', '20260312'),
    el(0x0008, 0x0060, 'CS', 'US'),
    el(0x0008, 0x0080, 'LO', 'Riverside General Hospital'),
    el(0x0010, 0x0010, 'PN', 'Plumtree^Zqxframe'),
    el(0x0010, 0x0020, 'LO', 'MRN-4471902'),
    el(0x0010, 0x0030, 'DA', '19610314'),
    el(0x0020, 0x000D, 'UI', '1.2.826.0.1.3680043.2.1125.99.2'),
    el(0x0020, 0x000E, 'UI', '1.2.826.0.1.3680043.2.1125.99.3'),
    el(0x0028, 0x0002, 'US', struct.pack('<H', 1)),
    el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    el(0x0028, 0x0008, 'IS', str(N)),
    el(0x0028, 0x0010, 'US', struct.pack('<H', H)),
    el(0x0028, 0x0011, 'US', struct.pack('<H', W)),
    el(0x0028, 0x0100, 'US', struct.pack('<H', 8)),
    el(0x0028, 0x0101, 'US', struct.pack('<H', 8)),
    el(0x0028, 0x0102, 'US', struct.pack('<H', 7)),
    el(0x0028, 0x0103, 'US', struct.pack('<H', 0)),
    el(0x0028, 0x0301, 'CS', 'YES'),
    el(0x7FE0, 0x0010, 'OB', pixels),
])
with open(os.path.join(OUT, 'cine-burned.dcm'), 'wb') as f:
    f.write(b'\0' * 128 + b'DICM' + meta + ds)
print('wrote', os.path.join(OUT, 'cine-burned.dcm'), len(pixels), 'pixel bytes')
