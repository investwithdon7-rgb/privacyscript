/**
 * Safety notice about PDFs cleaned with the earlier method, which covered
 * details with boxes but left the original words and scans inside the file.
 * Shown on the start page and with every cleaned PDF.
 */
export function PdfSafetyNotice({ compact = false }: { compact?: boolean }) {
  return (
    <div
      role="note"
      className="rounded-xl p-4 mt-6 text-sm leading-relaxed"
      style={{ border: '1px solid var(--color-warning, #F59E0B)', background: 'rgba(245,158,11,0.08)' }}
    >
      <div className="font-semibold" style={{ color: 'var(--color-warning, #F59E0B)' }}>
        PDFs cleaned before 4 December 2026 are not safe to share
      </div>
      <p className="mt-1">
        The earlier PDF method drew boxes over names and numbers, but the original words and scans stayed
        inside the file and could be copied out. Do not share those PDFs. Clean the original file again here:
        cleaned PDFs are now rebuilt as new page pictures, with nothing copied from the original, and checked
        before you can download them.
        {compact ? null : ' If you already sent one, treat it as still containing the original details and decide whether the recipient needs to be told.'}
      </p>
    </div>
  );
}
