import { DefaultScheduler, Rating } from 'ts-fsrs';
import { clipFSRS7Parameters } from 'ts-fsrs/models/fsrs-7';
import { describe, expect, it } from 'vitest';

import { getInitialMemorySchedulerPolicy, reconstructMemory } from './memory';
import { fitPersonalMemory, type MemorySample } from './personal-memory';

const START = Date.parse('2026-01-05T08:00:00.000Z');
const DAY_MS = 86_400_000;

/** Deterministic pseudo-random sequence (mulberry32), so every run sees the same simulated learner. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A simulated learner whose recall follows FSRS-7 with these weights (the library's own curve), not the default ones. */
async function learner(change: (weights: number[]) => void) {
  const weights = [...(await getInitialMemorySchedulerPolicy()).configuration.weights];
  change(weights);
  return DefaultScheduler({ version: 'FSRS-7', weights: clipFSRS7Parameters(weights) });
}

type Learner = Awaited<ReturnType<typeof learner>>;

interface Simulation {
  readonly targets: number;
  readonly reviews: number;
  readonly seed: number;
  /** The learner who answers at a given day: a drift switches learner just before the holdout (~day 36 of ~46). */
  readonly learnerAt: (day: number) => Learner;
  readonly modeOf?: (review: number) => string;
  readonly gapDays?: (review: number, draw: number) => number;
}

/** Answers spread over weeks, interleaved across targets, outcomes drawn from the learner's predicted recall. */
function simulate(simulation: Simulation): MemorySample[] {
  const draw = random(simulation.seed);
  const samples: MemorySample[] = [];
  for (let target = 0; target < simulation.targets; target += 1) {
    const cards = new Map<Learner, ReturnType<Learner['newCard']>>();
    let day = target * 0.37;
    for (let review = 0; review < simulation.reviews; review += 1) {
      if (review > 0) day += simulation.gapDays ? simulation.gapDays(review, draw()) : 1 + review * 1.4 + draw() * 2;
      const answeredAt = new Date(START + Math.round(day * DAY_MS));
      const scheduler = simulation.learnerAt(day);
      const card = cards.get(scheduler) ?? scheduler.newCard({ now: answeredAt, cardId: `t${target}` });
      const recall = card.lastReviewAt === null
        ? 0.5
        : scheduler.model.forgettingCurve(card, (answeredAt.getTime() - card.lastReviewAt.getTime()) / DAY_MS);
      const rating = draw() < recall ? Rating.Good : Rating.Again;
      for (const each of new Set([...cards.keys(), scheduler])) {
        const previous = cards.get(each) ?? each.newCard({ now: answeredAt, cardId: `t${target}` });
        cards.set(each, each.review({ card: previous, grade: rating, now: answeredAt }).card);
      }
      const sequence = target * simulation.reviews + review + 1;
      samples.push({
        id: `e-${target}-${review}`,
        targetId: `target-${target}`,
        targetRevision: 'revision-1',
        answeredAt: answeredAt.toISOString(),
        recordedAt: answeredAt.toISOString(),
        sequence,
        answerSequence: sequence,
        afterClarification: false,
        validity: 'active',
        rating,
        mode: simulation.modeOf?.(review) ?? 'recall',
      });
    }
  }
  return samples;
}

const forgetful = (weights: number[]) => {
  weights[2] = weights[2]! * 0.5;
  weights[7] = weights[7]! - 0.6;
};
const strong = (weights: number[]) => {
  weights[2] = weights[2]! * 2;
  weights[7] = weights[7]! + 0.6;
};

