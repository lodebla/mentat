import type {
  ModelVerificationSnapshot,
  ProviderAttemptSnapshot,
} from '@mentat/contract';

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

export function modelVerificationSnapshot(
  verification: ModelVerificationRecord,
  attempts: readonly ProviderAttemptRecord[],
): ModelVerificationSnapshot {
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
    outcome: verification.outcome as ModelVerificationSnapshot['outcome'],
    interruptedResponse,
  };
}
