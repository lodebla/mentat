import { DefaultScheduler, Rating, type DefaultScheduler as FsrsScheduler, type DefaultSchedulerCard } from 'ts-fsrs';
import { Reschedule } from 'ts-fsrs/reschedule';
import type { Evidence, EvidenceValidity } from './evidence';
import type { ExerciseItem, ExerciseScoringOutcome } from './exercises';

export const RECALL_RULE_VERSION = 'recall-rating-v1';
export const INITIAL_MEMORY_SCHEDULER_POLICY_VERSION = 'fsrs-v1';
export const FSRS_LIBRARY_VERSION = '6.0.0';
export const FSRS_ALGORITHM_VERSION = 'FSRS-7';

export type RecallOutcome = 'success' | 'failure' | 'not_measured';
export type MemoryRating = typeof Rating.Again | typeof Rating.Good;
export type RecallVerdict = ExerciseScoringOutcome | 'dont_know' | 'empty' | 'off_topic';

export interface DeriveRecallRatingInput {
  readonly memoryMeasurement: ExerciseItem['memoryMeasurement'];
  readonly verdict: RecallVerdict;
}

export type RecallRatingDerivation =
  | { readonly recallOutcome: 'success'; readonly rating: typeof Rating.Good; readonly ruleVersion: typeof RECALL_RULE_VERSION }
  | { readonly recallOutcome: 'failure'; readonly rating: typeof Rating.Again; readonly ruleVersion: typeof RECALL_RULE_VERSION }
  | { readonly recallOutcome: 'not_measured'; readonly rating: null; readonly ruleVersion: typeof RECALL_RULE_VERSION };

export function deriveRecallRating(input: DeriveRecallRatingInput): RecallRatingDerivation {
  const { memoryMeasurement, verdict } = input;
  const ruleVersion = RECALL_RULE_VERSION;

  if (memoryMeasurement === 'none' || verdict === 'empty' || verdict === 'off_topic') {
    return { recallOutcome: 'not_measured', rating: null, ruleVersion };
  }
  if (verdict === 'pass') return { recallOutcome: 'success', rating: Rating.Good, ruleVersion };
  return { recallOutcome: 'failure', rating: Rating.Again, ruleVersion };
}

export interface MemoryObservation extends Pick<
  Evidence,
  'id' | 'targetId' | 'targetRevision' | 'answeredAt' | 'recordedAt' | 'sequence' | 'afterClarification'
> {
  readonly validity: EvidenceValidity;
  readonly rating: MemoryRating | null;
}

export interface MemoryReconstructionInput {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly observations: readonly MemoryObservation[];
}

export type ReconstructedMemoryState =
  | {
      readonly status: 'unknown';
      readonly targetId: string;
      readonly targetRevision: string;
      readonly card: null;
      readonly dueAt: null;
      readonly stability: null;
      readonly stabilityFast: null;
      readonly difficulty: null;
      readonly lastMemoryReviewAt: null;
      readonly schedulerPolicyVersion: null;
      readonly supportEvidenceIds: readonly [];
    }
  | {
      readonly status: 'scheduled';
      readonly targetId: string;
      readonly targetRevision: string;
      readonly card: DefaultSchedulerCard<'FSRS-7'>;
      readonly dueAt: string;
      readonly stability: number;
      readonly stabilityFast: number;
      readonly difficulty: number;
      readonly lastMemoryReviewAt: string;
      readonly schedulerPolicyVersion: typeof INITIAL_MEMORY_SCHEDULER_POLICY_VERSION;
      readonly supportEvidenceIds: readonly string[];
    };

export interface MemorySchedulerPolicy {
  readonly schedulerPolicyVersion: typeof INITIAL_MEMORY_SCHEDULER_POLICY_VERSION;
  readonly libraryVersion: typeof FSRS_LIBRARY_VERSION;
  readonly algorithm: typeof FSRS_ALGORITHM_VERSION;
  readonly recallRuleVersion: typeof RECALL_RULE_VERSION;
  readonly configuration: FsrsScheduler<'FSRS-7'>['config'];
}

export interface MemoryReconstructionResult {
  readonly memory: ReconstructedMemoryState;
  readonly policy: MemorySchedulerPolicy;
}

