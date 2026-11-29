import type {
  ModelVerificationSnapshot,
  ProviderAttemptSnapshot,
} from '@mentat/contract';
import { configurationVerificationView, hasScenarioSuite, scenarioResults, type ScenarioRunRecord } from './role-verification';

interface ProviderAttemptRecord {
  readonly providerAttemptId: string;
  readonly workId: string;
  readonly cycleId: string;
  readonly modelConfigId: string;
  readonly attemptNumber: number;
  readonly status: string;
  readonly attemptClass: string | null;
  readonly validation: 'pending' | 'accepted' | 'refused' | null;
  readonly unavailability: string | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly durationMs: number | null;
  readonly firstTokenMs: number | null;
  readonly tokenUsage: Record<string, number> | null;
  readonly costUsd: number | null;
  readonly catalogEstimateUsd: number | null;
  readonly providerReportedUsd: number | null;
  readonly costProvenance: string;
  readonly partialText: string | null;
  readonly partialTextAt: Date | null;
}

interface ModelVerificationRecord {
  readonly verificationId: string;
  readonly workId: string;
  readonly cycleId: string;
  readonly role: string;
  readonly modelConfigId: string;
  readonly projectId: string | null;
  readonly projectAfterSeq: number | null;
  readonly status: string;
  readonly approvedAt: Date;
  readonly acceptedAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly outcome: Record<string, unknown> | null;
  readonly referenceSet: { readonly setId: string; readonly version: number; readonly caseCount: number } | null;
}

export interface ReferenceResult {
  readonly caseId: string;
  readonly category: string;
  readonly humanOutcome: 'pass' | 'partial' | 'fail';
  readonly reviewerOutcome: 'pass' | 'partial' | 'fail' | null;
  /** `pending`: a case still in the set with no result yet. */
  readonly status: 'evaluated' | 'invalid_verdict' | 'unevaluable' | 'unavailable' | 'pending';
  readonly reason?: string | null;
}

/**
 * The Reviewer against the human outcome on each reference case. Once the verification concluded, a case still in the set without a
 * result was not run, and a case missing from both was erased with its material before its run.
 */
export function referenceResultsSnapshot(
  set: { readonly caseCount: number; readonly concluded: boolean },
  results: readonly ReferenceResult[],
): NonNullable<ModelVerificationSnapshot['referenceResults']> {
  const count = (status: ReferenceResult['status']) => results.filter((result) => result.status === status).length;
  return {
    caseCount: set.caseCount,
    evaluatedCases: count('evaluated'),
    matchingOutcomes: results.filter((result) => result.status === 'evaluated' && result.reviewerOutcome === result.humanOutcome).length,
    invalidVerdicts: count('invalid_verdict'),
    unevaluableCases: count('unevaluable'),
    unavailableCases: count('unavailable'),
    notRunCases: set.concluded ? count('pending') : 0,
    erasedCases: set.concluded ? Math.max(0, set.caseCount - results.length) : 0,
    cases: results.map(({ caseId, category, humanOutcome, reviewerOutcome, status, reason }) => ({
      caseId, category, humanOutcome, reviewerOutcome,
      status: status === 'pending' && set.concluded ? 'not_run' as const : status,
      ...(reason ? { reason } : {}),
    })),
  };
}

function tokenUsageSnapshot(usage: Record<string, number> | null): ProviderAttemptSnapshot['usage'] {
  if (!usage) return null;
  return {
    ...(typeof usage.input === 'number' && Number.isInteger(usage.input) ? { input: usage.input } : {}),
    ...(typeof usage.output === 'number' && Number.isInteger(usage.output) ? { output: usage.output } : {}),
    ...(typeof usage.cacheRead === 'number' && Number.isInteger(usage.cacheRead) ? { cacheRead: usage.cacheRead } : {}),
    ...(typeof usage.cacheWrite === 'number' && Number.isInteger(usage.cacheWrite) ? { cacheWrite: usage.cacheWrite } : {}),
    ...(typeof usage.reasoning === 'number' && Number.isInteger(usage.reasoning) ? { reasoning: usage.reasoning } : {}),
  };
}

