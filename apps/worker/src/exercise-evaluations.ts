import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PgBoss } from 'pg-boss';
import { modelCallLimits } from '../../../packages/instance/src/limits';
import { reviewPlanSettings } from '../../../packages/instance/src/review-settings';
import { Value } from '@sinclair/typebox/value';
import {
  EXERCISE_ENGINE_VERSION,
  UNSTAMPED_REVIEWER_PROMPT_VERSION,
  classifyProviderAttempt,
  costOfInvocation,
  decideNextInvocation,
  evaluateReviewerVerdict,
  scoreClosedAnswer,
  reviewerVersionOf,
  waitAfterRejection,
  type CatalogPrice,
  type ProviderObservation,
} from '@mentat/engine';
import {
  accountNow,
  acquireEvaluationLease,
  claimWorkForQueue,
  commitEvaluation,
  createEvaluationAttempt,
  exerciseEvaluationQueue,
  failEvaluation,
  getModelConfiguration,
  getCurrentProviderDisclosure,
  listActiveModelConfigurations,
  listEvaluationAttempts,
  pendingEvaluationWorks,
  pinEvaluationReviewer,
  publishReviewPlanFacts,
  recordEvaluationConfigurationError,
  recordEvaluationRejections,
  recordProviderAttemptReceived,
  recordProviderAttemptRequestCapabilities,
  recoverRunningEvaluations,
  recoverOrphanedEvaluationClaims,
  updateProviderAttempt,
  updateProviderAttemptValidation,
  takeProviderSimulation,
  type DatabaseConnection,
  type EvaluationFailureReason,
  type EvaluationJob,
  type EvaluationResult,
  type ProviderAttemptRecord,
} from '@mentat/db';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import {
  createPiModelSession,
  invokePiAi,
  PiAiInvocationError,
  REVIEWER_SYSTEM_PROMPT,
  REVIEWER_VERDICT_TOOL,
  REVIEWER_VERDICT_TOOL_NAME,
  reviewerExercisePrompt,
  reviewerPromptVersion,
  reviewerUserMessage,
  simulatedProviderFetch,
} from '@mentat/llm';
import {
  cycleAttempts,
  configurationUnavailability,
  failureMessage,
  observationForError,
  readProviderSecrets,
  storedUsage,
  usageForCost,
  type ProviderVerificationWorkInput,
  type WorkerCredentialVault,
} from './provider-verifications';

const EVALUATION_POLICY_VERSION = 'assessment-commit-v1';

export interface ExerciseEvaluationWorkerInput extends Pick<ProviderVerificationWorkInput, 'oauth' | 'fetch'> {
  readonly database: DatabaseConnection;
  readonly boss: PgBoss;
  readonly vault: WorkerCredentialVault;
  readonly now: () => Date;
}

type Answer = EvaluationJob['answer'];

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The single `submit_verdict` call of a stored provider message, with its arguments, or null. */
function verdictArguments(message: unknown): unknown {
  const content = record(message)?.content;
  if (!Array.isArray(content)) return null;
  const toolCalls = content.filter((entry) => record(entry)?.type === 'toolCall');
  if (toolCalls.length !== 1) return null;
  const call = record(toolCalls[0]);
  if (call?.name !== REVIEWER_VERDICT_TOOL_NAME) return null;
  if (typeof call.arguments === 'string') {
    try {
      return JSON.parse(call.arguments) as unknown;
    } catch {
      return null;
    }
  }
  return call.arguments ?? null;
}

function reviewerResult(job: EvaluationJob, message: unknown, modelConfigId: string): EvaluationResult | null {
  const answer = job.answer;
  if (answer.kind !== 'answer' || typeof answer.response.text !== 'string') return null;
  const savedVersion = record(message)?.reviewerVersion;
  const reviewerVersion = typeof savedVersion === 'string' ? savedVersion : reviewerVersionOf(UNSTAMPED_REVIEWER_PROMPT_VERSION, modelConfigId);
  const evaluated = evaluateReviewerVerdict(job.item, answer.response.text, verdictArguments(message), reviewerVersion, job.completes?.keptCriterionIds);
  if (evaluated.status !== 'scored') return null;
  return {
    outcome: evaluated.outcome,
    criteria: evaluated.criteria,
    detail: { ...evaluated.detail },
    reviewerVersion: evaluated.reviewerVersion,
    closedScorerVersion: null,
    engineVersion: evaluated.engineVersion,
    policyVersion: EVALUATION_POLICY_VERSION,
  };
}

