/**
 * Reviewer sign-off for anonymising a single document.
 *
 * k-anonymity cannot be measured for one record, so a person who knows the
 * context answers five questions about the CLEANED file (GDPR Recital 26 /
 * the "motivated intruder" test), and says who will receive it. Any "yes"
 * means the file is not anonymous: it is not released as anonymised (the
 * user is pointed to pseudonymisation instead). The answers, the outcome and
 * the time go into the audit log; no text from the file does.
 *
 * Sign-off never overrides a failed mandatory check (detection, OCR,
 * structure, leak validation): those block before the review is offered.
 * Sign-off does not by itself establish anonymity under GDPR; the data
 * controller remains responsible.
 */

export type ReviewAnswer = 'no' | 'yes';
export type Recipients = 'internal' | 'partner' | 'public';

export const REVIEW_QUESTIONS = [
  {
    id: 'direct',
    title: 'Direct identifiers',
    ask: 'Read the whole cleaned file. Is any name, number, address, date or contact detail still there?',
  },
  {
    id: 'context',
    title: 'Identifying context',
    ask: 'Could someone tell who this is from the story itself: a rare or unusual job, an unusual medical event (a first case, an accident in the news), where they live combined with other details, their family situation, how they joined a study, or a rare condition?',
  },
  {
    id: 'singling',
    title: 'Singling out',
    ask: 'Would the details still point to one person in their town, clinic, school or group, even without a name?',
  },
  {
    id: 'linking',
    title: 'Linking',
    ask: 'Could the people receiving it link it to other information they have or can easily find: their own records, other letters or study files about the same person, recruitment lists, social media or news?',
  },
  {
    id: 'inference',
    title: 'Inferring',
    ask: 'Could someone who already knows the person learn something new and sensitive about them from it?',
  },
] as const;

export type ReviewQuestionId = (typeof REVIEW_QUESTIONS)[number]['id'];

export const RECIPIENT_OPTIONS: Array<{ id: Recipients; label: string }> = [
  { id: 'internal', label: 'People in my own organisation' },
  { id: 'partner', label: 'A named partner (research team, supplier) under an agreement' },
  { id: 'public', label: 'Anyone: published, or pasted into an AI tool' },
];

export interface AnonReviewInput {
  answers: Partial<Record<ReviewQuestionId, ReviewAnswer>>;
  recipients: Recipients | null;
  /** "I considered what the recipients could reasonably find out." */
  externalInfoConsidered: boolean;
}

export type AnonReviewOutcome = 'incomplete' | 'approved' | 'not-anonymous';

export interface AnonReviewRecord {
  answers: Record<ReviewQuestionId, ReviewAnswer>;
  recipients: Recipients;
  externalInfoConsidered: true;
  outcome: 'approved' | 'not-anonymous';
  at: string;
}

export function reviewOutcome(input: AnonReviewInput): AnonReviewOutcome {
  const vals = REVIEW_QUESTIONS.map((q) => input.answers[q.id]);
  if (vals.some((v) => v === 'yes')) return 'not-anonymous';
  if (vals.some((v) => v === undefined) || !input.recipients || !input.externalInfoConsidered) return 'incomplete';
  return 'approved';
}

/** The audit record (answers, recipients, outcome, time; never file content). */
export function reviewRecord(input: AnonReviewInput): AnonReviewRecord | null {
  const outcome = reviewOutcome(input);
  if (outcome === 'incomplete') return null;
  return {
    answers: Object.fromEntries(REVIEW_QUESTIONS.map((q) => [q.id, input.answers[q.id] ?? 'yes'])) as Record<
      ReviewQuestionId,
      ReviewAnswer
    >,
    recipients: input.recipients!,
    externalInfoConsidered: true,
    outcome,
    at: new Date().toISOString(),
  };
}
