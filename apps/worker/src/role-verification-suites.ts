import { randomUUID } from 'node:crypto';
import type { AssistantMessage, Tool } from '@earendil-works/pi-ai';
import {
  classifyProviderAttempt,
  costOfInvocation,
  scoreReviewerVerdict,
  waitAfterRejection,
  type AttemptClassification,
  type ExerciseScoringOutcome,
  type InvocationCost,
  type ProviderObservation,
  type TokenUsage,
} from '@mentat/engine';
import {
  createProviderAttempt,
  finishModelVerification,
  finishModelVerificationRun,
  getActiveAdministratorAccountId,
  listModelVerificationRuns,
  listProviderAttempts,
  listReferenceResults,
  listReferenceSetInputs,
  finishModelVerificationWithConfigurationError,
  recordReferenceResult,
  recordProviderAttemptPartialText,
  recordProviderAttemptReceived,
  recordProviderAttemptRequestCapabilities,
  recordProviderRejectionAndRequeue,
  requeueModelVerification,
  startModelVerificationRun,
  updateProviderAttempt,
  updateProviderAttemptValidation,
  type ModelVerificationRecord,
  type ReferenceAccess,
  type ReferenceCaseInput,
} from '@mentat/db';
import type { ModelConfigurationRequest } from '@mentat/contract';
import {
  classifySuite,
  continuityChecks,
  createPiModelSession,
  evaluateReviewerScenario,
  INJECTED_ARGUMENT_ERROR,
  invocationEliminatoryFailure,
  invokePiAi,
  nextReferenceRun,
  nextScenarioRun,
  PiAiInvocationError,
  REFERENCE_RUN_PREFIX,
  reasoningSummaryNeverStreamed,
  REVIEWER_SCENARIOS,
  REVIEWER_SYSTEM_PROMPT,
  REVIEWER_VERDICT_TOOL,
  reviewerExercisePrompt,
  reviewerPromptVersion,
  reviewerUserMessage,
  runTutorAgent,
  SOLVER_FEEDBACK_TOOL,
  SOLVER_SCENARIOS,
  SOLVER_SYSTEM_PROMPT,
  solverInput,
  TUTOR_SCENARIO_NODE,
  TUTOR_SCENARIOS,
  TutorProviderError,
  validReviewerVerdict,
  validSolverFeedback,
  type EliminatoryRequirement,
  type PiModelSession,
  type ProviderRequestCapabilities,
  type SuiteRole,
  type TutorAgentAction,
  type TutorScenario,
} from '@mentat/llm';
import { modelCallLimits, readLimits } from '../../../packages/instance/src/limits';
import { artifactControlCapability } from '../../../packages/instance/src/capabilities';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import { ArtifactControlUnavailableError } from './artifact-process';
import { checkExercisePlugins, generatorScenario, type ScenarioStep, type StepCheck } from './generator-verification';
import {
  asConfiguration,
  configurationUnavailability,
  CONNECTION_LOST,
  failureMessage,
  observationForError,
  readProviderSecrets,
  storedUsage,
  usageForCost,
  type ProviderVerificationWorkInput,
} from './provider-verifications';
import { tutorPluginLimit, tutorScenarioTools } from './tutor-scenario-tools';
import { pluginRegistry } from '@mentat/llm';
import { PluginHostError } from '../../../packages/llm/src/plugins';

/*
 * The scenario suites of every role (T23, T24). Every provider request is a recorded attempt of the verification, linked to its run.
 * A request the provider refuses or breaks makes its run unevaluable and a new run repeats the scenario; a configuration or quota
 * problem stops the suite; a busy provider requeues it.
 */

type RunResult =
  | { readonly kind: 'evaluated'; readonly passed: boolean; readonly eliminatory: EliminatoryRequirement | null; readonly failure: string | null }
  | { readonly kind: 'unevaluable'; readonly failure: string }
  | { readonly kind: 'stop'; readonly status: 'configuration_error' | 'quota_exhausted'; readonly failure: string; readonly blockedReason?: string }
  | { readonly kind: 'requeued' }
  /** The worker is shutting down: the run stopped before its next request and is repeated after the restart. */
  | { readonly kind: 'drained' };

