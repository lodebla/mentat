import { randomUUID } from 'node:crypto';
import type { AuthPrompt, OAuthAuth } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { getOrCreateChatGPTAgentHostId } from '@mentat/db';
import type { ChatGPTOAuthLoginSnapshot, ChatGPTOAuthLoginStarted } from '@mentat/contract';
import type { WebRuntime } from './runtime';

const loginLifetimeMs = 10 * 60 * 1000;
const revokeTimeoutMs = 5_000;

type OAuthFlow = {
  readonly loginId: string;
  readonly accountId: string;
  readonly controller: AbortController;
  status: ChatGPTOAuthLoginSnapshot['status'];
  authorizationUrl?: string;
  callbackUrl?: string;
  callbackResolver?: (value: string) => void;
  callbackRejecter?: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  cleanupTimeout?: ReturnType<typeof setTimeout>;
};

const flows = new Map<string, OAuthFlow>();
const activeLoginIds = new Map<string, string>();

function discardFlow(flow: OAuthFlow): void {
  clearTimeout(flow.timeout);
  clearTimeout(flow.cleanupTimeout);
  if (activeLoginIds.get(flow.accountId) === flow.loginId) activeLoginIds.delete(flow.accountId);
  flows.delete(flow.loginId);
}

export class ChatGPTOAuthError extends Error {
  constructor(readonly code: 'managed_disabled' | 'login_busy' | 'login_missing' | 'login_finished' | 'login_unavailable', message: string, readonly status: number) {
    super(message);
  }
}

function endFlow(flow: OAuthFlow): void {
  clearTimeout(flow.timeout);
  if (activeLoginIds.get(flow.accountId) === flow.loginId) activeLoginIds.delete(flow.accountId);
  flow.cleanupTimeout = setTimeout(() => flows.delete(flow.loginId), 60_000);
}
function callbackPrompt(flow: OAuthFlow, prompt: AuthPrompt): Promise<string> {
  if (flow.callbackUrl !== undefined) return Promise.resolve(flow.callbackUrl);
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const signal = prompt.signal;
  const onAbort = (): void => {
    signal?.removeEventListener('abort', onAbort);
    flow.callbackResolver = undefined;
    flow.callbackRejecter = undefined;
    reject(signal?.reason instanceof Error ? signal.reason : new Error('ChatGPT sign-in cancelled.'));
  };
  if (signal?.aborted) {
    onAbort();
    return promise;
  }
  flow.callbackResolver = (value) => {
    signal?.removeEventListener('abort', onAbort);
    flow.callbackResolver = undefined;
    flow.callbackRejecter = undefined;
    resolve(value);
  };
  flow.callbackRejecter = onAbort;
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}

function setFlowFailed(flow: OAuthFlow): void {
  if (flow.status !== 'pending') return;
  flow.status = 'failed';
  endFlow(flow);
  flow.controller.abort();
}

export async function startChatGPTOAuthLogin(
  runtime: Pick<WebRuntime, 'auth' | 'database' | 'vault'>,
  accountId: string,
  oauth: OAuthAuth = openaiProvider().auth.oauth!,
): Promise<ChatGPTOAuthLoginStarted> {
  if (runtime.auth.deploymentMode !== 'self-hosted') {
    throw new ChatGPTOAuthError('managed_disabled', 'ChatGPT subscriptions are available only in self-hosted mode.', 403);
  }
  const activeLoginId = activeLoginIds.get(accountId);
  if (activeLoginId) {
    const active = flows.get(activeLoginId);
    if (active?.status === 'pending') {
      throw new ChatGPTOAuthError('login_busy', 'Another ChatGPT sign-in is already in progress for this account.', 409);
    }
    activeLoginIds.delete(accountId);
  }

  const deviceId = await getOrCreateChatGPTAgentHostId(runtime.database.pool);
  const flow: OAuthFlow = {
    loginId: randomUUID(),
    accountId,
    controller: new AbortController(),
    status: 'pending',
    timeout: setTimeout(() => {
      void runtime.vault.withPersonalOAuthLock(accountId, async () => setFlowFailed(flow))
        .catch(() => setFlowFailed(flow));
    }, loginLifetimeMs),
  };
  flows.set(flow.loginId, flow);
  activeLoginIds.set(accountId, flow.loginId);

  const { promise: authorizationUrl, resolve: resolveAuthorizationUrl, reject: rejectAuthorizationUrl } =
    Promise.withResolvers<string>();
  const login = Promise.resolve().then(() => oauth.login({
    signal: flow.controller.signal,
    notify(event) {
      if (event.type === 'auth_url') {
        flow.authorizationUrl = event.url;
        resolveAuthorizationUrl(event.url);
      }
    },
    prompt(prompt) {
      return callbackPrompt(flow, prompt);
    },
  }, { getDeviceId: () => deviceId, agentName: 'Mentat' }));
  void login.then(async (credential) => {
    await runtime.vault.withPersonalOAuthLock(accountId, async () => {
      if (flow.status !== 'pending') return;
      await runtime.vault.store({
        ownerKind: 'account',
        kind: 'provider_oauth',
        accountId,
        provider: 'openai',
        oauthCredential: credential,
      });
      if (flow.status === 'pending') {
        flow.status = 'connected';
        endFlow(flow);
      }
    });
  }).catch((error: unknown) => {
    setFlowFailed(flow);
    rejectAuthorizationUrl(error instanceof Error ? error : new Error('ChatGPT sign-in failed.'));
  });

  try {
    const url = await authorizationUrl;
    return { loginId: flow.loginId, authorizationUrl: url };
  } catch {
    discardFlow(flow);
    throw new ChatGPTOAuthError('login_unavailable', 'Could not start Sign in with ChatGPT. Try again.', 502);
  }
}


