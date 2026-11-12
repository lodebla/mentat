import { DefaultScheduler, Rating } from 'ts-fsrs';
import { Reschedule } from 'ts-fsrs/reschedule';
import { describe, expect, it } from 'vitest';

import {
  deriveRecallRating,
  getInitialMemorySchedulerPolicy,
  reconstructMemory,
  scoreClosedAnswer,
} from './index.js';
import type { MemoryObservation } from './index.js';

describe('deriveRecallRating', () => {
  it('maps a valid recall pass to Good without using perceived difficulty', () => {
    expect(deriveRecallRating({ memoryMeasurement: 'recall', verdict: 'pass' })).toEqual({
      recallOutcome: 'success',
      rating: Rating.Good,
      ruleVersion: 'recall-rating-v1',
    });
  });

  it.each(['easy', 'very_hard', null] as const)(
    'keeps a successful recall at Good with perceived difficulty %s',
    (perceivedDifficulty) => {
      const input = { memoryMeasurement: 'recall', verdict: 'pass', perceivedDifficulty } as const;

      expect(deriveRecallRating(input)).toMatchObject({
        recallOutcome: 'success',
        rating: Rating.Good,
      });
    },
  );

  it('keeps an unsuccessful recall at Again when perceived difficulty is easy', () => {
    const input = {
      memoryMeasurement: 'recall',
      verdict: 'fail',
      perceivedDifficulty: 'easy',
    } as const;

    expect(deriveRecallRating(input)).toMatchObject({
      recallOutcome: 'failure',
      rating: Rating.Again,
    });
  });
  it.each(['partial', 'fail', 'dont_know'] as const)(
    'maps a recall %s to Again regardless of perceived difficulty',
    (verdict) => {
      expect(deriveRecallRating({ memoryMeasurement: 'recall', verdict })).toEqual({
        recallOutcome: 'failure',
        rating: Rating.Again,
        ruleVersion: 'recall-rating-v1',
      });
    },
  );

  it('maps a code-corrected wrong recall completion to Again', () => {
    const item = {
      itemId: 'recall-completion',
      knowledgeTarget: 'target-a',
      targetRevision: 1,
      memoryMeasurement: 'recall',
      difficultyBand: 'intermediate',
      level: 2,
      type: 'completion',
      prompt: 'Completa la definizione.',
      ordered: true,
      spaces: [{ id: 'space', acceptedAnswers: ['correct'], measurement: 'recall' }],
      estimatedDurationSeconds: 30,
      version: 1,
      status: 'validated',
    } as const;
    const scored = scoreClosedAnswer(item, {
      type: 'completion',
      answers: [{ spaceId: 'space', value: 'incorrect' }],
    });

    expect(scored).toMatchObject({ status: 'scored', outcome: 'fail' });
    if (scored.status !== 'scored') throw new Error('Expected a valid completion answer to be scored');

    expect(deriveRecallRating({
      memoryMeasurement: item.memoryMeasurement,
      verdict: scored.outcome,
    })).toMatchObject({
      recallOutcome: 'failure',
      rating: Rating.Again,
    });
  });

  it.each(['empty', 'off_topic'] as const)(
    'does not measure recall for an open answer marked %s',
    (verdict) => {
      expect(deriveRecallRating({ memoryMeasurement: 'recall', verdict })).toEqual({
        recallOutcome: 'not_measured',
        rating: null,
        ruleVersion: 'recall-rating-v1',
      });
    },
  );

  it.each(['pass', 'partial', 'fail', 'dont_know', 'empty', 'off_topic'] as const)(
    'does not rate a non-recall item with %s',
    (verdict) => {
      expect(deriveRecallRating({ memoryMeasurement: 'none', verdict })).toEqual({
        recallOutcome: 'not_measured',
        rating: null,
        ruleVersion: 'recall-rating-v1',
      });
    },
  );

  it('never derives Hard or Easy', () => {
    const result = deriveRecallRating({ memoryMeasurement: 'recall', verdict: 'pass' });

    expect(result.rating).not.toBe(Rating.Hard);
    expect(result.rating).not.toBe(Rating.Easy);
  });
});

function observation(overrides: Partial<MemoryObservation> = {}): MemoryObservation {
  return {
    id: 'e1',
    targetId: 'target-a',
    targetRevision: 'revision-1',
    answeredAt: '2026-01-01T00:00:00.000Z',
    recordedAt: '2026-01-01T00:00:01.000Z',
    sequence: 1,
    afterClarification: false,
    validity: 'active',
    rating: Rating.Good,
    ...overrides,
  };
}

