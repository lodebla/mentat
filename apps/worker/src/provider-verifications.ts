import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import { modelCallLimits } from '../../../packages/instance/src/limits';
import {
  classifyProviderAttempt,
  costOfInvocation,
  decideNextInvocation,
  waitAfterRejection,
  type AttemptClass,
  type CycleAttempt,
  type ProviderObservation,
  type ProviderRole,
  type TokenUsage,
} from '@mentat/engine';
import {
  createProviderAttempt,
  finishModelVerification,
  getModelVerification,
  listProviderAttempts,
  modelVerificationQueue,
  listModelVerificationRuns,
  pendingModelVerifications,
  recoverRunningModelVerifications,
  finishModelVerificationWithConfigurationError,
  recordProviderAttemptReceived,
  recordProviderAttemptPartialText,
  recordProviderAttemptRequestCapabilities,
  recordProviderRejectionAndRequeue,
  startModelVerification,
  updateProviderAttempt,
  updateProviderAttemptValidation,
  enqueueModelVerification,
  type DatabaseConnection,
  type ModelVerificationRecord,
  type ProviderAttemptRecord,
} from '@mentat/db';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { FetchFunction, OAuthAuth, OAuthCredential } from '@earendil-works/pi-ai';
import { CredentialVaultError, type CredentialWrite } from '@mentat/secrets/vault';
import { createPiModelSession, GENERATOR_SCENARIO_IDS, hasScenarioSuite, invokePiAi, ModelVerificationToolArgumentsSchema, PiAiInvocationError, reviewerPromptVersion, roleRequiresToolVerification, type PiModelSession, type ProviderRequestCapabilities } from '@mentat/llm';
import { runRoleVerificationSuite } from './role-verification-suites';

interface InstanceCredential {
  readonly credentialId: string;
  readonly kind: string;
  readonly provider: string;
}

type PersonalOAuthCredential = InstanceCredential;
export interface WorkerCredentialVault {
  getInstanceCredential(credentialId: string): Promise<InstanceCredential | null>;
  listPersonalCredentials(accountId: string): Promise<readonly PersonalOAuthCredential[]>;
  /** The account whose OAuth link serves `accountId`: its own, or the administrator's when the instance extends providers. */
  oauthCredentialOwner(accountId: string, provider: string): Promise<string | null>;
  readSecret(
    input:
      | { readonly ownerKind: 'instance'; readonly credentialId: string }
      | { readonly ownerKind: 'account'; readonly kind: 'provider_oauth'; readonly accountId: string; readonly credentialId: string },
  ): Promise<string | null>;
  store(input: CredentialWrite): Promise<unknown>;
  withPersonalOAuthLock<T>(accountId: string, operation: () => Promise<T>): Promise<T>;
}

export interface ProviderVerificationWorkerInput {
  readonly database: DatabaseConnection;
  readonly boss: PgBoss;
  readonly vault: WorkerCredentialVault;
  readonly now: () => Date;
  readonly oauth?: OAuthAuth;
  readonly fetch?: FetchFunction;
  /** True once the worker is shutting down: a verification suite stops before its next provider request and is requeued. */
  readonly stopping?: () => boolean;
}

export type ProviderVerificationWorkInput = Pick<ProviderVerificationWorkerInput, 'database' | 'vault' | 'now' | 'oauth' | 'fetch' | 'stopping'>;

export function cycleAttempts(attempts: readonly ProviderAttemptRecord[]): CycleAttempt[] {
  return attempts.flatMap((attempt): CycleAttempt[] => attempt.attemptClass ? [{
    class: attempt.attemptClass as AttemptClass,
    ...(attempt.cause ? { cause: attempt.cause as CycleAttempt['cause'] } : {}),
    ...(attempt.validation ? { validation: attempt.validation } : {}),
    ...(attempt.unavailability ? { unavailability: attempt.unavailability as CycleAttempt['unavailability'] } : {}),
  }] : []);
}

export function asConfiguration(verification: ModelVerificationRecord): ModelConfigurationRequest {
  const candidate = {
    role: verification.role,
    provider: verification.provider,
    api: verification.api,
    accessMode: verification.accessMode,
    model: verification.model,
    endpointCredentialId: verification.endpointCredentialId,
    apiKeyCredentialId: verification.apiKeyCredentialId,
    parameters: verification.parameters,
  };
  if (!Value.Check(ModelConfigurationRequestSchema, candidate)) throw new TypeError('Persisted model configuration is invalid.');
  return candidate as ModelConfigurationRequest;
}

