'use client';

import { useEffect, useState } from 'react';
import {
  RECIPIENT_OPTIONS,
  REVIEW_QUESTIONS,
  reviewOutcome,
  reviewRecord,
  type AnonReviewInput,
  type AnonReviewRecord,
  type ReviewQuestionId,
} from '@/engine/anon-review';

/**
 * Reviewer sign-off for anonymising single documents: five yes/no questions
 * about the cleaned file, who will receive it, and outside information.
 * Reports the record (or null while incomplete) to the parent.
 */
export function AnonymisationReview({
  onChange,
  scope = 'this file',
}: {
  onChange: (record: AnonReviewRecord | null) => void;
  scope?: string;
}) {
  const [input, setInput] = useState<AnonReviewInput>({ answers: {}, recipients: null, externalInfoConsidered: false });
  const outcome = reviewOutcome(input);

  useEffect(() => {
    onChange(reviewRecord(input));
    // onChange is stable enough for this form; re-run only when answers change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input]);

  const answer = (id: ReviewQuestionId, v: 'no' | 'yes') =>
    setInput((x) => ({ ...x, answers: { ...x.answers, [id]: v } }));

  return (
    <div className="mt-6 p-5 rounded-xl" style={{ border: '1px solid #4F46E5', background: 'rgba(79,70,229,0.06)' }}>
      <div className="font-semibold">Check before releasing {scope} as anonymised</div>
      <p className="text-sm text-[color:var(--color-muted)] mt-1">
        For a single document there is no group to measure, so k-anonymity does not apply. Instead, someone who
        knows the context reads the cleaned file and answers these questions. Think about the people who will
        receive it and what they could reasonably find out.
      </p>

      <fieldset className="mt-4">
        <legend className="text-sm font-semibold">Who will receive it?</legend>
        <div className="mt-2 space-y-1">
          {RECIPIENT_OPTIONS.map((o) => (
            <label key={o.id} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="anon-recipients"
                checked={input.recipients === o.id}
                onChange={() => setInput((x) => ({ ...x, recipients: o.id }))}
              />
              {o.label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-4 space-y-3">
        {REVIEW_QUESTIONS.map((q) => (
          <fieldset key={q.id} className="text-sm">
            <legend className="font-semibold">{q.title}</legend>
            <div className="text-[color:var(--color-muted)]">{q.ask}</div>
            <div className="flex gap-4 mt-1">
              <label className="flex items-center gap-2">
                <input type="radio" name={`anon-${q.id}`} checked={input.answers[q.id] === 'no'} onChange={() => answer(q.id, 'no')} />
                No
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name={`anon-${q.id}`} checked={input.answers[q.id] === 'yes'} onChange={() => answer(q.id, 'yes')} />
                Yes, or not sure
              </label>
            </div>
          </fieldset>
        ))}
      </div>

      <label className="flex items-center gap-2 mt-4 text-sm">
        <input
          type="checkbox"
          checked={input.externalInfoConsidered}
          onChange={(e) => setInput((x) => ({ ...x, externalInfoConsidered: e.target.checked }))}
        />
        I considered what the recipients already know or could easily find out about the people in it.
      </label>

      {outcome === 'not-anonymous' ? (
        <div className="mt-4 p-3 rounded-lg text-sm" style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid var(--color-danger)' }}>
          Someone could still be identified, so this cannot be released as anonymised. Start again and choose{' '}
          <strong>Pseudonymise</strong>: the output is then treated as personal data and the key stays with you.
        </div>
      ) : outcome === 'approved' ? (
        <div className="mt-4 p-3 rounded-lg text-sm" style={{ background: 'rgba(16,185,129,0.1)', border: '1px solid var(--color-success)' }}>
          Recorded in the audit log (your answers and the time, nothing from the file). This review supports, but does
          not by itself establish, anonymity under GDPR: the data controller remains responsible for that decision.
        </div>
      ) : (
        <div className="mt-4 text-xs text-[color:var(--color-muted)]">Answer every question to continue.</div>
      )}
    </div>
  );
}
