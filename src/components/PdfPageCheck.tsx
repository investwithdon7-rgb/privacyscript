'use client';

import { useEffect, useRef } from 'react';

/**
 * Shows pages of the CLEANED PDF (rendered here, nothing leaves the tab) so a
 * person can check text OCR could not read clearly, then confirm.
 */
export function PdfPageCheck({
  bytes,
  pages,
  acknowledged,
  onAcknowledge,
}: {
  bytes: Uint8Array;
  pages: number[];
  acknowledged: boolean;
  onAcknowledge: (v: boolean) => void;
}) {
  return (
    <div className="mt-6 p-4 rounded-xl" style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid var(--color-warning)' }}>
      <div className="font-semibold" style={{ color: 'var(--color-warning)' }}>
        Check {pages.length === 1 ? 'this page' : 'these pages'} yourself
      </div>
      <p className="text-sm mt-1 text-[color:var(--color-muted)]">
        Some text on {pages.length === 1 ? 'page' : 'pages'} {pages.join(', ')} could not be read clearly (handwriting, a
        photo or a faint stamp), so the automatic check may have missed something there. This is the cleaned version.
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        {pages.map((p) => (
          <PageImage key={p} bytes={bytes} page={p} />
        ))}
      </div>
      <label className="flex items-center gap-2 mt-3 text-sm">
        <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} />
        I looked at {pages.length === 1 ? 'this page' : 'these pages'}: no name, date, ID or other identifying detail can be read.
      </label>
    </div>
  );
}

function PageImage({ bytes, page }: { bytes: Uint8Array; page: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const pdfjs = await import('pdfjs-dist');
      const { asset } = await import('@/lib/assets');
      pdfjs.GlobalWorkerOptions.workerSrc = asset('/pdf.worker.min.mjs');
      const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
      try {
        const pg = await doc.getPage(page);
        const vp = pg.getViewport({ scale: 1.2 });
        const c = ref.current;
        if (!c || cancelled) return;
        c.width = Math.ceil(vp.width);
        c.height = Math.ceil(vp.height);
        await pg.render({ canvasContext: c.getContext('2d')!, viewport: vp }).promise;
      } finally {
        await doc.destroy();
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bytes, page]);
  return (
    <figure>
      <canvas ref={ref} className="rounded border" style={{ maxWidth: '100%', borderColor: 'var(--color-border, #334155)' }} />
      <figcaption className="text-xs text-[color:var(--color-muted)] mt-1">Page {page}</figcaption>
    </figure>
  );
}
