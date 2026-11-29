import { execFileSync } from 'node:child_process';
import { createDatabase } from '../packages/db/src/index';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { CredentialVault } from '../packages/secrets/src/vault';
import { generateMasterKey, readKeyring, writeKeyring } from '../packages/secrets/src/index';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { authConfiguration } from '../apps/web/src/lib/config';
import {
  cancelChatGPTOAuthLogin,
  disconnectPersonalChatGPTCredential,
  getChatGPTOAuthLogin,
  startChatGPTOAuthLogin,
  submitChatGPTOAuthCallback,
} from '../apps/web/src/lib/chatgpt-oauth';
import { readProviderSecrets } from '../apps/worker/src/provider-verifications';

let environment: TestEnvironment;

function cookieFrom(response: Response): string {
  const setCookie = response.headers.get('set-cookie');
  const match = setCookie?.match(/mentat_session=([^;]+)/);
  if (!match?.[1]) throw new Error(`The response did not set a session cookie (${response.status}).`);
  return `mentat_session=${match[1]}`;
}

async function signIn(baseUrl: string, email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: email, password }),
  });
  if (!response.ok) throw new Error(`Sign-in failed (${response.status}): ${await response.text()}`);
  return cookieFrom(response);
}

async function callApi(
  baseUrl: string,
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ response: Response; payload: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: { cookie, ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const payload: unknown = text ? JSON.parse(text) : null;
  return { response, payload };
}

function objectPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object response.');
  return Object.fromEntries(Object.entries(value));
}

function arrayPayload(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected an array response.');
  return value;
}

function masterKeyFromFile(path: string): string {
  const keyring = objectPayload(JSON.parse(readFileSync(path, 'utf8')));
  const keys = arrayPayload(keyring.keys);
  const activeKey = objectPayload(keys[0]);
  if (typeof activeKey.key !== 'string') throw new Error('The key file has no encoded master key.');
  return activeKey.key;
}

function dumpDatabase(databaseUrl: string): string {
  const pgDumpArguments = ['--no-owner', '--no-privileges', databaseUrl];
  try {
    return execFileSync('pg_dump', pgDumpArguments, { encoding: 'utf8' });
  } catch (error) {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const database = new URL(databaseUrl);
    const publishedPort = database.port || '5432';
    const containers = execFileSync('docker', ['ps', '--format', '{{.ID}} {{.Ports}}'], { encoding: 'utf8' });
    const containerId = containers.split('\n').flatMap((line) => {
      const [id, ports] = line.trim().split(/\s+/, 2);
      return id && ports?.split(', ').some((port) => port.endsWith(`:${publishedPort}->5432/tcp`)) ? [id] : [];
    })[0];
    if (!containerId) throw new Error('The test database dump requires pg_dump or a Docker-hosted PostgreSQL server.');
    return execFileSync('docker', [
      'exec',
      '-e',
      `PGPASSWORD=${decodeURIComponent(database.password)}`,
      containerId,
      'pg_dump',
      '--no-owner',
      '--no-privileges',
      '--host',
      '127.0.0.1',
      '--port',
      '5432',
      '--username',
      decodeURIComponent(database.username),
      '--dbname',
      decodeURIComponent(database.pathname.slice(1)),
    ], { encoding: 'utf8' });
  }
}

async function withCredentialVault<T>(
  operation: (vault: CredentialVault) => Promise<T>,
  keyFilePath = environment.masterKeyFile,
): Promise<T> {
  const database = createDatabase(environment.databaseUrl);
  try {
    return await operation(new CredentialVault(database.pool, keyFilePath, () => environment.clock.now()));
  } finally {
    await database.pool.end();
  }
}

async function waitForRotation(
  baseUrl: string,
  cookie: string,
  initialStatus: unknown,
): Promise<Record<string, unknown>> {
  let status = objectPayload(initialStatus);
  // A zero pending count does not mean the worker has retired the old keys.
  for (let attempt = 0; attempt < 40 && status.rotationInProgress === true; attempt += 1) {
    await delay(250);
    status = objectPayload((await callApi(baseUrl, cookie, '/api/admin/secrets')).payload);
  }
  return status;
}

