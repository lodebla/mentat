import { describe, expect, it } from 'vitest';
import {
  classifyProviderAttempt,
  decideNextInvocation,
  PREPARATION_COMMIT_MARGIN_MS,
  PREPARATION_MIN_CALL_MS,
  preparationCallLimit,
  preparationRepeatsCall,
  waitAfterRejection,
  type CycleAttempt,
  type ProviderObservation,
} from './provider-attempts';

const fault: CycleAttempt = { class: 'failed', cause: 'provider_fault' };
const invalid: CycleAttempt = { class: 'failed', cause: 'invalid_output' };
const uncertain: CycleAttempt = { class: 'uncertain' };
const busy: CycleAttempt = { class: 'rejected', unavailability: 'provider_busy' };
const pending: CycleAttempt = { class: 'received', validation: 'pending' };
const refused: CycleAttempt = { class: 'received', validation: 'refused' };
const accepted: CycleAttempt = { class: 'received', validation: 'accepted' };

describe('classifyProviderAttempt', () => {
  it.each<[ProviderObservation, string, boolean, string | undefined]>([
    [{ kind: 'connection_not_established' }, 'rejected', false, 'provider_busy'],
    [{ kind: 'http_error', status: 429 }, 'rejected', false, 'provider_busy'],
    [{ kind: 'http_error', status: 529 }, 'rejected', false, 'provider_busy'],
    [{ kind: 'http_error', status: 429, quotaExhausted: true }, 'rejected', false, 'quota_exhausted'],
    [{ kind: 'http_error', status: 400 }, 'configuration_error', false, 'misconfigured'],
    [{ kind: 'http_error', status: 404 }, 'configuration_error', false, 'misconfigured'],
    [{ kind: 'model_not_found' }, 'configuration_error', false, 'misconfigured'],
    [{ kind: 'http_error', status: 401 }, 'configuration_error', false, 'reconnect_required'],
    [{ kind: 'http_error', status: 403 }, 'configuration_error', false, 'reconnect_required'],
    [{ kind: 'credential_refresh_refused' }, 'configuration_error', false, 'reconnect_required'],
    [{ kind: 'http_error', status: 500 }, 'failed', true, undefined],
    [{ kind: 'http_error', status: 503 }, 'failed', true, undefined],
    [{ kind: 'invalid_output' }, 'failed', true, undefined],
    [{ kind: 'stopped_by_mentat', reason: 'silence' }, 'failed', true, undefined],
    [{ kind: 'stopped_by_mentat', reason: 'no_content' }, 'failed', true, undefined],
    [{ kind: 'stopped_by_mentat', reason: 'total_duration' }, 'failed', true, undefined],
    [{ kind: 'stopped_by_mentat', reason: 'cancelled' }, 'failed', true, undefined],
    [{ kind: 'interrupted_after_send' }, 'failed', true, undefined],
    [{ kind: 'sending_without_response' }, 'uncertain', true, undefined],
    [{ kind: 'connection_lost_before_response' }, 'uncertain', true, undefined],
    [{ kind: 'output_received' }, 'received', true, undefined],
  ])('classifies %j as %s', (observation, expectedClass, consumes, unavailability) => {
    const result = classifyProviderAttempt(observation);
    expect(result.class).toBe(expectedClass);
    expect(result.consumesRoleLimit).toBe(consumes);
    expect(result.unavailability).toBe(unavailability);
  });

  it('keeps why Mentat stopped a request as a code', () => {
    for (const reason of ['silence', 'no_content', 'total_duration', 'cancelled'] as const) {
      expect(classifyProviderAttempt({ kind: 'stopped_by_mentat', reason })).toMatchObject({ cause: 'stopped', stopReason: reason });
    }
  });
});