export function providerAttemptSnapshot(attempt: ProviderAttemptRecord): ProviderAttemptSnapshot {
  return {
    providerAttemptId: attempt.providerAttemptId,
    workId: attempt.workId,
    cycleId: attempt.cycleId,
    modelConfigId: attempt.modelConfigId,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status as ProviderAttemptSnapshot['status'],
    class: attempt.attemptClass as ProviderAttemptSnapshot['class'],
    validation: attempt.validation,
    unavailability: attempt.unavailability as ProviderAttemptSnapshot['unavailability'],
    startedAt: attempt.startedAt.toISOString(),
    completedAt: attempt.completedAt?.toISOString() ?? null,
    durationMs: attempt.durationMs === null ? null : Math.round(attempt.durationMs),
    firstTokenMs: attempt.firstTokenMs === null ? null : Math.round(attempt.firstTokenMs),
    usage: tokenUsageSnapshot(attempt.tokenUsage),
    catalogEstimateUsd: attempt.catalogEstimateUsd,
    providerReportedUsd: attempt.providerReportedUsd,
    cost: { usd: attempt.costUsd, provenance: attempt.costProvenance as ProviderAttemptSnapshot['cost']['provenance'] },
  };
}

const CLASSIFICATIONS: Readonly<Record<string, ModelVerificationSnapshot['classification']>> = {
  passed: 'suitable',
  limited: 'limited',
  unsuitable: 'unsuitable',
};
const CONFIGURATION_STATUS: Readonly<Record<string, string>> = { passed: 'verified', limited: 'limited', unsuitable: 'unsuitable' };

/**
 * The public view of a verification. A role suite stores its classification in `outcome` and its runs apart; a technical check (and
 * every verification stored before T23) keeps the original outcome, and its classification is read from the status.
 */
export function modelVerificationSnapshot(
  verification: ModelVerificationRecord,
  attempts: readonly ProviderAttemptRecord[],
  runs: readonly ScenarioRunRecord[] = [],
  references: readonly ReferenceResult[] = [],
): ModelVerificationSnapshot {
  const role = verification.role as ModelVerificationSnapshot['role'];
  const stored = verification.outcome;
  // The technical check keeps its outcome at the top; the continuity suite (T24) keeps the same checks under `checks`.
  const checks = stored && 'checks' in stored && stored.checks && typeof stored.checks === 'object' ? stored.checks : null;
  const technicalOutcome = (stored && 'result' in stored ? stored : checks) as ModelVerificationSnapshot['outcome'];
  const concluded = CONFIGURATION_STATUS[verification.status];
  const view = concluded ? configurationVerificationView(role, concluded, verification.outcome) : null;
  // A suite that could not run (the isolated artifact check unavailable) says why, without classifying the role.
  const unconcludedReason = !concluded && stored && typeof stored.blockedReason === 'string' && stored.blockedReason ? stored.blockedReason : null;
  const latestAttempt = attempts.at(-1);
  const interruptedResponse =
    (verification.status === 'failed' || verification.status === 'uncertain') &&
    latestAttempt?.partialText &&
    latestAttempt.partialTextAt &&
    latestAttempt.validation !== 'refused'
      ? {
          workId: verification.workId,
          text: latestAttempt.partialText,
          savedAt: latestAttempt.partialTextAt.toISOString(),
        }
      : null;
  return {
    verificationId: verification.verificationId,
    workId: verification.workId,
    cycleId: verification.cycleId,
    role: verification.role as ModelVerificationSnapshot['role'],
    modelConfigId: verification.modelConfigId,
    projectId: verification.projectId,
    afterSeq: verification.projectId === null ? null : verification.projectAfterSeq,
    status: verification.status as ModelVerificationSnapshot['status'],
    approvedAt: verification.approvedAt.toISOString(),
    acceptedAt: verification.acceptedAt.toISOString(),
    startedAt: verification.startedAt?.toISOString() ?? null,
    completedAt: verification.completedAt?.toISOString() ?? null,
    attempts: attempts.map(providerAttemptSnapshot),
    outcome: technicalOutcome,
    classification: CLASSIFICATIONS[verification.status] ?? null,
    blockedReason: view?.blockedReason ?? unconcludedReason,
    failedScenarios: view?.failedScenarios ?? [],
    scenarios: hasScenarioSuite(role) && runs.length > 0 ? scenarioResults(role, runs) : [],
    referenceSet: verification.referenceSet ? { setId: verification.referenceSet.setId, version: verification.referenceSet.version } : null,
    referenceResults: verification.referenceSet
      ? referenceResultsSnapshot({ caseCount: verification.referenceSet.caseCount, concluded: verification.completedAt !== null }, references)
      : null,
    interruptedResponse,
  };
}
