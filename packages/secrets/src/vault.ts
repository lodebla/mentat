import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import type { ModelConfigurationRequest } from '@mentat/contract';
import { createImmutableModelConfiguration } from '@mentat/llm';
import {
  createKeyCheck,
  generateMasterKey,
  openSecret,
  readKeyring,
  sealSecret,
  SecretError,
  verifyKeyCheck,
  withNewActiveKey,
  withOnlyActiveKey,
  writeKeyring,
  type KeyCheck,
  type Keyring,
  type SecretBinding,
} from './index';

const vaultAdvisoryLock = 475839104;
const rotationBatchSize = 100;

export type CredentialKind = 'provider_api_key' | 'provider_endpoint' | 'provider_oauth' | 'git_token';
export type CredentialOwnerKind = 'instance' | 'account';
export type CredentialKeyState = 'ready' | 'missing' | 'unreadable' | 'wrong' | 'check_missing';

export interface CredentialMetadata {
  readonly credentialId: string;
  readonly ownerKind: CredentialOwnerKind;
  readonly kind: CredentialKind;
  readonly provider: string;
  readonly sourceId: string | null;
  readonly origin: string | null;
  readonly lastFour: string | null;
  readonly conditionsSummary: string | null;
  readonly linkedAt: string;
}

export interface CredentialVaultStatus {
  readonly keyState: CredentialKeyState;
  readonly credentialCount: number;
  readonly rotationPending: number;
  readonly rotationInProgress: boolean;
}

export type CredentialWrite =
  | { readonly ownerKind: 'instance'; readonly kind: 'provider_api_key'; readonly provider: string; readonly value: string }
  | { readonly ownerKind: 'instance'; readonly kind: 'provider_endpoint'; readonly provider: string; readonly value: string; readonly conditionsSummary?: string | null }
  | { readonly ownerKind: 'account'; readonly kind: 'provider_oauth'; readonly accountId: string; readonly provider: 'openai'; readonly oauthCredential: Readonly<Record<string, unknown>> }
  | { readonly ownerKind: 'account'; readonly kind: 'git_token'; readonly accountId: string; readonly sourceId: string; readonly origin: string; readonly token: string };

export type CredentialRead =
  | { readonly ownerKind: 'instance'; readonly credentialId: string; readonly endpointCredentialId?: string | null }
  | { readonly ownerKind: 'account'; readonly kind: 'provider_oauth'; readonly accountId: string; readonly credentialId: string }
  | {
      readonly ownerKind: 'account';
      readonly kind: 'git_token';
      readonly accountId: string;
      readonly credentialId: string;
      readonly sourceId: string;
      readonly origin: string;
    };

export class CredentialVaultError extends Error {
  override readonly name = 'CredentialVaultError';

  constructor(readonly code: CredentialVaultErrorCode, message: string) {
    super(message);
  }
}

export type CredentialVaultErrorCode =
  | 'credential_store_locked'
  | 'key_missing'
  | 'key_unreadable'
  | 'key_wrong'
  | 'key_check_missing'
  | 'secret_corrupt'
  | 'rotation_in_progress'
  | 'not_found'
  | 'invalid_origin';

interface CredentialRow {
  id: string;
  owner_kind: CredentialOwnerKind;
  account_id: string | null;
  kind: CredentialKind;
  provider: string;
  source_id: string | null;
  source_origin: string | null;
  conditions_summary: string | null;
  last_four: string | null;
  linked_at: Date;
  key_id: string;
  ciphertext: string;
}

interface KeyCheckRow {
  key_id: string;
  value: string;
}

interface CredentialCountRow {
  count: string;
}

interface KeyCountRow {
  key_id: string;
  count: string;
}

interface ValidatedRing {
  readonly keyring: Keyring | null;
  readonly keyState: CredentialKeyState;
  readonly credentialCount: number;
  readonly countsByKey: ReadonlyMap<string, number>;
}