function deterministicResult(job: EvaluationJob): EvaluationResult | EvaluationFailureReason {
  const { answer } = job;
  if (answer.kind === 'dont_know') {
    // «Non lo so» is a deterministic `fail` on the same transaction boundary as any correction.
    return {
      outcome: 'fail',
      criteria: [],
      detail: { reason: 'dont_know' },
      reviewerVersion: null,
      closedScorerVersion: null,
      engineVersion: EXERCISE_ENGINE_VERSION,
      policyVersion: EVALUATION_POLICY_VERSION,
    };
  }
  const scored = scoreClosedAnswer(job.item, answer.response);
  if (scored.status !== 'scored') return 'invalid_item';
  return {
    outcome: scored.outcome,
    criteria: scored.criteria,
    detail: { ...scored.detail },
    reviewerVersion: null,
    closedScorerVersion: scored.closedScorerVersion,
    engineVersion: scored.engineVersion,
    policyVersion: EVALUATION_POLICY_VERSION,
  };
}

interface OpenExerciseItem {
  readonly type: 'open_short';
  readonly prompt: string;
  readonly artifacts?: readonly { readonly type: string; readonly goal: string; readonly source?: string; readonly semanticSummary?: string }[];
  readonly codeExcerpts?: readonly { readonly path: string; readonly startLine: number; readonly endLine: number; readonly content: string }[];
  readonly referenceAnswer: string;
  readonly evaluation: { readonly criteria: readonly { readonly id: string; readonly text: string }[] };
}

function isOpenItem(item: unknown): item is OpenExerciseItem {
  return record(item)?.type === 'open_short';
}

async function finishWith(input: ExerciseEvaluationWorkerInput, job: EvaluationJob, outcome: EvaluationResult | EvaluationFailureReason): Promise<void> {
  if (typeof outcome === 'string') {
    await failEvaluation(input.database.pool, job.lease, outcome, input.now());
    return;
  }
  // I23: the evidence, the memory and the plan are the learner's: they take the time of the account (its test clock, if it has one).
  const now = await accountNow(input.database.pool, job.lease.accountId, input.now());
  // V09: the commit also distributes the other reviews of a return's graded sample; its facts follow, after the return's own. A failure
  // here loses nothing: the next read of the plan publishes them.
  const committed = await commitEvaluation(input.database.pool, job, outcome, now, reviewPlanSettings());
  if (committed.status === 'committed') {
    await publishReviewPlanFacts(input.database.pool, job.lease.accountId, now)
      .catch((error: unknown) => console.error('Review plan facts after an evaluation commit are left to the next read of the plan:', error));
  }
}

async function evaluate(input: ExerciseEvaluationWorkerInput, job: EvaluationJob): Promise<void> {
  if (job.answer.kind === 'dont_know' || !isOpenItem(job.item)) {
    await finishWith(input, job, deterministicResult(job));
    return;
  }
  await finishWith(input, job, await runReviewerCycle(input, job, job.item));
}