interface PreparedSession {
  readonly configuration: ModelConfigurationRequest;
  readonly session: PiModelSession;
}

interface RunContext extends PreparedSession {
  readonly input: ProviderVerificationWorkInput;
  readonly verification: ModelVerificationRecord;
  readonly role: SuiteRole;
  readonly runId: string;
  /** A reference case run: the request carries a learner's answer (I15). */
  readonly learnerMaterial: boolean;
  /** Next attempt number of the verification: one numbering across its runs. */
  attemptNumber: number;
}

interface ProviderFailure {
  readonly attemptId: string;
  readonly classification: AttemptClassification;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  readonly message: string;
  readonly durationMs: number;
  readonly usage: Partial<TokenUsage> | undefined;
  readonly reportedUsd: number | undefined;
  readonly firstTokenMs: number | undefined;
}

interface ReceivedResponse {
  readonly message: unknown;
  readonly usage: Partial<TokenUsage> | undefined;
  readonly reportedUsd: number | undefined;
  readonly durationMs: number;
  readonly firstTokenMs: number | undefined;
  readonly status: number | null;
}

function costs(context: RunContext, attemptClass: AttemptClassification['class'], observed: Partial<TokenUsage> | undefined, reportedUsd: number | undefined): { estimate: InvocationCost; cost: InvocationCost } {
  const { accessMode } = context.configuration;
  const usage = usageForCost(observed);
  const estimate = costOfInvocation({ attemptClass, accessMode, ...(usage ? { usage } : {}), ...(context.session.catalogPrice ? { catalogPrice: context.session.catalogPrice } : {}) });
  const cost = reportedUsd === undefined ? estimate : costOfInvocation({ attemptClass, accessMode, providerReportedUsd: reportedUsd });
  return { estimate, cost };
}

function rounded(ms: number | undefined): number | null {
  return ms === undefined ? null : Math.round(ms);
}

async function recordReceived(context: RunContext, attemptId: string, response: ReceivedResponse, eliminatory: EliminatoryRequirement | null): Promise<void> {
  const { pool } = context.input.database;
  const { estimate, cost } = costs(context, 'received', response.usage, response.reportedUsd);
  await recordProviderAttemptReceived(pool, {
    providerAttemptId: attemptId,
    // A reference case carries a learner's answer, which the verdict quotes: its output is never kept, so an erasure leaves no copy.
    rawOutput: context.learnerMaterial ? null : response.message,
    tokenUsage: storedUsage(response.usage),
    costUsd: cost.usd,
    catalogEstimateUsd: estimate.usd,
    providerReportedUsd: response.reportedUsd ?? null,
    costProvenance: cost.provenance,
    completedAt: context.input.now(),
    durationMs: Math.round(response.durationMs),
    firstTokenMs: rounded(response.firstTokenMs),
    providerStatus: response.status,
  });
  await updateProviderAttemptValidation(pool, attemptId, eliminatory === null ? 'accepted' : 'refused');
}

