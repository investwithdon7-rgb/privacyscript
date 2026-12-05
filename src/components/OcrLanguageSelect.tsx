'use client';

import { useSession } from '@/hooks/useSession';
import { updateSession } from '@/state/session';
import { OCR_CHOICES, type OcrChoice } from '@/engine/ocr-languages';

/** Language of text in scans and pictures (OCR). Automatic picks it from the document. */
export function OcrLanguageSelect() {
  const s = useSession();
  return (
    <label className="flex flex-wrap items-center gap-2 mt-3 text-sm">
      <span className="text-[color:var(--color-muted)]">Language of scanned or pictured text:</span>
      <select
        className="rounded-md px-2 py-1 text-sm"
        style={{ background: 'var(--color-surface-2, #1E293B)', border: '1px solid var(--color-border, #334155)' }}
        value={s.ocrChoice}
        onChange={(e) => updateSession({ ocrChoice: e.target.value as OcrChoice })}
      >
        {OCR_CHOICES.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>
      <span className="text-xs text-[color:var(--color-muted)]">Only that language and English are loaded.</span>
    </label>
  );
}