function parsePersonalOAuthCredential(serialized: string): OAuthCredential {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new TypeError('The linked ChatGPT credential must be reconnected.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('The linked ChatGPT credential must be reconnected.');
  }
  const credential = value as Record<string, unknown>;
  if (credential.type !== 'oauth' ||
    typeof credential.access !== 'string' || !credential.access.trim() ||
    typeof credential.refresh !== 'string' || !credential.refresh.trim() ||
    typeof credential.expires !== 'number' || !Number.isFinite(credential.expires) ||
    typeof credential.clientId !== 'string' || !credential.clientId.trim() ||
    !Array.isArray(credential.scopes) || !credential.scopes.every((scope) => typeof scope === 'string') ||
    !credential.scopes.includes('chatgpt.tokens.use.direct')) {
    throw new TypeError('The linked ChatGPT credential must be reconnected.');
  }
  return credential as OAuthCredential;
}

export async function readProviderSecrets(
  vault: WorkerCredentialVault,
  configuration: ModelConfigurationRequest,
  requestedByAccountId?: string | null,
  now: () => Date = () => new Date(),
  oauthAuth?: OAuthAuth,
  /** The link owner whose OAuth lock the caller already holds (`vault.oauthCredentialOwner`): used as is, without locking again. */
  lockedOwnerAccountId?: string,
): Promise<{ endpoint: string | null; apiKey: string | null }> {
  const endpointCredential = configuration.endpointCredentialId
    ? await vault.getInstanceCredential(configuration.endpointCredentialId)
    : undefined;
  if (configuration.endpointCredentialId && (!endpointCredential || endpointCredential.kind !== 'provider_endpoint' || endpointCredential.provider !== configuration.provider)) throw new TypeError('The linked provider endpoint must be reconnected.');
  const keyCredential = configuration.apiKeyCredentialId
    ? await vault.getInstanceCredential(configuration.apiKeyCredentialId)
    : undefined;
  if (configuration.apiKeyCredentialId && (!keyCredential || keyCredential.kind !== 'provider_api_key' || keyCredential.provider !== configuration.provider)) throw new TypeError('The linked provider API key must be reconnected.');
  const endpoint = endpointCredential ? await vault.readSecret({ ownerKind: 'instance', credentialId: endpointCredential.credentialId }) : null;
  let apiKey = keyCredential ? await vault.readSecret({ ownerKind: 'instance', credentialId: keyCredential.credentialId }) : null;
  if ((endpointCredential && !endpoint) || (keyCredential && !apiKey)) throw new TypeError('The linked provider credential must be reconnected.');

  if (configuration.accessMode === 'subscription') {
    if (!requestedByAccountId) throw new TypeError('The ChatGPT subscription owner must reconnect their account.');
    const resolvePersonalCredential = async (ownerAccountId: string) => {
      const accountCredentials = await vault.listPersonalCredentials(ownerAccountId);
      const oauthCredential = accountCredentials.find((credential) =>
        credential.kind === 'provider_oauth' && credential.provider === 'openai');
      if (!oauthCredential) throw new TypeError('The ChatGPT subscription owner must reconnect their account.');
      const serialized = await vault.readSecret({
        ownerKind: 'account',
        kind: 'provider_oauth',
        accountId: ownerAccountId,
        credentialId: oauthCredential.credentialId,
      });
      if (!serialized) throw new TypeError('The ChatGPT subscription owner must reconnect their account.');
      let credential = parsePersonalOAuthCredential(serialized);
      if (credential.expires <= now().getTime()) {
        const oauth = oauthAuth ?? openaiProvider().auth.oauth;
        if (!oauth) throw new TypeError('ChatGPT authentication is unavailable; reconnect the owner account.');
        try {
          credential = await oauth.refresh(credential, AbortSignal.timeout(30_000));
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (/invalid_grant|unauthorized|\b401\b|reconnect/i.test(message)) {
            throw new TypeError('The ChatGPT subscription owner must reconnect their account.');
          }
          throw new TypeError('ChatGPT token refresh failed; try the request again later.');
        }
        await vault.store({
          ownerKind: 'account',
          kind: 'provider_oauth',
          accountId: ownerAccountId,
          provider: 'openai',
          oauthCredential: credential,
        });
      }
      return credential.access;
    };
    if (lockedOwnerAccountId) {
      apiKey = await resolvePersonalCredential(lockedOwnerAccountId);
    } else {
      const ownerAccountId = await vault.oauthCredentialOwner(requestedByAccountId, 'openai');
      if (!ownerAccountId) throw new TypeError('The ChatGPT subscription owner must reconnect their account.');
      apiKey = await vault.withPersonalOAuthLock(ownerAccountId, () => resolvePersonalCredential(ownerAccountId));
    }
  }

  return { endpoint, apiKey };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isUtf8(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(value)) === value;
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) return value.every(isUtf8);
  const source = object(value);
  return !source || Object.entries(source).every(([key, item]) => isUtf8(key) && isUtf8(item));
}

