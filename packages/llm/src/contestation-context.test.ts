import { describe, expect, it } from 'vitest';
import type { ExerciseAnswer } from '@mentat/contract';
import type { CriterionResult, ExerciseItem, ExerciseScoringOutcome } from '@mentat/engine';
import { contestationContext } from './contestation-context';

const SECRET = 'SEGRETO';

const base = {
  itemId: 'item-1',
  knowledgeTarget: `target ${SECRET}`,
  targetRevision: 3,
  memoryMeasurement: 'none' as const,
  difficultyBand: 'intermediate' as const,
  level: 2 as const,
  prompt: 'Perché la replica asincrona può perdere scritture?',
  hints: [`suggerimento ${SECRET}`],
  estimatedDurationSeconds: 90,
  snapshotId: `snap ${SECRET}`,
  version: 4,
  status: 'validated' as const,
};

/** The stored E16 case record: everything the server saved, including what must not reach the Tutor. */
function caseRecord(item: ExerciseItem, answer: ExerciseAnswer, outcome: ExerciseScoringOutcome, criteria: readonly CriterionResult[]) {
  return {
    exerciseId: `exercise ${SECRET}`,
    item,
    answer,
    verdict: { outcome, criteria, detail: { note: SECRET }, reviewerVersion: `reviewer ${SECRET}`, closedScorerVersion: `scorer ${SECRET}` },
    reason: 'Ho scritto la stessa cosa della soluzione, con altre parole.',
  };
}

const openItem: ExerciseItem = {
  ...base,
  type: 'open_short',
  referenceAnswer: 'Il primario conferma prima che la replica riceva la scrittura.',
  evaluation: {
    criteria: [
      { id: 'c1', text: 'Cita la conferma anticipata', measurement: 'application' },
      { id: 'c2', text: 'Cita la perdita al failover' },
    ],
  },
};