describe('fitPersonalMemory', () => {
  it('keeps the registered default on cold data and on same-day repetitions', async () => {
    const baseline = await getInitialMemorySchedulerPolicy();
    const slow = await learner(forgetful);
    const cold = simulate({ targets: 4, reviews: 6, seed: 1, learnerAt: () => slow });

    const coldFit = await fitPersonalMemory(cold, 'recall', baseline);
    expect(coldFit).toMatchObject({ status: 'insufficient', mode: 'recall', targets: 4, baselineLoss: null, candidateLoss: null });
    expect(coldFit.training + coldFit.validation).toBe(20);
    expect(coldFit.policy).toBe(baseline);

    const cramming = simulate({ targets: 40, reviews: 8, seed: 2, learnerAt: () => slow, gapDays: () => 0.2 });
    expect(await fitPersonalMemory(cramming, 'recall', baseline)).toMatchObject({
      status: 'insufficient', training: 0, validation: 0, targets: 0, policy: baseline,
    });
  });

  it('refuses a candidate that the time-separated holdout does not confirm', async () => {
    const baseline = await getInitialMemorySchedulerPolicy();
    const [early, late] = [await learner(strong), await learner(forgetful)];
    const samples = simulate({ targets: 40, reviews: 6, seed: 3, learnerAt: (day) => (day < 36 ? early : late) });

    const fit = await fitPersonalMemory(samples, 'recall', baseline);

    expect(fit.status).toBe('baseline');
    expect(fit.training).toBeGreaterThanOrEqual(100);
    expect(fit.validation).toBeGreaterThanOrEqual(25);
    expect(fit.candidateLoss).not.toBeNull();
    expect(fit.candidateLoss!).toBeGreaterThan(fit.baselineLoss!);
    expect(fit.policy).toBe(baseline);
  });

  it('accepts a verified improvement and returns a scheduler policy that reconstructMemory applies', async () => {
    const baseline = await getInitialMemorySchedulerPolicy();
    const slow = await learner(forgetful);
    const samples = simulate({
      targets: 40, reviews: 8, seed: 4, learnerAt: () => slow, modeOf: (review) => (review % 3 === 2 ? 'choice' : 'recall'),
    });

    const fit = await fitPersonalMemory(samples, 'recall', baseline);

    expect(fit.status).toBe('improved');
    expect(fit.targets).toBe(40);
    expect(fit.training).toBeGreaterThanOrEqual(100);
    expect(fit.validation).toBeGreaterThanOrEqual(25);
    expect(fit.candidateLoss!).toBeLessThan(fit.baselineLoss! * 0.98);
    expect(fit.policy.schedulerPolicyVersion).toMatch(/^fsrs-v1\+personal:w\d+=/);
    expect(fit.policy.configuration.desiredRetention).toEqual(baseline.configuration.desiredRetention);
    expect(fit.policy.configuration.weights).not.toEqual(baseline.configuration.weights);
    expect(baseline.configuration.weights).toEqual((await getInitialMemorySchedulerPolicy()).configuration.weights);
    expect((await fitPersonalMemory([...samples].reverse(), 'recall', baseline)).policy).toEqual(fit.policy);

    const input = { targetId: 'target-7', targetRevision: 'revision-1', observations: samples.filter(({ targetId }) => targetId === 'target-7') };
    const before = await reconstructMemory(input, baseline);
    const after = await reconstructMemory(input, fit.policy);
    expect(after.memory.schedulerPolicyVersion).toBe(fit.policy.schedulerPolicyVersion);
    expect(after.memory.dueAt! < before.memory.dueAt!).toBe(true);
    expect(after.memory.stability!).toBeLessThan(before.memory.stability!);
  });

  it('scores only the requested mode while replaying every mode of the target', async () => {
    const baseline = await getInitialMemorySchedulerPolicy();
    const slow = await learner(forgetful);
    const samples = simulate({
      targets: 40, reviews: 8, seed: 4, learnerAt: () => slow, modeOf: (review) => (review % 3 === 2 ? 'choice' : 'recall'),
    });

    const choice = await fitPersonalMemory(samples, 'choice', baseline);
    expect(choice.training + choice.validation).toBe(80);
    expect(choice.status).toBe('insufficient');
    expect(choice.policy).toBe(baseline);
  });
});