function textFromMessage(message: unknown): string {
  const content = object(message)?.content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((entry) => {
    const value = object(entry);
    return value?.type === 'text' && typeof value.text === 'string' ? [value.text] : [];
  }).join('');
}

function verificationToolResult(message: unknown): { readonly ready: boolean; readonly summary: string } | null {
  const content = object(message)?.content;
  if (!Array.isArray(content)) return null;
  const toolCalls = content.filter((entry) => object(entry)?.type === 'toolCall');
  if (toolCalls.length !== 1) return null;
  const toolCall = object(toolCalls[0]);
  if (toolCall?.name !== 'mentat_model_verification') return null;
  let args = object(toolCall.arguments);
  if (!args && typeof toolCall.arguments === 'string') {
    try {
      args = object(JSON.parse(toolCall.arguments));
    } catch {
      args = undefined;
    }
  }
  if (!args || !Value.Check(ModelVerificationToolArgumentsSchema, args)) return null;
  const parsed = args as { readonly ready: boolean; readonly summary: string };
  return parsed.summary.trim() ? { ready: parsed.ready, summary: parsed.summary } : null;
}

export function usageForCost(usage: Partial<TokenUsage> | undefined): TokenUsage | undefined {
  return usage?.input !== undefined && usage.output !== undefined
    ? { ...usage, input: usage.input, output: usage.output }
    : undefined;
}

export function storedUsage(usage: Partial<TokenUsage> | undefined): Record<string, number> | null {
  return usage ? Object.fromEntries(Object.entries(usage).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) : null;
}

/** How undici and Node name a connection that fell after the request was sent (also the expired keep-alive socket: `other side closed`). */
export const CONNECTION_LOST = /UND_ERR_SOCKET|ECONNRESET|EPIPE|socket hang up|other side closed/i;

export function observationForError(error: unknown): ProviderObservation {
  if (error instanceof PiAiInvocationError) {
    if (error.kind === 'silence' || error.kind === 'no_content' || error.kind === 'total_duration' || error.kind === 'cancelled') {
      return { kind: 'stopped_by_mentat', reason: error.kind };
    }
    if (error.status !== undefined) {
      const quota = /insufficient[_ -]quota|quota[_ -]exhausted|billing[_ -](?:hard[_ -])?limit|out of credits|subscription[_ -]sharing[_ -]usage[_ -]limit[_ -]exceeded/i.test(`${error.code ?? ''} ${error.message}`);
      return { kind: 'http_error', status: error.status, quotaExhausted: quota };
    }
    if (error.code && /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CERT_|ERR_TLS|ERR_SSL)/.test(error.code)) {
      return { kind: 'connection_not_established' };
    }
    // No status: the connection fell with the request sent and no response begun (pi-ai keeps the socket cause only in the message).
    if (error.kind === 'provider_error' && CONNECTION_LOST.test(`${error.code ?? ''} ${error.message}`)) {
      return { kind: 'connection_lost_before_response' };
    }
  }
  return { kind: 'interrupted_after_send' };
}

export function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 1_000) : 'Provider invocation failed.';
}

export function configurationUnavailability(error: unknown):
  'reconnect_required' | 'misconfigured' | 'key_missing' | 'key_unreadable' | 'key_wrong' | 'key_check_missing' | 'secret_corrupt' {
  if (error instanceof CredentialVaultError) {
    switch (error.code) {
      case 'key_missing':
      case 'key_unreadable':
      case 'key_wrong':
      case 'key_check_missing':
      case 'secret_corrupt':
        return error.code;
      default:
        return 'misconfigured';
    }
  }
  return /credential|reconnect|api key/i.test(failureMessage(error)) ? 'reconnect_required' : 'misconfigured';
}

