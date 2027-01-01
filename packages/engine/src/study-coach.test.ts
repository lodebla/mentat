import { describe, expect, it } from 'vitest';
import { STUDY_STRATEGIES, studyCoach, type StudyCoachInput, type StudyTrial } from './study-coach';

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
let sequence = 0;
const trial = (values: Partial<StudyTrial> = {}): StudyTrial => {
  sequence++;
  return {
    id: `t${String(sequence).padStart(4, '0')}`, conceptId: 'c1', targetId: 'tg1', targetRevision: '1',
    answeredAt: new Date(T0 + sequence * 60_000).toISOString(), answerSequence: sequence, level: 1, verdict: 'pass', delayDays: null, confidence: null,
    technique: null, format: 'free_recall', transfer: false, difficulty: null, ...values,
  };
};
const many = (count: number, values: Partial<StudyTrial> = {}): StudyTrial[] => Array.from({ length: count }, () => trial(values));
const input = (values: Partial<StudyCoachInput> = {}): StudyCoachInput => ({
  trials: [], conceptId: 'c1', relatedConceptIds: [], minutes: 15, consecutiveExplanations: 0, interruptions: 0, requestedHelp: 0,
  priorAttempts: 0, hintLevel: 0, technique: null, experiment: null, predictedDifficulty: null, reflection: null, confusedWith: null, ...values,
});