describe('preparationRepeatsCall (L3POOL)', () => {
  const stopped = (stopReason: 'silence' | 'no_content' | 'total_duration' | 'cancelled'): CycleAttempt => ({ class: 'failed', cause: 'stopped', stopReason });
  const lost: CycleAttempt = { class: 'uncertain', cause: 'provider_fault' };
  const received: CycleAttempt = { class: 'received' };

  it('repeats a call after a fault established on the provider call', () => {
    for (const attempt of [fault, lost, stopped('silence'), stopped('no_content'), stopped('total_duration')]) expect(preparationRepeatsCall([attempt])).toBe(true);
  });

  it('never repeats an invalid output, a rejection, a configuration error, a cancellation or an uncertain outcome', () => {
    for (const attempt of [invalid, busy, { class: 'configuration_error' } as const, stopped('cancelled'), uncertain]) expect(preparationRepeatsCall([attempt])).toBe(false);
  });

  it('repeats once per preparation in total, whichever call faulted first', () => {
    // Draft stopped and repeated, then the solver and the decision fault: neither is repeated.
    expect(preparationRepeatsCall([stopped('no_content'), received, fault])).toBe(false);
    expect(preparationRepeatsCall([stopped('no_content'), received, received, stopped('total_duration')])).toBe(false);
    expect(preparationRepeatsCall([received, received, stopped('total_duration')])).toBe(true);
  });

  it('bounds the calls of a preparation within the 900 s expiry of its job', () => {
    // Every call lasts its whole 180 s total limit and faults whenever the rule would repeat it: draft, solver and decision, with the
    // single repetition of the preparation, send four calls and end with the commit margin still before the expiry.
    const total = 180_000;
    let remaining = 900_000;
    const history: CycleAttempt[] = [];
    for (const stage of ['draft', 'solver', 'decision']) {
      for (;;) {
        expect(preparationCallLimit(remaining, total), stage).toBe(total);
        remaining -= total;
        history.push(stopped('total_duration'));
        if (preparationRepeatsCall(history)) continue;
        history[history.length - 1] = received;
        break;
      }
    }
    expect(history).toHaveLength(4);
    expect(900_000 - remaining).toBe(720_000);
    expect(remaining).toBeGreaterThanOrEqual(PREPARATION_COMMIT_MARGIN_MS);
  });

  it('shortens a call to the time left before the expiry, and gives up only below the shortest useful call', () => {
    // A pool job that waited 775 s for a place still sends its calls, each ending with the commit margin before the expiry.
    expect(preparationCallLimit(125_000, 180_000)).toBe(65_000);
    expect(preparationCallLimit(PREPARATION_MIN_CALL_MS + PREPARATION_COMMIT_MARGIN_MS, 180_000)).toBe(PREPARATION_MIN_CALL_MS);
    expect(preparationCallLimit(PREPARATION_MIN_CALL_MS + PREPARATION_COMMIT_MARGIN_MS - 1, 180_000)).toBeNull();
    // A configured limit that still fits is kept, also when it is shorter than the shortest useful call.
    expect(preparationCallLimit(900_000, 90_000)).toBe(90_000);
    expect(preparationCallLimit(PREPARATION_COMMIT_MARGIN_MS + 4_000, 4_000)).toBe(4_000);
  });
});