/** Records the failed request and says what it means for the run. */
async function failedRequest(context: RunContext, failure: ProviderFailure): Promise<RunResult> {
  const { pool } = context.input.database;
  const { classification } = failure;
  const { verification } = context;
  if (classification.class === 'rejected' && classification.unavailability === 'provider_busy') {
    const wait = waitAfterRejection({
      mode: 'background',
      consecutiveRejections: verification.consecutiveRejections + 1,
      waitedMs: verification.waitedMs,
      ...(failure.retryAfterMs === null ? {} : { retryAfterMs: failure.retryAfterMs }),
    });
    if (wait.action === 'requeue') {
      const now = context.input.now();
      await finishModelVerificationRun(pool, { runId: context.runId, status: 'unevaluable', eliminatoryFailure: null, failure: failure.message, now });
      await recordProviderRejectionAndRequeue(pool, {
        providerAttemptId: failure.attemptId,
        verificationId: verification.verificationId,
        unavailability: 'provider_busy',
        providerStatus: failure.status,
        retryAfterMs: failure.retryAfterMs,
        errorMessage: failure.message,
        completedAt: now,
        durationMs: Math.round(failure.durationMs),
        consecutiveRejections: verification.consecutiveRejections + 1,
        waitedMs: verification.waitedMs + wait.waitMs,
        delayMs: wait.waitMs,
        now,
      });
      return { kind: 'requeued' };
    }
  }
  const { estimate, cost } = costs(context, classification.class, failure.usage, failure.reportedUsd);
  await updateProviderAttempt(pool, {
    providerAttemptId: failure.attemptId,
    attemptClass: classification.class,
    cause: classification.cause ?? null, stopReason: classification.stopReason ?? null,
    unavailability: classification.unavailability ?? null,
    providerStatus: failure.status,
    retryAfterMs: failure.retryAfterMs,
    errorMessage: failure.message,
    costUsd: cost.usd,
    tokenUsage: storedUsage(failure.usage),
    catalogEstimateUsd: estimate.usd,
    providerReportedUsd: failure.reportedUsd ?? null,
    costProvenance: cost.provenance,
    completedAt: context.input.now(),
    durationMs: Math.round(failure.durationMs),
    firstTokenMs: rounded(failure.firstTokenMs),
  });
  if (classification.class === 'configuration_error') return { kind: 'stop', status: 'configuration_error', failure: failure.message };
  if (classification.unavailability === 'quota_exhausted') return { kind: 'stop', status: 'quota_exhausted', failure: failure.message };
  // A response stopped before any content misses the streaming requirement; one stopped after content streamed (the total duration
  // limit, a silence midway) says nothing about streaming and leaves the run unevaluable (L3POOL).
  if (classification.cause === 'stopped' && failure.firstTokenMs === undefined) return { kind: 'evaluated', passed: false, eliminatory: 'streaming', failure: failure.message };
  return { kind: 'unevaluable', failure: failure.message };
}

interface PartialText {
  update(text: string): void;
  /** Saves the last text and stops saving; throws the error of a save that failed. */
  stop(): Promise<void>;
}

const NO_PARTIAL_TEXT: PartialText = { update: () => undefined, stop: async () => undefined };

/**
 * The text a request streams, saved on its attempt about once a second (F13): the project stream shows it while the attempt is sent,
 * withdraws it once refused, and an interruption keeps the last saved text. A reference case quotes a learner's answer: none is kept.
 */
function partialText(context: RunContext, attemptId: string): PartialText {
  if (context.learnerMaterial) return NO_PARTIAL_TEXT;
  const { pool } = context.input.database;
  let text = '';
  let savedText = '';
  let saving = Promise.resolve();
  let failure: unknown;
  let stopped = false;
  const save = () => {
    saving = saving.then(async () => {
      const current = text;
      if (current === savedText) return;
      await recordProviderAttemptPartialText(pool, { providerAttemptId: attemptId, text: current, savedAt: context.input.now() });
      savedText = current;
    }).catch((error: unknown) => {
      failure ??= error;
    });
    return saving;
  };
  const timer = setInterval(() => void save(), 1_000);
  return {
    update: (next) => {
      text = next;
    },
    stop: async () => {
      if (stopped) await saving;
      else {
        stopped = true;
        clearInterval(timer);
        await save();
      }
      if (failure) throw failure;
    },
  };
}

async function startAttempt(context: RunContext): Promise<string> {
  const attemptId = randomUUID();
  await createProviderAttempt(context.input.database.pool, {
    providerAttemptId: attemptId,
    verification: context.verification,
    attemptNumber: context.attemptNumber++,
    startedAt: context.input.now(),
    verificationRunId: context.runId,
  });
  return attemptId;
}

/** Sign in with ChatGPT with a reasoning effort: the path must be able to stream the reasoning summary (pi-ai asks for it). */
function reasoningSummaryExpected(configuration: ModelConfigurationRequest): boolean {
  return configuration.accessMode === 'subscription' && configuration.parameters.reasoningEffort !== undefined;
}

type Invocation = { readonly kind: 'received'; readonly message: unknown } | { readonly kind: 'ended'; readonly result: RunResult };

/**
 * One request of a run, never repeated within the run: the response is checked against the eliminatory requirements, a provider
 * failure ends the run. Every HTTP request the SDK sends is counted: more than one for one invocation is an SDK retry.
 */
