'use client';

import type { DocumentContextFlag } from '@/engine/context-risk';

function choiceClass(active: boolean, tone: 'danger' | 'neutral'): string {
  const base = 'rounded-full px-3 py-1 text-xs border transition-colors';
  if (!active) return `${base} border-[color:var(--color-border)] text-[color:var(--color-muted)] hover:text-white`;
  return tone === 'danger'
    ? `${base} border-[color:var(--color-danger)] text-white bg-[rgba(239,68,68,0.15)]`
    : `${base} border-[color:var(--color-primary)] text-white bg-[rgba(79,70,229,0.15)]`;
}

/**
 * Letters, reports and PDFs being anonymised: sentences that could identify
 * someone without a name. Every one needs a Keep or Remove decision.
 */
export function ContextPassagesPanel({
  flags,
  decisions,
  onChange,
  onConfirm,
}: {
  flags: DocumentContextFlag[];
  decisions: Record<number, 'keep' | 'remove'>;
  onChange: (next: Record<number, 'keep' | 'remove'>) => void;
  onConfirm: () => void;
}) {
  const undecided = flags.filter((f) => decisions[f.id] === undefined).length;
  const decide = (id: number, d: 'keep' | 'remove') => onChange({ ...decisions, [id]: d });
  const decideAll = (d: 'keep' | 'remove') => onChange(Object.fromEntries(flags.map((f) => [f.id, d])));

  return (
    <div className="surface rounded-2xl p-6 mt-8" data-testid="context-passages">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Sentences that could identify someone ({flags.length})</h2>
        {flags.length > 1 && (
          <div className="flex gap-2">
            <button type="button" className={choiceClass(false, 'neutral')} onClick={() => decideAll('keep')}>
              Keep all
            </button>
            <button type="button" className={choiceClass(false, 'danger')} onClick={() => decideAll('remove')}>
              Remove all
            </button>
          </div>
        )}
      </div>
      <p className="text-sm text-[color:var(--color-muted)] mt-1">
        A sentence can point to one person without a name: a rare job, an unusual event, where they live, their family,
        how they joined a study, or a reference to other letters about them. Remove each one that is not needed. Kept on
        its own, an ordinary job, place, family or study detail is a warning. These stop the file being released as
        anonymised: an unusual event or first/only case, a reference to other records, or two or more of these details
        kept together.
      </p>
      <ul className="mt-3 space-y-2">
        {flags.map((f) => {
          const d = decisions[f.id];
          return (
            <li
              key={f.id}
              className="surface-2 rounded-xl p-3"
              style={{
                borderLeft: `3px solid ${
                  d === 'remove' ? 'var(--color-danger)' : d === 'keep' ? 'var(--color-success)' : 'var(--color-warning)'
                }`,
              }}
            >
              <div className="text-xs text-[color:var(--color-warning)]">{f.reason}</div>
              <div className="text-sm mt-1" style={d === 'remove' ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>
                “{f.text}”
              </div>
              <div className="flex gap-2 mt-2">
                <button type="button" className={choiceClass(d === 'keep', 'neutral')} onClick={() => decide(f.id, 'keep')}>
                  Keep, it&apos;s needed
                </button>
                <button type="button" className={choiceClass(d === 'remove', 'danger')} onClick={() => decide(f.id, 'remove')}>
                  Remove this sentence
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
        {undecided > 0 && (
          <span className="text-sm" style={{ color: 'var(--color-warning)' }}>
            Decide on {undecided} more sentence{undecided === 1 ? '' : 's'} to continue.
          </span>
        )}
        <button
          type="button"
          onClick={onConfirm}
          disabled={undecided > 0}
          className="btn-primary disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Confirm and continue
        </button>
      </div>
    </div>
  );
}