describe('decideNextInvocation', () => {
  it('sends the first invocation of every role', () => {
    for (const role of ['tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary'] as const) {
      expect(decideNextInvocation(role, [])).toEqual({ action: 'send', reason: 'first' });
    }
  });

  it('resumes validation of a stored output instead of calling again, for every role', () => {
    for (const role of ['tutor', 'reviewer', 'solver', 'exercise_generator'] as const) {
      expect(decideNextInvocation(role, [pending])).toEqual({ action: 'resume_validation' });
      expect(decideNextInvocation(role, [accepted])).toEqual({ action: 'stop', reason: 'completed' });
    }
  });

  it('stops at once on a configuration error and asks to reconnect on 401/403', () => {
    expect(decideNextInvocation('reviewer', [{ class: 'configuration_error', unavailability: 'reconnect_required' }])).toEqual({
      action: 'stop',
      reason: 'configuration_error',
      unavailability: 'reconnect_required',
    });
    expect(decideNextInvocation('tutor', [{ class: 'configuration_error', unavailability: 'misconfigured' }])).toMatchObject({
      action: 'stop',
      reason: 'configuration_error',
    });
  });

  it('never counts certain rejections against a role, however many arrive', () => {
    expect(decideNextInvocation('solver', [busy, busy, busy, busy, busy, busy])).toEqual({ action: 'send', reason: 'first' });
    expect(decideNextInvocation('reviewer', [fault, busy, busy, busy])).toEqual({ action: 'send', reason: 'after_rejection' });
    expect(decideNextInvocation('tutor', [busy, busy, busy, busy, busy])).toEqual({ action: 'send', reason: 'after_rejection' });
  });

  it('does not wait on an exhausted quota', () => {
    expect(decideNextInvocation('reviewer', [{ class: 'rejected', unavailability: 'quota_exhausted' }])).toEqual({
      action: 'stop',
      reason: 'quota_exhausted',
      unavailability: 'quota_exhausted',
    });
  });

  it('gives the Reviewer two sent invocations per cycle, whatever consumed them', () => {
    for (const first of [fault, invalid, uncertain, refused]) {
      expect(decideNextInvocation('reviewer', [first])).toEqual({ action: 'send', reason: 'repetition' });
      for (const second of [fault, invalid, uncertain, refused]) {
        expect(decideNextInvocation('reviewer', [first, second])).toEqual({ action: 'stop', reason: 'limit_reached' });
      }
    }
  });

  it('never relaunches the solver or the exercise generator', () => {
    for (const role of ['solver', 'exercise_generator'] as const) {
      for (const only of [fault, invalid, uncertain, refused]) {
        expect(decideNextInvocation(role, [only])).toEqual({ action: 'stop', reason: 'limit_reached' });
      }
    }
  });

  it('repeats the continuity summary once', () => {
    expect(decideNextInvocation('continuity_summary', [fault])).toEqual({ action: 'send', reason: 'repetition' });
    expect(decideNextInvocation('continuity_summary', [fault, uncertain])).toEqual({ action: 'stop', reason: 'limit_reached' });
  });

  it('makes generator faults consume the attempts they already have', () => {
    expect(decideNextInvocation('artifact_generator', [invalid, fault])).toEqual({ action: 'send', reason: 'correction' });
    expect(decideNextInvocation('artifact_generator', [invalid, fault, uncertain])).toEqual({ action: 'stop', reason: 'limit_reached' });
    expect(decideNextInvocation('roadmap_generator', [refused, fault, refused])).toEqual({ action: 'send', reason: 'correction' });
    expect(decideNextInvocation('roadmap_generator', [refused, refused, fault, refused])).toEqual({ action: 'stop', reason: 'limit_reached' });
  });

  it('fails a Tutor turn at the third refused response and keeps one fault repetition as a separate budget', () => {
    expect(decideNextInvocation('tutor', [invalid])).toEqual({ action: 'send', reason: 'correction' });
    expect(decideNextInvocation('tutor', [refused, invalid])).toEqual({ action: 'send', reason: 'correction' });
    expect(decideNextInvocation('tutor', [refused, invalid, refused])).toEqual({ action: 'stop', reason: 'limit_reached' });

    expect(decideNextInvocation('tutor', [fault])).toEqual({ action: 'send', reason: 'repetition' });
    expect(decideNextInvocation('tutor', [fault, fault])).toEqual({ action: 'stop', reason: 'limit_reached' });
    expect(decideNextInvocation('tutor', [{ class: 'failed', cause: 'stopped' }])).toEqual({ action: 'send', reason: 'repetition' });

    // The fault repetition does not eat corrections and vice versa.
    expect(decideNextInvocation('tutor', [refused, fault, refused])).toEqual({ action: 'send', reason: 'correction' });
    expect(decideNextInvocation('tutor', [refused, refused, fault])).toEqual({ action: 'send', reason: 'repetition' });
    expect(decideNextInvocation('tutor', [refused, fault, refused, refused])).toEqual({ action: 'stop', reason: 'limit_reached' });
  });

  it('never repeats a Tutor turn automatically after an uncertain invocation', () => {
    expect(decideNextInvocation('tutor', [uncertain])).toEqual({ action: 'stop', reason: 'interrupted' });
    expect(decideNextInvocation('tutor', [refused, uncertain])).toEqual({ action: 'stop', reason: 'interrupted' });
  });

  it('repeats once a Tutor turn whose connection fell before any response, observed as uncertain (I12), as it did before', () => {
    const lost: CycleAttempt = { class: 'uncertain', cause: 'provider_fault' };
    expect(classifyProviderAttempt({ kind: 'connection_lost_before_response' })).toMatchObject({ class: 'uncertain', cause: 'provider_fault' });
    expect(decideNextInvocation('tutor', [lost])).toEqual({ action: 'send', reason: 'repetition' });
    expect(decideNextInvocation('tutor', [lost, lost])).toEqual({ action: 'stop', reason: 'limit_reached' });
    expect(decideNextInvocation('tutor', [fault, lost])).toEqual({ action: 'stop', reason: 'limit_reached' });
    expect(decideNextInvocation('continuity_summary', [lost])).toEqual({ action: 'send', reason: 'repetition' });
  });
});

