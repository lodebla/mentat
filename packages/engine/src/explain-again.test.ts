import { describe, expect, it } from 'vitest';
import { decideExplainAgain, type ExplainAgainInput } from './explain-again';
import type { Evidence, EvidenceValidityEvent } from './evidence';

const now = new Date('2026-11-17T12:00:00.000Z');
const at = (hour: number) => new Date(Date.UTC(2026, 10, 17, hour)).toISOString();

let sequence = 0;
function trial(verdict: Evidence['verdict'], hour: number, overrides: Partial<Evidence> = {}): Evidence {
  sequence += 1;
  return {
    id: `e${sequence}`, administrationId: `x${sequence}`, poolItemId: 'item', poolItemVersion: '1', targetId: 't1', targetRevision: '1',
    snapshotId: null, level: 2, administrationType: 'exercise', response: 'answer', verdict, answeredAt: at(hour), recordedAt: at(hour),
    sequence, afterClarification: false, perceivedDifficulty: null, reviewerVersion: null, engineVersion: 'v1', policyVersion: 'v1',
    ...overrides,
  };
}

function decide(evidence: readonly Evidence[], overrides: Partial<ExplainAgainInput> = {}) {
  return decideExplainAgain({ targetId: 't1', targetRevision: '1', level: 2, evidence, validityEvents: [], now, source: 'code_selected', trialOpen: false, ...overrides });
}

describe('decideExplainAgain', () => {
  it('offers after two consecutive non-pass outcomes, whatever their order in the input', () => {
    expect(decide([trial('partial', 3), trial('pass', 1), trial('fail', 2)])).toMatchObject({ offer: true, consecutiveNonPass: 2 });
  });

  it('does not offer after one non-pass, or when a pass breaks the run', () => {
    expect(decide([trial('pass', 1), trial('fail', 2)]).offer).toBe(false);
    expect(decide([trial('fail', 1), trial('fail', 2), trial('pass', 3)])).toMatchObject({ offer: false, consecutiveNonPass: 0 });
  });

  it('offers again after a third non-pass and counts the whole run', () => {
    expect(decide([trial('fail', 1), trial('fail', 2), trial('fail', 3)])).toMatchObject({ offer: true, consecutiveNonPass: 3 });
  });

  it('never offers while a trial is open', () => {
    expect(decide([trial('fail', 1), trial('fail', 2)], { trialOpen: true }).offer).toBe(false);
  });

  it('counts only the same target, revision and level', () => {
    const others = [trial('fail', 1, { targetId: 't2' }), trial('fail', 2, { level: 3 }), trial('fail', 3, { targetRevision: '2' })];
    expect(decide([...others, trial('fail', 4)])).toMatchObject({ offer: false, consecutiveNonPass: 1 });
    expect(decide([trial('fail', 1, { level: 3 }), trial('fail', 2, { level: 3 })], { level: 3 }).offer).toBe(true);
  });

  it('reads time explicitly: outcomes answered after `now` do not exist yet', () => {
    const evidence = [trial('fail', 1), trial('fail', 13)];
    expect(decide(evidence).offer).toBe(false);
    expect(decide(evidence, { now: new Date(Date.UTC(2026, 10, 17, 14)) }).offer).toBe(true);
  });

  it('orders outcomes answered at the same instant by their sequence', () => {
    expect(decide([trial('fail', 1), trial('fail', 2), trial('pass', 2)]).offer).toBe(false);
    expect(decide([trial('pass', 2), trial('fail', 2), trial('fail', 2)]).offer).toBe(true);
  });

  it('ignores contested or invalidated outcomes, technical failures and answers after a clarification', () => {
    const contested = trial('fail', 3);
    const validity: EvidenceValidityEvent = { eventId: 'v1', evidenceId: contested.id, sequence: contested.sequence + 1, occurredAt: at(4), type: 'contested', reason: 'learner' };
    const evidence = [trial('pass', 1), trial('fail', 2), contested];
    expect(decide(evidence).offer).toBe(true);
    expect(decide(evidence, { validityEvents: [validity] })).toMatchObject({ offer: false, consecutiveNonPass: 1 });
    // A contestation after `now` has not happened yet.
    expect(decide(evidence, { validityEvents: [validity], now: new Date(Date.UTC(2026, 10, 17, 3, 30)) }).offer).toBe(true);
    expect(decide([trial('pass', 1), trial('fail', 2), trial('technical_failure', 3)]).offer).toBe(false);
    expect(decide([trial('pass', 1), trial('fail', 2), trial('fail', 3, { afterClarification: true })]).offer).toBe(false);
  });

  it('blocks only the Tutor study exercise action, never the trials the code chooses', () => {
    const evidence = [trial('fail', 1), trial('partial', 2)];
    expect(decide(evidence, { source: 'tutor_study' })).toMatchObject({ blocksTutorExercise: true, offer: false });
    expect(decide(evidence, { source: 'code_selected' })).toMatchObject({ blocksTutorExercise: false, offer: true });
    expect(decide(evidence, { source: 'review' })).toMatchObject({ blocksTutorExercise: false, offer: true });
    expect(decide([trial('fail', 1)], { source: 'tutor_study' }).blocksTutorExercise).toBe(false);
  });

  it('counts pretest answers only in the pretest’s own window: they never block the Tutor nor offer in another flow', () => {
    const probes = [trial('fail', 1, { administrationType: 'pretest' }), trial('fail', 2, { administrationType: 'pretest' })];
    expect(decide(probes, { source: 'tutor_study' })).toMatchObject({ blocksTutorExercise: false, consecutiveNonPass: 0 });
    expect(decide(probes).offer).toBe(false);
    expect(decide(probes, { pretest: true })).toMatchObject({ offer: true, consecutiveNonPass: 2 });
  });
});