function flowForAccount(accountId: string, loginId: string): OAuthFlow {
  const flow = flows.get(loginId);
  if (!flow || flow.accountId !== accountId) {
    throw new ChatGPTOAuthError('login_missing', 'ChatGPT sign-in was not found.', 404);
  }
  return flow;
}

export function submitChatGPTOAuthCallback(accountId: string, loginId: string, callbackUrl: string): void {
  const flow = flowForAccount(accountId, loginId);
  if (flow.status !== 'pending' || flow.callbackUrl !== undefined) {
    throw new ChatGPTOAuthError('login_finished', 'ChatGPT sign-in is no longer waiting for a callback URL.', 409);
  }
  flow.callbackUrl = callbackUrl;
  flow.callbackResolver?.(callbackUrl);
}

export function getChatGPTOAuthLogin(accountId: string, loginId: string): ChatGPTOAuthLoginSnapshot {
  const flow = flowForAccount(accountId, loginId);
  return { loginId: flow.loginId, status: flow.status };
}

export async function cancelChatGPTOAuthLogin(
  accountId: string,
  loginId: string,
  vault: Pick<WebRuntime['vault'], 'withPersonalOAuthLock'>,
): Promise<boolean> {
  return vault.withPersonalOAuthLock(accountId, async () => {
    const flow = flowForAccount(accountId, loginId);
    if (flow.status !== 'pending') {
      throw new ChatGPTOAuthError('login_finished', 'ChatGPT sign-in is no longer pending.', 409);
    }
    setFlowFailed(flow);
    flow.callbackRejecter?.(new Error('ChatGPT sign-in cancelled.'));
    discardFlow(flow);
    return true;
  });
}

/** Call while holding the account's personal OAuth lock. */
export function cancelPendingChatGPTOAuthLogin(accountId: string): void {
  for (const flow of flows.values()) {
    if (flow.accountId !== accountId || flow.status !== 'pending') continue;
    setFlowFailed(flow);
    flow.callbackRejecter?.(new Error('ChatGPT sign-in cancelled.'));
    discardFlow(flow);
  }
}

export interface PersonalOAuthDisconnectVault {
  withPersonalOAuthLock<T>(accountId: string, operation: () => Promise<T>): Promise<T>;
  readSecret(input: {
    readonly ownerKind: 'account';
    readonly kind: 'provider_oauth';
    readonly accountId: string;
    readonly credentialId: string;
  }): Promise<string | null>;
  deletePersonalCredential(
    accountId: string,
    credentialId: string,
  ): Promise<{ readonly credentialId: string; readonly provider: string } | null>;
}

export interface PersonalOAuthDisconnectResult {
  readonly removed: { readonly credentialId: string; readonly provider: string } | null;
  readonly revoked: boolean;
}

export async function disconnectPersonalChatGPTCredential(
  accountId: string,
  credentialId: string,
  vault: PersonalOAuthDisconnectVault,
  revoke: typeof revokeChatGPTCredential = revokeChatGPTCredential,
): Promise<PersonalOAuthDisconnectResult> {
  let serializedCredential: string | null = null;
  let secretReadable = true;
  const removed = await vault.withPersonalOAuthLock(accountId, async () => {
    cancelPendingChatGPTOAuthLogin(accountId);
    try {
      serializedCredential = await vault.readSecret({
        ownerKind: 'account',
        kind: 'provider_oauth',
        accountId,
        credentialId,
      });
    } catch {
      secretReadable = false;
    }
    return vault.deletePersonalCredential(accountId, credentialId);
  });
  const revoked = removed?.provider === 'openai' && secretReadable
    ? await revoke(serializedCredential)
    : false;
  return { removed, revoked };
}

export async function revokeChatGPTCredential(serializedCredential: string | null): Promise<boolean> {
  if (!serializedCredential) return false;
  let credential: unknown;
  try {
    credential = JSON.parse(serializedCredential);
  } catch {
    return false;
  }
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) return false;
  const value = credential as Record<string, unknown>;
  if (typeof value.refresh !== 'string' || typeof value.clientId !== 'string') return false;

  try {
    const response = await fetch('https://auth.openai.com/api/accounts/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: value.refresh,
        token_type_hint: 'refresh_token',
        client_id: value.clientId,
      }),
      signal: AbortSignal.timeout(revokeTimeoutMs),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}
