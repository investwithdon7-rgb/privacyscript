'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * The last check before download, in both modes: a person reads the whole
 * CLEANED document (every page of a PDF, the whole text otherwise) and either
 * confirms nothing in it identifies anyone, or marks what still does. Marked
 * text is hidden at every mention and the file is rebuilt; it can also be
 * added to this session's word list so later files hide it too.
 *
 * The confirmation is only possible once every page has been shown (PDF) or
 * the text has been scrolled to the end.
 */
export function FinalDocumentReview({
  text,
  pdfBytes,
  acknowledged,
  onAcknowledge,
  onMark,
  busy,
}: {
  /** Cleaned text (text formats), or the PDF's cleaned text layer. */
  text: string;
  /** Cleaned PDF: pages are shown as they will be shared. */
  pdfBytes: Uint8Array | null;
  acknowledged: boolean;
  onAcknowledge: (v: boolean) => void;
  /** Hide this text everywhere and rebuild. Returns an error message, or null. */
  onMark: (value: string, rememberForSession: boolean) => Promise<string | null>;
  busy: boolean;
}) {
  const [page, setPage] = useState(1);
  const [seen, setSeen] = useState<Set<number>>(() => new Set([1]));
  const [scrolledToEnd, setScrolledToEnd] = useState(false);
  const [mark, setMark] = useState('');
  const [remember, setRemember] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const textRef = useRef<HTMLPreElement>(null);
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    if (!pdfBytes) return;
    let cancelled = false;
    setSeen(new Set([1]));
    setPage(1);
    (async () => {
      const pdfjs = await import('pdfjs-dist');
      const { asset } = await import('@/lib/assets');
      pdfjs.GlobalWorkerOptions.workerSrc = asset('/pdf.worker.min.mjs');
      const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes) }).promise;
      if (!cancelled) setPageCount(doc.numPages);
      await doc.destroy();
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [pdfBytes]);

  // A PDF is always reviewed as pages; until they are counted nothing can be confirmed.
  const isPdf = !!pdfBytes;
  const allSeen = isPdf ? pageCount > 0 && seen.size >= pageCount : scrolledToEnd;

  useEffect(() => {
    // Short texts that need no scrolling count as read once shown.
    const el = textRef.current;
    setScrolledToEnd(!!el && el.scrollHeight <= el.clientHeight + 4);
  }, [text]);

  const go = (p: number) => {
    const n = Math.min(pageCount, Math.max(1, p));
    setPage(n);
    setSeen((s) => new Set(s).add(n));
  };

  const submit = async () => {
    const v = mark.trim();
    if (v.length < 2) return;
    setMessage(null);
    const err = await onMark(v, remember);
    if (err) setMessage(err);
    else {
      setMark('');
      setMessage(`“${v}” will be hidden everywhere it appears. The file is being rebuilt; read it again afterwards.`);
    }
  };

  return (
    <div className="mt-6 p-5 rounded-xl" style={{ border: '1px solid #4F46E5', background: 'rgba(79,70,229,0.06)' }} data-testid="final-review">
      <div className="font-semibold">Read the cleaned document before you share it</div>
      <p className="text-sm text-[color:var(--color-muted)] mt-1">
        Automatic checks miss things, such as unusual names or details in pictures. This is exactly what will be shared.
        Read all of it. If anything could still identify someone, type it below and we will hide it everywhere and rebuild
        the file.
      </p>

      {isPdf && pageCount === 0 ? (
        <p className="mt-3 text-sm text-[color:var(--color-muted)]">Loading the cleaned pages…</p>
      ) : isPdf ? (
        <div className="mt-3">
          <div className="flex items-center gap-3 text-sm">
            <button type="button" className="btn-secondary" onClick={() => go(page - 1)} disabled={page <= 1}>
              ← Previous page
            </button>
            <span data-testid="final-review-page">
              Page {page} of {pageCount} · {seen.size} of {pageCount} looked at
            </span>
            <button type="button" className="btn-secondary" onClick={() => go(page + 1)} disabled={page >= pageCount}>
              Next page →
            </button>
          </div>
          <PdfPage bytes={pdfBytes!} page={page} />
        </div>
      ) : (
        <pre
          ref={textRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 8) setScrolledToEnd(true);
          }}
          className="mt-3 p-3 rounded-lg text-sm whitespace-pre-wrap overflow-auto"
          style={{ maxHeight: 420, background: 'var(--color-surface-2, #1E293B)', border: '1px solid var(--color-border, #334155)' }}
        >
          {text}
        </pre>
      )}

      <div className="mt-4">
        <label className="text-sm font-semibold" htmlFor="final-mark">
          Still identifies someone? Type it exactly as it appears
        </label>
        <div className="flex flex-wrap gap-2 mt-1">
          <input
            id="final-mark"
            value={mark}
            onChange={(e) => setMark(e.target.value)}
            className="rounded-md px-2 py-1 text-sm flex-1 min-w-[200px]"
            style={{ background: 'var(--color-surface-2, #1E293B)', border: '1px solid var(--color-border, #334155)' }}
            placeholder="e.g. a name, a reference number"
          />
          <button type="button" className="btn-secondary" onClick={() => void submit()} disabled={busy || mark.trim().length < 2}>
            Hide it everywhere
          </button>
        </div>
        <label className="flex items-center gap-2 mt-1 text-xs text-[color:var(--color-muted)]">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Also hide it in other files I clean in this tab (added to the word list)
        </label>
        {message && <p className="text-sm mt-2" role="status">{message}</p>}
      </div>

      <label className="flex items-center gap-2 mt-4 text-sm">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={!allSeen || busy}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        I read the whole cleaned document. Nothing in it identifies anyone, or I marked it above.
      </label>
      {!allSeen && (
        <p className="text-xs mt-1" style={{ color: 'var(--color-warning)' }}>
          {isPdf ? `Look at every page first (${pageCount - seen.size} left).` : 'Scroll to the end of the document first.'}
        </p>
      )}
    </div>
  );
}

function PdfPage({ bytes, page }: { bytes: Uint8Array; page: number }) {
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
        const vp = pg.getViewport({ scale: 1.3 });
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
  return <canvas ref={ref} className="mt-2 rounded border" style={{ maxWidth: '100%', borderColor: 'var(--color-border, #334155)' }} />;
}
