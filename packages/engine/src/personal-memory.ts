import { DefaultScheduler, Rating, type DefaultScheduler as FsrsScheduler, type DefaultSchedulerCard } from 'ts-fsrs';
import { clipFSRS7Parameters } from 'ts-fsrs/models/fsrs-7';
import {
  compareMemoryObservations,
  sameMemoryPolicyDefinition,
  uncountedMemoryObservation,
  type MemoryObservation,
  type MemorySchedulerPolicy,
} from './memory';

/** §15.8.16: one rated memory observation of a project, with the item format (mode) it was answered in. */
export interface MemorySample extends MemoryObservation {
  readonly mode: string;
}

export type PersonalMemoryFit = {
  readonly status: 'insufficient' | 'baseline' | 'improved';
  readonly mode: string;
  /** Scored predictions before the holdout boundary (the sample size, always shown). */
  readonly training: number;
  /** Scored predictions in the strict holdout. */
  readonly validation: number;
  /** Distinct objectives used for fitting, not revisions or holdout-only objectives. */
  readonly targets: number;
  readonly mixedTargets: number;
  /** Predictions excluded because the required grades were not known in time. */
  readonly late: number;
  /** Mean bounded log loss on the holdout; null when the sample is too small to measure. */
  readonly baselineLoss: number | null;
  readonly candidateLoss: number | null;
  readonly policy: MemorySchedulerPolicy;
};

type FsrsConfiguration = FsrsScheduler<'FSRS-7'>['config'];
type RatedSample = MemorySample & { readonly rating: NonNullable<MemorySample['rating']> };

/*
 * Sample size: below these counts a personal fit is noise, so the registered default stays. The fit calibrates predicted recall
 * probabilities for one account, project and mode; it says nothing about mastery and never classifies the learner.
 */
const MIN_TRAINING = 100;
const MIN_VALIDATION = 25;
const MIN_TARGETS = 10;
const MIN_TRAINING_OUTCOMES = 5;
const MIN_VALIDATION_OUTCOMES = 2;
const HOLDOUT_SHARE = 0.2;
/** Only a recall after at least one day is a memory prediction; shorter gaps stay in the replay but are not scored. */
const MIN_LAG_DAYS = 1;
const DAY_MS = 86_400_000;
const PROBABILITY_BOUND = 1e-3;
/** The holdout must improve by this share of the default's loss, and by an absolute floor, to count as meaningfully better. */
const MIN_RELATIVE_GAIN = 0.02;
const MIN_ABSOLUTE_GAIN = 0.005;
const MIN_TRAINING_STEP_GAIN = 1e-4;

/**
 * The explainable subset, searched one coordinate at a time on the training slice (≤ 13 replays, each linear in the samples):
 * initial stability after a first failure (w0) and after a first success (w2), and the growth of the slow trace after a success (w7).
 * Desired retention is a scheduling choice, never an accuracy parameter, and is left as the baseline has it.
 */
const SEARCH: readonly { readonly index: number; readonly steps: readonly ((weight: number) => number)[] }[] = [
  { index: 0, steps: [0.5, 0.75, 1.5, 2].map((factor) => (weight: number) => weight * factor) },
  { index: 2, steps: [0.5, 0.75, 1.5, 2].map((factor) => (weight: number) => weight * factor) },
  { index: 7, steps: [-0.5, -0.25, 0.25, 0.5].map((delta) => (weight: number) => weight + delta) },
];

interface ScoredPrediction {
  readonly sample: RatedSample;
  /** Position in its target timeline: the prediction uses the card after the observation before it. */
  readonly timeline: readonly RatedSample[];
  readonly historyKnown: boolean;
  readonly position: number;
  readonly lagDays: number;
  readonly outcome: 0 | 1;
}

/** The observations `reconstructMemory` counts: active, rated, not after a clarification, not a pretest. */
function isRated(sample: MemorySample): sample is RatedSample {
  return sample.rating !== null && uncountedMemoryObservation(sample) === null;
}

