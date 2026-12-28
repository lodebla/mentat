import { describe, expect, it } from 'vitest';
import { studyCoach, type StudyCoachInput, type StudyTrial } from './study-coach';

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
let sequence = 0;
const trial = (values: Partial<StudyTrial> = {}): StudyTrial => {
  sequence++;
  return {
    id: `t${String(sequence).padStart(4, '0')}`, conceptId: 'c1', targetId: 'tg1', targetRevision: '1',
    answeredAt: new Date(T0 + sequence * 60_000).toISOString(), level: 1, verdict: 'pass', delayDays: null, confidence: null,
    technique: null, format: 'free_recall', transfer: false, difficulty: null, ...values,
  };
};
const many = (count: number, values: Partial<StudyTrial> = {}): StudyTrial[] => Array.from({ length: count }, () => trial(values));
const input = (values: Partial<StudyCoachInput> = {}): StudyCoachInput => ({
  trials: [], conceptId: 'c1', relatedConceptIds: [], minutes: 15, consecutiveExplanations: 0, interruptions: 0, requestedHelp: 0,
  priorAttempts: 0, hintLevel: 0, technique: null, experiment: null, predictedDifficulty: null, reflection: null, confusedWith: null, ...values,
});

describe('studyCoach', () => {
  it('keeps «not measured» apart from failure', () => {
    const none = studyCoach(input({ trials: many(4, { verdict: 'empty' }) }));
    expect(none).toMatchObject({ bottleneck: 'unmeasured', certainty: 'none', technique: 'prediction', support: 'partial',
      calibration: { count: 0, expected: null, observed: null, signedGap: null }, transfer: { count: 0, successes: 0, rate: null }, outcomes: [] });
    expect(none.reasons.join(' ')).toContain('4 risposte vuote o fuori tema');
    const failed = studyCoach(input({ trials: many(4, { verdict: 'fail' }) }));
    expect(failed.support).toBe('worked');
    expect(failed.technique).not.toBe('prediction');
    expect(failed.reasons[0]).toContain('0 riuscite su 4');
  });

  it('diagnoses retrieval only with enough delayed recalls, with certainty growing with the sample', () => {
    const sparse = studyCoach(input({ trials: [...many(3), trial({ verdict: 'fail', delayDays: 3 })] }));
    expect(sparse.bottleneck).toBe('unmeasured');
    const low = studyCoach(input({ trials: [...many(2), ...many(2, { verdict: 'fail', delayDays: 3 })] }));
    expect(low).toMatchObject({ bottleneck: 'retrieval', certainty: 'low', technique: 'retrieval' });
    expect(low.reasons.join(' ')).toContain('Richiamo a distanza: 0 riuscite su 2');
    expect(low.learnerSuggestion).toContain('Obiettivo di ritorno');
    const medium = studyCoach(input({ trials: [...many(4), ...many(4, { verdict: 'fail', delayDays: 7 })] }));
    expect(medium.certainty).toBe('medium');
  });

  it('measures calibration both ways with a signed gap and its sample size', () => {
    const over = studyCoach(input({ trials: many(4, { verdict: 'fail', confidence: 90 }) }));
    expect(over).toMatchObject({ bottleneck: 'calibration', calibration: { count: 4, expected: 90, observed: 0, signedGap: 90 } });
    expect(over.tutorInstruction).not.toContain('Chiedi la sicurezza');
    expect(over.learnerSuggestion).toContain('Confronta il passaggio decisivo');
    const under = studyCoach(input({ trials: many(4, { verdict: 'pass', confidence: 30 }) }));
    expect(under).toMatchObject({ bottleneck: 'calibration', calibration: { count: 4, expected: 30, observed: 100, signedGap: -70 } });
    expect(under.learnerSuggestion).toContain('Individua il passaggio');
    const few = studyCoach(input({ trials: many(3, { verdict: 'fail', confidence: 90 }) }));
    expect(few.bottleneck).not.toBe('calibration');
    expect(few.calibration.count).toBe(3);
  });

  it('compares only explicit estimates, including zero, with partial credit rather than a binary pass', () => {
    const mixed = studyCoach(input({ trials: [trial({ verdict: 'partial', confidence: 0 }), trial(), trial({ verdict: 'empty', confidence: 100 })] }));
    expect(mixed.calibration).toEqual({ count: 1, expected: 0, observed: 50, signedGap: -50 });
  });

  it('does not turn a global difficulty prediction into advice based on a single estimate', () => {
    const few = studyCoach(input({ predictedDifficulty: 3, trials: [...many(2), trial({ confidence: 0 })] }));
    expect(few.bottleneck).toBe('calibration');
    expect(few.learnerSuggestion).not.toMatch(/più punti|fidarti di più/);
  });

  it('lets passing new applications lead to independent work and more application', () => {
    const result = studyCoach(input({ trials: [...many(2), ...many(3, { level: 3, transfer: true, format: 'problem' })] }));
    expect(result).toMatchObject({ support: 'independent', technique: 'application', transfer: { count: 3, successes: 3, rate: 100 } });
  });

  it('fades support as success is demonstrated', () => {
    const support = (passed: number, failed: number) => studyCoach(input({ trials: [...many(failed, { verdict: 'fail' }), ...many(passed)] })).support;
    expect([support(0, 4), support(2, 2), support(3, 1), support(4, 0)]).toEqual(['worked', 'partial', 'guided', 'independent']);
  });

  it('bounds intake and turns persistent struggle into the explained solution', () => {
    const intake = studyCoach(input({ trials: many(4, { verdict: 'fail' }), consecutiveExplanations: 2 }));
    expect(intake.intakeRemaining).toBe(0);
    expect(['example', 'analogy', 'diagram']).not.toContain(intake.technique);
    expect(studyCoach(input({ minutes: 30, consecutiveExplanations: 1 })).intakeRemaining).toBe(2);
    expect(studyCoach(input({ minutes: 30, interruptions: 2 })).intakeRemaining).toBe(2);
    const stuck = studyCoach(input({ priorAttempts: 4, hintLevel: 1 }));
    expect(stuck).toMatchObject({ bottleneck: 'struggle', support: 'worked', hintLevel: 5, technique: 'example' });
    expect(stuck.tutorInstruction).toContain('negli esercizi valutati non dare indizi');
  });

  it('climbs the hint ladder one rung per request and only on request', () => {
    const rungs = ([0, 1, 2, 3, 4] as const).map((hintLevel) => studyCoach(input({ hintLevel, requestedHelp: 1, priorAttempts: 1 })).hintLevel);
    expect(rungs).toEqual([1, 2, 3, 4, 5]);
    expect(studyCoach(input({ hintLevel: 2 })).hintLevel).toBe(2);
    const early = studyCoach(input({ requestedHelp: 2 }));
    expect(early).toMatchObject({ bottleneck: 'struggle', technique: 'prediction', hintLevel: 1 });
  });

  it('applies the learner choice at once, ahead of an experiment, and keeps an experiment only on weak evidence', () => {
    const trials = [...many(4), ...many(4, { verdict: 'fail', delayDays: 7 })];
    const chosen = studyCoach(input({ trials, technique: 'diagram', experiment: 'analogy' }));
    expect(chosen.technique).toBe('diagram');
    expect(chosen.learnerSuggestion).toContain('richiamo attivo');
    expect(studyCoach(input({ experiment: 'analogy' })).technique).toBe('analogy');
    expect(studyCoach(input({ trials, experiment: 'analogy' })).technique).toBe('retrieval');
  });

  it('changes the recommendation when the evidence changes', () => {
    const before = studyCoach(input({ trials: many(3, { verdict: 'fail' }) }));
    const after = studyCoach(input({ trials: [...many(3, { verdict: 'fail' }), ...many(7)] }));
    expect([before.technique, after.technique]).toEqual(['example', 'application']);
  });

  it('compares techniques like for like instead of on easier aggregated conditions', () => {
    const trials = [
      ...many(2, { technique: 'diagram', format: 'essay', verdict: 'fail' }),
      ...many(2, { technique: 'retrieval', format: 'mcq', verdict: 'fail' }),
      ...many(2, { technique: 'diagram', format: 'mcq' }),
      // Always passed, but only on an easier format never shared with the other techniques.
      ...many(4, { technique: 'example', format: 'flashcard' }),
    ];
    const result = studyCoach(input({ trials }));
    expect(result.technique).toBe('diagram');
    expect(result.outcomes).toEqual([
      { technique: 'retrieval', count: 2, successes: 0, delayedCount: 0, delayedSuccesses: 0 },
      { technique: 'example', count: 4, successes: 4, delayedCount: 0, delayedSuccesses: 0 },
      { technique: 'diagram', count: 4, successes: 2, delayedCount: 0, delayedSuccesses: 0 },
    ]);
  });

  it('interleaves only with a supplied related concept that is confused and already practiced', () => {
    const trials = [...many(4), trial({ conceptId: 'c2' })];
    expect(studyCoach(input({ trials, confusedWith: 'c2' })).technique).not.toBe('interleaving');
    const result = studyCoach(input({ trials, confusedWith: 'c2', relatedConceptIds: ['c2'] }));
    expect(result).toMatchObject({ bottleneck: 'connection', technique: 'interleaving' });
    expect(result.tutorInstruction).toContain('c2');
    expect(studyCoach(input({ trials: many(4), confusedWith: 'c2', relatedConceptIds: ['c2'] })).technique).toBe('contrast');
  });

  it('falls back to supplied related concepts only, with low certainty', () => {
    const elsewhere = [...many(2, { conceptId: 'c9' }), ...many(2, { conceptId: 'c9', verdict: 'fail', delayDays: 5 })];
    expect(studyCoach(input({ trials: elsewhere })).bottleneck).toBe('unmeasured');
    const related = studyCoach(input({ trials: [...many(6, { conceptId: 'c9' }), ...many(6, { conceptId: 'c9', verdict: 'fail', delayDays: 5 })], relatedConceptIds: ['c9'] }));
    expect(related).toMatchObject({ bottleneck: 'retrieval', certainty: 'low' });
  });
});