describe('waitAfterRejection', () => {
  it('keeps interactive waiting within sixty seconds overall', () => {
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 1, waitedMs: 0 })).toEqual({ action: 'wait', waitMs: 2_000 });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 3, waitedMs: 6_000 })).toEqual({ action: 'wait', waitMs: 8_000 });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 6, waitedMs: 50_000 })).toEqual({ action: 'wait', waitMs: 10_000 });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 7, waitedMs: 60_000 })).toEqual({ action: 'give_up' });
  });

  it('honours Retry-After interactively and gives up at once when it does not fit', () => {
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 1, waitedMs: 10_000, retryAfterMs: 50_000 })).toEqual({ action: 'wait', waitMs: 50_000 });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 1, waitedMs: 10_000, retryAfterMs: 50_001 })).toEqual({ action: 'give_up' });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 1, waitedMs: 0, retryAfterMs: 120_000 })).toEqual({ action: 'give_up' });
  });

  it('makes progress when the provider repeatedly sends Retry-After zero', () => {
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 1, waitedMs: 0, retryAfterMs: 0 }))
      .toEqual({ action: 'wait', waitMs: 2_000 });
    expect(waitAfterRejection({ mode: 'interactive', consecutiveRejections: 3, waitedMs: 6_000, retryAfterMs: 0 }))
      .toEqual({ action: 'wait', waitMs: 8_000 });
  });

  it('requeues background work with a growing wait between thirty seconds and fifteen minutes', () => {
    const waits = [1, 2, 3, 4, 5, 6, 7, 50].map((consecutiveRejections) => waitAfterRejection({ mode: 'background', consecutiveRejections, waitedMs: 0 }));
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000].map((waitMs) => ({ action: 'requeue', waitMs })));
  });

  it('uses Retry-After in background only when it is longer than the backoff', () => {
    expect(waitAfterRejection({ mode: 'background', consecutiveRejections: 1, waitedMs: 0, retryAfterMs: 10_000 })).toEqual({ action: 'requeue', waitMs: 30_000 });
    expect(waitAfterRejection({ mode: 'background', consecutiveRejections: 1, waitedMs: 0, retryAfterMs: 3_600_000 })).toEqual({ action: 'requeue', waitMs: 3_600_000 });
  });

  it('rejects a call without any rejection observed', () => {
    expect(() => waitAfterRejection({ mode: 'interactive', consecutiveRejections: 0, waitedMs: 0 })).toThrow(RangeError);
  });
});