describe('reconstructMemory', () => {
  it('uses DefaultScheduler for the first Good observation', async () => {
    const first = observation();
    const scheduler = await DefaultScheduler({ version: 'FSRS-7' });
    const expected = new Reschedule(scheduler).reschedule({
      initialCard: scheduler.newCard({
        now: new Date(first.answeredAt),
        cardId: 'target-a',
      }),
      history: [{ rating: Rating.Good, reviewTime: new Date(first.answeredAt) }],
    }, { sortHistory: false });

    const result = await reconstructMemory({
      targetId: 'target-a',
      targetRevision: 'revision-1',
      observations: [first],
    });

    expect(result.memory.status).toBe('scheduled');
    expect(result.memory.card).toEqual(expected.card);
    expect(result.memory.dueAt).toBe(expected.card.dueAt.toISOString());
  });

  it('records the complete effective scheduler configuration', async () => {
    const scheduler = await DefaultScheduler({ version: 'FSRS-7' });
    const policy = await getInitialMemorySchedulerPolicy();

    expect(policy).toMatchObject({
      schedulerPolicyVersion: 'fsrs-v1',
      libraryVersion: '6.0.0',
      algorithm: 'FSRS-7',
      recallRuleVersion: 'recall-rating-v1',
    });
    expect(policy.configuration).toEqual(scheduler.config);
    expect(policy.configuration).toMatchObject({
      fractionalDays: true,
      desiredRetention: { 1: 0.9, 2: 0.9, 3: 0.9, 4: 0.9 },
      enableShortTerm: true,
      enableFuzz: false,
      learningSteps: ['1m', '10m'],
      relearningSteps: ['10m'],
      maximumInterval: 36500,
    });
    expect(policy.configuration.weights).toHaveLength(34);
  });

  it('reconstructs only active rated evidence for the current revision without clarification', async () => {
    const supported = observation({ id: 'current-active', sequence: 10 });
    const excluded = [
      observation({ id: 'previous-revision', targetRevision: 'revision-0', sequence: 1 }),
      observation({ id: 'contested', validity: 'contested', sequence: 2 }),
      observation({ id: 'invalidated', validity: 'invalidated', sequence: 3 }),
      observation({ id: 'clarified', afterClarification: true, sequence: 4 }),
      observation({ id: 'unrated', rating: null, sequence: 5 }),
      observation({ id: 'other-target', targetId: 'target-b', sequence: 6 }),
    ];
    const result = await reconstructMemory({
      targetId: 'target-a',
      targetRevision: 'revision-1',
      observations: [...excluded, supported],
    });

    expect(result.memory.status).toBe('scheduled');
    expect(result.memory.supportEvidenceIds).toEqual(['current-active']);

    const unknown = await reconstructMemory({
      targetId: 'target-a',
      targetRevision: 'revision-1',
      observations: excluded,
    });
    expect(unknown.memory).toMatchObject({
      status: 'unknown',
      card: null,
      dueAt: null,
      stability: null,
      stabilityFast: null,
      difficulty: null,
      lastMemoryReviewAt: null,
      schedulerPolicyVersion: null,
      supportEvidenceIds: [],
    });
  });

  it('does not let an unrated observation change the reconstructed memory', async () => {
    const answered = observation({ id: 'rated', sequence: 1 });
    const unrated = observation({
      id: 'not-measured',
      answeredAt: '2026-01-02T12:00:00.000Z',
      recordedAt: '2026-01-02T12:05:00.000Z',
      sequence: 2,
      rating: null,
    });
    const expected = await reconstructMemory({
      targetId: 'target-a',
      targetRevision: 'revision-1',
      observations: [answered],
    });
    const actual = await reconstructMemory({
      targetId: 'target-a',
      targetRevision: 'revision-1',
      observations: [unrated, answered],
    });

    expect(actual.memory).toEqual(expected.memory);
  });

  it('replays Again, delayed reviews, and same-time reviews in timestamp and sequence order', async () => {
    const histories = [
      [observation({ id: 'again', rating: Rating.Again })],
      [
        observation({
          id: 'good-first',
          answeredAt: '2026-01-01T00:00:00.000Z',
          recordedAt: '2026-01-22T00:00:00.000Z',
          sequence: 4,
          rating: Rating.Good,
        }),
        observation({
          id: 'again-delayed',
          answeredAt: '2026-01-20T00:00:00.000Z',
          recordedAt: '2026-01-21T00:00:00.000Z',
          sequence: 5,
          rating: Rating.Again,
        }),
        observation({
          id: 'good-after-again',
          answeredAt: '2026-01-21T00:00:00.000Z',
          recordedAt: '2026-01-20T00:00:00.000Z',
          sequence: 6,
          rating: Rating.Good,
        }),
      ],
      [
        observation({
          id: 'same-time-good',
          answeredAt: '2026-02-01T12:00:00.000Z',
          sequence: 7,
          rating: Rating.Good,
        }),
        observation({
          id: 'same-time-again',
          answeredAt: '2026-02-01T12:00:00.000Z',
          sequence: 8,
          rating: Rating.Again,
        }),
        observation({
          id: 'same-time-good-again',
          answeredAt: '2026-02-01T12:00:00.000Z',
          sequence: 9,
          rating: Rating.Good,
        }),
      ],
    ] as const;
    const scheduler = await DefaultScheduler({ version: 'FSRS-7' });

    for (const history of histories) {
      const [first] = history;
      const expected = new Reschedule(scheduler).reschedule({
        initialCard: scheduler.newCard({
          now: new Date(first.answeredAt),
          cardId: 'target-a',
        }),
        history: history.map(({ answeredAt, rating }) => {
          if (rating === null) throw new Error('Test scheduler history must include a rating');
          return { rating, reviewTime: new Date(answeredAt) };
        }),
      }, { sortHistory: false });
      const result = await reconstructMemory({
        targetId: 'target-a',
        targetRevision: 'revision-1',
        observations: [...history].reverse(),
      });
      const inOrder = await reconstructMemory({
        targetId: 'target-a',
        targetRevision: 'revision-1',
        observations: history,
      });

      expect(result.memory).toEqual(inOrder.memory);
      expect(result.memory.stability).toBe(expected.card.stability);
      expect(result.memory.stabilityFast).toBe(expected.card.stabilityFast);
      expect(result.memory.difficulty).toBe(expected.card.difficulty);
      expect(result.memory.schedulerPolicyVersion).toBe('fsrs-v1');

      expect(result.memory.card).toEqual(expected.card);
      expect(result.memory.dueAt).toBe(expected.card.dueAt.toISOString());
      expect(result.memory.lastMemoryReviewAt).toBe(expected.card.lastReviewAt?.toISOString());
      expect(result.memory.supportEvidenceIds).toEqual(history.map(({ id }) => id));
    }
  });
});