async function runReviewerCycle(
  input: ExerciseEvaluationWorkerInput,
  job: EvaluationJob,
  item: OpenExerciseItem,
): Promise<EvaluationResult | EvaluationFailureReason> {
  const { database } = input;
  const { lease } = job;
  const answer = job.answer as Extract<Answer, { kind: 'answer' }>;
  const learnerAnswer = typeof answer.response.text === 'string' ? answer.response.text : '';
  if (!job.targetStatement) return 'invalid_item';

  const current = (await listActiveModelConfigurations(database.pool)).find(({ role }) => role === 'reviewer');
  const pinnedId = await pinEvaluationReviewer(
    database.pool, lease.runId, current && current.verificationStatus !== 'unsuitable' ? current.modelConfigId : null,
  );
  const active = pinnedId ? await getModelConfiguration(database.pool, 'reviewer', pinnedId) : null;
  if (!active) return 'misconfigured';
  const reviewerVersion = reviewerVersionOf(reviewerPromptVersion(), active.modelConfigId);

  const configurationFailure = async (error: unknown): Promise<EvaluationFailureReason> => {
    const message = failureMessage(error);
    const unavailability = configurationUnavailability(error);
    await recordEvaluationConfigurationError(database.pool, {
      providerAttemptId: randomUUID(),
      lease,
      modelConfigId: active.modelConfigId,
      role: 'reviewer',
      attemptNumber: (await listEvaluationAttempts(database.pool, lease.runId)).length + 1,
      unavailability,
      message,
      now: input.now(),
    });
    return unavailability;
  };


  const userMessage = reviewerUserMessage({
    target: job.targetStatement,
    prompt: reviewerExercisePrompt(item),
    referenceAnswer: item.referenceAnswer,
    criteria: item.evaluation.criteria.filter(({ id }) => !job.completes?.keptCriterionIds.includes(id)).map(({ id, text }) => ({ id, text })),
    learnerAnswer,
    ...(job.completes?.earlierAnswers.length ? { earlierAnswer: job.completes.earlierAnswers.join('\n\n') } : {}),
  });
  let consecutiveRejections = job.consecutiveRejections;
  let waitedMs = job.waitedMs;
  let rejectionStartedAt: number | undefined;
  const previouslyWaitedMs = job.waitedMs;
  const stillOwned = async (): Promise<boolean> => {
    const current = await database.pool.query(
      `SELECT 1 FROM work_items WHERE id = $1 AND status = 'running' AND lease_token = $2 AND cycle_id = $3`,
      [lease.workId, lease.token, lease.runId],
    );
    return current.rowCount === 1;
  };

  while (true) {
    if (!await stillOwned()) return 'interrupted';
    const attempts = await listEvaluationAttempts(database.pool, lease.runId);
    const decision = decideNextInvocation('reviewer', cycleAttempts(attempts));
    if (decision.action === 'stop') {
      if (decision.reason === 'completed') {
        // Validation already accepted a stored output before the crash: recommit it, never call again.
        const accepted = attempts.at(-1);
        const result = accepted ? reviewerResult(job, accepted.rawOutput, active.modelConfigId) : null;
        return result ?? 'interrupted';
      }
      if (decision.reason === 'configuration_error') {
        const reason = decision.unavailability;
        return reason === 'provider_busy' || reason === 'quota_exhausted' || !reason ? 'misconfigured' : reason;
      }
      if (decision.reason === 'quota_exhausted') return 'quota_exhausted';
      if (decision.reason === 'interrupted') return 'interrupted';
      return 'limit_reached';
    }
    if (decision.action === 'resume_validation') {
      const received = attempts.at(-1);
      if (!received) return 'interrupted';
      const result = await validateReceived(database, job, received, active.modelConfigId);
      if (result) return result;
      continue;
    }
    let configuration: ModelConfigurationRequest;
    try {
      const candidate = {
        role: active.role,
        provider: active.provider,
        api: active.api,
        accessMode: active.accessMode,
        model: active.model,
        endpointCredentialId: active.endpointCredentialId,
        apiKeyCredentialId: active.apiKeyCredentialId,
        parameters: active.parameters,
      };
      if (!Value.Check(ModelConfigurationRequestSchema, candidate)) throw new TypeError('Persisted model configuration is invalid.');
      configuration = candidate as ModelConfigurationRequest;
    } catch (error) {
      return configurationFailure(error);
    }
    // Keep the selected configuration and its endpoint stable until the request
    // has finished; an administrator cannot redirect it after authorization.
    const disclosureLock = await database.pool.connect();
    try {
      await disclosureLock.query('BEGIN');
      const disclosure = await getCurrentProviderDisclosure(disclosureLock, 'reviewer', true);
      if (!disclosure || disclosure.modelConfigId !== active.modelConfigId) {
        await disclosureLock.query('ROLLBACK');
        disclosureLock.release();
        return 'misconfigured';
      }
    } catch (error) {
      await disclosureLock.query('ROLLBACK').catch(() => undefined);
      disclosureLock.release();
      return configurationFailure(error);
    }

    const providerAttemptId = randomUUID();
    let attemptCreated = false;
    let catalogPrice: CatalogPrice | undefined;
    const invoke = async (lockedOwnerAccountId?: string) => {
      const secrets = await readProviderSecrets(input.vault, configuration, lease.accountId, input.now, input.oauth, lockedOwnerAccountId);
      const session = createPiModelSession({ configuration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
      catalogPrice = session.catalogPrice;
      await createEvaluationAttempt(database.pool, {
        providerAttemptId, lease, modelConfigId: active.modelConfigId, role: 'reviewer',
        attemptNumber: attempts.length + 1, startedAt: input.now(),
      });
      attemptCreated = true;
      // I21: a QA simulation armed on a test account replaces the provider call; the invocation then follows the path of the real outcome.
      const simulated = await takeProviderSimulation(database.pool, { projectId: lease.projectId, role: 'reviewer', providerAttemptId, now: input.now() });
      const response = await invokePiAi({
        ...session,
        input: userMessage,
        fetch: simulated ? simulatedProviderFetch(simulated) : input.fetch,
        systemPrompt: REVIEWER_SYSTEM_PROMPT,
        tools: [REVIEWER_VERDICT_TOOL],
        ...modelCallLimits(),
        now: input.now,
        onPayload: async (payload, model) => {
          const requestPayload = session.onPayload(payload, model);
          await recordProviderAttemptRequestCapabilities(database.pool, providerAttemptId, session.capabilities);
          return requestPayload;
        },
      });
      return { response, session };
    };
    // The ChatGPT link that serves the call stays locked for the whole invocation: the learner's own, or the administrator's (SHARE).
    const invokeLocked = async () => {
      const linkOwner = configuration.accessMode === 'subscription' ? await input.vault.oauthCredentialOwner(lease.accountId, 'openai') : null;
      return linkOwner ? input.vault.withPersonalOAuthLock(linkOwner, () => invoke(linkOwner)) : invoke();
    };
    try {
      const { response, session } = await invokeLocked().finally(async () => {
        await disclosureLock.query('ROLLBACK').catch(() => undefined);
        disclosureLock.release();
      });
      const usage = usageForCost(response.observedUsage);
      const estimate = costOfInvocation({
        attemptClass: 'received',
        accessMode: configuration.accessMode,
        ...(usage ? { usage } : {}),
        ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}),
      });
      const cost = response.providerReportedUsd === undefined ? estimate : costOfInvocation({
        attemptClass: 'received',
        accessMode: configuration.accessMode,
        providerReportedUsd: response.providerReportedUsd,
      });
      // The raw output is persisted BEFORE validation, so a redelivery resumes without a new call.
      await recordProviderAttemptReceived(database.pool, {
        providerAttemptId,
        rawOutput: { ...response.message, reviewerVersion },
        tokenUsage: storedUsage(response.observedUsage),
        costUsd: cost.usd,
        catalogEstimateUsd: estimate.usd,
        providerReportedUsd: response.providerReportedUsd ?? null,
        costProvenance: cost.provenance,
        completedAt: input.now(),
        durationMs: Math.round(response.durationMs),
        firstTokenMs: response.firstTokenMs === undefined ? null : Math.round(response.firstTokenMs),
        providerStatus: response.response?.status ?? null,
      });
      if (consecutiveRejections !== 0) {
        consecutiveRejections = 0;
        await recordEvaluationRejections(database.pool, lease.runId, 0, waitedMs);
      }
    } catch (error) {
      if (!await stillOwned()) return 'interrupted';
      if (attemptCreated && !(error instanceof PiAiInvocationError)) throw error;
      if (!attemptCreated) return configurationFailure(error);
      const observation: ProviderObservation = observationForError(error);
      const classification = classifyProviderAttempt(observation);
      const status = error instanceof PiAiInvocationError ? error.status ?? null : null;
      const retryAfterMs = error instanceof PiAiInvocationError ? error.retryAfterMs ?? null : null;
      const observed = error instanceof PiAiInvocationError ? error.observedUsage : undefined;
      const reported = error instanceof PiAiInvocationError ? error.providerReportedUsd : undefined;
      const usage = usageForCost(observed);
      const estimate = costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, ...(usage ? { usage } : {}), ...(catalogPrice ? { catalogPrice } : {}) });
      const cost = reported === undefined ? estimate : costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, providerReportedUsd: reported });
      await updateProviderAttempt(database.pool, {
        providerAttemptId,
        attemptClass: classification.class,
        cause: classification.cause ?? null, stopReason: classification.stopReason ?? null,
        unavailability: classification.unavailability ?? null,
        providerStatus: status,
        retryAfterMs,
        errorMessage: failureMessage(error),
        costUsd: cost.usd,
        tokenUsage: storedUsage(observed),
        catalogEstimateUsd: estimate.usd,
        providerReportedUsd: reported ?? null,
        costProvenance: cost.provenance,
        completedAt: input.now(),
        durationMs: error instanceof PiAiInvocationError ? Math.round(error.durationMs ?? 0) : 0,
        firstTokenMs: error instanceof PiAiInvocationError && error.firstTokenMs !== undefined ? Math.round(error.firstTokenMs) : null,
      });
      if (classification.class === 'rejected' && classification.unavailability === 'provider_busy') {
        consecutiveRejections += 1;
        rejectionStartedAt ??= performance.now();
        waitedMs = Math.max(waitedMs, previouslyWaitedMs + Math.floor(performance.now() - rejectionStartedAt));
        const wait = waitAfterRejection({
          mode: 'interactive',
          consecutiveRejections,
          waitedMs,
          ...(retryAfterMs === null ? {} : { retryAfterMs }),
        });
        if (wait.action !== 'wait') {
          await recordEvaluationRejections(database.pool, lease.runId, consecutiveRejections, waitedMs);
          return 'provider_busy';
        }
        waitedMs += wait.waitMs;
        await recordEvaluationRejections(database.pool, lease.runId, consecutiveRejections, waitedMs, new Date(input.now().getTime() + wait.waitMs));
        await delay(wait.waitMs);
      } else if (consecutiveRejections !== 0) {
        consecutiveRejections = 0;
        await recordEvaluationRejections(database.pool, lease.runId, 0, waitedMs);
      }
    }
  }
}


