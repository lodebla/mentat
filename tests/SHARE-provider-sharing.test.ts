// SHARE: the administrator's ChatGPT link also serves the accounts that have not linked their own, unless the administrator turns
// the instance setting off. An account's own link always comes first.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { CredentialVault } from '../packages/secrets/src/vault';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { readProviderSecrets } from '../apps/worker/src/provider-verifications';

let environment: TestEnvironment;
let database: DatabaseConnection;
let vault: CredentialVault;
let admin: MentatClient;
let learner: MentatClient;
let adminId = '';
let learnerId = '';

const subscription: ModelConfigurationRequest = {
  role: 'tutor', provider: 'openai', api: 'openai-responses', accessMode: 'subscription', model: 'gpt-6-luna',
  endpointCredentialId: null, apiKeyCredentialId: null, parameters: { reasoningEffort: 'low' },
};

function client(baseUrl: string): MentatClient {
  let cookie = '';
  return new MentatClient({
    baseUrl,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
      return response;
    },
  });
}

function link(accountId: string, owner: string) {
  return vault.store({
    ownerKind: 'account', kind: 'provider_oauth', accountId, provider: 'openai',
    oauthCredential: {
      type: 'oauth', access: `${owner}-access`, refresh: `${owner}-refresh`, expires: environment.clock.now().getTime() + 3_600_000,
      clientId: 'controlled-test-client', scopes: ['chatgpt.tokens.use.direct'],
    },
  });
}

const tokenFor = (accountId: string) => readProviderSecrets(vault, subscription, accountId, () => environment.clock.now()).then(({ apiKey }) => apiKey);

describe('SHARE: provider esteso agli altri account', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    const baseUrl = environment.baseUrl ?? '';
    database = createDatabase(environment.databaseUrl);
    vault = new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now());
    admin = client(baseUrl);
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'share-admin@example.test', password: 'a-long-share-admin-password', birthYear: 1985 });
    adminId = (await admin.getSession()).accountId;
    learnerId = (await admin.createAccount({ email: 'share-learner@example.test', password: 'a-long-share-learner-password', birthYear: 1994 })).accountId;
    learner = client(baseUrl);
    await learner.login({ identifier: 'share-learner@example.test', password: 'a-long-share-learner-password' });
  }, 90_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 30_000);

  it('senza alcun collegamento il learner risulta non collegato e la chiamata è rifiutata', async () => {
    expect(await admin.getProviderSharing()).toEqual({ extendToAccounts: true });
    expect(await learner.getPersonalProviderStatus()).toMatchObject({ state: 'not_connected', sharedByAdministrator: false });
    await expect(tokenFor(learnerId)).rejects.toThrow(/must reconnect/i);
  });

  it('in modo predefinito il learner senza collegamento usa quello dell’amministratore', async () => {
    await link(adminId, 'admin');
    expect(await tokenFor(learnerId)).toBe('admin-access');
    expect(await learner.getPersonalProviderStatus()).toMatchObject({ state: 'unknown', sharedByAdministrator: true });
    expect(await admin.getPersonalProviderStatus()).toMatchObject({ sharedByAdministrator: false });
    // The learner still sees no credential of the administrator.
    expect(await learner.getPersonalCredentials()).toEqual([]);
  });

  it('con l’impostazione spenta ogni account usa solo il proprio collegamento', async () => {
    expect(await admin.setProviderSharing({ extendToAccounts: false })).toEqual({ extendToAccounts: false });
    expect(await admin.getProviderSharing()).toEqual({ extendToAccounts: false });
    await expect(tokenFor(learnerId)).rejects.toThrow(/must reconnect/i);
    expect(await learner.getPersonalProviderStatus()).toMatchObject({ state: 'not_connected', sharedByAdministrator: false });
    expect(await tokenFor(adminId)).toBe('admin-access');
  });

  it('il collegamento proprio viene prima di quello dell’amministratore', async () => {
    await admin.setProviderSharing({ extendToAccounts: true });
    await link(learnerId, 'learner');
    expect(await tokenFor(learnerId)).toBe('learner-access');
    expect(await learner.getPersonalProviderStatus()).toMatchObject({ sharedByAdministrator: false });
  });

  it('il collegamento di un amministratore disattivato o di un altro learner non viene esteso', async () => {
    const otherId = (await admin.createAccount({ email: 'share-other@example.test', password: 'a-long-share-other-password', birthYear: 1990 })).accountId;
    // Only the administrator's link is extended: the learner's own link serves nobody else.
    await database.pool.query("DELETE FROM secret_credentials WHERE account_id = $1 AND kind = 'provider_oauth'", [adminId]);
    await expect(tokenFor(otherId)).rejects.toThrow(/must reconnect/i);
    await link(adminId, 'admin');
    expect(await tokenFor(otherId)).toBe('admin-access');
    await database.pool.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [adminId, environment.clock.now()]);
    await expect(tokenFor(otherId)).rejects.toThrow(/must reconnect/i);
  });
});