describe('credential ownership, encryption and recovery', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowInsecureCookies: false });
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
  }, 30_000);

  it('keeps secrets private through API, CLI, rotation, key recovery and database dumps', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const masterKeyBackup = `${environment.masterKeyFile}.backup`;

    const adminEmail = `credentials-admin-${randomUUID()}@example.test`;
    const adminPassword = 'credentials-admin-password';
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: await createBootstrapCode(environment),
        email: adminEmail,
        password: adminPassword,
        birthYear: 1990,
      }),
    });
    expect(bootstrap.status, environment.logs).toBe(201);
    const adminCookie = cookieFrom(bootstrap);

    for (const [email, password] of [
      ['credential-owner@example.test', 'credential-owner-password'],
      ['credential-other@example.test', 'credential-other-password'],
    ]) {
      const created = await callApi(baseUrl, adminCookie, '/api/admin/accounts', {
        method: 'POST', body: { email, password, birthYear: 1990 },
      });
      expect(created.response.status, JSON.stringify(created.payload)).toBe(201);
    }
    const ownerCookie = await signIn(baseUrl, 'credential-owner@example.test', 'credential-owner-password');
    const otherCookie = await signIn(baseUrl, 'credential-other@example.test', 'credential-other-password');
    const ownerSession = await callApi(baseUrl, ownerCookie, '/api/auth/session');
    expect(ownerSession.response.status).toBe(200);
    const ownerAccountId = objectPayload(ownerSession.payload).accountId;
    if (typeof ownerAccountId !== 'string') throw new Error('The owner session has no account id.');
    const otherSession = await callApi(baseUrl, otherCookie, '/api/auth/session');
    expect(otherSession.response.status).toBe(200);
    const otherAccountId = objectPayload(otherSession.payload).accountId;
    if (typeof otherAccountId !== 'string') throw new Error('The other session has no account id.');

    const instanceSecret = 'instance-provider-key-do-not-return';
    const instance = await callApi(baseUrl, adminCookie, '/api/admin/credentials', {
      method: 'PUT', body: { kind: 'provider_api_key', provider: 'openai', value: instanceSecret },
    });
    expect(instance.response.status, JSON.stringify(instance.payload)).toBe(200);
    const instanceMetadata = objectPayload(instance.payload);
    expect(instanceMetadata).toMatchObject({ kind: 'provider_api_key', provider: 'openai', lastFour: 'turn' });
    const instanceId = instanceMetadata.credentialId;
    if (typeof instanceId !== 'string') throw new Error('The instance credential has no id.');
    expect(JSON.stringify(instance.payload)).not.toContain(instanceSecret);
    const shortSecret = 'xyz';
    const shortCredential = await callApi(baseUrl, adminCookie, '/api/admin/credentials', {
      method: 'PUT', body: { kind: 'provider_api_key', provider: 'short-test', value: shortSecret },
    });
    expect(shortCredential.response.status, JSON.stringify(shortCredential.payload)).toBe(200);
    const shortMetadata = objectPayload(shortCredential.payload);
    expect(shortMetadata.lastFour).toBeNull();
    expect(JSON.stringify(shortCredential.payload)).not.toContain(shortSecret);
    if (typeof shortMetadata.credentialId !== 'string') throw new Error('The short test credential has no id.');
    const removedShortCredential = await callApi(baseUrl, adminCookie, `/api/admin/credentials/${shortMetadata.credentialId}`, { method: 'DELETE' });
    expect(removedShortCredential.response.status).toBe(200);
    expect(await withCredentialVault((vault) => vault.readSecret({
      ownerKind: 'account',
      kind: 'provider_oauth',
      accountId: ownerAccountId,
      credentialId: instanceId,
    }))).toBeNull();
    const forbiddenInstanceList = await callApi(baseUrl, ownerCookie, '/api/admin/credentials');
    expect(forbiddenInstanceList.response.status).toBe(403);
    const forbiddenInstanceDelete = await callApi(baseUrl, ownerCookie, `/api/admin/credentials/${instanceId}`, { method: 'DELETE' });
    expect(forbiddenInstanceDelete.response.status).toBe(403);

    const oauthDatabase = createDatabase(environment.databaseUrl);
    const oauthVault = new CredentialVault(oauthDatabase.pool, environment.masterKeyFile, () => environment.clock.now());
    const oauthRuntime = {
      database: oauthDatabase,
      vault: oauthVault,
      auth: authConfiguration({ ...process.env, MENTAT_DEPLOYMENT_MODE: 'self-hosted' }),
    };
    let receivedCallbackUrl: string | undefined;
    const controlledOAuth = {
      login: async (callbacks: {
        readonly signal: AbortSignal;
        readonly notify: (event: { readonly type: 'auth_url'; readonly url: string }) => void;
        readonly prompt: (prompt: { readonly signal?: AbortSignal }) => Promise<string>;
      }) => {
        callbacks.notify({ type: 'auth_url', url: 'https://auth.openai.com/authorize?controlled=1' });
        receivedCallbackUrl = await callbacks.prompt({ signal: callbacks.signal });
        return {
          type: 'oauth',
          access: 'unused-controlled-access',
          refresh: 'unused-controlled-refresh',
          expires: environment.clock.now().getTime() + 60_000,
          clientId: 'controlled-test-client',
          scopes: ['chatgpt.tokens.use.direct'],
        };
      },
    } as unknown as NonNullable<Parameters<typeof startChatGPTOAuthLogin>[2]>;
    try {
      await expect(startChatGPTOAuthLogin({
        ...oauthRuntime,
        auth: { ...oauthRuntime.auth, deploymentMode: 'managed' },
      }, ownerAccountId, controlledOAuth)).rejects.toMatchObject({ code: 'managed_disabled', status: 403 });

      const ownerOAuthStart = await startChatGPTOAuthLogin(oauthRuntime, ownerAccountId, controlledOAuth);
      expect(new URL(ownerOAuthStart.authorizationUrl).host).toBe('auth.openai.com');
      const competingOwnerOAuthStart = startChatGPTOAuthLogin(oauthRuntime, ownerAccountId, controlledOAuth);
      await expect(competingOwnerOAuthStart).rejects.toMatchObject({ code: 'login_busy', status: 409 });
      const otherOAuthStart = await startChatGPTOAuthLogin(oauthRuntime, otherAccountId, controlledOAuth);

      let crossAccountError: unknown;
      try {
        getChatGPTOAuthLogin(otherAccountId, ownerOAuthStart.loginId);
      } catch (error) {
        crossAccountError = error;
      }
      expect(crossAccountError).toMatchObject({ code: 'login_missing', status: 404 });
      expect(getChatGPTOAuthLogin(otherAccountId, otherOAuthStart.loginId)).toMatchObject({
        loginId: otherOAuthStart.loginId,
        status: 'pending',
      });
      const otherCredentialsBeforeCallback = await callApi(baseUrl, otherCookie, '/api/account/credentials');
      expect(otherCredentialsBeforeCallback.response.status).toBe(200);
      expect(otherCredentialsBeforeCallback.payload).toEqual([]);
      await expect(cancelChatGPTOAuthLogin(ownerAccountId, ownerOAuthStart.loginId, oauthVault)).resolves.toBe(true);
      const finalCallbackUrl = 'http://127.0.0.1:1455/auth/callback?code=controlled-code&state=controlled-state';
      submitChatGPTOAuthCallback(otherAccountId, otherOAuthStart.loginId, finalCallbackUrl);
      for (
        let attempt = 0;
        attempt < 40 && getChatGPTOAuthLogin(otherAccountId, otherOAuthStart.loginId).status !== 'connected';
        attempt += 1
      ) {
        await delay(10);
      }
      expect(receivedCallbackUrl).toBe(finalCallbackUrl);
      expect(getChatGPTOAuthLogin(otherAccountId, otherOAuthStart.loginId)).toMatchObject({ status: 'connected' });
      const linkedOAuthMetadata = await oauthVault.listPersonalCredentials(otherAccountId);
      expect(linkedOAuthMetadata).toHaveLength(1);
      const linkedOAuthSecret = await oauthVault.readSecret({
        ownerKind: 'account',
        kind: 'provider_oauth',
        accountId: otherAccountId,
        credentialId: linkedOAuthMetadata[0]!.credentialId,
      });
      expect(linkedOAuthSecret).toContain('unused-controlled-access');
    } finally {
      await oauthDatabase.pool.end();
    }
    const manualOAuth = await callApi(baseUrl, ownerCookie, '/api/account/credentials', {
      method: 'PUT', body: { provider: 'openai', accessToken: 'manual-oauth-token', refreshToken: 'manual-refresh-token' },
    });
    expect(manualOAuth.response.status).toBe(405);
    const ownerPersonalCredentials = await callApi(baseUrl, ownerCookie, '/api/account/credentials');
    expect(ownerPersonalCredentials.payload).toEqual([]);
    const otherPersonalCredentials = await callApi(baseUrl, otherCookie, '/api/account/credentials');
    expect(otherPersonalCredentials.response.status).toBe(200);
    expect(otherPersonalCredentials.payload).toHaveLength(1);
    expect(otherPersonalCredentials.payload).toMatchObject([
      { ownerKind: 'account', kind: 'provider_oauth', provider: 'openai' },
    ]);

    const oauthAccessSecret = 'personal-oauth-access-for-disconnect';
    const oauthRefreshSecret = 'personal-oauth-refresh-for-disconnect';
    const linkedOAuth = await withCredentialVault((vault) => vault.store({
      ownerKind: 'account',
      kind: 'provider_oauth',
      accountId: ownerAccountId,
      provider: 'openai',
      oauthCredential: {
        type: 'oauth',
        access: oauthAccessSecret,
        refresh: oauthRefreshSecret,
        expires: environment.clock.now().getTime() + 60_000,
        clientId: 'controlled-test-client',
        scopes: ['chatgpt.tokens.use.direct'],
      },
    }));
    let revocationAttempted = false;
    const disconnectedOAuth = await withCredentialVault((vault) =>
      disconnectPersonalChatGPTCredential(ownerAccountId, linkedOAuth.credentialId, vault, async (serialized) => {
        revocationAttempted = true;
        expect(serialized).toContain(oauthRefreshSecret);
        await expect(vault.readSecret({
          ownerKind: 'account',
          kind: 'provider_oauth',
          accountId: ownerAccountId,
          credentialId: linkedOAuth.credentialId,
        })).resolves.toBeNull();
        return false;
      }),
    );
    expect(disconnectedOAuth.removed?.credentialId).toBe(linkedOAuth.credentialId);
    expect(disconnectedOAuth.revoked).toBe(false);
    expect(revocationAttempted).toBe(true);
    expect((await callApi(baseUrl, ownerCookie, '/api/account/credentials')).payload).toEqual([]);
    const subscriptionConfiguration: ModelConfigurationRequest = {
      role: 'reviewer',
      provider: 'openai',
      api: 'openai-responses',
      accessMode: 'subscription',
      model: 'gpt-6.1-sol',
      endpointCredentialId: null,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    };
    await expect(withCredentialVault((vault) =>
      readProviderSecrets(vault, subscriptionConfiguration, ownerAccountId, () => environment.clock.now()),
    )).rejects.toThrow(/must reconnect/i);

    const project = await callApi(baseUrl, ownerCookie, '/api/projects', {
      method: 'POST',
      body: {
        commandId: newCommandId(),
        topic: 'Preserve this learning project',
        goal: {
          expectedKnowledge: 'How a learning project is retained.',
          expectedCapabilities: 'Recover credentials without losing pedagogical data.',
        },
      },
    });
    expect(project.response.status, JSON.stringify(project.payload)).toBe(202);
    const sourceId = objectPayload(project.payload).projectId;
    if (typeof sourceId !== 'string') throw new Error('The project has no id.');
    const gitSecret = 'git-personal-readonly-token-6655';
    const git = await callApi(baseUrl, ownerCookie, '/api/account/git-credentials', {
      method: 'PUT', body: { sourceId, origin: 'https://git.example.test', token: gitSecret },
    });
    expect(git.response.status, JSON.stringify(git.payload)).toBe(200);
    const gitMetadata = objectPayload(git.payload);
    expect(gitMetadata).toMatchObject({ sourceId, origin: 'https://git.example.test', lastFour: '6655' });
    expect(JSON.stringify(git.payload)).not.toContain(gitSecret);
    const otherGitCredentials = await callApi(baseUrl, otherCookie, '/api/account/git-credentials');
    expect(otherGitCredentials.payload).toEqual([]);
    const gitId = gitMetadata.credentialId;
    if (typeof gitId !== 'string') throw new Error('The Git credential has no id.');
    expect(await withCredentialVault((vault) => vault.readSecret({
      ownerKind: 'account',
      kind: 'git_token',
      accountId: ownerAccountId,
      credentialId: gitId,
      sourceId,
      origin: 'https://git.example.test',
    }))).toBe(gitSecret);
    expect(await withCredentialVault((vault) => vault.readSecret({
      ownerKind: 'account',
      kind: 'git_token',
      accountId: ownerAccountId,
      credentialId: gitId,
      sourceId: randomUUID(),
      origin: 'https://git.example.test',
    }))).toBeNull();
    expect(await withCredentialVault((vault) => vault.readSecret({
      ownerKind: 'account',
      accountId: ownerAccountId,
      kind: 'git_token',
      credentialId: gitId,
      sourceId,
      origin: 'https://attacker.example.test',
    }))).toBeNull();
    const tamperedSourceId = randomUUID();
    const tamperedOrigin = 'https://attacker.example.test';
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query(
        'UPDATE secret_credentials SET source_id = $2, source_origin = $3 WHERE id = $1',
        [gitId, tamperedSourceId, tamperedOrigin],
      );
      await expect(new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now()).readSecret({
        ownerKind: 'account',
        kind: 'git_token',
        accountId: ownerAccountId,
        credentialId: gitId,
        sourceId: tamperedSourceId,
        origin: tamperedOrigin,
      })).rejects.toMatchObject({ code: 'secret_corrupt' });
      await database.pool.query(
        'UPDATE secret_credentials SET source_id = $2, source_origin = $3 WHERE id = $1',
        [gitId, sourceId, 'https://git.example.test'],
      );
    } finally {
      await database.pool.end();
    }
    const disconnected = await callApi(baseUrl, ownerCookie, `/api/account/git-credentials/${sourceId}`, { method: 'DELETE' });
    expect(disconnected.response.status).toBe(200);
    expect(objectPayload(disconnected.payload).message).toMatch(/Revocalo.*Git/i);
    expect(await withCredentialVault((vault) => vault.readSecret({
      ownerKind: 'account',
      kind: 'git_token',
      accountId: ownerAccountId,
      credentialId: gitId,
      sourceId,
      origin: 'https://git.example.test',
    }))).toBeNull();
    expect(JSON.stringify(disconnected.payload)).not.toContain(gitSecret);


    const cliSecret = 'cli-instance-key-3311';
    await expect(environment.runCli([
      'credentials', 'set-instance', '--kind', 'provider_api_key', '--provider', 'anthropic', '--secret-stdin',
    ], `${cliSecret}\n`)).resolves.toMatch(/stored/i);
    const listedByCli = await environment.runCli(['credentials', 'list-instance']);
    expect(listedByCli).toContain('3311');
    expect(listedByCli).not.toContain(cliSecret);
    const cliCredentials = arrayPayload(JSON.parse(listedByCli)).map(objectPayload);
    const cliCredential = cliCredentials.find((entry) => entry.provider === 'anthropic');
    if (!cliCredential || typeof cliCredential.credentialId !== 'string') throw new Error('The CLI did not list its instance credential metadata.');
    expect(await environment.runCli(['credentials', 'disconnect-instance', '--id', cliCredential.credentialId])).toMatch(/removed/i);
    expect(await environment.runCli(['credentials', 'list-instance'])).not.toContain('3311');
    expect(cliCredentials.map((entry) => entry.provider)).toContain('openai');
    const encodedMasterKey = masterKeyFromFile(environment.masterKeyFile);
    const databaseDump = dumpDatabase(environment.databaseUrl);
    expect(databaseDump).not.toContain(encodedMasterKey);

    const rotate = await callApi(baseUrl, adminCookie, '/api/admin/secrets/rotate', { method: 'POST' });
    expect(rotate.response.status, JSON.stringify(rotate.payload)).toBe(202);
    const statusPayload = await waitForRotation(baseUrl, adminCookie, rotate.payload);
    expect(statusPayload).toMatchObject({ keyState: 'ready', rotationPending: 0, rotationInProgress: false });

    const interruptedRotation = await withCredentialVault(async (vault) => ({
      status: await vault.beginRotation(),
      plaintext: await vault.readSecret({ ownerKind: 'instance', credentialId: instanceId }),
    }));
    expect(interruptedRotation.status).toMatchObject({ keyState: 'ready', rotationInProgress: true });
    expect(interruptedRotation.status.rotationPending).toBeGreaterThan(0);
    expect(interruptedRotation.plaintext).toBe(instanceSecret);
    await environment.restart();
    const resumedBaseUrl = environment.baseUrl;
    if (!resumedBaseUrl) throw new Error('The web server did not restart for rotation recovery.');
    const resumedAdminCookie = await signIn(resumedBaseUrl, adminEmail, adminPassword);
    const resumedStatus = await callApi(resumedBaseUrl, resumedAdminCookie, '/api/admin/secrets');
    const resumedPayload = await waitForRotation(resumedBaseUrl, resumedAdminCookie, resumedStatus.payload);
    expect(resumedPayload).toMatchObject({ keyState: 'ready', rotationPending: 0, rotationInProgress: false });
    expect(await withCredentialVault((vault) => vault.readSecret({ ownerKind: 'instance', credentialId: instanceId }))).toBe(instanceSecret);

    copyFileSync(environment.masterKeyFile, masterKeyBackup);
    expect(await withCredentialVault((vault) => vault.status(), masterKeyBackup)).toMatchObject({
      keyState: 'ready',
      credentialCount: 2,
    });
    const originalKeyring = readKeyring(masterKeyBackup);
    if (originalKeyring.status !== 'ready') throw new Error('The rotated key backup is unreadable.');
    const originalActiveKey = originalKeyring.keyring.keys.find((key) => key.id === originalKeyring.keyring.activeKeyId);
    if (!originalActiveKey) throw new Error('The rotated key backup has no active key.');
    const impostor = generateMasterKey(new Date());
    writeKeyring(environment.masterKeyFile, {
      activeKeyId: originalActiveKey.id,
      keys: [{ ...impostor, id: originalActiveKey.id }],
    });
    const wrongKeyStatus = await callApi(resumedBaseUrl, resumedAdminCookie, '/api/admin/secrets');
    expect(objectPayload(wrongKeyStatus.payload).keyState).toBe('wrong');
    const blockedByWrongKey = await callApi(resumedBaseUrl, resumedAdminCookie, '/api/admin/credentials', {
      method: 'PUT', body: { kind: 'provider_api_key', provider: 'openai', value: 'another-key' },
    });
    expect(blockedByWrongKey.response.status, JSON.stringify(blockedByWrongKey.payload)).toBe(503);
    copyFileSync(masterKeyBackup, environment.masterKeyFile);
    const restoredWrongKey = await callApi(resumedBaseUrl, resumedAdminCookie, '/api/admin/secrets/recover', {
      method: 'POST', body: { action: 'reload' },
    });
    expect(objectPayload(restoredWrongKey.payload).keyState).toBe('ready');
    writeFileSync(environment.masterKeyFile, 'not a valid keyring');
    const unreadableKeyStatus = await callApi(resumedBaseUrl, resumedAdminCookie, '/api/admin/secrets');
    expect(objectPayload(unreadableKeyStatus.payload).keyState).toBe('unreadable');
    await environment.restart();
    const unreadableBaseUrl = environment.baseUrl;
    if (!unreadableBaseUrl) throw new Error('The web server did not start with an unreadable key file.');
    const unreadableAdminCookie = await signIn(unreadableBaseUrl, adminEmail, adminPassword);
    const startupUnreadableStatus = await callApi(unreadableBaseUrl, unreadableAdminCookie, '/api/admin/secrets');
    expect(objectPayload(startupUnreadableStatus.payload).keyState).toBe('unreadable');
    expect(existsSync(environment.masterKeyFile)).toBe(true);
    const blockedByUnreadableKey = await callApi(unreadableBaseUrl, unreadableAdminCookie, '/api/admin/credentials', {
      method: 'PUT', body: { kind: 'provider_api_key', provider: 'openai', value: 'another-key' },
    });
    expect(blockedByUnreadableKey.response.status).toBe(503);
    copyFileSync(masterKeyBackup, environment.masterKeyFile);
    const restoredUnreadable = await callApi(unreadableBaseUrl, unreadableAdminCookie, '/api/admin/secrets/recover', {
      method: 'POST', body: { action: 'reload' },
    });
    expect(objectPayload(restoredUnreadable.payload).keyState).toBe('ready');
    rmSync(environment.masterKeyFile);
    await environment.restart();
    const restartedBaseUrl = environment.baseUrl;
    if (!restartedBaseUrl) throw new Error('The web server did not restart.');
    const restartedAdminCookie = await signIn(restartedBaseUrl, adminEmail, adminPassword);
    const missingKeyStatus = await callApi(restartedBaseUrl, restartedAdminCookie, '/api/admin/secrets');
    expect(objectPayload(missingKeyStatus.payload).keyState).toBe('missing');
    expect(existsSync(environment.masterKeyFile)).toBe(false);
    const blockedWrite = await callApi(restartedBaseUrl, restartedAdminCookie, '/api/admin/credentials', {
      method: 'PUT', body: { kind: 'provider_api_key', provider: 'openai', value: 'another-key' },
    });
    expect(blockedWrite.response.status).toBe(503);

    copyFileSync(masterKeyBackup, environment.masterKeyFile);
    const restored = await callApi(restartedBaseUrl, restartedAdminCookie, '/api/admin/secrets/recover', {
      method: 'POST', body: { action: 'reload' },
    });
    expect(objectPayload(restored.payload).keyState).toBe('ready');
    rmSync(environment.masterKeyFile);
    await environment.restart();
    const discardedBaseUrl = environment.baseUrl;
    if (!discardedBaseUrl) throw new Error('The web server did not restart after key loss.');
    const discardedAdminCookie = await signIn(discardedBaseUrl, adminEmail, adminPassword);
    const discarded = await callApi(discardedBaseUrl, discardedAdminCookie, '/api/admin/secrets/recover', {
      method: 'POST', body: { action: 'discard', confirmation: 'DISCARD_CREDENTIALS' },
    });
    expect(discarded.response.status, JSON.stringify(discarded.payload)).toBe(200);
    expect(objectPayload(discarded.payload)).toMatchObject({ keyState: 'ready', credentialCount: 0 });
    const retainedProjects = await callApi(discardedBaseUrl, ownerCookie, '/api/projects');
    expect(retainedProjects.response.status).toBe(200);
    expect(arrayPayload(retainedProjects.payload).some((entry) => objectPayload(entry).topic === 'Preserve this learning project')).toBe(true);
    const instanceListAfterDiscard = await callApi(discardedBaseUrl, discardedAdminCookie, '/api/admin/credentials');
    expect(arrayPayload(instanceListAfterDiscard.payload)).toEqual([]);
    const personalListAfterDiscard = await callApi(discardedBaseUrl, ownerCookie, '/api/account/credentials');
    expect(arrayPayload(personalListAfterDiscard.payload)).toEqual([]);
    expect(await environment.runCli(['credentials', 'disconnect-instance', '--id', instanceId])).toMatch(/removed|not found/i);
    expect(await environment.runCli(['secrets', 'status'])).toContain('ready');
    for (const secret of [instanceSecret, 'manual-oauth-token', 'manual-refresh-token', oauthAccessSecret, oauthRefreshSecret, gitSecret, cliSecret]) {
      expect(environment.logs).not.toContain(secret);
    }
    rmSync(masterKeyBackup, { force: true });
  }, 120_000);
});

