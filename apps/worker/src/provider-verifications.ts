import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import type { AttemptClass, CycleAttempt, ProviderObservation, TokenUsage } from '@mentat/engine';
import {
  getModelVerification,
  modelVerificationQueue,
  pendingModelVerifications,
  recoverRunningModelVerifications,
  startModelVerification,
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
import { hasScenarioSuite, PiAiInvocationError, reviewerPromptVersion } from '@mentat/llm';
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
      | { readonly ownerKind: 'instance'; readonly credentialId: string; readonly endpointCredentialId?: string | null }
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
  let apiKey = keyCredential ? await vault.readSecret({
    ownerKind: 'instance', credentialId: keyCredential.credentialId, endpointCredentialId: configuration.endpointCredentialId,
  }) : null;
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

export async function dispatchPendingProviderVerifications(input: ProviderVerificationWorkerInput): Promise<void> {
  for (const verificationId of await pendingModelVerifications(input.database.pool, input.now())) {
    await enqueueModelVerification(input.database.pool, verificationId, input.now(), (client) =>
      input.boss.send(modelVerificationQueue, { verificationId }, {
        id: randomUUID(), retryLimit: 0, priority: -1,
        db: { executeSql: (text, values) => client.query(text, values) },
      }));
  }
}

/** Every role is verified by its scenario suite (T23, T24). */
export async function processProviderVerification(input: ProviderVerificationWorkInput, verificationId: string): Promise<void> {
  const { database } = input;
  if (!await startModelVerification(database.pool, verificationId, input.now(), reviewerPromptVersion())) return;
  const verification = await getModelVerification(database.pool, verificationId);
  if (!verification) return;
  if (!hasScenarioSuite(verification.role)) throw new TypeError(`No verification suite for the role ${verification.role}.`);
  await runRoleVerificationSuite(input, verification, verification.role);
}

export async function recoverProviderVerifications(input: ProviderVerificationWorkerInput): Promise<void> {
  await recoverRunningModelVerifications(input.database.pool, input.now());
}

export async function startProviderVerificationDispatch(input: ProviderVerificationWorkerInput): Promise<void> {
  await input.boss.createQueue(modelVerificationQueue);
  await recoverProviderVerifications(input);
  await dispatchPendingProviderVerifications(input);
}
