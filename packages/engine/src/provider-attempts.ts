/**
 * Deterministic rules for provider invocations (decision ticket 20): how one HTTP
 * request is classified, what consumes a role's limit, and whether Mentat may send
 * another one. No call is made here and no outcome is ever a learner result.
 */

export type ProviderRole =
  | 'tutor'
  | 'reviewer'
  | 'solver'
  | 'exercise_generator'
  | 'roadmap_generator'
  | 'artifact_generator'
  | 'continuity_summary';

export type AttemptClass = 'rejected' | 'configuration_error' | 'failed' | 'uncertain' | 'received';

/** Why the provider cannot serve the role right now; shown as distinct states, never mixed. */
export type ProviderUnavailability = 'provider_busy' | 'quota_exhausted' | 'reconnect_required' | 'misconfigured'
  | 'key_missing' | 'key_unreadable' | 'key_wrong' | 'key_check_missing' | 'secret_corrupt';

export type ProviderObservation =
  /** DNS failure, refused connection or TLS failure before the request body was sent. */
  | { readonly kind: 'connection_not_established' }
  /** An HTTP error status. `quotaExhausted` is the provider's explicit "no quota left" signal on a 429. */
  | { readonly kind: 'http_error'; readonly status: number; readonly quotaExhausted?: boolean }
  /** The OAuth refresh needed before the call was refused. */
  | { readonly kind: 'credential_refresh_refused' }
  | { readonly kind: 'model_not_found' }
  /** The complete raw output arrived and was stored, before any semantic validation. */
  | { readonly kind: 'output_received' }
  | { readonly kind: 'invalid_output' }
  /** Mentat stopped the request: silence ceiling, no first content in time, total duration ceiling (L3POOL), or cancellation. */
  | { readonly kind: 'stopped_by_mentat'; readonly reason: StopReason }
  /** An error or a broken stream after the request was sent and the provider started to answer. */
  | { readonly kind: 'interrupted_after_send' }
  /** The connection fell after the request was sent and before any response: the provider may have executed it. */
  | { readonly kind: 'connection_lost_before_response' }
  /** Persisted as "sending" and found without a complete response after a crash or redelivery. */
  | { readonly kind: 'sending_without_response' };

export interface AttemptClassification {
  readonly class: AttemptClass;
  readonly consumesRoleLimit: boolean;
  readonly unavailability?: ProviderUnavailability;
  /**
   * Only a failure of the provider (not an invalid output) may use the Tutor's automatic repetition. An `uncertain` invocation carries
   * `provider_fault` when the connection fell before any response (nothing can have been shown): it is repeated as before I12.
   */
  readonly cause?: 'provider_fault' | 'invalid_output' | 'stopped';
  /** For `cause: 'stopped'`: which limit of Mentat stopped the request, or a cancellation; kept as `provider_attempts.stop_reason`. */
  readonly stopReason?: StopReason;
}

/** Why Mentat stopped a request, as a code independent of any message (L3POOL). */
export type StopReason = 'silence' | 'no_content' | 'total_duration' | 'cancelled';

export function classifyProviderAttempt(observation: ProviderObservation): AttemptClassification {
  switch (observation.kind) {
    case 'connection_not_established':
      return { class: 'rejected', consumesRoleLimit: false, unavailability: 'provider_busy' };
    case 'credential_refresh_refused':
      return { class: 'configuration_error', consumesRoleLimit: false, unavailability: 'reconnect_required' };
    case 'model_not_found':
      return { class: 'configuration_error', consumesRoleLimit: false, unavailability: 'misconfigured' };
    case 'http_error': {
      const { status } = observation;
      if (status === 429 || status === 529) {
        return {
          class: 'rejected',
          consumesRoleLimit: false,
          unavailability: observation.quotaExhausted === true ? 'quota_exhausted' : 'provider_busy',
        };
      }
      if (status === 401 || status === 403) {
        return { class: 'configuration_error', consumesRoleLimit: false, unavailability: 'reconnect_required' };
      }
      if (status === 400 || status === 404) {
        return { class: 'configuration_error', consumesRoleLimit: false, unavailability: 'misconfigured' };
      }
      return { class: 'failed', consumesRoleLimit: true, cause: 'provider_fault' };
    }
    case 'output_received':
      return { class: 'received', consumesRoleLimit: true };
    case 'invalid_output':
      return { class: 'failed', consumesRoleLimit: true, cause: 'invalid_output' };
    case 'stopped_by_mentat':
      return { class: 'failed', consumesRoleLimit: true, cause: 'stopped', stopReason: observation.reason };
    case 'interrupted_after_send':
      return { class: 'failed', consumesRoleLimit: true, cause: 'provider_fault' };
    case 'connection_lost_before_response':
      // Observed as uncertain (I12 diagnostics), repeated like a provider fault: no response began, so nothing reached the learner.
      return { class: 'uncertain', consumesRoleLimit: true, cause: 'provider_fault' };
    case 'sending_without_response':
      return { class: 'uncertain', consumesRoleLimit: true };
  }
}

