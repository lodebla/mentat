export { fixedClock, systemClock } from './clock';
export type { Clock } from './clock';
export { planWithinBudget } from './budget';
export type { BudgetCandidate, BudgetPlan } from './budget';
export { calculateLearningState } from './progress';
export type {
  AccessGrantedConcession,
  AccessRequest,
  AccessRequestResult,
  ConceptAvailability,
  ConceptAvailabilityProjection,
  ConceptLearnedConcession,
  ConceptProgressProjection,
  EvidenceValidity,
  ExerciseFact,
  ExerciseOutcome,
  LearningFacts,
  LearningInput,
  LearningConcessions,
  LearningResult,
  LearningState,
  MasterySnapshot,
  MemorySnapshot,
  PretestOrientation,
  ProgressParameters,
  PrerequisiteReadiness,
  RelaxedUnlockFact,
  RelaxedUnlockReason,
  RoadmapConcept,
  RoadmapStructure,
  RoadmapTarget,
  StructureBlocker,
  TargetAttemptedConcession,
  TargetCountWarning,
  TargetLearnedConcession,
  TargetProgress,
  TargetProgressProjection,
  TargetRevisionRef,
  TargetStartedConcession,
} from './progress';
export {
  DEFAULT_REPOSITORY_EXCLUSIONS,
  MAX_REPOSITORY_ALIAS_HOPS,
  MAX_REPOSITORY_FILE_BYTES,
  importRepositoryContent,
} from './repository-content';
export type {
  ExcludedRepositoryEntry,
  IncludedRepositoryAlias,
  IncludedRepositoryEntry,
  IncludedRepositoryFile,
  RepositoryContentImportOptions,
  RepositoryContentImportResult,
  RepositoryExclusionReason,
  RepositoryTreeEntry,
} from './repository-content';
export { compareRepositoryCodeRef, validateRepositoryCodeRef } from './repository-references';
export type { CodeRef, CodeRefComparison, CodeRefValidation } from './repository-references';
export {
  CLOSED_SCORER_VERSION,
  ClosedAnswerSchema,
  EXERCISE_ENGINE_VERSION,
  ExerciseItemSchema,
  ReviewerVerdictSchema,
  convertCriteriaToOutcome,
  evaluateReviewerVerdict,
  scoreClosedAnswer,
  validateExerciseItem,
} from './exercises';
export type {
  ClosedAnswer,
  ClosedCorrectionDetail,
  ClosedCorrectionResult,
  CriterionResult,
  ExerciseItem,
  ExerciseItemValidation,
  ExerciseItemValidationOptions,
  ExerciseScoringOutcome,
  ReviewerCorrectionDetail,
  ReviewerEvaluationResult,
  ReviewerFlag,
  ReviewerVerdict,
} from './exercises';