async function validateReceived(
  database: DatabaseConnection,
  job: EvaluationJob,
  attempt: ProviderAttemptRecord,
  modelConfigId: string,
): Promise<EvaluationResult | null> {
  const result = reviewerResult(job, attempt.rawOutput, modelConfigId);
  if (attempt.validation === 'pending') {
    await updateProviderAttemptValidation(database.pool, attempt.providerAttemptId, result ? 'accepted' : 'refused');
  }
  return result;
}

export async function processExerciseEvaluation(input: ExerciseEvaluationWorkerInput, workId: string): Promise<void> {
  // Every acquisition renews the possession token; a redelivery after the commit finds nothing to do.
  const job = await acquireEvaluationLease(input.database.pool, workId, input.now());
  if (!job) return;
  try {
    await evaluate(input, job);
  } catch (error) {
    // The work stays `running`; worker recovery or an explicit retry picks it up. Nothing partial exists.
    console.error('Exercise evaluation stopped before its commit:', error);
  }
}

export async function dispatchPendingEvaluations(input: ExerciseEvaluationWorkerInput): Promise<void> {
  // A worker can die at any time, also after another one finished its own recovery: the owner's death is rechecked on every pass.
  await recoverRunningEvaluations(input.database.pool, input.now(), 'dead_owner');
  for (const workId of await pendingEvaluationWorks(input.database.pool)) {
    await claimWorkForQueue(input.database.pool, workId, input.now(), (client) =>
      input.boss.send(exerciseEvaluationQueue, { workId }, {
        id: randomUUID(), retryLimit: 0, priority: 1,
        db: { executeSql: (text, values) => client.query(text, values) },
      }));
  }
}

export async function startExerciseEvaluationDispatch(input: ExerciseEvaluationWorkerInput): Promise<void> {
  await recoverRunningEvaluations(input.database.pool, input.now());
  await recoverOrphanedEvaluationClaims(input.database.pool);
  await dispatchPendingEvaluations(input);
}