/** One persisted invocation of the current cycle (evaluation run, Tutor turn, preparation…), oldest first. */
export interface CycleAttempt {
  readonly class: AttemptClass;
  readonly cause?: 'provider_fault' | 'invalid_output' | 'stopped';
  readonly stopReason?: StopReason;
  /**
   * For `received`: whether validation already accepted or refused the stored output.
   * `pending` means a redelivery must resume from validation without a new call.
   */
  readonly validation?: 'pending' | 'accepted' | 'refused';
  readonly unavailability?: ProviderUnavailability;
}

export type NextInvocation =
  | { readonly action: 'send'; readonly reason: 'first' | 'repetition' | 'correction' | 'after_rejection' }
  /** A stored raw output awaits validation and commit: no new call, no extra attempt. */
  | { readonly action: 'resume_validation' }
  | {
      readonly action: 'stop';
      readonly reason: 'completed' | 'limit_reached' | 'configuration_error' | 'interrupted' | 'quota_exhausted';
      readonly unavailability?: ProviderUnavailability;
    };

/**
 * Invocations that count against the limit of one cycle. The Tutor is separate: per turn
 * the third refused response fails the turn, and 1 automatic repetition follows a provider fault.
 */
export const ROLE_INVOCATION_LIMITS: Readonly<Record<Exclude<ProviderRole, 'tutor'>, number>> = {
  reviewer: 2,
  solver: 1,
  exercise_generator: 1,
  continuity_summary: 2,
  // A roadmap cycle has one initial invocation and three corrections; a restart starts a separate cycle.
  roadmap_generator: 4,
  artifact_generator: 3,
};

export const TUTOR_CORRECTION_LIMIT = 3;
export const TUTOR_FAULT_REPETITION_LIMIT = 1;

/**
 * L3POOL: repetitions in a whole preparation (draft, solver, decision together) of a call that ended in a fault established on the
 * provider call. It is a technical repetition, separate from the role's invocation limit: `ROLE_INVOCATION_LIMITS` counts the outputs a
 * role is asked for (one draft and one decision of the generator, one answer of the solver), and the repetition replaces a call that
 * produced no output. Without repository reads a preparation sends at most four calls, 4 × 180 s = 720 s, below the 900 s expiry of
 * its pg-boss job; `preparationCallLimit` bounds every call, the reads and the chat summary too.
 */
export const PREPARATION_FAULT_REPETITION_LIMIT = 1;
/** Time a preparation keeps, after its last call, for the final commit before the expiry of its pg-boss job. */
export const PREPARATION_COMMIT_MARGIN_MS = 60_000;
/**
 * The shortest total limit with which a preparation still sends a call, at every stage. A call tried with little time costs one call,
 * a preparation given up costs the exercise: in production a call of a preparation lasts about 20 s on average, every solver answer
 * came within 30 s, and 558 of 585 generator answers within 40 s.
 */
export const PREPARATION_MIN_CALL_MS = 30_000;

/** A fault established on the provider call: a 5xx or a broken stream, a stop by one of Mentat's limits, a connection lost before any response. */
function providerCallFault(attempt: Pick<CycleAttempt, 'class' | 'cause' | 'stopReason'>): boolean {
  return (attempt.class === 'failed' && (attempt.cause === 'provider_fault' || (attempt.cause === 'stopped' && attempt.stopReason !== 'cancelled')))
    || (attempt.class === 'uncertain' && attempt.cause === 'provider_fault');
}

/**
 * Whether a preparation repeats its last call, from the invocations of the whole preparation, oldest first: only after a fault
 * established on the provider call, and only while the preparation has used fewer than `PREPARATION_FAULT_REPETITION_LIMIT`
 * repetitions. Never after an invalid output, a rejection, a configuration error, a cancellation, or an uncertain outcome (a crash
 * mid-call, a received output whose persistence was not confirmed).
 */
export function preparationRepeatsCall(attempts: readonly Pick<CycleAttempt, 'class' | 'cause' | 'stopReason'>[]): boolean {
  const last = attempts.at(-1);
  return last !== undefined && providerCallFault(last) && attempts.filter(providerCallFault).length <= PREPARATION_FAULT_REPETITION_LIMIT;
}

/**
 * The total limit of the next call of a preparation with `remainingMs` left before the expiry of its pg-boss job: the configured
 * `callLimitMs` when it ends, with the final commit, before the expiry; otherwise what remains less the commit margin. Null when that
 * leaves less than `PREPARATION_MIN_CALL_MS`: the preparation gives up instead of sending a call that would be stopped before it can answer.
 */
export function preparationCallLimit(remainingMs: number, callLimitMs: number): number | null {
  const available = remainingMs - PREPARATION_COMMIT_MARGIN_MS;
  if (available >= callLimitMs) return callLimitMs;
  return available >= PREPARATION_MIN_CALL_MS ? available : null;
}