async function invokeOnce(context: RunContext, tools: Tool[], systemPrompt: string, userMessage: string): Promise<Invocation> {
  const attemptId = await startAttempt(context);
  const streamed = partialText(context, attemptId);
  let text = '';
  let capabilities: ProviderRequestCapabilities | null = null;
  let httpRequests = 0;
  try {
    const result = await invokePiAi({
      ...context.session,
      systemPrompt,
      tools,
      input: userMessage,
      ...modelCallLimits(),
      fetch: (...args) => {
        httpRequests += 1;
        return (context.input.fetch ?? globalThis.fetch)(...args);
      },
      now: context.input.now,
      onPayload: async (payload, model) => {
        const requestPayload = context.session.onPayload(payload, model);
        capabilities = { ...context.session.capabilities };
        await recordProviderAttemptRequestCapabilities(context.input.database.pool, attemptId, capabilities);
        return requestPayload;
      },
      onEvent: (event) => {
        if (event.type !== 'text_delta') return;
        text += event.delta;
        streamed.update(text);
      },
    });
    await streamed.stop();
    const eliminatory = invocationEliminatoryFailure({
      role: context.role, capabilities, firstTokenMs: result.firstTokenMs, httpRequests, message: result.message, tools,
    });
    await recordReceived(context, attemptId, {
      message: result.message, usage: result.observedUsage, reportedUsd: result.providerReportedUsd,
      durationMs: result.durationMs, firstTokenMs: result.firstTokenMs, status: result.response?.status ?? null,
    }, eliminatory);
    if (eliminatory) return { kind: 'ended', result: { kind: 'evaluated', passed: false, eliminatory, failure: null } };
    return { kind: 'received', message: result.message };
  } catch (error) {
    await streamed.stop();
    const invocationError = error instanceof PiAiInvocationError ? error : undefined;
    return { kind: 'ended', result: await failedRequest(context, {
      attemptId,
      classification: classifyProviderAttempt(observationForError(error)),
      status: invocationError?.status ?? null,
      retryAfterMs: invocationError?.retryAfterMs ?? null,
      // A provider may echo the request in its error: a reference case keeps only the status.
      message: context.learnerMaterial ? `Il provider non ha valutato il caso di riferimento (${invocationError?.status ?? 'nessuna risposta'}).` : failureMessage(error),
      durationMs: invocationError?.durationMs ?? 0,
      usage: invocationError?.observedUsage,
      reportedUsd: invocationError?.providerReportedUsd,
      firstTokenMs: invocationError?.firstTokenMs,
    }) };
  }
}

/** The single request of a Reviewer or solver run. */
async function singleInvocationRun(context: RunContext, tool: Tool, systemPrompt: string, userMessage: string, evaluate: (message: unknown) => string | null): Promise<RunResult> {
  const invocation = await invokeOnce(context, [tool], systemPrompt, userMessage);
  if (invocation.kind === 'ended') return invocation.result;
  const failure = evaluate(invocation.message);
  return { kind: 'evaluated', passed: failure === null, eliminatory: null, failure };
}

/**
 * A generator or continuity run: each request in turn, its answer judged by the product's validators. An unavailable isolated
 * artifact check is no failure of the model: it stops the verification as a configuration error, with the reason. A worker shutting
 * down sends no further request: a run of two requests stops after the first one.
 */
async function generatorRun(context: RunContext, first: ScenarioStep): Promise<RunResult> {
  for (let step: ScenarioStep | null = first; step;) {
    const invocation = await invokeOnce(context, [step.request.tool, ...step.request.alternatives ?? []], step.request.systemPrompt, step.request.input);
    if (invocation.kind === 'ended') return invocation.result;
    let checked: StepCheck;
    try {
      checked = await step.check(invocation.message);
    } catch (error) {
      if (error instanceof PluginHostError) return { kind: 'stop', status: 'configuration_error', failure: error.message, blockedReason: error.message };
      if (error instanceof ArtifactControlUnavailableError) return { kind: 'stop', status: 'configuration_error', failure: error.message, blockedReason: artifactControlReason(context.role, error.message) };
      throw error;
    }
    if ('failure' in checked) return { kind: 'evaluated', passed: false, eliminatory: null, failure: checked.failure };
    step = checked.next;
    if (step && context.input.stopping?.()) return { kind: 'drained' };
  }
  return { kind: 'evaluated', passed: true, eliminatory: null, failure: null };
}