async function schedulerWith(baseline: MemorySchedulerPolicy, weights: readonly number[]): Promise<FsrsScheduler<'FSRS-7'>> {
  const { configuration } = baseline;
  return DefaultScheduler({
    version: 'FSRS-7',
    weights: [...weights],
    enableShortTerm: configuration.enableShortTerm,
    desiredRetention: configuration.desiredRetention[Rating.Good],
    learningSteps: [...configuration.learningSteps],
    relearningSteps: [...configuration.relearningSteps],
    graduatingInterval: configuration.graduatingInterval,
    allowModelOverride: configuration.allowModelOverride,
    enableFuzz: configuration.enableFuzz,
    maximumInterval: configuration.maximumInterval,
    clearStatsOnForget: configuration.clearStatsOnForget,
  });
}

function copyConfiguration(configuration: FsrsConfiguration): FsrsConfiguration {
  return {
    ...configuration,
    weights: [...configuration.weights],
    desiredRetention: { ...configuration.desiredRetention },
    learningSteps: [...configuration.learningSteps],
    relearningSteps: [...configuration.relearningSteps],
  };
}

function boundedLogLoss(probability: number, outcome: 0 | 1): number {
  if (!Number.isFinite(probability)) throw new Error('The FSRS forgetting curve returned a non-finite recall probability.');
  const bounded = Math.min(1 - PROBABILITY_BOUND, Math.max(PROBABILITY_BOUND, probability));
  return -Math.log(outcome === 1 ? bounded : 1 - bounded);
}

/** Replay only the prefixes needed for this slice. Each card advances in answer order, never past the next prediction. */
function evaluate(scheduler: FsrsScheduler<'FSRS-7'>, predictions: readonly ScoredPrediction[]): number {
  const cards = new Map<readonly RatedSample[], { position: number; card: DefaultSchedulerCard<'FSRS-7'> }>();
  let loss = 0;
  for (const { timeline, position, lagDays, outcome } of predictions) {
    let state = cards.get(timeline);
    if (!state) {
      const first = timeline[0]!;
      state = { position: 0, card: scheduler.newCard({ now: new Date(first.answeredAt), cardId: first.targetId }) };
      cards.set(timeline, state);
    }
    while (state.position < position) {
      const review = timeline[state.position++]!;
      state.card = scheduler.review({ card: state.card, grade: review.rating, now: new Date(review.answeredAt) }).card;
    }
    loss += boundedLogLoss(scheduler.model.forgettingCurve(state.card, lagDays), outcome);
  }
  return loss / predictions.length;
}

/**
 * §15.8.16: a transient personal FSRS-7 fit for one project and mode. Candidates are chosen on the training slice only and graded
 * against the registered default on the last ~20% of the scored answers, a strict time-separated holdout. Nothing is stored and no
 * chronology is rewritten: the caller decides whether to register the returned policy.
 */