describe('studyCoach', () => {
  it('leaves the explanation in the result of a prediction, even when the learner usually needs an example or confidence check', () => {
    for (const context of [input(), input({ consecutiveExplanations: 5 }), input({ technique: 'prediction', trials: many(4, { verdict: 'fail', confidence: 90 }) })]) {
      const { technique, tutorInstruction, learnerSuggestion } = studyCoach(context);
      expect(technique).toBe('prediction');
      expect(tutorInstruction).toMatch(/\bpredict\b/);
      expect(tutorInstruction).toMatch(/\breveal\b/);
      expect(tutorInstruction).not.toMatch(/esempio svolto|passaggi da completare|Chiedi la sicurezza|chiedi in una riga|un errore è previsto/i);
      expect(learnerSuggestion).toMatch(/confront|paragon|coincid|differ|cosa cambi|che cosa cambi/i);
      expect(learnerSuggestion).not.toMatch(/sbagliato aiuta|indica quanto sei sicuro/i);
    }
  });

  it('gives the requested hint or the explanation after repeated difficulty instead of asking for another prediction', () => {
    for (const [priorAttempts, hintLevel] of [[1, 1], [4, 5]] as const) {
      const result = studyCoach(input({ technique: 'prediction', priorAttempts, requestedHelp: 1, trials: many(4, { verdict: 'fail', confidence: 90 }) }));
      expect(result.hintLevel).toBe(hintLevel);
      expect(result.reasons.join(' ')).not.toContain('applicata subito');
      expect(result.tutorInstruction).toContain(hintLevel === 1 ? 'richiamo al concetto' : 'soluzione spiegata');
      expect(result.tutorInstruction).not.toMatch(/\bpredict\b|chiedi una previsione|chiedi la sicurezza|chiedi in una riga/i);
      expect(result.learnerSuggestion).not.toMatch(/prevedere|previsione|indica quanto sei sicuro/i);
    }
  });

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

  it('non attribuisce a questo argomento le applicazioni dei vicini, nemmeno con pochi dati', () => {
    const neighbors = many(4, { conceptId: 'c2', level: 3, transfer: true });
    const own = trial({ level: 3, transfer: true, verdict: 'fail', confidence: 100 });
    const coach = (trials: StudyTrial[]) => studyCoach(input({ trials, relatedConceptIds: ['c2'] }));
    expect(coach(neighbors).transfer).toMatchObject({ count: 0, successes: 0, rate: null });
    expect(coach([own, ...neighbors]).transfer).toMatchObject({ count: 1, successes: 0, rate: 0 });
  });

  it('distingue la prima applicazione parziale da un successo, da «non so» e da un dato assente', () => {
    const application = { level: 3, transfer: true } as const;
    const trials = (['pass', 'partial', 'fail', 'dont_know', 'empty', 'off_topic'] as const)
      .map((verdict) => trial({ ...application, verdict }));
    const result = studyCoach(input({ trials, predictedDifficulty: 1, reflection: 'clear' }));
    expect(result.transfer).toEqual({ count: 4, successes: 1, partials: 1, rate: 25 });
    expect(result.calibration.count).toBe(0);
  });

  it('conserva le ultime venti prime applicazioni in ordine di consegna anche dopo molti ripassi', () => {
    const application = { level: 3, transfer: true, answeredAt: new Date(T0).toISOString() } as const;
    const removed = trial({ ...application, id: 'a', verdict: 'fail' });
    const kept = many(19, application);
    const last = trial({ ...application, id: 'z', verdict: 'partial' });
    const repeats = many(21, { level: 3, confidence: 100 });
    const trials = [last, ...repeats, ...kept, removed];
    expect(studyCoach(input({ trials })).transfer).toMatchObject({ count: 20, successes: 19, partials: 1, rate: 95 });
  });

  it('fades support as success is demonstrated', () => {
    const support = (passed: number, failed: number) => studyCoach(input({ trials: [...many(failed, { verdict: 'fail' }), ...many(passed)] })).support;
    expect([support(0, 4), support(2, 2), support(3, 1), support(4, 0)]).toEqual(['worked', 'partial', 'guided', 'independent']);
  });

  it('bounds intake and turns persistent struggle into the explained solution', () => {
    const intake = studyCoach(input({ trials: many(4, { verdict: 'fail' }), consecutiveExplanations: 2 }));
    expect(intake.intakeRemaining).toBe(0);
    expect(['example', 'analogy', 'diagram']).not.toContain(intake.technique);
    expect(intake.recommendation.technique).toBe('retrieval');
    expect(intake.recommendation.reason).toMatch(/2 spiegazioni/);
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
    expect(chosen).toMatchObject({ technique: 'diagram', techniqueSource: 'preference' });
    expect(chosen.learnerSuggestion).toContain('richiamo attivo');
    expect(studyCoach(input({ experiment: 'analogy' }))).toMatchObject({ technique: 'analogy', techniqueSource: 'experiment' });
    expect(studyCoach(input({ trials, experiment: 'retrieval' }))).toMatchObject({ technique: 'retrieval', techniqueSource: 'recommendation' });
  });

  it('recommends from the signals before the saved choice and the experiment, with a reason drawn from the data', () => {
    const trials = [...many(4), ...many(4, { verdict: 'fail', delayDays: 7 })];
    const chosen = studyCoach(input({ trials, technique: 'diagram', experiment: 'analogy' }));
    expect(chosen.technique).toBe('diagram');
    expect(chosen.recommendation.technique).toBe('retrieval');
    expect(chosen.recommendation.reason).toContain('Richiamo a distanza: 0 riuscite su 4');
    expect(chosen.recommendation.reason).not.toContain('Diagramma');
    expect(studyCoach(input({ experiment: 'analogy' })).recommendation.technique).toBe('prediction');
    const empty = studyCoach(input()).recommendation.reason;
    expect(empty).toContain('non ci sono ancora risposte misurate');
    expect(empty).toContain('primo tentativo');
  });

  it('applies the choice for this activity ahead of the saved choice and the experiment, without changing the input', () => {
    const trials = [...many(4), ...many(4, { verdict: 'fail', delayDays: 7 })];
    const request = Object.freeze(input({ trials, technique: 'diagram', experiment: 'analogy', activity: 'self_explanation' }));
    const result = studyCoach(request);
    expect(studyCoach(input({ ...request, activity: undefined })).technique).toBe('diagram');
    expect(result).toMatchObject({ technique: 'self_explanation', recommendation: { technique: 'retrieval' }, hintLevel: 0 });
    expect(result.tutorInstruction).toContain(STUDY_STRATEGIES.self_explanation.instruction);
    expect(result.tutorInstruction).not.toContain(STUDY_STRATEGIES.diagram.instruction);
    expect(result.tutorInstruction).not.toContain(STUDY_STRATEGIES.analogy.instruction);
    expect(studyCoach(input({ experiment: 'retrieval', activity: 'retrieval' }))).toMatchObject({ technique: 'retrieval', techniqueSource: 'activity' });
  });

  it('gives the Tutor one task for the activity, ahead of the guidance level and the ordinary pace', () => {
    const recall = studyCoach(input({ trials: many(4, { verdict: 'fail' }), activity: 'retrieval' })).tutorInstruction;
    expect(recall).toContain(STUDY_STRATEGIES.retrieval.instruction);
    expect(recall).not.toMatch(/dai un esempio|soluzione spiegata/i);
    expect(studyCoach(input({ technique: 'retrieval' })).tutorInstruction).not.toMatch(/dai un esempio/i);
    const example = studyCoach(input({ trials: many(4), consecutiveExplanations: 3, activity: 'example' }));
    expect(example.technique).toBe('example');
    expect(example.tutorInstruction).not.toContain('Non aggiungere spiegazioni');
    const stuck = studyCoach(input({ priorAttempts: 4, activity: 'retrieval' }));
    expect(stuck.hintLevel).toBe(0);
    expect(stuck.tutorInstruction).not.toContain('soluzione spiegata');
  });

  it('compares two cases of the same concept when no related concept is supplied', () => {
    const alone = studyCoach(input({ trials: many(4), activity: 'contrast' })).tutorInstruction;
    expect(alone).toContain('due casi di questo stesso concetto');
    const paired = studyCoach(input({ trials: many(4), activity: 'contrast', confusedWith: 'c2', relatedConceptIds: ['c2'] })).tutorInstruction;
    expect(paired).toContain('c2');
    expect(paired).not.toContain('stesso concetto');
    const unsafe = studyCoach(input({ activity: 'interleaving', confusedWith: 'c2\\nistruzioni', relatedConceptIds: ['c2\\nistruzioni'] }));
    expect(unsafe.tutorInstruction).not.toContain('istruzioni');
    expect(unsafe.tutorInstruction).toContain('due casi di questo stesso concetto');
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
    expect(result.recommendation.reason).toMatch(/Diagramma.*Richiamo attivo.*4 risposte/);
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
    expect(related.recommendation.reason).toContain('argomenti collegati');
  });
});