/**
 * Decides the next step of a cycle from its persisted invocations. Queue redeliveries call
 * this again with the same history, so counters survive restarts.
 */
export function decideNextInvocation(role: ProviderRole, attempts: readonly CycleAttempt[], tutorCorrectionLimit = TUTOR_CORRECTION_LIMIT): NextInvocation {
  const last = attempts.at(-1);
  if (!last) return { action: 'send', reason: 'first' };
  if (last.class === 'configuration_error') {
    return { action: 'stop', reason: 'configuration_error', unavailability: last.unavailability ?? 'misconfigured' };
  }
  if (last.class === 'received') {
    if (last.validation === 'accepted') return { action: 'stop', reason: 'completed' };
    if (last.validation !== 'refused') return { action: 'resume_validation' };
  }
  if (last.class === 'rejected' && last.unavailability === 'quota_exhausted') {
    return { action: 'stop', reason: 'quota_exhausted', unavailability: 'quota_exhausted' };
  }

  if (role === 'tutor') {
    // An uncertain invocation may have produced visible text: never repeated automatically, unless no response began (`provider_fault`).
    if (last.class === 'uncertain' && last.cause !== 'provider_fault') return { action: 'stop', reason: 'interrupted' };
    let corrections = 0;
    let faults = 0;
    for (const attempt of attempts) {
      if ((attempt.class === 'failed' && attempt.cause !== 'invalid_output') || (attempt.class === 'uncertain' && attempt.cause === 'provider_fault')) faults += 1;
      else if (attempt.class === 'failed' || (attempt.class === 'received' && attempt.validation === 'refused')) corrections += 1;
    }
    if (corrections >= tutorCorrectionLimit || faults > TUTOR_FAULT_REPETITION_LIMIT) return { action: 'stop', reason: 'limit_reached' };
    if (last.class === 'rejected') return { action: 'send', reason: 'after_rejection' };
    if ((last.class === 'failed' && last.cause !== 'invalid_output') || last.class === 'uncertain') return { action: 'send', reason: 'repetition' };
    return { action: 'send', reason: 'correction' };
  }

  const consumed = attempts.filter((attempt) => attempt.class === 'failed' || attempt.class === 'uncertain' || attempt.class === 'received').length;
  if (consumed >= ROLE_INVOCATION_LIMITS[role]) return { action: 'stop', reason: 'limit_reached' };
  if (last.class === 'rejected') return { action: 'send', reason: consumed === 0 ? 'first' : 'after_rejection' };
  return { action: 'send', reason: role === 'roadmap_generator' || role === 'artifact_generator' ? 'correction' : 'repetition' };
}

export interface RejectionWaitParameters {
  /** Interactive work gives up after this much total waiting. */
  readonly interactiveTotalMs: number;
  readonly backgroundMinMs: number;
  readonly backgroundMaxMs: number;
}

export const DEFAULT_REJECTION_WAIT: RejectionWaitParameters = {
  interactiveTotalMs: 60_000,
  backgroundMinMs: 30_000,
  backgroundMaxMs: 15 * 60_000,
};

const INTERACTIVE_FIRST_WAIT_MS = 2_000;

export type RejectionWait =
  /** Interactive: keep the worker slot and retry after `waitMs`. */
  | { readonly action: 'wait'; readonly waitMs: number }
  /** Background: free the worker slot and come back from the queue after `waitMs`. */
  | { readonly action: 'requeue'; readonly waitMs: number }
  /** Interactive: the provider stays busy beyond what the learner should wait. */
  | { readonly action: 'give_up' };

export interface RejectionWaitInput {
  readonly mode: 'interactive' | 'background';
  /** Certain rejections of this invocation so far, including the one just observed (≥ 1). */
  readonly consecutiveRejections: number;
  /** Interactive only: time already spent waiting on rejections in this cycle. */
  readonly waitedMs: number;
  /** `Retry-After` of the last rejection, when the provider sent one. */
  readonly retryAfterMs?: number;
}

/** How long to wait after a certain rejection (429, 529, connection never established). */
export function waitAfterRejection(input: RejectionWaitInput, parameters: RejectionWaitParameters = DEFAULT_REJECTION_WAIT): RejectionWait {
  if (!Number.isInteger(input.consecutiveRejections) || input.consecutiveRejections < 1) {
    throw new RangeError('consecutiveRejections must be a positive integer.');
  }
  const exponent = Math.min(input.consecutiveRejections - 1, 30);
  if (input.mode === 'background') {
    const backoff = Math.min(parameters.backgroundMinMs * 2 ** exponent, parameters.backgroundMaxMs);
    return { action: 'requeue', waitMs: Math.max(backoff, input.retryAfterMs ?? 0) };
  }
  const remaining = parameters.interactiveTotalMs - input.waitedMs;
  const waitMs = input.retryAfterMs || Math.min(INTERACTIVE_FIRST_WAIT_MS * 2 ** exponent, remaining);
  if (remaining <= 0 || waitMs > remaining) return { action: 'give_up' };
  return { action: 'wait', waitMs };
}
