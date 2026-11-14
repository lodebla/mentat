import type { Evidence, EvidenceValidity } from './evidence.js';
import type { ExerciseItem } from './exercises.js';

export const ELO_POLICY_VERSION = 'elo-v1' as const;
export const ELO_SCORE_MAPPING_VERSION = 'full-pass-v1' as const;
export const ELO_PRIOR = 1000;
export const ELO_SCALE = 400;
export const ELO_LEARNER_K = 64;
export const ELO_ITEM_K = 0;

export type EloDifficultyBand = 'easy' | 'intermediate' | 'difficult';
export type EloLevel = 1 | 2 | 3;

export interface EloParameters {
  readonly prior: typeof ELO_PRIOR;
  readonly scale: typeof ELO_SCALE;
  readonly learnerK: typeof ELO_LEARNER_K;
  readonly itemK: typeof ELO_ITEM_K;
}

export interface EloRatingState {
  readonly targetId: string;
  readonly targetRevision: ExerciseItem['targetRevision'];
  readonly level: EloLevel;
  readonly rating: number;
  readonly observations: number;
}

export interface EloPredictionInput {
  readonly predictionId: string;
  readonly predictedAt: string;
  readonly item: ExerciseItem;
  readonly difficultyBand: EloDifficultyBand;
  readonly ratingState?: EloRatingState;
}

export interface EloPrediction {
  readonly predictionId: string;
  readonly predictedAt: string;
  readonly targetId: string;
  readonly targetRevision: ExerciseItem['targetRevision'];
  readonly level: EloLevel;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly difficultyBand: EloDifficultyBand;
  readonly predictionKind: 'pass_probability';
  readonly predictedValue: number;
  readonly guessingProbability: number;
  readonly learnerRatingAtPrediction: number;
  readonly itemDifficultyAtPrediction: number;
  readonly observationsAtPrediction: number;
  readonly policyVersion: typeof ELO_POLICY_VERSION;
  readonly scoreMappingVersion: typeof ELO_SCORE_MAPPING_VERSION;
  readonly parameters: EloParameters;
}

const itemDifficulty: Record<EloDifficultyBand, number> = {
  easy: 800,
  intermediate: 1000,
  difficult: 1200,
};

function guessingProbability(item: ExerciseItem): number {
  if (item.type === 'multiple_choice') {
    let correctOptions = 0;
    for (const option of item.options) {
      if (option.correct) correctOptions += 1;
    }
    return correctOptions === 1 ? 1 / item.options.length : 0;
  }
  if (item.type === 'true_false') return 1 / item.options.length;
  if (item.type === 'completion' && item.spaces.length === 1) {
    const space = item.spaces[0];
    if (space?.options) return 1 / space.options.length;
  }
  return 0;
}

export function calculateEloPrediction(input: EloPredictionInput): EloPrediction {
  const { item, ratingState } = input;
  const ratingMatchesItem = ratingState?.targetId === item.knowledgeTarget
    && String(ratingState.targetRevision) === String(item.targetRevision)
    && ratingState.level === item.level;
  const learnerRating = ratingMatchesItem ? ratingState.rating : ELO_PRIOR;
  const observations = ratingMatchesItem ? ratingState.observations : 0;
  const difficulty = itemDifficulty[input.difficultyBand];
  const guessing = guessingProbability(item);
  const logisticProbability = 1 / (1 + 10 ** ((difficulty - learnerRating) / ELO_SCALE));

  return {
    predictionId: input.predictionId,
    predictedAt: input.predictedAt,
    targetId: item.knowledgeTarget,
    targetRevision: item.targetRevision,
    level: item.level,
    itemId: item.itemId,
    itemVersion: item.version,
    difficultyBand: input.difficultyBand,
    predictionKind: 'pass_probability',
    predictedValue: guessing + (1 - guessing) * logisticProbability,
    guessingProbability: guessing,
    learnerRatingAtPrediction: learnerRating,
    itemDifficultyAtPrediction: difficulty,
    observationsAtPrediction: observations,
    policyVersion: ELO_POLICY_VERSION,
    scoreMappingVersion: ELO_SCORE_MAPPING_VERSION,
    parameters: { prior: ELO_PRIOR, scale: ELO_SCALE, learnerK: ELO_LEARNER_K, itemK: ELO_ITEM_K },
  };
}