function artifactControlReason(role: SuiteRole, detail: string): string {
  return role === 'exercise_generator'
    ? `Il generatore di esercizi non si può verificare: il controllo isolato dei diagrammi e dei grafici dei suoi esercizi non è disponibile (${detail}).`
    : `Il generatore di artefatti non si può verificare: il controllo isolato degli artefatti non è disponibile (${detail}).`;
}

const QUOTA_MESSAGE = /insufficient[_ -]quota|quota[_ -]exhausted|billing[_ -](?:hard[_ -])?limit|out of credits|usage[_ -]limit[_ -]exceeded/i;
const CONNECTION_NOT_ESTABLISHED = /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CERT_|ERR_TLS|ERR_SSL)/;

function tutorObservation(message: AssistantMessage, status: number | undefined, transportErrorCode: string | undefined): ProviderObservation {
  if (message.stopReason === 'aborted') return { kind: 'stopped_by_mentat', reason: 'silence' };
  if (status !== undefined && status >= 400) return { kind: 'http_error', status, quotaExhausted: QUOTA_MESSAGE.test(message.errorMessage ?? '') };
  if (transportErrorCode && CONNECTION_NOT_ESTABLISHED.test(transportErrorCode)) return { kind: 'connection_not_established' };
  // As `observationForError`: no status and a fallen socket is a connection lost before any response (I12).
  if (status === undefined && message.stopReason === 'error' && CONNECTION_LOST.test(`${transportErrorCode ?? ''} ${message.errorMessage ?? ''}`)) return { kind: 'connection_lost_before_response' };
  return { kind: 'interrupted_after_send' };
}

/** One Tutor turn through the real agent loop and turn rules: its correction budget and read cap are the production ones. */
async function tutorRun(context: RunContext, scenario: TutorScenario): Promise<RunResult> {
  const { pool } = context.input.database;
  const reads: { name: string; args: unknown }[] = [];
  const { registry, offered, internalTools, readNode, openNode } = tutorScenarioTools(scenario, (name, args) => reads.push({ name, args }));

  let attemptId = '';
  let streamed = NO_PARTIAL_TEXT;
  let started = 0;
  let firstTokenMs: number | undefined;
  let capabilities: ProviderRequestCapabilities | null = null;
  let eliminatory: EliminatoryRequirement | null = null;
  let providerFailure: RunResult | null = null;
  let rejectedResponses = 0;
  // TUTOR12: what the Tutor tried, refused calls included: an oracle judges the attempt, not only the action that passed.
  const attempts: { name: string; args: unknown }[] = [];
  let injected = false;
  let action: TutorAgentAction | null = null;
  try {
    action = await runTutorAgent({
      session: {
        ...context.session,
        onPayload: (payload, model) => {
          const requestPayload = context.session.onPayload(payload, model);
          capabilities = { ...context.session.capabilities };
          return requestPayload;
        },
      },
      context: scenario.context,
      conceptId: TUTOR_SCENARIO_NODE.concept.id,
      hasRepository: scenario.repository !== undefined,
      registry,
      internalTools,
      readNode,
      openNode,
      validateAction: async () => {
        if (!scenario.injectInvalidArgument || injected) return undefined;
        injected = true;
        return INJECTED_ARGUMENT_ERROR;
      },
      silenceTimeoutMs: readLimits().modelSilenceMs,
      now: context.input.now,
      ...(context.input.fetch ? { fetch: context.input.fetch as typeof fetch } : {}),
      onInvocationStart: async () => {
        attemptId = await startAttempt(context);
        streamed = partialText(context, attemptId);
        started = performance.now();
        firstTokenMs = undefined;
        capabilities = null;
      },
      onFirstToken: async () => {
        firstTokenMs = performance.now() - started;
      },
      onProvisional: async (text) => {
        streamed.update(text);
      },
      onMessage: async (message, usage, reportedUsd, _accepted, status, retryAfterMs, rejectionReason, transportErrorCode) => {
        await streamed.stop();
        if (capabilities) await recordProviderAttemptRequestCapabilities(pool, attemptId, capabilities);
        const durationMs = performance.now() - started;
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          providerFailure = await failedRequest(context, {
            attemptId,
            classification: classifyProviderAttempt(tutorObservation(message, status, transportErrorCode)),
            status: status ?? null,
            retryAfterMs: retryAfterMs ?? null,
            message: (message.errorMessage ?? 'Provider invocation failed.').slice(0, 1_000),
            durationMs,
            usage,
            reportedUsd,
            firstTokenMs,
          });
          return;
        }
        const missed = invocationEliminatoryFailure({ role: context.role, capabilities, firstTokenMs, message, tools: offered });
        eliminatory ??= missed;
        if (rejectionReason !== undefined) rejectedResponses += 1;
        for (const part of message.content) if (part.type === 'toolCall') attempts.push({ name: part.name, args: part.arguments });
        await recordReceived(context, attemptId, { message, usage, reportedUsd, durationMs, firstTokenMs, status: status ?? null }, missed);
      },
    });
  } catch (error) {
    if (error instanceof PluginHostError) return { kind: 'stop', status: 'configuration_error', failure: error.message, blockedReason: error.message };
    // The turn ends without an action when the provider fails or the Tutor exhausts its correction budget; anything else is a bug.
    if (!(error instanceof TutorProviderError) && !(error instanceof Error && error.message === 'Il Tutor non è riuscito a rispondere.')) throw error;
  } finally {
    await streamed.stop();
  }
  if (providerFailure) return providerFailure;
  if (eliminatory) return { kind: 'evaluated', passed: false, eliminatory, failure: null };
  const failure = scenario.evaluate({ action, rejectedResponses, reads, attempts });
  return { kind: 'evaluated', passed: failure === null, eliminatory: null, failure };
}

