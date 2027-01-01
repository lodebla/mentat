import { describe, expect, it } from 'vitest';
import { coveredTargetIds, learnerClaimVerified, probeVerifiedConceptIds, targetExerciseStates, type CoverageInput } from './coverage';
import type { Evidence } from './evidence';

const now = new Date('2026-12-11T10:00:00.000Z');

function evidence(overrides: Partial<Evidence>): Evidence {
  return {
    id: 'e1', administrationId: 'a1', poolItemId: 'item-1', poolItemVersion: '1', targetId: 't1', targetRevision: '1', snapshotId: null, level: 1,
    administrationType: 'exercise', response: 'answer', verdict: 'pass', answeredAt: '2026-12-10T10:00:00.000Z', recordedAt: '2026-12-10T10:00:01.000Z',
    sequence: 1, afterClarification: false, perceivedDifficulty: null, reviewerVersion: null, engineVersion: 'engine', policyVersion: 'policy', ...overrides,
  };
}

const base: CoverageInput = {
  targets: [{ id: 't1', conceptId: 'joins' }, { id: 't2', conceptId: 'joins' }, { id: 't3', conceptId: 'keys' }],
  declaredTargetIds: [], evidence: [], validityEvents: [], origins: new Map(), pretestVerifiedTargetIds: new Set<string>(), now,
};

describe('TAUGHT: covered targets', () => {
  it('a target nothing explained, passed or verified is not covered', () => {
    expect([...coveredTargetIds(base)]).toEqual([]);
  });

  it('a target a delivered Tutor entry declared is covered, and only that one', () => {
    expect([...coveredTargetIds({ ...base, declaredTargetIds: ['t2'] })]).toEqual(['t2']);
  });

  it('a valid pass of a study, review or test-out exercise covers its target; a pass of the pretest alone does not', () => {
    const passes = [evidence({ id: 'e1', administrationId: 'study', targetId: 't1' }), evidence({ id: 'e2', administrationId: 'pretest', administrationType: 'pretest', targetId: 't2' }),
      evidence({ id: 'e3', administrationId: 'test-out', targetId: 't3' })];
    const origins = new Map([['pretest', 'pretest' as const], ['test-out', 'test_out' as const]]);
    expect([...coveredTargetIds({ ...base, evidence: passes, origins })]).toEqual(['t1', 't3']);
  });

  it('a non-pass, a contested pass or a pass after a clarification covers nothing', () => {
    const facts = [evidence({ id: 'e1', targetId: 't1', verdict: 'fail' }), evidence({ id: 'e2', targetId: 't2', afterClarification: true }),
      evidence({ id: 'e3', targetId: 't3', sequence: 2 })];
    const validityEvents = [{ eventId: 'c1', evidenceId: 'e3', sequence: 3, occurredAt: '2026-12-10T11:00:00.000Z', type: 'contested' as const, reason: 'contested_by_learner' }];
    expect([...coveredTargetIds({ ...base, evidence: facts, validityEvents })]).toEqual([]);
  });

  it('covers exactly the targets the pretest verified', () => {
    expect([...coveredTargetIds({ ...base, pretestVerifiedTargetIds: new Set(['t1']) })]).toEqual(['t1']);
  });

  it('only a direct verified_l2 with a passed pretest answer of the current revision qualifies, also once a later study pass superseded it', () => {
    const support = (source: 'pretest' | 'exercise', targetRevision = '1') => ({ evidenceId: `${source}-${targetRevision}`, targetId: 't1', targetRevision, response: 'r', verdict: 'pass' as const, occurredAt: now.toISOString(), source });
    const targets = [{ id: 't1', revision: '1' }];
    expect([...probeVerifiedConceptIds([
      { conceptId: 'joins', status: 'verified_l2', origin: 'direct', supportResponses: [support('pretest')] },
      // The probe passed, then a study pass on the same target superseded it: still the node's own probe.
      { conceptId: 'orders', status: 'verified_l2', origin: 'direct', supportResponses: [support('exercise')], supersededResponses: [support('pretest')] },
      // Never probed: a study pass alone.
      { conceptId: 'keys', status: 'verified_l2', origin: 'direct', supportResponses: [support('exercise')] },
      // A probe passed on a revision the target no longer has.
      { conceptId: 'sets', status: 'verified_l2', origin: 'direct', supportResponses: [support('pretest', '0')] },
      { conceptId: 'views', status: 'presumed_known', origin: 'inferred', supportResponses: [support('pretest')] },
    ], targets)]).toEqual(['joins', 'orders']);
  });
});

