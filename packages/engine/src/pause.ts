import { planReviewQueue } from './budget';
import type { BudgetPlan, ReviewQueueCandidate } from './budget';
import type { ReviewPlanProposal, ReviewPlanVersion, StudyActivityFact } from './history';

export const RETURN_PLAN_VERSION = 'return-plan-v1';
const SIGNIFICANT_PAUSE_MILLISECONDS = 48 * 60 * 60 * 1000;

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

  const lastActivityMilliseconds = Date.parse(lastStudyActivity.occurredAt);
  if (!Number.isFinite(lastActivityMilliseconds)) {
    throw new RangeError('Last study activity time must be a valid timestamp.');
  }
  if (nowMilliseconds - lastActivityMilliseconds <= SIGNIFICANT_PAUSE_MILLISECONDS) {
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