describe('contestationContext', () => {
  it('passes reason, prompt, answer and grade verbatim and the open rubric apart from the grade', () => {
    const answer: ExerciseAnswer = { kind: 'answer', response: { type: 'open_short', text: 'Il leader risponde subito, poi copia.' } };
    const saved = caseRecord(openItem, answer, 'partial', [{ id: 'c1', met: true }, { id: 'c2', met: false }]);
    const detail = { note: SECRET, criterionVerdicts: [{ id: 'c2', quote: null }, { id: 'c1', quote: 'poi copia', note: SECRET }, { id: 'other', quote: SECRET }] };
    const record = { ...saved, verdict: { ...saved.verdict, detail } };

    expect(contestationContext(record)).toStrictEqual({
      reason: 'Ho scritto la stessa cosa della soluzione, con altre parole.',
      prompt: 'Perché la replica asincrona può perdere scritture?',
      answer: { kind: 'answer', response: { type: 'open_short', text: 'Il leader risponde subito, poi copia.' } },
      outcome: 'partial',
      criteria: [{ id: 'c1', met: true, quote: 'poi copia' }, { id: 'c2', met: false }],
      reference: {
        type: 'open_short',
        referenceAnswer: 'Il primario conferma prima che la replica riceva la scrittura.',
        rubric: [{ id: 'c1', text: 'Cita la conferma anticipata' }, { id: 'c2', text: 'Cita la perdita al failover' }],
      },
    });
  });

  it('keeps a «non lo so» answer as it is', () => {
    const context = contestationContext(caseRecord(openItem, { kind: 'dont_know' }, 'fail', [{ id: 'c1', met: false }, { id: 'c2', met: false }]));

    expect(context.answer).toStrictEqual({ kind: 'dont_know' });
    expect(context.outcome).toBe('fail');
  });

  it('keeps every option of a multiple choice with its key and flags the materials it does not send', () => {
    const item: ExerciseItem = {
      ...base,
      type: 'multiple_choice',
      artifacts: [{ type: 'diagram', goal: `obiettivo ${SECRET}`, source: SECRET, semanticSummary: SECRET, svg: `<svg>${SECRET}</svg>` }],
      codeRefs: [{ path: `src/${SECRET}.ts`, startLine: 1, endLine: 4 }],
      codeExcerpts: [{ path: `src/${SECRET}.ts`, startLine: 1, endLine: 4, content: SECRET }],
      options: [
        { id: 'a', text: 'Conferma anticipata', correct: true },
        { id: 'b', text: 'Quorum di lettura', correct: false, distractorRationale: SECRET },
        { id: 'c', text: 'Clock logico', correct: false },
      ],
    };
    const answer: ExerciseAnswer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['b'] } };

    expect(contestationContext(caseRecord(item, answer, 'fail', [{ id: 'a', met: false }]))).toStrictEqual({
      reason: 'Ho scritto la stessa cosa della soluzione, con altre parole.',
      prompt: base.prompt,
      answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['b'] } },
      outcome: 'fail',
      criteria: [{ id: 'a', met: false }],
      reference: {
        type: 'multiple_choice',
        options: [
          { id: 'a', text: 'Conferma anticipata', correct: true },
          { id: 'b', text: 'Quorum di lettura', correct: false },
          { id: 'c', text: 'Clock logico', correct: false },
        ],
      },
      omittedMaterial: true,
    });
  });

  it('keeps both statements of a true/false item', () => {
    const item: ExerciseItem = {
      ...base,
      type: 'true_false',
      options: [{ id: 'vero', text: 'Vero', correct: false }, { id: 'falso', text: 'Falso', correct: true, distractorRationale: SECRET }],
    };
    const answer: ExerciseAnswer = { kind: 'answer', response: { type: 'true_false', selectedOptionId: 'vero' } };

    expect(contestationContext(caseRecord(item, answer, 'fail', [{ id: 'falso', met: false }])).reference).toStrictEqual({
      type: 'true_false',
      options: [{ id: 'vero', text: 'Vero', correct: false }, { id: 'falso', text: 'Falso', correct: true }],
    });
  });

  it('keeps the matching associations once, on the left items, and every right option', () => {
    const item: ExerciseItem = {
      ...base,
      type: 'matching',
      leftItems: [
        { id: 'l1', text: 'Leader', correctOptionId: 'r1' },
        { id: 'l2', text: 'Follower', correctOptionId: 'r2' },
        { id: 'l3', text: 'Quorum', correctOptionId: 'r3' },
      ],
      rightOptions: [
        { id: 'r1', text: 'Accetta le scritture' },
        { id: 'r2', text: 'Copia il log' },
        { id: 'r3', text: 'Maggioranza dei nodi' },
        { id: 'r4', text: 'Cache locale', distractorRationale: SECRET },
      ],
    };
    const answer: ExerciseAnswer = { kind: 'answer', response: { type: 'matching', pairs: [{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l2', rightId: 'r4' }] } };

    expect(contestationContext(caseRecord(item, answer, 'partial', [{ id: 'l1', met: true }, { id: 'l2', met: false }, { id: 'l3', met: false }])).reference).toStrictEqual({
      type: 'matching',
      leftItems: [
        { id: 'l1', text: 'Leader', correctOptionId: 'r1' },
        { id: 'l2', text: 'Follower', correctOptionId: 'r2' },
        { id: 'l3', text: 'Quorum', correctOptionId: 'r3' },
      ],
      rightOptions: [
        { id: 'r1', text: 'Accetta le scritture' },
        { id: 'r2', text: 'Copia il log' },
        { id: 'r3', text: 'Maggioranza dei nodi' },
        { id: 'r4', text: 'Cache locale' },
      ],
    });
  });

  it('keeps accepted answers of every completion space and the options only where the space has them', () => {
    const item: ExerciseItem = {
      ...base,
      type: 'completion',
      ordered: true,
      spaces: [
        { id: 's1', acceptedAnswers: ['asincrona', 'async'], measurement: 'recall' },
        { id: 's2', acceptedAnswers: ['failover'], options: [{ id: 'o1', text: 'failover' }, { id: 'o2', text: 'sharding', distractorRationale: SECRET }, { id: 'o3', text: 'cache' }] },
      ],
    };
    const answer: ExerciseAnswer = { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'sincrona' }, { spaceId: 's2', value: 'failover' }] } };

    const context = contestationContext(caseRecord(item, answer, 'partial', [{ id: 's1', met: false }, { id: 's2', met: true }]));

    expect(context.reference).toStrictEqual({
      type: 'completion',
      spaces: [
        { id: 's1', acceptedAnswers: ['asincrona', 'async'] },
        { id: 's2', acceptedAnswers: ['failover'], options: [{ id: 'o1', text: 'failover' }, { id: 'o2', text: 'sharding' }, { id: 'o3', text: 'cache' }] },
      ],
    });
    expect(context).not.toHaveProperty('omittedMaterial');
  });

  it('marks code cited only by the options as absent, without sending the paths', () => {
    const item: ExerciseItem = {
      ...base, type: 'multiple_choice', options: [
        { id: 'a', text: 'Riga 3', correct: true, codeRef: { path: `src/${SECRET}.ts`, startLine: 3, endLine: 3 } },
        { id: 'b', text: 'Riga 9', correct: false, codeRef: { path: `src/${SECRET}.ts`, startLine: 9, endLine: 9 } },
      ],
    };
    const context = contestationContext(caseRecord(item, { kind: 'dont_know' }, 'fail', []));
    expect(context).toMatchObject({ omittedMaterial: true, answer: { kind: 'dont_know' }, criteria: [] });
    expect(JSON.stringify(context)).not.toContain(SECRET);
  });
});
