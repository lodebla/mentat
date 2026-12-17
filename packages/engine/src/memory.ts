import { DefaultScheduler, FSRSVersion, Rating, type DefaultScheduler as FsrsScheduler, type DefaultSchedulerCard } from 'ts-fsrs';
import { Reschedule } from 'ts-fsrs/reschedule';
import { feedsLearning, type Evidence, type EvidenceValidity } from './evidence';
import type { ExerciseItem, ExerciseScoringOutcome } from './exercises';

export const RECALL_RULE_VERSION = 'recall-rating-v1';
export const INITIAL_MEMORY_SCHEDULER_POLICY_VERSION = 'fsrs-v1';
/** V14: the installed ts-fsrs, as the library names itself (`v6.0.0` → `6.0.0`): upgrading the dependency, a patch too, is a new policy. */
export const FSRS_LIBRARY_VERSION = FSRSVersion.replace(/^v/, '');
export const FSRS_ALGORITHM_VERSION = 'FSRS-7';

export type RecallOutcome = 'success' | 'failure' | 'not_measured';
export type MemoryRating = typeof Rating.Again | typeof Rating.Good;
export type RecallVerdict = ExerciseScoringOutcome | 'dont_know' | 'empty' | 'off_topic';

export interface DeriveRecallRatingInput {
  readonly memoryMeasurement: ExerciseItem['memoryMeasurement'];
  readonly verdict: RecallVerdict;
  /** V14: the rule version of the policy in force for the project (its `recallRuleVersion`); the build's own rule when absent. */
  readonly ruleVersion?: string;
}

export type RecallRatingDerivation =
  | { readonly recallOutcome: 'success'; readonly rating: typeof Rating.Good; readonly ruleVersion: string }
  | { readonly recallOutcome: 'failure'; readonly rating: typeof Rating.Again; readonly ruleVersion: string }
  | { readonly recallOutcome: 'not_measured'; readonly rating: null; readonly ruleVersion: string };

/**
 * The rating of a new observation, recorded with it and never derived again: a later rule only rates the answers given under it (V14).
 * The build carries one classification; `ruleVersion` is the version that names it in the policy in force.
 */
export function deriveRecallRating(input: DeriveRecallRatingInput): RecallRatingDerivation {
  const { memoryMeasurement, verdict } = input;
  const ruleVersion = input.ruleVersion ?? RECALL_RULE_VERSION;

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
  /**
   * The place of the learner's answer among the project's facts (its answer event): what orders two answers given at the same instant.
   * `sequence` is the order of the evaluation facts, which a late evaluation reverses.
   */
  readonly answerSequence: number;
  /** Absent: an exercise. A pretest answer is never a memory observation (`feedsLearning`). */
  readonly administrationType?: Evidence['administrationType'];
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
      readonly schedulerPolicyVersion: string;
      readonly supportEvidenceIds: readonly string[];
    };

/**
 * The FSRS policy a memory state was computed with: its explicit version (`fsrs-v1`, then one per change registered by `mentat update`,
 * V14), the library, the algorithm, the rule that rates the observations and the complete scheduler configuration.
 */
export interface MemorySchedulerPolicy {
  readonly schedulerPolicyVersion: string;
  readonly libraryVersion: string;
  readonly algorithm: typeof FSRS_ALGORITHM_VERSION;
  readonly recallRuleVersion: string;
  readonly configuration: FsrsScheduler<'FSRS-7'>['config'];
}

/** What a build applies, before `mentat update` gives it a version (V14). */
export type MemoryPolicyDefinition = Omit<MemorySchedulerPolicy, 'schedulerPolicyVersion'>;

/**
 * V14, test environments only: a build with another library, configuration or rating rule, as a change to them would produce. The
 * library and the rule are their names (one implementation of each is in the build); the configuration enters the scheduler.
 */