type RatedMemoryObservation = MemoryObservation & { readonly rating: MemoryRating };

function copySchedulerConfiguration(
  configuration: FsrsScheduler<'FSRS-7'>['config'],
): FsrsScheduler<'FSRS-7'>['config'] {
  return {
    ...configuration,
    weights: [...configuration.weights],
    desiredRetention: { ...configuration.desiredRetention },
    learningSteps: [...configuration.learningSteps],
    relearningSteps: [...configuration.relearningSteps],
  };
}

function schedulerPolicy(scheduler: FsrsScheduler<'FSRS-7'>): MemorySchedulerPolicy {
  return {
    schedulerPolicyVersion: INITIAL_MEMORY_SCHEDULER_POLICY_VERSION,
    libraryVersion: FSRS_LIBRARY_VERSION,
    algorithm: FSRS_ALGORITHM_VERSION,
    recallRuleVersion: RECALL_RULE_VERSION,
    configuration: copySchedulerConfiguration(scheduler.config),
  };
}

export async function getInitialMemorySchedulerPolicy(): Promise<MemorySchedulerPolicy> {
  return schedulerPolicy(await DefaultScheduler({ version: FSRS_ALGORITHM_VERSION }));
}

function compareMemoryObservations(left: MemoryObservation, right: MemoryObservation): number {
  return Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence;
}

function unknownMemory(targetId: string, targetRevision: string): ReconstructedMemoryState {
  return {
    status: 'unknown',
    targetId,
    targetRevision,
    card: null,
    dueAt: null,
    stability: null,
    stabilityFast: null,
    difficulty: null,
    lastMemoryReviewAt: null,
    schedulerPolicyVersion: null,
    supportEvidenceIds: [],
  };
}

function isUsableObservation(
  observation: MemoryObservation,
  targetId: string,
  targetRevision: string,
): observation is RatedMemoryObservation {
  return observation.targetId === targetId
    && observation.targetRevision === targetRevision
    && observation.validity === 'active'
    && observation.rating !== null
    && !observation.afterClarification;
}

/** Why the reconstruction does not count an observation of its own target and revision, or null when it does: its rule in words, for the tester comparison (I19). */
export function uncountedMemoryObservation(observation: MemoryObservation): 'invalid_evidence' | 'after_clarification' | 'not_measured' | null {
  if (isUsableObservation(observation, observation.targetId, observation.targetRevision)) return null;
  if (observation.validity !== 'active') return 'invalid_evidence';
  return observation.afterClarification ? 'after_clarification' : 'not_measured';
}

export async function reconstructMemory(
  input: MemoryReconstructionInput,
): Promise<MemoryReconstructionResult> {
  const scheduler = await DefaultScheduler({ version: FSRS_ALGORITHM_VERSION });
  const policy = schedulerPolicy(scheduler);
  const observations = input.observations
    .filter((observation): observation is RatedMemoryObservation =>
      isUsableObservation(observation, input.targetId, input.targetRevision))
    .sort(compareMemoryObservations);

  if (observations.length === 0) {
    return { memory: unknownMemory(input.targetId, input.targetRevision), policy };
  }

  const history = observations.map(({ answeredAt, rating }) => ({
    rating,
    reviewTime: new Date(answeredAt),
  }));
  const firstObservation = observations[0]!;
  const initialCard = scheduler.newCard({
    now: new Date(firstObservation.answeredAt),
    cardId: input.targetId,
  });
  const { card } = new Reschedule(scheduler).reschedule(
    { initialCard, history },
    { sortHistory: false },
  );

  if (card.lastReviewAt === null) throw new Error('FSRS reconstruction did not record the last review time');

  return {
    memory: {
      status: 'scheduled',
      targetId: input.targetId,
      targetRevision: input.targetRevision,
      card,
      dueAt: card.dueAt.toISOString(),
      stability: card.stability,
      stabilityFast: card.stabilityFast,
      difficulty: card.difficulty,
      lastMemoryReviewAt: card.lastReviewAt.toISOString(),
      schedulerPolicyVersion: INITIAL_MEMORY_SCHEDULER_POLICY_VERSION,
      supportEvidenceIds: observations.map(({ id }) => id),
    },
    policy,
  };
}