export type EloSkipReason =
  | 'duplicate'
  | 'technical_failure'
  | 'empty'
  | 'off_topic'
  | 'contested'
  | 'invalidated'
  | 'after_clarification'
  | 'revision_mismatch'
  | 'prediction_mismatch';

export interface EloPredictionUsedForUpdate {
  readonly sourcePredictionId: string;
  readonly predictedAt: string;
  readonly predictionKind: 'pass_probability';
  readonly predictedValue: number;
  readonly guessingProbability: number;
  readonly learnerRatingAtPrediction: number;
  readonly itemDifficultyAtPrediction: number;
}

export interface EloUpdateInput {
  readonly prediction: EloPrediction;
  readonly evidence: Evidence;
  readonly validity: EvidenceValidity;
  readonly currentTargetRevision: ExerciseItem['targetRevision'];
  readonly updatedAt: string;
  readonly ratingState?: EloRatingState;
  readonly appliedEvidenceIds?: ReadonlySet<string>;
}

export interface EloUpdateResult {
  readonly evidenceId: string;
  readonly prediction: EloPrediction;
  readonly predictionUsedForUpdate: EloPredictionUsedForUpdate | null;
  readonly outcome: Evidence['verdict'];
  readonly observedScore: 0 | 1 | null;
  readonly learnerRatingBefore: number;
  readonly learnerRatingAfter: number;
  readonly learnerDelta: number;
  readonly itemDifficultyBefore: number;
  readonly itemDifficultyAfter: null;
  readonly itemDelta: null;
  readonly parameters: EloParameters;
  readonly eloPolicyVersion: typeof ELO_POLICY_VERSION;
  readonly scoreMappingVersion: typeof ELO_SCORE_MAPPING_VERSION;
  readonly updateStatus: 'applied' | 'skipped' | 'recalculated';
  readonly reason: EloSkipReason | 'evidence_excluded' | null;
  readonly recalculationId: string | null;
  readonly updatedAt: string;
  readonly state: EloRatingState | null;
}

function matchingRatingState(state: EloRatingState | undefined, prediction: EloPrediction): state is EloRatingState {
  return state?.targetId === prediction.targetId
    && String(state.targetRevision) === String(prediction.targetRevision)
    && state.level === prediction.level;
}

function predictionProbability(prediction: EloPrediction, learnerRating: number): number {
  const logistic = 1 / (1 + 10 ** ((prediction.itemDifficultyAtPrediction - learnerRating) / prediction.parameters.scale));
  return prediction.guessingProbability + (1 - prediction.guessingProbability) * logistic;
}

function updateSkipReason(input: EloUpdateInput): EloSkipReason | null {
  const { prediction, evidence } = input;
  if (input.appliedEvidenceIds?.has(evidence.id)) return 'duplicate';
  if (evidence.verdict === 'technical_failure') return 'technical_failure';
  if (evidence.verdict === 'empty') return 'empty';
  if (evidence.verdict === 'off_topic') return 'off_topic';
  if (input.validity !== 'active') return input.validity;
  if (evidence.afterClarification) return 'after_clarification';
  if (evidence.targetRevision !== String(input.currentTargetRevision)
    || String(prediction.targetRevision) !== String(input.currentTargetRevision)) return 'revision_mismatch';
  if (evidence.targetId !== prediction.targetId
    || evidence.targetRevision !== String(prediction.targetRevision)
    || evidence.level !== prediction.level
    || evidence.poolItemId !== prediction.itemId
    || evidence.poolItemVersion !== String(prediction.itemVersion)) return 'prediction_mismatch';
  return null;
}