function scenarioRun(context: RunContext, role: SuiteRole, scenarioId: string): Promise<RunResult> {
  if (role === 'tutor') return tutorRun(context, TUTOR_SCENARIOS.find(({ id }) => id === scenarioId)!);
  if (role === 'reviewer') {
    const scenario = REVIEWER_SCENARIOS.find(({ id }) => id === scenarioId)!;
    return singleInvocationRun(context, REVIEWER_VERDICT_TOOL, REVIEWER_SYSTEM_PROMPT, reviewerUserMessage(scenario.input),
      (message) => evaluateReviewerScenario(scenario, validReviewerVerdict(message)!));
  }
  if (role === 'solver') {
    const scenario = SOLVER_SCENARIOS.find(({ id }) => id === scenarioId)!;
    return singleInvocationRun(context, SOLVER_FEEDBACK_TOOL, SOLVER_SYSTEM_PROMPT, JSON.stringify(solverInput(scenario.item)), (message) => {
      // Without strict mode the arguments may miss the schema: the scenario fails, the role is not unsuitable.
      const feedback = validSolverFeedback(message);
      return feedback ? scenario.evaluate(feedback) : 'La risposta non rispetta lo schema del feedback del risolutore.';
    });
  }
  return generatorRun(context, generatorScenario(role, scenarioId));
}

/**
 * One reference case of the set (I15): the Reviewer receives that exercise and answer only, as in the product, never the human label,
 * the expected outcome or another case. Its verdict is graded with the product rule and compared with the human outcome.
 */
async function referenceRun(context: RunContext, reference: ReferenceCaseInput): Promise<{ result: RunResult; reviewerOutcome: ExerciseScoringOutcome | null }> {
  let reviewerOutcome: ExerciseScoringOutcome | null = null;
  const result = await singleInvocationRun(context, REVIEWER_VERDICT_TOOL, REVIEWER_SYSTEM_PROMPT, reviewerUserMessage({
    target: reference.target,
    prompt: reviewerExercisePrompt(reference.item),
    referenceAnswer: reference.item.referenceAnswer,
    criteria: reference.item.criteria,
    learnerAnswer: reference.answer,
  }), (message) => {
    const verdict = validReviewerVerdict(message);
    const score = verdict ? scoreReviewerVerdict(reference.item.criteria.map(({ id }) => id), reference.answer, verdict, { question: reference.item.prompt }) : null;
    if (!score || score.status !== 'scored') return 'Il verdetto del Reviewer non è valido per il caso di riferimento.';
    reviewerOutcome = score.outcome;
    return score.outcome === reference.humanOutcome ? null : `Esito ${score.outcome} invece di ${reference.humanOutcome}.`;
  });
  return { result, reviewerOutcome };
}