export function defaultMasterKeyPath(): string {
  return process.env.MENTAT_MASTER_KEY_FILE ?? join(homedir(), '.mentat', 'master-key.json');
}

export function normalizeGitOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CredentialVaultError('invalid_origin', 'Use an HTTPS origin without credentials, path, query, or fragment.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new CredentialVaultError('invalid_origin', 'Use an HTTPS origin without credentials, path, query, or fragment.');
  }
  return url.origin;
}

function validatedOAuthAccessToken(credential: Readonly<Record<string, unknown>>): string {
  if (credential.type !== 'oauth' || typeof credential.access !== 'string' || !credential.access.trim() ||
    typeof credential.refresh !== 'string' || !credential.refresh.trim() ||
    typeof credential.expires !== 'number' || !Number.isFinite(credential.expires) ||
    typeof credential.clientId !== 'string' || !credential.clientId.trim() ||
    !Array.isArray(credential.scopes) || !credential.scopes.every((scope) => typeof scope === 'string')) {
    throw new TypeError('Invalid ChatGPT OAuth credential.');
  }
  return credential.access;
}

export class CredentialVault {
  constructor(
    private readonly pool: Pool,
    private readonly keyFilePath = defaultMasterKeyPath(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Serializes refresh/store/disconnect operations for one account across processes.
   * The session advisory lock does not hold a database transaction during provider I/O.
   */
  async withPersonalOAuthLock<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const lockKey = `mentat:personal-oauth:${accountId}`;
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
      locked = true;
      return await operation();
    } finally {
      let releaseError: Error | undefined;
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
        } catch (error) {
          releaseError = error instanceof Error ? error : new Error('Failed to release the OAuth account lock.');
        }
      }
      client.release(releaseError);
    }
  }

  /** Create the first key only when the file is absent and there are no stored credentials. */
  async initialize(): Promise<CredentialVaultStatus> {
    return this.withSessionLock(async (client) => {
      const keyState = readKeyring(this.keyFilePath);
      const count = await this.credentialCount(client);
      if (keyState.status === 'absent' && count === 0) {
        const key = generateMasterKey(this.now());
        const keyring: Keyring = { activeKeyId: key.id, keys: [key] };
        writeKeyring(this.keyFilePath, keyring);
        await client.query('BEGIN');
        try {
          await this.insertKeyCheck(client, createKeyCheck(key));
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      return this.statusLocked(client);
    });
  }

  async status(): Promise<CredentialVaultStatus> {
    return this.withSessionLock((client) => this.statusLocked(client));
  }

  async reloadKeyring(): Promise<CredentialVaultStatus> {
    return this.withSessionLock((client) => this.statusLocked(client));
  }

  async discardCredentialsAndGenerateKey(): Promise<CredentialVaultStatus> {
    return this.withSessionLock(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('DELETE FROM secret_credentials');
        await client.query('DELETE FROM secret_key_checks');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }

      const key = generateMasterKey(this.now());
      const keyring: Keyring = { activeKeyId: key.id, keys: [key] };
      writeKeyring(this.keyFilePath, keyring);
      await client.query('BEGIN');
      try {
        await this.insertKeyCheck(client, createKeyCheck(key));
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      return this.statusLocked(client);
    });
  }

  async listInstanceCredentials(): Promise<readonly CredentialMetadata[]> {
    const result = await this.pool.query<CredentialRow>(
      `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext
       FROM secret_credentials WHERE owner_kind = 'instance' AND active ORDER BY kind, provider, linked_at, id`,
    );
    return result.rows.map(toMetadata);
  }

  async getInstanceCredential(credentialId: string): Promise<CredentialMetadata | null> {
    const result = await this.pool.query<CredentialRow>(
      `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext
       FROM secret_credentials WHERE owner_kind = 'instance' AND id = $1`,
      [credentialId],
    );
    return result.rows[0] ? toMetadata(result.rows[0]) : null;
  }

  async listPersonalCredentials(accountId: string): Promise<readonly CredentialMetadata[]> {
    const result = await this.pool.query<CredentialRow>(
      `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext
       FROM secret_credentials WHERE owner_kind = 'account' AND account_id = $1 AND kind = 'provider_oauth'
       ORDER BY provider, linked_at, id`,
      [accountId],
    );
    return result.rows.map(toMetadata);
  }

  /**
   * SHARE: the account whose OAuth link serves `accountId` for a provider. Its own link first; otherwise the active administrator's,
   * unless the instance stopped extending providers to the other accounts (`provider_sharing`: extended when no row says otherwise).
   */
  async oauthCredentialOwner(accountId: string, provider: string): Promise<string | null> {
    const result = await this.pool.query<{ account_id: string }>(
      `SELECT c.account_id
       FROM secret_credentials c
       JOIN accounts a ON a.id = c.account_id
       WHERE c.owner_kind = 'account' AND c.kind = 'provider_oauth' AND c.provider = $2
         AND (c.account_id = $1 OR (a.is_admin AND a.deactivated_at IS NULL
           AND COALESCE((SELECT extend_to_accounts FROM provider_sharing WHERE singleton), true)))
       ORDER BY (c.account_id = $1) DESC
       LIMIT 1`,
      [accountId, provider],
    );
    return result.rows[0]?.account_id ?? null;
  }

  async listGitCredentials(accountId: string): Promise<readonly CredentialMetadata[]> {
    const result = await this.pool.query<CredentialRow>(
      `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext
       FROM secret_credentials WHERE owner_kind = 'account' AND account_id = $1 AND kind = 'git_token'
       ORDER BY source_id, linked_at, id`,
      [accountId],
    );
    return result.rows.map(toMetadata);
  }

  async store(input: CredentialWrite, transaction?: PoolClient): Promise<CredentialMetadata> {
    const operation = async (client: PoolClient): Promise<CredentialMetadata> => {
      const validated = await this.validateKeyring(client);
      const keyring = this.requireReady(validated);
      const accountId = input.ownerKind === 'account' ? input.accountId : null;
      const sourceId = input.kind === 'git_token' ? input.sourceId : null;
      const sourceOrigin = input.kind === 'git_token' ? normalizeGitOrigin(input.origin) : null;
      const oauthAccessToken = input.kind === 'provider_oauth' ? validatedOAuthAccessToken(input.oauthCredential) : null;
      const plaintext = input.kind === 'provider_oauth'
        ? JSON.stringify(input.oauthCredential)
        : input.kind === 'git_token' ? input.token : input.value;
      const lastFourValue = oauthAccessToken ?? plaintext;
      const lastFour = lastFourValue.length >= 4 ? lastFourValue.slice(-4) : null;
      const kind = input.kind;
      const provider = input.kind === 'git_token' ? 'git' : input.provider;
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM secret_credentials
         WHERE owner_kind = $1 AND account_id IS NOT DISTINCT FROM $2 AND kind = $3
           AND provider = $4 AND source_id IS NOT DISTINCT FROM $5 AND active
         FOR UPDATE`,
        [input.ownerKind, accountId, kind, provider, sourceId],
      );
      const oldEndpointId = kind === 'provider_endpoint' ? existing.rows[0]?.id : undefined;
      const id = oldEndpointId ? randomUUID() : existing.rows[0]?.id ?? randomUUID();
      if (oldEndpointId) await client.query('UPDATE secret_credentials SET active = false WHERE id = $1', [oldEndpointId]);
      const binding = bindingFor({
        id,
        ownerKind: input.ownerKind,
        ownerId: accountId ?? 'instance',
        kind,
        provider,
        sourceId,
        origin: sourceOrigin,
      });
      const sealed = sealSecret(keyring, binding, plaintext);
      const conditionsSummary = input.kind === 'provider_endpoint'
        ? (input.conditionsSummary?.trim() || null)
        : null;
      const linkedAt = this.now();
      const values = [id, input.ownerKind, accountId, kind, provider, sourceId, sourceOrigin, conditionsSummary,
        lastFour, linkedAt, sealed.keyId, sealed.ciphertext];
      const saved = existing.rows[0] && !oldEndpointId
        ? await client.query<CredentialRow>(
            `UPDATE secret_credentials
             SET source_origin = $2, conditions_summary = $3, last_four = $4, linked_at = $5, key_id = $6, ciphertext = $7
             WHERE id = $1
             RETURNING id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext`,
            [id, sourceOrigin, conditionsSummary, lastFour, linkedAt, sealed.keyId, sealed.ciphertext],
          )
        : await client.query<CredentialRow>(
            `INSERT INTO secret_credentials
               (id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext`,
            values,
          );
      if (oldEndpointId) {
        const configurations = await client.query<{
          role: ModelConfigurationRequest['role']; provider: ModelConfigurationRequest['provider'];
          api: ModelConfigurationRequest['api']; access_mode: ModelConfigurationRequest['accessMode'];
          model: string; api_key_credential_id: string | null; parameters: ModelConfigurationRequest['parameters'];
        }>(
          `SELECT c.role, c.provider, c.api, c.access_mode, c.model, c.api_key_credential_id, c.parameters
           FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id
           WHERE c.endpoint_credential_id = $1 FOR UPDATE OF r`,
          [oldEndpointId],
        );
        for (const row of configurations.rows) {
          // A different server must not inherit an API key. Keep the immutable
          // record for history, but wait for an explicit new pairing for this role.
          if (row.api_key_credential_id) {
            await client.query('DELETE FROM model_role_configurations WHERE role = $1', [row.role]);
            continue;
          }
          const configuration = createImmutableModelConfiguration({
            role: row.role, provider: row.provider, api: row.api, accessMode: row.access_mode,
            model: row.model, endpointCredentialId: id, apiKeyCredentialId: null,
            parameters: row.parameters,
          } as ModelConfigurationRequest);
          await client.query(
            `INSERT INTO model_configurations
              (model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, api_key_credential_id,
               parameters, prompt_version, pi_ai_version, created_by_account_id, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,$12) ON CONFLICT (model_config_id) DO NOTHING`,
            [configuration.modelConfigId, configuration.role, configuration.provider, configuration.api, configuration.accessMode,
              configuration.model, configuration.endpointCredentialId, configuration.apiKeyCredentialId, configuration.parameters,
              configuration.promptVersion, configuration.piAiVersion, linkedAt],
          );
          await client.query(
            `UPDATE model_role_configurations SET model_config_id = $2, verification_status = 'experimental',
             verification_outcome = NULL, updated_at = $3 WHERE role = $1`,
            [row.role, configuration.modelConfigId, linkedAt],
          );
        }
      }
      const row = saved.rows[0];
      if (!row) throw new Error('Credential write did not return a row.');
      return toMetadata(row);
    };
    if (!transaction) return this.withWriteTransaction(operation);
    await transaction.query('SELECT pg_advisory_xact_lock($1)', [vaultAdvisoryLock]);
    return operation(transaction);
  }

  /** Decrypt only for a server-side caller that already knows the owning account and exact source origin. */
  async readSecret(input: CredentialRead): Promise<string | null> {
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const values: unknown[] = [input.ownerKind, input.credentialId];
      const ownerFilter = input.ownerKind === 'account'
        ? `AND account_id = $3 AND kind = $4`
        : `AND account_id IS NULL`;
      if (input.ownerKind === 'account') values.push(input.accountId, input.kind);
      let scopeFilter = '';
      if (input.ownerKind === 'account' && input.kind === 'git_token') {
        scopeFilter = `AND source_id = $${values.length + 1} AND source_origin = $${values.length + 2}`;
        values.push(input.sourceId, normalizeGitOrigin(input.origin));
      }
      if (input.ownerKind === 'instance' && input.endpointCredentialId) {
        // A pinned request may outlive its endpoint. Never give it a replacement key.
        scopeFilter = `AND kind = 'provider_api_key' AND active AND EXISTS (
          SELECT 1 FROM secret_credentials e WHERE e.id = $3 AND e.kind = 'provider_endpoint'
            AND e.provider = secret_credentials.provider AND e.active FOR SHARE)`;
        values.push(input.endpointCredentialId);
      }
      const result = await client.query<CredentialRow>(
        `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, last_four, linked_at, key_id, ciphertext
         FROM secret_credentials WHERE owner_kind = $1 AND id = $2 ${ownerFilter} ${scopeFilter} FOR SHARE`,
        values,
      );
      const row = result.rows[0];
      if (!row) {
        await client.query('COMMIT');
        committed = true;
        return null;
      }
      const validated = await this.validateKeyring(client);
      const keyring = this.requireReady(validated);
      const checkResult = await client.query<KeyCheckRow>('SELECT key_id, value FROM secret_key_checks WHERE key_id = $1', [row.key_id]);
      const checkRow = checkResult.rows[0];
      try {
        return openSecret(keyring, bindingForRow(row), { keyId: row.key_id, ciphertext: row.ciphertext }, toKeyCheck(checkRow));
      } catch (error) {
        throw asVaultError(error);
      }
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  async deleteInstanceCredential(credentialId: string): Promise<CredentialMetadata | null> {
    return this.deleteCredential(`owner_kind = 'instance' AND account_id IS NULL AND id = $1`, [credentialId]);
  }

  async deletePersonalCredential(accountId: string, credentialId: string): Promise<CredentialMetadata | null> {
    return this.deleteCredential(`owner_kind = 'account' AND account_id = $1 AND kind = 'provider_oauth' AND id = $2`, [accountId, credentialId]);
  }

  async deleteGitCredential(accountId: string, sourceId: string): Promise<CredentialMetadata | null> {
    return this.deleteCredential(`owner_kind = 'account' AND account_id = $1 AND kind = 'git_token' AND source_id = $2`, [accountId, sourceId]);
  }

  async beginRotation(): Promise<CredentialVaultStatus> {
    return this.withSessionLock(async (client) => {
      const validated = await this.validateKeyring(client);
      const current = this.requireReady(validated);
      if (current.keys.length > 1) {
        throw new CredentialVaultError('rotation_in_progress', 'A master-key rotation is already in progress.');
      }
      const newKey = generateMasterKey(this.now());
      const rotated = withNewActiveKey(current, newKey);
      writeKeyring(this.keyFilePath, rotated);
      await client.query('BEGIN');
      try {
        await this.insertKeyCheck(client, createKeyCheck(newKey));
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      return this.statusLocked(client);
    });
  }

  /** Re-encrypt one bounded batch; repeating after interruption is safe. */
  async rotateBatch(): Promise<{ readonly pending: number; readonly processed: number }> {
    const client = await this.pool.connect();
    let processed = 0;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [vaultAdvisoryLock]);
      const validated = await this.validateKeyring(client);
      const keyring = this.requireReady(validated);
      const rows = await client.query<CredentialRow>(
        `SELECT id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext
         FROM secret_credentials WHERE key_id <> $1 ORDER BY linked_at, id LIMIT $2 FOR UPDATE`,
        [keyring.activeKeyId, rotationBatchSize],
      );
      const checks = await client.query<KeyCheckRow>('SELECT key_id, value FROM secret_key_checks');
      const checkById = new Map(checks.rows.map((check) => [check.key_id, check]));
      for (const row of rows.rows) {
        let plaintext: string;
        try {
          plaintext = openSecret(keyring, bindingForRow(row), { keyId: row.key_id, ciphertext: row.ciphertext }, toKeyCheck(checkById.get(row.key_id)));
        } catch (error) {
          throw asVaultError(error);
        }
        const sealed = sealSecret(keyring, bindingForRow(row), plaintext);
        await client.query('UPDATE secret_credentials SET key_id = $2, ciphertext = $3 WHERE id = $1', [row.id, sealed.keyId, sealed.ciphertext]);
        processed += 1;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    const status = await this.status();
    if (status.keyState === 'ready' && status.rotationPending === 0) await this.finishRotation();
    return { pending: status.rotationPending, processed };
  }

  private async finishRotation(): Promise<void> {
    await this.withSessionLock(async (client) => {
      const validated = await this.validateKeyring(client);
      const current = this.requireReady(validated);
      const oldKeyRows = await client.query<CredentialCountRow>(
        'SELECT count(*) FROM secret_credentials WHERE key_id <> $1',
        [current.activeKeyId],
      );
      if (Number(oldKeyRows.rows[0]?.count ?? '0') > 0) return;
      writeKeyring(this.keyFilePath, withOnlyActiveKey(current));
      await client.query('DELETE FROM secret_key_checks WHERE key_id <> $1', [current.activeKeyId]);
    });
  }

  private async deleteCredential(where: string, values: readonly unknown[]): Promise<CredentialMetadata | null> {
    return this.withWriteTransaction(async (client) => {
      const result = await client.query<CredentialRow>(
        `DELETE FROM secret_credentials WHERE ${where}
         RETURNING id, owner_kind, account_id, kind, provider, source_id, source_origin, conditions_summary, last_four, linked_at, key_id, ciphertext`,
        [...values],
      );
      return result.rows[0] ? toMetadata(result.rows[0]) : null;
    });
  }

  private async statusLocked(client: PoolClient): Promise<CredentialVaultStatus> {
    const validated = await this.validateKeyring(client);
    const rotationPending = validated.keyring
      ? [...validated.countsByKey.entries()].filter(([keyId]) => keyId !== validated.keyring?.activeKeyId).reduce((total, [, count]) => total + count, 0)
      : validated.credentialCount;
    return {
      keyState: validated.keyState,
      credentialCount: validated.credentialCount,
      rotationPending,
      rotationInProgress: validated.keyState === 'ready' && Boolean(validated.keyring && validated.keyring.keys.length > 1),
    };
  }

  private async validateKeyring(queryable: Pool | PoolClient): Promise<ValidatedRing> {
    const keyState = readKeyring(this.keyFilePath);
    const [countResult, countsResult] = await Promise.all([
      queryable.query<CredentialCountRow>('SELECT count(*) FROM secret_credentials'),
      queryable.query<KeyCountRow>('SELECT key_id, count(*) FROM secret_credentials GROUP BY key_id'),
    ]);
    const credentialCount = Number(countResult.rows[0]?.count ?? '0');
    const countsByKey = new Map(countsResult.rows.map((row) => [row.key_id, Number(row.count)]));
    if (keyState.status === 'absent') {
      return { keyring: null, keyState: 'missing', credentialCount, countsByKey };
    }
    if (keyState.status === 'unreadable') {
      return { keyring: null, keyState: 'unreadable', credentialCount, countsByKey };
    }

    const checkResult = await queryable.query<KeyCheckRow>('SELECT key_id, value FROM secret_key_checks');
    const checks = new Map(checkResult.rows.map((row) => [row.key_id, { keyId: row.key_id, value: row.value }]));
    for (const key of keyState.keyring.keys) {
      let check = checks.get(key.id);
      if (!check) {
        if ((countsByKey.get(key.id) ?? 0) > 0) {
          return { keyring: keyState.keyring, keyState: 'check_missing', credentialCount, countsByKey };
        }
        check = createKeyCheck(key);
        await queryable.query(
          'INSERT INTO secret_key_checks (key_id, value, created_at) VALUES ($1, $2, $3) ON CONFLICT (key_id) DO NOTHING',
          [check.keyId, check.value, this.now()],
        );
      }
      if (verifyKeyCheck(keyState.keyring, check) !== 'ok') {
        return { keyring: keyState.keyring, keyState: 'wrong', credentialCount, countsByKey };
      }
    }
    for (const keyId of countsByKey.keys()) {
      if (!keyState.keyring.keys.some((key) => key.id === keyId)) {
        return { keyring: keyState.keyring, keyState: 'missing', credentialCount, countsByKey };
      }
    }
    return { keyring: keyState.keyring, keyState: 'ready', credentialCount, countsByKey };
  }

  private async credentialCount(queryable: Pool | PoolClient): Promise<number> {
    const result = await queryable.query<CredentialCountRow>('SELECT count(*) FROM secret_credentials');
    return Number(result.rows[0]?.count ?? '0');
  }

  private async insertKeyCheck(client: PoolClient, check: KeyCheck): Promise<void> {
    await client.query(
      'INSERT INTO secret_key_checks (key_id, value, created_at) VALUES ($1, $2, $3) ON CONFLICT (key_id) DO UPDATE SET value = EXCLUDED.value, created_at = EXCLUDED.created_at',
      [check.keyId, check.value, this.now()],
    );
  }

  private requireReady(validated: ValidatedRing): Keyring {
    if (validated.keyState === 'ready' && validated.keyring) return validated.keyring;
    const codes: Record<CredentialKeyState, CredentialVaultErrorCode> = {
      missing: 'key_missing',
      unreadable: 'key_unreadable',
      wrong: 'key_wrong',
      check_missing: 'key_check_missing',
      ready: 'key_missing',
    };
    throw new CredentialVaultError(codes[validated.keyState], 'Credential use is blocked because the master key is unavailable or invalid.');
  }

  private async withWriteTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [vaultAdvisoryLock]);
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async withSessionLock<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock($1)', [vaultAdvisoryLock]);
      locked = true;
      return await operation(client);
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock($1)', [vaultAdvisoryLock]).catch(() => undefined);
      client.release();
    }
  }
}

function toMetadata(row: CredentialRow): CredentialMetadata {
  return {
    credentialId: row.id,
    ownerKind: row.owner_kind,
    kind: row.kind,
    provider: row.provider,
    sourceId: row.source_id,
    origin: row.source_origin,
    conditionsSummary: row.conditions_summary,
    lastFour: row.last_four,
    linkedAt: row.linked_at.toISOString(),
  };
}

function bindingFor(input: {
  readonly id: string;
  readonly ownerKind: CredentialOwnerKind;
  readonly ownerId: string;
  readonly kind: CredentialKind;
  readonly provider: string;
  readonly sourceId: string | null;
  readonly origin: string | null;
}): SecretBinding {
  return {
    secretId: input.id,
    ownerKind: input.ownerKind,
    ownerId: input.ownerId,
    kind: JSON.stringify([input.kind, input.provider, input.sourceId, input.origin]),
  };
}

function bindingForRow(row: CredentialRow): SecretBinding {
  return bindingFor({
    id: row.id,
    ownerKind: row.owner_kind,
    ownerId: row.account_id ?? 'instance',
    kind: row.kind,
    provider: row.provider,
    sourceId: row.source_id,
    origin: row.source_origin,
  });
}

function toKeyCheck(row: KeyCheckRow | undefined): KeyCheck | undefined {
  return row ? { keyId: row.key_id, value: row.value } : undefined;
}

function asVaultError(error: unknown): CredentialVaultError {
  if (error instanceof CredentialVaultError) return error;
  if (error instanceof SecretError) {
    const code: CredentialVaultErrorCode = error.code === 'secret_corrupt' ? 'secret_corrupt' : error.code;
    return new CredentialVaultError(code, error.message);
  }
  return new CredentialVaultError('secret_corrupt', 'The credential cannot be decrypted.');
}