describe('TAUGHT: the learner’s own words in the current turn', () => {
  const messages = [{ text: 'Lo so già, fammi una prova!', seq: 5 }];

  it('accepts a complete declaration after, not at, the last exercise', () => {
    expect(learnerClaimVerified('lo so già', messages, 'exercise')).toBe(true);
    expect(learnerClaimVerified('lo so già', messages, 'exercise', { sequence: 4 })).toBe(true);
    expect(learnerClaimVerified('lo so già', messages, 'exercise', { sequence: 5 })).toBe(false);
    expect(learnerClaimVerified('lo conosco benissimo', messages, 'exercise')).toBe(false);
    expect(learnerClaimVerified(' … ', messages, 'exercise')).toBe(false);
  });

  it.each([
    ['Lo so già.', 'Lo so già'],
    ['Guarda, la INNER JOIN la so già: fammi provare.', 'la INNER JOIN la so già'],
    ['So già quali righe conserva una LEFT JOIN. Mettimi alla prova senza spiegarmelo di nuovo.', 'SO già quali righe  conserva una LEFT JOIN'],
    ['Conosco già le join.', 'Conosco già le join.'],
  ])('allows an explicit assertion in «%s»', (text, quote) => {
    expect(learnerClaimVerified(quote, [{ text, seq: 1 }], 'exercise')).toBe(true);
  });

  it.each([
    'Non lo so già.', 'Non è vero che lo so già.', '«Lo so già»', 'Il collega dice: “Lo so già”.', 'Lo so già?',
    'Se lo so già posso saltare?', 'Forse lo so già.', 'Lo so già, ma non voglio provare.', 'Lo so già. Era solo un esempio.',
    'Fammi provare.', 'So già che non so rispondere.', 'Lo so già. Non ora.',
  ])('rejects both a cherry-picked fragment and the whole non-assertion «%s»', (text) => {
    for (const quote of ['lo so già', text]) expect(learnerClaimVerified(quote, [{ text, seq: 1 }], 'exercise')).toBe(false);
  });

  it('does not lend the preceding message to a later correction or to an empty turn', () => {
    const corrected = [...messages, { text: 'Anzi, prima spiegamelo.', seq: 6 }];
    expect(learnerClaimVerified('lo so già', corrected, 'exercise')).toBe(false);
    expect(learnerClaimVerified('lo so già', [], 'exercise')).toBe(false);
  });

  it('distinguishes a request to change node from a reported one or a claim of knowledge', () => {
    const quote = 'Possiamo fare le subquery?';
    expect(learnerClaimVerified(quote, [{ text: quote, seq: 5 }], 'open_node')).toBe(true);
    expect(learnerClaimVerified(quote, [{ text: quote, seq: 5 }], 'exercise')).toBe(false);
    expect(learnerClaimVerified(quote, [{ text: `Il mio collega chiede «${quote}»`, seq: 5 }], 'open_node')).toBe(false);
    expect(learnerClaimVerified('lo so già', messages, 'open_node')).toBe(false);
  });
});