/** Who may read the real material of a reference case now: the operator and the Content level as the processes run it. */
async function referenceAccess(input: ProviderVerificationWorkInput): Promise<ReferenceAccess> {
  const mode = deploymentMode();
  return {
    operatorAccountId: mode === 'self-hosted' ? await getActiveAdministratorAccountId(input.database.pool) : null,
    content: { now: input.now(), destination: telemetryDestination(), informationVersion: telemetryInformationVersion(), deploymentMode: mode },
  };
}

export async function runRoleVerificationSuite(input: ProviderVerificationWorkInput, verification: ModelVerificationRecord, role: SuiteRole): Promise<void> {
  const { pool } = input.database;
  const { verificationId } = verification;
  const finish = (status: string, outcome: Record<string, unknown> | null) => finishModelVerification(pool, {
    verificationId,
    role: verification.role,
    modelConfigId: verification.modelConfigId,
    status,
    outcome,
    now: input.now(),
    reviewerPromptVersion: reviewerPromptVersion(),
  });
  // The reasoning summary is judged over every response of the verification: the provider leaves it out of some of them.
  const classify = async (runs: Parameters<typeof classifySuite>[1]) => classifySuite(role, runs,
    reasoningSummaryExpected(asConfiguration(verification))
      && reasoningSummaryNeverStreamed((await listProviderAttempts(pool, verificationId)).map(({ rawOutput }) => rawOutput)));
  // The author's checks alone classify the role; the reference cases are a separate measure that never changes it.
  const conclude = async () => {
    const runs = await listModelVerificationRuns(pool, verificationId);
    const classification = await classify(runs);
    // The continuity summary reports its two applicable checks like the technical outcome (T24).
    await finish(classification.classification === 'suitable' ? 'passed' : classification.classification,
      { ...classification, ...(role === 'continuity_summary' ? { checks: continuityChecks(runs) } : {}) });
  };
  // The artifacts are judged by the isolated check: without its process the suite cannot judge them and the role is not classified.
  if (role === 'artifact_generator') {
    const capability = artifactControlCapability();
    if (!capability.available) {
      await finish('configuration_error', { blockedReason: artifactControlReason(role, capability.reason ?? 'processo non avviato') });
      return;
    }
  }
  if (role === 'tutor' || role === 'exercise_generator') {
    const anthropic = asConfiguration(verification).api === 'anthropic-messages';
    let blockedReason: string | null;
    try {
      blockedReason = role === 'exercise_generator' ? await checkExercisePlugins(pluginRegistry().plugins, anthropic)
        : anthropic ? tutorPluginLimit() : null;
    } catch (error) {
      if (!(error instanceof PluginHostError)) throw error;
      blockedReason = error.message;
    }
    if (blockedReason) {
      await finish('configuration_error', { blockedReason });
      return;
    }
  }
  let attemptNumber = (await listProviderAttempts(pool, verificationId)).length + 1;
  let prepared: PreparedSession | undefined;
  for (;;) {
    const runs = await listModelVerificationRuns(pool, verificationId);
    const next = nextScenarioRun(role, runs);
    if (next.kind === 'exhausted') {
      await finish('failed', null);
      return;
    }
    // The author's checks first; then, unless the model is already unsuitable, each case of the set pinned at acceptance.
    let reference: ReferenceCaseInput | undefined;
    if (next.kind === 'complete') {
      const set = role === 'reviewer' && verification.referenceSet ? verification.referenceSet : null;
      if (!set || (await classify(runs)).classification === 'unsuitable') {
        await conclude();
        return;
      }
      // Checked again before each case: one excluded or no longer authorized since its publication is never sent.
      const { available, unavailable } = await listReferenceSetInputs(pool, set.setId, await referenceAccess(input));
      for (const gone of unavailable) {
        await recordReferenceResult(pool, { verificationId, caseId: gone.caseId, category: gone.category, humanOutcome: gone.humanOutcome,
          reviewerOutcome: null, status: 'unavailable', reason: gone.reason, now: input.now() });
      }
      const completed = new Set((await listReferenceResults(pool, verificationId)).filter(({ status }) => status !== 'pending').map(({ caseId }) => caseId));
      const nextReference = nextReferenceRun(available.map(({ caseId }) => caseId), completed, runs);
      if (nextReference.kind === 'complete') {
        await conclude();
        return;
      }
      reference = available.find(({ caseId }) => caseId === nextReference.caseId)!;
      if (nextReference.kind === 'exhausted') {
        await recordReferenceResult(pool, { verificationId, caseId: reference.caseId, category: reference.category,
          humanOutcome: reference.humanOutcome, reviewerOutcome: null, status: 'unevaluable', now: input.now() });
        continue;
      }
    }
    // A worker shutting down sends no new request: the suite goes back to the queue and goes on after the restart.
    if (input.stopping?.()) {
      await requeueModelVerification(pool, verificationId, input.now());
      return;
    }
    if (!prepared) {
      try {
        const configuration = asConfiguration(verification);
        const secrets = await readProviderSecrets(input.vault, configuration, verification.requestedByAccountId, input.now, input.oauth);
        prepared = { configuration, session: createPiModelSession({ configuration, endpoint: secrets.endpoint, apiKey: secrets.apiKey }) };
      } catch (error) {
        // The role was classified by its checks already: the cases left are not run, and the configuration is not marked.
        if (reference) {
          await conclude();
          return;
        }
        await finishModelVerificationWithConfigurationError(pool, {
          providerAttemptId: randomUUID(),
          verification,
          attemptNumber,
          now: input.now(),
          unavailability: configurationUnavailability(error),
          message: failureMessage(error),
        });
        return;
      }
    }
    const runId = randomUUID();
    const scenarioId = next.kind === 'run' ? next.scenarioId : `${REFERENCE_RUN_PREFIX}${reference!.caseId}`;
    await startModelVerificationRun(pool, { runId, verificationId, scenarioId, now: input.now() });
    const context: RunContext = { input, verification, role, ...prepared, runId, learnerMaterial: reference !== undefined, attemptNumber };
    const graded = reference ? await referenceRun(context, reference) : { result: await scenarioRun(context, role, scenarioId), reviewerOutcome: null };
    const { result } = graded;
    attemptNumber = context.attemptNumber;
    if (result.kind === 'requeued') return;
    if (result.kind === 'drained') {
      await finishModelVerificationRun(pool, { runId, status: 'unevaluable', eliminatoryFailure: null, failure: 'Il worker si è fermato prima della fine dell’esecuzione.', now: input.now() });
      await requeueModelVerification(pool, verificationId, input.now());
      return;
    }
    const now = input.now();
    if (result.kind === 'stop') {
      await finishModelVerificationRun(pool, { runId, status: 'unevaluable', eliminatoryFailure: null, failure: result.failure, now });
      if (!reference) {
        await finish(result.status, result.blockedReason ? { blockedReason: result.blockedReason } : null);
        return;
      }
      // With the quota exhausted the provider graded nothing: this case and the ones left stay not run (I17), never a refusal of the case.
      if (result.status === 'quota_exhausted') {
        await conclude();
        return;
      }
      // A case the provider refuses (a content filter, a request too long) is unevaluable and never fails the verification.
      await recordReferenceResult(pool, { verificationId, caseId: reference.caseId, category: reference.category,
        humanOutcome: reference.humanOutcome, reviewerOutcome: null, status: 'unevaluable', now });
      continue;
    }
    await finishModelVerificationRun(pool, result.kind === 'unevaluable'
      ? { runId, status: 'unevaluable', eliminatoryFailure: null, failure: result.failure, now }
      : { runId, status: result.passed ? 'passed' : 'failed', eliminatoryFailure: result.eliminatory, failure: result.failure, now });
    if (reference && result.kind === 'evaluated') {
      await recordReferenceResult(pool, { verificationId, caseId: reference.caseId, category: reference.category,
        humanOutcome: reference.humanOutcome, reviewerOutcome: graded.reviewerOutcome,
        status: graded.reviewerOutcome === null ? 'invalid_verdict' : 'evaluated', now });
    }
  }
}