function outcomeFor(
  verification: ModelVerificationRecord,
  message: unknown,
  capabilities: ProviderRequestCapabilities,
  firstTokenMs: number | undefined,
): Record<string, unknown> & { result: 'passed' | 'unsuitable' } {
  const requiresTool = roleRequiresToolVerification(verification.role as ProviderRole);
  const utf8 = isUtf8(message);
  const toolResult = requiresTool ? verificationToolResult(message) : null;
  const validOutput = requiresTool ? toolResult !== null && toolResult.ready : textFromMessage(message).trim().length > 0;
  const strictTools = !requiresTool ? 'not_applicable' : capabilities.strictTools ? 'passed' : 'failed';
  const parallel = !requiresTool ? 'not_applicable' : capabilities.parallelToolCallsDisabled ? 'passed' : 'failed';
  const passed = utf8 && validOutput && firstTokenMs !== undefined &&
    (!requiresTool || (strictTools === 'passed' && parallel === 'passed'));
  return {
    result: passed ? 'passed' : 'unsuitable',
    streaming: firstTokenMs === undefined ? 'failed' : 'passed',
    strictTools,
    parallelToolCallsDisabled: parallel,
    sdkRetriesDisabled: 'passed',
    textUtf8: utf8 ? 'passed' : 'failed',
  };
}

function capabilitiesFor(attempt: ProviderAttemptRecord): ProviderRequestCapabilities {
  return attempt.requestCapabilities ?? { strictTools: false, parallelToolCallsDisabled: false };
}

/**
 * The end of a technical check. Only a generator or continuity verification begun before T24 still runs it, for a role now
 * classified by its suite: its pass never verifies the configuration, which stays to be verified again (see 0077).
 */
async function finish(
  database: DatabaseConnection,
  verification: ModelVerificationRecord,
  status: string,
  outcome: Record<string, unknown> | null,
  now: Date,
): Promise<void> {
  await finishModelVerification(database.pool, {
    verificationId: verification.verificationId,
    role: verification.role,
    modelConfigId: verification.modelConfigId,
    status,
    outcome,
    now,
    technicalCheck: true,
  });
}

async function validateReceived(
  database: DatabaseConnection,
  verification: ModelVerificationRecord,
  attempt: ProviderAttemptRecord,
  now: Date,
): Promise<boolean> {
  const outcome = outcomeFor(verification, attempt.rawOutput, capabilitiesFor(attempt), attempt.firstTokenMs ?? undefined);
  if (attempt.validation === 'pending') {
    await updateProviderAttemptValidation(database.pool, attempt.providerAttemptId, outcome.result === 'passed' ? 'accepted' : 'refused');
  }
  if (outcome.result === 'passed') {
    await finish(database, verification, 'passed', outcome, now);
    return true;
  }
  const latest = await listProviderAttempts(database.pool, verification.verificationId);
  const next = decideNextInvocation(verification.role as ProviderRole, cycleAttempts(latest));
  if (next.action === 'send') return false;
  await finish(database, verification, 'unsuitable', outcome, now);
  return true;
}

async function startedAsTechnicalCheck(database: DatabaseConnection, verification: ModelVerificationRecord): Promise<boolean> {
  if (!Object.hasOwn(GENERATOR_SCENARIO_IDS, verification.role)) return false;
  const attempts = await listProviderAttempts(database.pool, verification.verificationId);
  return attempts.length > 0 && (await listModelVerificationRuns(database.pool, verification.verificationId)).length === 0;
}

export async function dispatchPendingProviderVerifications(input: ProviderVerificationWorkerInput): Promise<void> {
  for (const verificationId of await pendingModelVerifications(input.database.pool, input.now())) {
    await enqueueModelVerification(input.database.pool, verificationId, input.now(), (client) =>
      input.boss.send(modelVerificationQueue, { verificationId }, {
        id: randomUUID(), retryLimit: 0, priority: -1,
        db: { executeSql: (text, values) => client.query(text, values) },
      }));
  }
}