export async function fitPersonalMemory(
  samples: readonly MemorySample[],
  mode: string,
  baseline: MemorySchedulerPolicy,
): Promise<PersonalMemoryFit> {
  const baselineScheduler = await schedulerWith(baseline, baseline.configuration.weights);
  const same = { libraryVersion: '', algorithm: baseline.algorithm, recallRuleVersion: '' };
  if (!sameMemoryPolicyDefinition({ ...same, configuration: baselineScheduler.config }, { ...same, configuration: baseline.configuration })) {
    throw new Error(`The FSRS library of this build cannot apply the configuration of policy ${baseline.schedulerPolicyVersion}.`);
  }

  const timelines = new Map<string, RatedSample[]>();
  for (const sample of samples) {
    if (!isRated(sample)) continue;
    const target = JSON.stringify([sample.targetId, sample.targetRevision]);
    const timeline = timelines.get(target);
    if (timeline) timeline.push(sample);
    else timelines.set(target, [sample]);
  }

  const scored: ScoredPrediction[] = [];
  const mixed = new Set<string>();
  for (const timeline of timelines.values()) {
    if (!timeline.some((row) => row.mode === mode)) continue;
    if (timeline.some((row) => row.mode !== mode)) {
      mixed.add(timeline[0]!.targetId);
      continue;
    }
    timeline.sort(compareMemoryObservations);
    let latestGrade = -Infinity;
    for (let position = 1; position < timeline.length; position += 1) {
      const previous = timeline[position - 1]!;
      const sample = timeline[position]!;
      const answered = Date.parse(sample.answeredAt);
      // A late grade can precede several later answers, including unscored same-day repetitions.
      latestGrade = Math.max(latestGrade, Date.parse(previous.recordedAt));
      const lagDays = (answered - Date.parse(previous.answeredAt)) / DAY_MS;
      if (lagDays < MIN_LAG_DAYS) continue;
      scored.push({ sample, timeline, position, lagDays, historyKnown: latestGrade < answered, outcome: sample.rating === Rating.Good ? 1 : 0 });
    }
  }
  scored.sort((left, right) => compareMemoryObservations(left.sample, right.sample));

  // The holdout boundary never separates answers given at the same instant: they move to the training side.
  let boundary = scored.length - Math.floor(scored.length * HOLDOUT_SHARE);
  while (boundary > 0 && boundary < scored.length
    && Date.parse(scored[boundary]!.sample.answeredAt) === Date.parse(scored[boundary - 1]!.sample.answeredAt)) boundary += 1;

  // Freeze the split before excluding unavailable grades. No later answer can replace a missing training case.
  const cutoff = boundary < scored.length ? Date.parse(scored[boundary]!.sample.answeredAt) : Infinity;
  const trainingSlice: ScoredPrediction[] = [];
  const validationSlice: ScoredPrediction[] = [];
  const targets = new Set<string>();
  for (const [index, prediction] of scored.entries()) {
    if (!prediction.historyKnown) continue;
    if (index >= boundary) validationSlice.push(prediction);
    else if (Date.parse(prediction.sample.recordedAt) < cutoff) {
      trainingSlice.push(prediction);
      targets.add(prediction.sample.targetId);
    }
  }
  const base = {
    mode,
    training: trainingSlice.length,
    validation: validationSlice.length,
    targets: targets.size,
    mixedTargets: mixed.size,
    late: scored.length - trainingSlice.length - validationSlice.length,
  };
  const successes = (slice: readonly ScoredPrediction[]) => slice.reduce((sum, prediction) => sum + prediction.outcome, 0);
  const trainingSuccesses = successes(trainingSlice);
  const validationSuccesses = successes(validationSlice);
  if (base.training < MIN_TRAINING || base.validation < MIN_VALIDATION || base.targets < MIN_TARGETS
    || Math.min(trainingSuccesses, base.training - trainingSuccesses) < MIN_TRAINING_OUTCOMES
    || Math.min(validationSuccesses, base.validation - validationSuccesses) < MIN_VALIDATION_OUTCOMES) {
    return { status: 'insufficient', ...base, baselineLoss: null, candidateLoss: null, policy: baseline };
  }

  let best = { weights: baseline.configuration.weights, scheduler: baselineScheduler, score: evaluate(baselineScheduler, trainingSlice) };
  for (const { index, steps } of SEARCH) {
    let bestStep = best;
    for (const step of steps) {
      const proposal = [...best.weights];
      proposal[index] = Math.round(step(proposal[index]!) * 1e4) / 1e4;
      const weights = clipFSRS7Parameters(proposal);
      if (weights.every((weight, position) => weight === best.weights[position])) continue;
      const scheduler = await schedulerWith(baseline, weights);
      const score = evaluate(scheduler, trainingSlice);
      if (score < bestStep.score - MIN_TRAINING_STEP_GAIN) bestStep = { weights, scheduler, score };
    }
    best = bestStep;
  }

  const baselineLoss = evaluate(baselineScheduler, validationSlice);
  if (best.scheduler === baselineScheduler) {
    return { status: 'baseline', ...base, baselineLoss, candidateLoss: null, policy: baseline };
  }
  const candidateLoss = evaluate(best.scheduler, validationSlice);
  const gain = baselineLoss - candidateLoss;
  if (gain < MIN_ABSOLUTE_GAIN || gain < baselineLoss * MIN_RELATIVE_GAIN) {
    return { status: 'baseline', ...base, baselineLoss, candidateLoss, policy: baseline };
  }

  const configuration = copyConfiguration(best.scheduler.config);
  const changed = configuration.weights
    .map((weight, index) => (weight === baseline.configuration.weights[index] ? null : `w${index}=${weight}`))
    .filter((entry): entry is string => entry !== null);
  return {
    status: 'improved',
    ...base,
    baselineLoss,
    candidateLoss,
    policy: { ...baseline, schedulerPolicyVersion: `${baseline.schedulerPolicyVersion}+personal:${changed.join(',')}`, configuration },
  };
}