describe('empty vault rotation completion', () => {
  let rotationEnvironment: TestEnvironment;
  beforeAll(async () => {
    rotationEnvironment = await createTestEnvironment({ startWeb: true, startWorker: true });
  }, 90_000);
  afterAll(async () => {
    await rotationEnvironment?.close();
  }, 30_000);

  it('waits for an empty-vault rotation to retire its old key', async () => {
    const baseUrl = rotationEnvironment.baseUrl;
    if (!baseUrl) throw new Error('The rotation test web server did not start.');
    const bootstrap = await callApi(baseUrl, '', '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        code: await createBootstrapCode(rotationEnvironment),
        email: 'empty-vault@example.test',
        password: 'empty-vault-admin-password',
        birthYear: 1990,
      },
    });
    expect(bootstrap.response.status).toBe(201);
    const cookie = cookieFrom(bootstrap.response);
    const rotation = await callApi(baseUrl, cookie, '/api/admin/secrets/rotate', { method: 'POST' });
    expect(rotation.response.status).toBe(202);
    expect(rotation.payload).toMatchObject({ rotationPending: 0, rotationInProgress: true });
    expect(await waitForRotation(baseUrl, cookie, rotation.payload))
      .toMatchObject({ keyState: 'ready', credentialCount: 0, rotationPending: 0, rotationInProgress: false });
  });
});
