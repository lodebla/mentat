import { DEFAULT_MIN_CALIBRATION_SAMPLE } from './elo-calibration.js';
import type { EloDifficultyBand, EloLevel, EloPrediction, EloUpdateResult } from './elo.js';

/** A rating without observations is the prior; with fewer than the sample a band needs it is still thin. Neither is a measure of mastery. */
export type EloRatingStatus = 'initial_estimate' | 'poorly_observed' | 'observed';

export function eloRatingStatus(observations: number): EloRatingStatus {
  if (observations <= 0) return 'initial_estimate';
  return observations < DEFAULT_MIN_CALIBRATION_SAMPLE ? 'poorly_observed' : 'observed';
}

export type EloAdministrationState = 'pending' | 'applied' | 'skipped' | 'recalculated';

/** What the database holds for one administration: the prediction saved before the answer and the facts that followed it. */
export interface EloAdministrationFact {
  readonly exerciseId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: EloLevel;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly shownAt: string;
  /** Saved with the administration, before the answer. */
  readonly prediction: EloPrediction;
  /** The didactic outcome, when an evidence exists. */
  readonly evidence: { readonly id: string; readonly verdict: string } | null;
  /** The update applied (or skipped) when the answer was evaluated. */
  readonly update: EloUpdateResult | null;
  /** The latest recalculation of the target and level that included this administration. */
  readonly recalculation: { readonly recalculationId: string; readonly reason: string; readonly recalculatedAt: string; readonly update: EloUpdateResult } | null;
}

export interface EloUpdateView {
  readonly state: 'applied' | 'skipped';
  readonly reason?: string;
  readonly eloScore: 0 | 1 | null;
  readonly predictionUsedForUpdate: number | null;
  readonly ratingBefore: number;
  readonly ratingAfter: number;
  readonly delta: number;
}

export interface EloAdministrationRow {
  readonly exerciseId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: EloLevel;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly shownAt: string;
  readonly difficultyBand: EloDifficultyBand;
  /** The band of an item is an initial estimate, not a calibrated difficulty: the item is never updated (`K_item = 0`). */
  readonly itemDifficulty: { readonly estimate: number; readonly calibrated: false; readonly itemAfter: null; readonly itemDelta: null };
  /** The prediction saved before the answer, as it was. */
  readonly originalPrediction: number;
  readonly prediction: {
    readonly predictionId: string;
    readonly predictedAt: string;
    readonly learnerRating: number;
    readonly observations: number;
    readonly guessingProbability: number;
    readonly policyVersion: string;
  };
  readonly grade: string | null;
  readonly eloScore: 0 | 1 | null;
  readonly state: EloAdministrationState;
  readonly reason?: string;
  readonly recalculationId?: string;
  /** Present only when the state at the update differed from the prediction's: the original stays in `originalPrediction`. */
  readonly predictionUsedForUpdate: number | null;
  readonly ratingBefore?: number;
  readonly ratingAfter?: number;
  /** Signed. */
  readonly delta?: number;
  readonly updatedAt?: string;
  /** A recalculation: whether the administration still counts in the rebuilt rating, and why not. */
  readonly recalculationOutcome?: 'recalculated' | 'excluded';
  readonly excludedBecause?: string;
  /** The update first applied, kept beside its recalculation. */
  readonly original?: EloUpdateView;
}

function updateView(update: EloUpdateResult): EloUpdateView {
  return {
    state: update.updateStatus === 'skipped' ? 'skipped' : 'applied',
    ...(update.updateStatus === 'skipped' && update.reason ? { reason: update.reason } : {}),
    eloScore: update.observedScore,
    predictionUsedForUpdate: update.predictionUsedForUpdate?.predictedValue ?? null,
    ratingBefore: update.learnerRatingBefore,
    ratingAfter: update.learnerRatingAfter,
    delta: update.learnerDelta,
  };
}

/** Rebuilds the explanation of one administration from the facts, never from a recomputation of the prediction. */
export function explainEloAdministration(fact: EloAdministrationFact): EloAdministrationRow {
  const { prediction } = fact;
  const shown = fact.recalculation?.update ?? fact.update;
  const common = {
    exerciseId: fact.exerciseId,
    targetId: fact.targetId,
    targetRevision: fact.targetRevision,
    level: fact.level,
    itemId: fact.itemId,
    itemVersion: fact.itemVersion,
    shownAt: fact.shownAt,
    difficultyBand: prediction.difficultyBand,
    itemDifficulty: { estimate: prediction.itemDifficultyAtPrediction, calibrated: false as const, itemAfter: null, itemDelta: null },
    originalPrediction: prediction.predictedValue,
    prediction: {
      predictionId: prediction.predictionId,
      predictedAt: prediction.predictedAt,
      learnerRating: prediction.learnerRatingAtPrediction,
      observations: prediction.observationsAtPrediction,
      guessingProbability: prediction.guessingProbability,
      policyVersion: prediction.policyVersion,
    },
    grade: fact.evidence?.verdict ?? fact.update?.outcome ?? null,
  };
  if (!shown) return { ...common, eloScore: null, state: 'pending', predictionUsedForUpdate: null };
  const figures = {
    eloScore: shown.observedScore,
    predictionUsedForUpdate: shown.predictionUsedForUpdate?.predictedValue ?? null,
    ratingBefore: shown.learnerRatingBefore,
    ratingAfter: shown.learnerRatingAfter,
    delta: shown.learnerDelta,
    updatedAt: shown.updatedAt,
  };
  if (fact.recalculation) {
    const excluded = shown.updateStatus === 'skipped';
    return {
      ...common, ...figures, state: 'recalculated', reason: fact.recalculation.reason, recalculationId: fact.recalculation.recalculationId,
      recalculationOutcome: excluded ? 'excluded' : 'recalculated',
      ...(excluded && shown.reason ? { excludedBecause: shown.reason } : {}),
      ...(fact.update ? { original: updateView(fact.update) } : {}),
    };
  }
  return { ...common, ...figures, state: shown.updateStatus === 'skipped' ? 'skipped' : 'applied', ...(shown.updateStatus === 'skipped' && shown.reason ? { reason: shown.reason } : {}) };
}