describe('TAUGHT: the exercises of each target in the Tutor’s context', () => {
  it('says coverage, the ladder’s next level, a ready item at it, the highest pass and the last outcome with its origin', () => {
    // A pretest pass is no pass of the ladder: the verified concept starts t1 at level 2, and the highest pass stays empty.
    const facts = [evidence({ id: 'e1', administrationId: 'pretest', administrationType: 'pretest', targetId: 't1', level: 2, verdict: 'pass', sequence: 1 }),
      evidence({ id: 'e2', administrationId: 'study', targetId: 't1', level: 3, verdict: 'fail', sequence: 2, answeredAt: '2026-12-10T11:00:00.000Z' })];
    const states = targetExerciseStates({ targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 3 }, { id: 't2', conceptId: 'keys', revision: '1', requiredLevel: 2 }],
      covered: new Set(['t2']), pretestVerifiedTargetIds: new Set(['t1']),
      evidence: facts, validityEvents: [], origins: new Map([['pretest', 'pretest' as const]]), now, lastItemId: null,
      poolItems: [{ itemId: 'i-t1', targetId: 't1', targetRevision: '1', level: 2 }, { itemId: 'i-t2', targetId: 't2', targetRevision: '1', level: 2 }] });
    expect(states).toEqual([
      { targetId: 't1', covered: false, nextLevel: 2, itemReady: true, highestPassedLevel: null, lastOutcome: { outcome: 'fail', level: 3, origin: 'study', answeredAt: '2026-12-10T11:00:00.000Z' } },
      { targetId: 't2', covered: true, nextLevel: 1, itemReady: false, highestPassedLevel: null, lastOutcome: null },
    ]);
  });

  it('counts the linked level without telling the Tutor a second exercise took place', () => {
    const linked = evidence({ administrationType: 'linked_criterion', level: 2 });
    const [state] = targetExerciseStates({ ...base, evidence: [linked], covered: new Set(['t1']), lastItemId: null,
      targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 3 }],
      poolItems: [{ itemId: 'new', targetId: 't1', targetRevision: '1', level: 3 }] });
    expect(state).toMatchObject({ highestPassedLevel: 2, nextLevel: 3, itemReady: true, lastOutcome: null });
  });

  it('an item is ready as the selector serves it: a failed item comes back, the item just served and a passed item do not', () => {
    const target = { id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 1 as const };
    const failed = [evidence({ id: 'e1', administrationId: 'a1', poolItemId: 'failed', verdict: 'fail' })];
    const ready = (lastItemId: string | null, facts: Evidence[], itemId: string) => targetExerciseStates({ targets: [target], covered: new Set(), pretestVerifiedTargetIds: new Set(), evidence: facts, validityEvents: [], origins: new Map(), now,
      lastItemId, poolItems: [{ itemId, targetId: 't1', targetRevision: '1', level: 1 }] })[0]!.itemReady;
    expect(ready('other', failed, 'failed')).toBe(true);
    expect(ready('failed', failed, 'failed')).toBe(false);
    expect(ready('other', [evidence({ id: 'e1', poolItemId: 'passed', level: 1 }), evidence({ id: 'e2', administrationId: 'a2', poolItemId: 'x', targetId: 't9' })], 'passed')).toBe(false);
  });

  it('the last outcome is the latest one, even when it is no valid evidence; coverage and the highest pass keep only valid ones', () => {
    const facts = [evidence({ id: 'e1', administrationId: 'a1', verdict: 'pass', level: 1, answeredAt: '2026-12-10T10:00:00.000Z' }),
      evidence({ id: 'e2', administrationId: 'a2', verdict: 'fail', level: 1, afterClarification: true, sequence: 2, answeredAt: '2026-12-10T12:00:00.000Z' }),
      evidence({ id: 'e3', administrationId: 'a3', verdict: 'pass', level: 2, afterClarification: true, sequence: 3, answeredAt: '2026-12-10T11:00:00.000Z' })];
    const [state] = targetExerciseStates({ targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 2 }], covered: new Set(), pretestVerifiedTargetIds: new Set(), evidence: facts, validityEvents: [], origins: new Map(), now, lastItemId: null, poolItems: [] });
    expect(state).toMatchObject({ highestPassedLevel: 1, lastOutcome: { outcome: 'fail', answeredAt: '2026-12-10T12:00:00.000Z' } });
  });

  it('two outcomes answered at the same time: the later in sequence is the last, whatever order they come in', () => {
    const at = '2026-12-10T10:00:00.000Z';
    const facts = [evidence({ id: 'e9', administrationId: 'a2', verdict: 'pass', sequence: 2, answeredAt: at }), evidence({ id: 'e1', administrationId: 'a1', verdict: 'fail', sequence: 1, answeredAt: at })];
    for (const order of [facts, [...facts].reverse()]) {
      const [state] = targetExerciseStates({ targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 2 }], covered: new Set(), pretestVerifiedTargetIds: new Set(), evidence: order, validityEvents: [], origins: new Map(), now, lastItemId: null, poolItems: [] });
      expect(state!.lastOutcome).toMatchObject({ outcome: 'pass' });
    }
  });
});
