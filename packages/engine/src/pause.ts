import { planReviewQueue } from './budget';
import type { BudgetPlan, ReviewQueueCandidate } from './budget';
import type { ReviewPlanProposal, ReviewPlanVersion, StudyActivityFact } from './history';

export const RETURN_PLAN_VERSION = 'return-plan-v1';
const DEFAULT_SIGNIFICANT_PAUSE_HOURS = 48;

export type PauseState = 'first_access' | 'no_pause' | 'significant_pause';

/**
 * How long the learner has been away from effective study, measured in UTC from the last study activity: none is the first access,
 * a significant pause starts strictly beyond the threshold (exactly at it there is none).
 */
export function classifyPause(lastStudyActivityAt: string | null, now: Date, significantPauseHours: number = DEFAULT_SIGNIFICANT_PAUSE_HOURS): PauseState {
  if (!Number.isFinite(significantPauseHours) || significantPauseHours <= 0) {
    throw new RangeError('The significant pause threshold must be a positive number of hours.');
  }
  if (lastStudyActivityAt === null) return 'first_access';
  const last = Date.parse(lastStudyActivityAt);
  if (!Number.isFinite(last) || !Number.isFinite(now.getTime())) {
    throw new RangeError('Pause times must be valid timestamps.');
  }
  return now.getTime() - last > significantPauseHours * 60 * 60 * 1000 ? 'significant_pause' : 'no_pause';
}

type ReturnPlanCommon = {
  readonly calculatedAt: string;
  readonly budgetSeconds: number;
  readonly timeZone: string;
  readonly lastStudyActivity: StudyActivityFact | null;
};

export type ReturnPlanTargetReason = {
  readonly targetId: string;
  readonly reason: 'needs_verification' | 'due';
};

export type ReturnPlanDecision =
  | (ReturnPlanCommon & {
      readonly kind: 'first_access';
      readonly reason: 'no_previous_study';
      readonly event: null;
      readonly plan: null;
      readonly selection: null;
      readonly targetReasons: readonly [];
      readonly replacedPlanIds: readonly [];
    })
  | (ReturnPlanCommon & {
      readonly kind: 'no_pause';
      readonly reason: 'pause_not_significant';
      readonly event: null;
      readonly plan: null;
      readonly selection: null;
      readonly targetReasons: readonly [];
      readonly replacedPlanIds: readonly [];
    })
  | (ReturnPlanCommon & {
      readonly kind: 'return';
      readonly reason: 'significant_pause';
      readonly event: {
        readonly eventId: string;
        readonly type: 'significant_pause_return';
        readonly occurredAt: string;
        readonly referenceActivity: StudyActivityFact;
      };
      readonly plan: ReviewPlanProposal;
      readonly selection: BudgetPlan;
      readonly targetReasons: readonly ReturnPlanTargetReason[];
      readonly replacedPlanIds: readonly string[];
    });

export interface CalculateReturnPlanInput {
  readonly returnEventId: string;
  readonly now: Date;
  readonly lastStudyActivity: StudyActivityFact | null;
  readonly candidates: readonly ReviewQueueCandidate[];
  readonly budgetSeconds: number;
  readonly timeZone?: string;
  readonly currentPlans?: readonly ReviewPlanVersion[];
  /** The instance threshold beyond which a pause is significant; 48 hours by default. */
  readonly significantPauseHours?: number;
}

function copyActivity(activity: StudyActivityFact): StudyActivityFact {
  return { ...activity, targetIds: [...activity.targetIds] };
}

export function calculateReturnPlan(input: CalculateReturnPlanInput): ReturnPlanDecision {
  const nowMilliseconds = input.now.getTime();
  if (!Number.isFinite(nowMilliseconds)) {
    throw new RangeError('Return planning time must be a valid date.');
  }

  const calculatedAt = input.now.toISOString();
  const lastStudyActivity = input.lastStudyActivity === null ? null : copyActivity(input.lastStudyActivity);
  const common: ReturnPlanCommon = {
    calculatedAt,
    budgetSeconds: input.budgetSeconds,
    timeZone: input.timeZone ?? 'UTC',
    lastStudyActivity,
  };

  if (lastStudyActivity === null) {
    return {
      ...common,
      kind: 'first_access',
      reason: 'no_previous_study',
      event: null,
      plan: null,
      selection: null,
      targetReasons: [],
      replacedPlanIds: [],
    };
  }

  if (!Number.isFinite(Date.parse(lastStudyActivity.occurredAt))) {
    throw new RangeError('Last study activity time must be a valid timestamp.');
  }
  if (classifyPause(lastStudyActivity.occurredAt, input.now, input.significantPauseHours) === 'no_pause') {
    return {
      ...common,
      kind: 'no_pause',
      reason: 'pause_not_significant',
      event: null,
      plan: null,
      selection: null,
      targetReasons: [],
      replacedPlanIds: [],
    };
  }

  const referenceActivity = lastStudyActivity;

  const selection = planReviewQueue(input.candidates, input.now, input.budgetSeconds);
  const reasonByTargetId = new Map<string, ReturnPlanTargetReason['reason']>();
  for (const candidate of input.candidates) {
    reasonByTargetId.set(candidate.targetId, candidate.needsVerification ? 'needs_verification' : 'due');
  }
  const targetReasons = selection.selectedIds.map((targetId) => ({
    targetId,
    reason: reasonByTargetId.get(targetId) ?? 'due',
  }));
  const plan: ReviewPlanProposal = {
    reviewId: input.returnEventId,
    planVersion: RETURN_PLAN_VERSION,
    plannedFor: calculatedAt,
    targetIds: selection.selectedIds,
    status: 'proposed',
  };
  const replacedPlanIds = (input.currentPlans ?? [])
    .filter(({ reviewId, status }) => status === 'proposed' && reviewId !== input.returnEventId)
    .map(({ reviewId }) => reviewId);

  return {
    ...common,
    kind: 'return',
    reason: 'significant_pause',
    event: {
      eventId: input.returnEventId,
      type: 'significant_pause_return',
      occurredAt: calculatedAt,
      referenceActivity,
    },
    plan,
    selection,
    targetReasons,
    replacedPlanIds,
  };
}