export async function processProviderVerification(input: ProviderVerificationWorkInput, verificationId: string): Promise<void> {
  const { database } = input;
  if (!await startModelVerification(database.pool, verificationId, input.now(), reviewerPromptVersion())) return;
  const verification = await getModelVerification(database.pool, verificationId);
  if (!verification) return;
  // Every role is verified by its scenario suite. A generator or continuity verification that started as the single technical check
  // before T24 (provider attempts, no scenario run) and is resumed after the update finishes as the technical check it began; its
  // pass leaves the configuration experimental, to be verified by the suite.
  if (hasScenarioSuite(verification.role) && !await startedAsTechnicalCheck(database, verification)) {
    return runRoleVerificationSuite(input, verification, verification.role);
  }

  while (true) {
    const attempts = await listProviderAttempts(database.pool, verificationId);
    const decision = decideNextInvocation(verification.role as ProviderRole, cycleAttempts(attempts));
    if (decision.action === 'stop') {
      const last = attempts.at(-1);
      const unsuitable = decision.reason === 'limit_reached' && last?.cause === 'invalid_output';
      const status = decision.reason === 'configuration_error' ? 'configuration_error'
        : decision.reason === 'quota_exhausted' ? 'quota_exhausted'
          : decision.reason === 'interrupted' ? 'uncertain'
            : decision.reason === 'completed' ? 'passed'
              : unsuitable ? 'unsuitable' : 'failed';
      const outcome = last && (decision.reason === 'completed' || unsuitable)
        ? outcomeFor(verification, last.rawOutput, capabilitiesFor(last), last.firstTokenMs ?? undefined)
        : null;
      await finish(database, verification, status, outcome, input.now());
      return;
    }
    if (decision.action === 'resume_validation') {
      const last = attempts.at(-1);
      if (!last) {
        await finish(database, verification, 'failed', null, input.now());
        return;
      }
      if (await validateReceived(database, verification, last, input.now())) return;
      continue;
    }

    let configuration: ModelConfigurationRequest;
    let session: PiModelSession;
    try {
      configuration = asConfiguration(verification);
      const secrets = await readProviderSecrets(input.vault, configuration, verification.requestedByAccountId, input.now, input.oauth);
      session = createPiModelSession({ configuration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
    } catch (error) {
      const message = failureMessage(error);
      const unavailability = configurationUnavailability(error);
      await finishModelVerificationWithConfigurationError(database.pool, {
        providerAttemptId: randomUUID(),
        verification,
        attemptNumber: attempts.length + 1,
        now: input.now(),
        unavailability,
        message,
      });
      return;
    }

    const providerAttemptId = randomUUID();
    await createProviderAttempt(database.pool, {
      providerAttemptId,
      verification,
      attemptNumber: attempts.length + 1,
      startedAt: input.now(),
    });
    const prompt = decision.reason === 'correction'
      ? 'The preceding response did not satisfy the required technical check. Correct the output and call the required verification tool.'
      : 'Run the single approved technical verification now.';
    let partialText = '';
    let persistedText = '';
    let partialSave = Promise.resolve();
    let partialSaveError: unknown;
    let partialSaveStopped = false;
    const queuePartialSave = () => {
      partialSave = partialSave.then(async () => {
        const text = partialText;
        if (text === persistedText) return;
        await recordProviderAttemptPartialText(database.pool, {
          providerAttemptId,
          text,
          savedAt: input.now(),
        });
        persistedText = text;
      }).catch((error: unknown) => {
        partialSaveError = error;
      });
      return partialSave;
    };
    const partialSaveTimer = setInterval(() => void queuePartialSave(), 1_000);
    const stopPartialSave = async () => {
      if (!partialSaveStopped) {
        clearInterval(partialSaveTimer);
        partialSaveStopped = true;
        await queuePartialSave();
      } else {
        await partialSave;
      }
      if (partialSaveError) throw partialSaveError;
    };
    try {
      const result = await invokePiAi({
        ...session,
        input: prompt,
        ...modelCallLimits(),
        fetch: input.fetch,
        now: input.now,
        onPayload: async (payload, model) => {
          const requestPayload = session.onPayload(payload, model);
          await recordProviderAttemptRequestCapabilities(database.pool, providerAttemptId, session.capabilities);
          return requestPayload;
        },
        onEvent: (event) => {
          if (event.type === 'text_delta') partialText += event.delta;
        },
      });
      await stopPartialSave();
      const usage = usageForCost(result.observedUsage);
      const estimate = costOfInvocation({
        attemptClass: 'received',
        accessMode: configuration.accessMode,
        ...(usage ? { usage } : {}),
        ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}),
      });
      const cost = result.providerReportedUsd === undefined ? estimate : costOfInvocation({
        attemptClass: 'received',
        accessMode: configuration.accessMode,
        providerReportedUsd: result.providerReportedUsd,
      });
      const completedAt = input.now();
      await recordProviderAttemptReceived(database.pool, {
        providerAttemptId,
        rawOutput: result.message,
        tokenUsage: storedUsage(result.observedUsage),
        costUsd: cost.usd,
        catalogEstimateUsd: estimate.usd,
        providerReportedUsd: result.providerReportedUsd ?? null,
        costProvenance: cost.provenance,
        completedAt,
        durationMs: Math.round(result.durationMs),
        firstTokenMs: result.firstTokenMs === undefined ? null : Math.round(result.firstTokenMs),
        providerStatus: result.response?.status ?? null,
      });
      const saved = await listProviderAttempts(database.pool, verificationId);
      const received = saved.at(-1);
      if (!received) throw new Error('Provider response was not persisted.');
      if (await validateReceived(database, verification, received, completedAt)) return;
    } catch (error) {
      if (!partialSaveStopped) await stopPartialSave();
      const observation = observationForError(error);
      const classification = classifyProviderAttempt(observation);
      const completedAt = input.now();
      const status = error instanceof PiAiInvocationError ? error.status ?? null : null;
      const retryAfterMs = error instanceof PiAiInvocationError ? error.retryAfterMs ?? null : null;
      const message = failureMessage(error);
      if (classification.class === 'rejected' && classification.unavailability === 'provider_busy') {
        const wait = waitAfterRejection({
          mode: 'background',
          consecutiveRejections: verification.consecutiveRejections + 1,
          waitedMs: verification.waitedMs,
          ...(retryAfterMs === null ? {} : { retryAfterMs }),
        });
        if (wait.action === 'requeue') {
          await recordProviderRejectionAndRequeue(database.pool, {
            providerAttemptId,
            verificationId,
            unavailability: 'provider_busy',
            providerStatus: status,
            retryAfterMs,
            errorMessage: message,
            completedAt,
            durationMs: error instanceof PiAiInvocationError ? Math.round(error.durationMs ?? 0) : 0,
            consecutiveRejections: verification.consecutiveRejections + 1,
            waitedMs: verification.waitedMs + wait.waitMs,
            delayMs: wait.waitMs,
            now: completedAt,
          });
          return;
        }
      }
      const observed = error instanceof PiAiInvocationError ? error.observedUsage : undefined;
      const reported = error instanceof PiAiInvocationError ? error.providerReportedUsd : undefined;
      const usage = usageForCost(observed);
      const estimate = costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, ...(usage ? { usage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}) });
      const cost = reported === undefined ? estimate : costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, providerReportedUsd: reported });
      await updateProviderAttempt(database.pool, {
        providerAttemptId,
        attemptClass: classification.class,
        cause: classification.cause ?? null, stopReason: classification.stopReason ?? null,
        unavailability: classification.unavailability ?? null,
        providerStatus: status,
        retryAfterMs,
        errorMessage: message,
        costUsd: cost.usd,
        tokenUsage: storedUsage(observed),
        catalogEstimateUsd: estimate.usd,
        providerReportedUsd: reported ?? null,
        costProvenance: cost.provenance,
        completedAt,
        durationMs: error instanceof PiAiInvocationError ? Math.round(error.durationMs ?? 0) : 0,
        firstTokenMs: error instanceof PiAiInvocationError && error.firstTokenMs !== undefined ? Math.round(error.firstTokenMs) : null,
      });
    }
  }
}

export async function recoverProviderVerifications(input: ProviderVerificationWorkerInput): Promise<void> {
  await recoverRunningModelVerifications(input.database.pool, input.now());
}

export async function startProviderVerificationDispatch(input: ProviderVerificationWorkerInput): Promise<void> {
  await input.boss.createQueue(modelVerificationQueue);
  await recoverProviderVerifications(input);
  await dispatchPendingProviderVerifications(input);
}