function calculateEloUpdate(
  input: EloUpdateInput,
  recalculation?: { readonly id: string; readonly reason: 'evidence_excluded' },
  forcedSkipReason?: EloSkipReason,
): EloUpdateResult {
  const { prediction, evidence } = input;
  const skipReason = forcedSkipReason ?? updateSkipReason(input);
  const currentStateMatches = matchingRatingState(input.ratingState, prediction);
  const ratingBefore = currentStateMatches
    ? input.ratingState.rating
    : prediction.learnerRatingAtPrediction;
  const observationsBefore = currentStateMatches
    ? input.ratingState.observations
    : prediction.observationsAtPrediction;
  const predictionUsedForUpdate = skipReason === null
    && ratingBefore !== prediction.learnerRatingAtPrediction
    ? {
      sourcePredictionId: prediction.predictionId,
      predictedAt: input.updatedAt,
      predictionKind: prediction.predictionKind,
      predictedValue: predictionProbability(prediction, ratingBefore),
      guessingProbability: prediction.guessingProbability,
      learnerRatingAtPrediction: ratingBefore,
      itemDifficultyAtPrediction: prediction.itemDifficultyAtPrediction,
    }
    : null;
  const observedScore = skipReason === null ? (evidence.verdict === 'pass' ? 1 : 0) : null;
  const probabilityUsed = predictionUsedForUpdate?.predictedValue ?? prediction.predictedValue;
  const learnerDelta = observedScore === null
    ? 0
    : prediction.parameters.learnerK * (observedScore - probabilityUsed);
  const learnerRatingAfter = ratingBefore + learnerDelta;
  const updateStatus = skipReason !== null ? 'skipped' : recalculation ? 'recalculated' : 'applied';

  return {
    evidenceId: evidence.id,
    prediction,
    predictionUsedForUpdate,
    outcome: evidence.verdict,
    observedScore,
    learnerRatingBefore: ratingBefore,
    learnerRatingAfter,
    learnerDelta,
    itemDifficultyBefore: prediction.itemDifficultyAtPrediction,
    itemDifficultyAfter: null,
    itemDelta: null,
    parameters: { ...prediction.parameters },
    eloPolicyVersion: prediction.policyVersion,
    scoreMappingVersion: prediction.scoreMappingVersion,
    updateStatus,
    reason: skipReason ?? recalculation?.reason ?? null,
    recalculationId: recalculation?.id ?? null,
    updatedAt: input.updatedAt,
    state: skipReason !== null
      ? input.ratingState ?? null
      : {
        targetId: prediction.targetId,
        targetRevision: prediction.targetRevision,
        level: prediction.level,
        rating: learnerRatingAfter,
        observations: observationsBefore + 1,
      },
  };
}
export function applyEloUpdate(input: EloUpdateInput): EloUpdateResult {
  return calculateEloUpdate(input);
}

export interface EloRecalculationObservation {
  readonly prediction: EloPrediction;
  readonly evidence: Evidence;
  readonly validity: EvidenceValidity;
}

export interface EloRecalculationInput {
  readonly recalculationId: string;
  readonly reason: 'evidence_excluded';
  readonly recalculatedAt: string;
  readonly targetId: string;
  readonly targetRevision: ExerciseItem['targetRevision'];
  readonly level: EloLevel;
  readonly observations: readonly EloRecalculationObservation[];
}

export interface EloRecalculationResult {
  readonly recalculationId: string;
  readonly reason: 'evidence_excluded';
  readonly updates: readonly EloUpdateResult[];
  readonly state: EloRatingState;
}

function recalculationScopeSkipReason(
  observation: EloRecalculationObservation,
  input: EloRecalculationInput,
): EloSkipReason | undefined {
  if (observation.evidence.targetRevision !== String(input.targetRevision)
    || String(observation.prediction.targetRevision) !== String(input.targetRevision)) return 'revision_mismatch';
  if (observation.evidence.targetId !== input.targetId
    || observation.prediction.targetId !== input.targetId
    || observation.evidence.level !== input.level
    || observation.prediction.level !== input.level) return 'prediction_mismatch';
  return undefined;
}

export function recalculateElo(input: EloRecalculationInput): EloRecalculationResult {
  let state: EloRatingState = {
    targetId: input.targetId,
    targetRevision: input.targetRevision,
    level: input.level,
    rating: ELO_PRIOR,
    observations: 0,
  };
  const seenEvidenceIds = new Set<string>();
  const observations = [...input.observations].sort((left, right) =>
    left.evidence.answeredAt.localeCompare(right.evidence.answeredAt)
      || left.evidence.sequence - right.evidence.sequence
      || left.evidence.id.localeCompare(right.evidence.id));
  const updates = observations.map((observation) => {
    const scopeSkipReason = recalculationScopeSkipReason(observation, input);
    const update = calculateEloUpdate({
      ...observation,
      currentTargetRevision: input.targetRevision,
      updatedAt: input.recalculatedAt,
      ratingState: state,
      appliedEvidenceIds: seenEvidenceIds,
    }, { id: input.recalculationId, reason: input.reason }, scopeSkipReason);
    seenEvidenceIds.add(observation.evidence.id);
    state = update.state ?? state;
    return update;
  });

  return {
    recalculationId: input.recalculationId,
    reason: input.reason,
    updates,
    state,
  };
}
