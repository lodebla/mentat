import { feedsLearning, isTrial, projectEvidenceValidity, type Evidence, type EvidenceValidityEvent } from './evidence';

export type TrialSource = 'tutor_study' | 'code_selected' | 'review';

export interface TrialWindowInput {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly evidence: readonly Evidence[];
  readonly validityEvents: readonly EvidenceValidityEvent[];
  /** Explicit time: evidence answered and validity changes recorded after it do not exist yet. */
  readonly now: Date;
  /** The pretest's own window: its probes count as trials. Any other window ignores pretest answers (`feedsLearning`). */
  readonly pretest?: boolean;
}

export interface ExplainAgainInput extends TrialWindowInput {
  readonly source: TrialSource;
  /** A trial of the target is open: the offer is only for the moment before the next one. */
  readonly trialOpen: boolean;
}

export interface ExplainAgainDecision {
  /** «Spiegami di nuovo questo» is available now, before the next trial the code chose; it never blocks, grades or skips anything. */
  readonly offer: boolean;
  /** Consecutive non-pass outcomes ending at the latest valid trial. */
  readonly consecutiveNonPass: number;
  /** The Tutor's `exercise` action stops while the last two trials are not passed; trials the code chooses are never blocked. */
  readonly blocksTutorExercise: boolean;
}

/** The order of evidences: answer time, then sequence, then id. */
export function compareTrials(left: Evidence, right: Evidence): number {
  return Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence || (left.id === right.id ? 0 : left.id < right.id ? -1 : 1);
}

/**
 * The learner's valid evidence as of `now`, oldest first: active evidence only (a contestation or an invalidation removes it), no
 * technical failure, no answer given after a clarification.
 */
export function validEvidence(input: Pick<TrialWindowInput, 'evidence' | 'validityEvents' | 'now'>): Evidence[] {
  const time = input.now.getTime();
  const known = input.evidence.filter((evidence) => Date.parse(evidence.answeredAt) <= time);
  const validity = new Map(
    projectEvidenceValidity(known, input.validityEvents.filter((event) => Date.parse(event.occurredAt) <= time))
      .map(({ evidenceId, validity: state }) => [evidenceId, state]),
  );
  return known
    .filter((evidence) => validity.get(evidence.id) === 'active' && !evidence.afterClarification && evidence.verdict !== 'technical_failure')
    .sort(compareTrials);
}

/**
 * The valid trials of one target, revision and level as of `now`, oldest first. Exercise selection and the offer read the same trials; a
 * pretest answer is a trial of the pretest only.
 */
export function validTrials(input: TrialWindowInput): Evidence[] {
  return validEvidence(input).filter((evidence) => isTrial(evidence) && (input.pretest === true || feedsLearning(evidence)) &&
    evidence.targetId === input.targetId && evidence.targetRevision === input.targetRevision && evidence.level === input.level);
}

/** Whether the latest two valid trials were both not passed. */
export function hasPersistentError(trials: readonly Pick<Evidence, 'verdict'>[]): boolean {
  return trials.length >= 2 && trials.slice(-2).every(({ verdict }) => verdict !== 'pass');
}

/**
 * Two consecutive non-pass outcomes on the same target and level, as of the explicit `now`: before the third trial the code chooses
 * (review, pretest, test-out) «Spiegami di nuovo questo» is offered, never while a trial is open. Only the Tutor's study `exercise`
 * is blocked by them; the trials the code chooses go on with the plan and merely show the offer.
 */
export function decideExplainAgain(input: ExplainAgainInput): ExplainAgainDecision {
  const trials = validTrials(input);
  let consecutiveNonPass = 0;
  for (let index = trials.length - 1; index >= 0 && trials[index]!.verdict !== 'pass'; index--) consecutiveNonPass++;
  const persistent = hasPersistentError(trials);
  return {
    offer: persistent && input.source !== 'tutor_study' && !input.trialOpen,
    consecutiveNonPass,
    blocksTutorExercise: persistent && input.source === 'tutor_study',
  };
}