export interface MemoryPolicyOverride {
  readonly libraryVersion?: string;
  readonly recallRuleVersion?: string;
  readonly configuration?: { readonly desiredRetention?: number };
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

/** The policy the build applies: the library's default scheduler, changed only by a test environment's override. */
export async function buildMemoryPolicyDefinition(override: MemoryPolicyOverride = {}): Promise<MemoryPolicyDefinition> {
  const desiredRetention = override.configuration?.desiredRetention;
  const scheduler = await DefaultScheduler({ version: FSRS_ALGORITHM_VERSION, ...(desiredRetention === undefined ? {} : { desiredRetention }) });
  return {
    libraryVersion: override.libraryVersion ?? FSRS_LIBRARY_VERSION,
    algorithm: FSRS_ALGORITHM_VERSION,
    recallRuleVersion: override.recallRuleVersion ?? RECALL_RULE_VERSION,
    configuration: copySchedulerConfiguration(scheduler.config),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, canonical(entry)]));
  }
  return value;
}

/** Whether two definitions are the same policy: same library (a patch included), algorithm, rating rule and complete configuration. */
export function sameMemoryPolicyDefinition(left: MemoryPolicyDefinition, right: MemoryPolicyDefinition): boolean {
  const key = (definition: MemoryPolicyDefinition) => JSON.stringify(canonical({
    libraryVersion: definition.libraryVersion, algorithm: definition.algorithm, recallRuleVersion: definition.recallRuleVersion, configuration: definition.configuration,
  }));
  return key(left) === key(right);
}

export async function getInitialMemorySchedulerPolicy(): Promise<MemorySchedulerPolicy> {
  return { schedulerPolicyVersion: INITIAL_MEMORY_SCHEDULER_POLICY_VERSION, ...await buildMemoryPolicyDefinition() };
}

export function compareMemoryObservations(left: MemoryObservation, right: MemoryObservation): number {
  return Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.answerSequence - right.answerSequence;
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
    && !observation.afterClarification
    && feedsLearning({ administrationType: observation.administrationType ?? 'exercise' });
}

/** Why the reconstruction does not count an observation of its own target and revision, or null when it does: its rule in words, for the tester comparison (I19). */
export function uncountedMemoryObservation(observation: MemoryObservation): 'invalid_evidence' | 'after_clarification' | 'not_measured' | null {
  if (isUsableObservation(observation, observation.targetId, observation.targetRevision)) return null;
  if (observation.validity !== 'active') return 'invalid_evidence';
  return observation.afterClarification ? 'after_clarification' : 'not_measured';
}

/**
 * The scheduler of a stored policy: its complete configuration given back to the library. A configuration the library cannot take
 * as it is (a desired retention that differs by grade, a field it no longer has) is refused rather than computed otherwise.
 */
async function schedulerFor(policy: MemorySchedulerPolicy): Promise<FsrsScheduler<'FSRS-7'>> {
  const { configuration } = policy;
  const scheduler = await DefaultScheduler({
    version: policy.algorithm,
    weights: [...configuration.weights],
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
  const same = { libraryVersion: '', algorithm: policy.algorithm, recallRuleVersion: '' };
  if (!sameMemoryPolicyDefinition({ ...same, configuration: scheduler.config }, { ...same, configuration })) {
    throw new Error(`The FSRS library of this build cannot apply the configuration of policy ${policy.schedulerPolicyVersion}.`);
  }
  return scheduler;
}

/**
 * The single reconstruction path (V01): the memory of a target revision rebuilt from all its usable observations, in answer order, with
 * the policy in force for the project. A policy migration (V14) runs this same path with the new policy, nothing incremental.
 */
export async function reconstructMemory(
  input: MemoryReconstructionInput,
  policy: MemorySchedulerPolicy,
): Promise<MemoryReconstructionResult> {
  const scheduler = await schedulerFor(policy);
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
      schedulerPolicyVersion: policy.schedulerPolicyVersion,
      supportEvidenceIds: observations.map(({ id }) => id),
    },
    policy,
  };
}
