import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { PgBoss } from 'pg-boss';
import { instanceClock } from '../../../packages/instance/src/clock';
import { applyTechnicalRetention, countProviderSimulations, createDatabase, eraseReturnPlan, eraseTargetedObject, expireDeletionLog, readDeletionLog, readMemoryPolicyStatus, secretRotationQueue } from '@mentat/db';
import { readLimits } from '../../../packages/instance/src/limits';
import { CredentialVault } from '@mentat/secrets/vault';
import { runModelsCommand } from './models';
import { runReferenceCasesCommand } from './reference-cases';
import { runTargetLinks } from './target-links';
import { runVerifyReleaseCommand } from './release-verification';
import { runBackupsCommand, runDumpCommand, runRestoreCommand, runUpdateCommand } from './backup';
import { instanceCapabilities } from '../../../packages/instance/src/capabilities';
import { readBuildInfo } from '../../../packages/instance/src/build-info';
import { readOperationalStatus } from '../../../packages/instance/src/operational-status';
import { describeExpectedOrigin } from '../../../packages/instance/src/instance-origin';
import { testModeStatus } from '../../../packages/instance/src/test-mode';
import { knownMigrations } from '../../../packages/db/src/migrations';
import { describeOperationalStatus } from '@mentat/contract';

const bootstrapLifetimeMilliseconds = 15 * 60 * 1000;

function currentTime(): Date {
  return instanceClock().now();
}

function assertSelfHosted(): void {
  const mode = process.env.MENTAT_DEPLOYMENT_MODE ?? 'self-hosted';
  if (mode !== 'self-hosted') {
    throw new Error(mode === 'managed'
      ? 'This command is only available in self-hosted mode.'
      : 'MENTAT_DEPLOYMENT_MODE must be self-hosted or managed.');
  }
}

async function createBootstrapToken(json: boolean): Promise<void> {
  assertSelfHosted();
  const database = createDatabase();
  try {
    // The first account, or a new administrator once the last one was deleted (F23): the instance keeps its configuration and keys.
    const administrators = await database.pool.query('SELECT 1 FROM accounts WHERE is_admin LIMIT 1');
    if (administrators.rowCount) {
      throw new Error('Bootstrap is closed because an administrator account already exists.');
    }

    const code = randomBytes(32).toString('base64url');
    const issuedAt = currentTime();
    const expiresAt = new Date(issuedAt.getTime() + bootstrapLifetimeMilliseconds);
    const tokenHash = createHash('sha256').update(code).digest('hex');
    await database.pool.query(
      'INSERT INTO bootstrap_codes (token_hash, issued_at, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, issuedAt, expiresAt],
    );
    if (json) {
      console.log(JSON.stringify({ code, expiresAt: expiresAt.toISOString() }));
    } else {
      console.log(`Codice monouso (scade ${expiresAt.toISOString()}): ${code}`);
    }
  } finally {
    await database.pool.end();
  }
}

async function resetPassword(emailInput: string): Promise<void> {
  assertSelfHosted();
  const email = emailInput.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid account email.');
  }

  const database = createDatabase();
  const now = currentTime();
  let temporaryPassword = '';
  try {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string }>(
        'SELECT id FROM accounts WHERE lower(email) = $1 FOR UPDATE',
        [email],
      );
      const account = result.rows[0];
      if (!account) throw new Error('Account not found.');

      temporaryPassword = randomBytes(24).toString('base64url');
      const passwordHash = await argon2.hash(temporaryPassword, {
        type: argon2.argon2id,
        memoryCost: 19_456,
        timeCost: 2,
        parallelism: 1,
      });
      await client.query(
        'UPDATE accounts SET password_hash = $2, password_change_required = true WHERE id = $1',
        [account.id, passwordHash],
      );
      await client.query(
        'UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL',
        [account.id, now],
      );
      await client.query(
        `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
         VALUES ($1, $2, 'operator_password_reset', $3)`,
        [randomUUID(), account.id, now],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await database.pool.end();
  }

  console.log(`New password: ${temporaryPassword}`);
}
async function createTestAccount(args: readonly string[]): Promise<void> {
  assertSelfHosted();
  const options = new Map<string, string>();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === '--json') {
      if (json) throw new Error('Do not repeat --json.');
      json = true;
      continue;
    }
    if (option !== '--email' && option !== '--password' && option !== '--birth-year') {
      throw new Error(`Unknown option: ${option}`);
    }
    if (options.has(option)) throw new Error(`Do not repeat ${option}.`);
    const value = args[index + 1];
    if (value === undefined || value === '') throw new Error(`Provide a value for ${option}.`);
    options.set(option, value);
    index += 1;
  }

  const email = options.get('--email')?.trim().toLowerCase();
  const password = options.get('--password');
  const birthYearInput = options.get('--birth-year');
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid account email.');
  }
  if (!password || password.length < 12 || password.length > 256) {
    throw new Error('Provide a password between 12 and 256 characters.');
  }
  if (!birthYearInput || !/^\d{4}$/.test(birthYearInput)) {
    throw new Error('Provide the four-digit year of birth.');
  }
  const birthYear = Number(birthYearInput);
  const now = currentTime();
  if (birthYear < 1900 || birthYear > now.getUTCFullYear()) {
    throw new Error('Provide a valid year of birth.');
  }

  const database = createDatabase();
  let accountId = '';
  try {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const administrators = await client.query('SELECT id FROM accounts WHERE is_admin = true LIMIT 1');
      if (administrators.rowCount === 0) throw new Error('Create the instance administrator before preparing test accounts.');

      const existing = await client.query<{
        id: string;
        birth_year: number | null;
        is_test: boolean;
        password_hash: string;
      }>('SELECT id, birth_year, is_test, password_hash FROM accounts WHERE lower(email) = $1 FOR UPDATE', [email]);
      const account = existing.rows[0];
      if (account) {
        if (!account.is_test) throw new Error('A real account already uses that email; it cannot be converted to a test account.');
        if (account.birth_year !== birthYear || !(await argon2.verify(account.password_hash, password))) {
          throw new Error('The existing test account does not match the requested year of birth and password.');
        }
        accountId = account.id;
      } else {
        accountId = randomUUID();
        const passwordHash = await argon2.hash(password, {
          type: argon2.argon2id,
          memoryCost: 19_456,
          timeCost: 2,
          parallelism: 1,
        });
        await client.query(
          'INSERT INTO accounts (id, email, password_hash, is_admin, birth_year, is_test, created_at) VALUES ($1, $2, $3, false, $4, true, $5)',
          [accountId, email, passwordHash, birthYear, now],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      const errorCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
      if (errorCode === '23505') throw new Error('An account with that email already exists.');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await database.pool.end();
  }

  const result = { accountId, email, birthYear, isTest: true };
  console.log(json ? JSON.stringify(result) : `Account di prova pronto: ${email}`);
}


async function setAccountActive(emailInput: string, active: boolean): Promise<void> {
  assertSelfHosted();
  const email = emailInput.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid account email.');
  }

  const database = createDatabase();
  const now = currentTime();
  try {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string; deactivated_at: Date | null }>(
        'SELECT id, deactivated_at FROM accounts WHERE lower(email) = $1 FOR UPDATE',
        [email],
      );
      const account = result.rows[0];
      if (!account) throw new Error('Account not found.');
      if ((await client.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [account.id])).rowCount) {
        throw new Error('The deletion of this account is pending: cancel it to change its access.');
      }

      if ((account.deactivated_at === null) !== active) {
        if (active) {
          await client.query('UPDATE accounts SET deactivated_at = NULL WHERE id = $1', [account.id]);
          await client.query("SELECT pg_notify('mentat_account_reactivated', $1)", [account.id]);
        } else {
          await client.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [account.id, now]);
          await client.query(
            'UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL',
            [account.id, now],
          );
        }
        await client.query(
          `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
           VALUES ($1, $2, $3, $4)`,
          [randomUUID(), account.id, active ? 'account_reactivated' : 'account_deactivated', now],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await database.pool.end();
  }
  console.log(active ? 'Account reactivated.' : 'Account deactivated.');
}


async function withVault<T>(operation: (vault: CredentialVault) => Promise<T>): Promise<T> {
  const database = createDatabase();
  try {
    return await operation(new CredentialVault(database.pool));
  } finally {
    await database.pool.end();
  }
}

async function readSecretInput(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (!value) throw new Error('Provide the credential on standard input; secrets are not accepted in command arguments.');
  return value;
}

async function enqueueRotation(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required.');
  const boss = new PgBoss({ connectionString });
  try {
    await boss.start();
    await boss.createQueue(secretRotationQueue);
    await boss.send(secretRotationQueue, {}, { retryLimit: 5, retryDelay: 30, expireInSeconds: 300, priority: -1 });
  } finally {
    await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => undefined);
  }
}

async function runSecretsCommand(args: readonly string[]): Promise<void> {
  const [subcommand, ...options] = args;
  if (subcommand === 'status' && options.length === 0) {
    const status = await withVault((vault) => vault.initialize());
    console.log(JSON.stringify(status));
    return;
  }
  if (subcommand === 'rotate' && options.length === 0) {
    await withVault(async (vault) => {
      let status = await vault.initialize();
      if (!status.rotationInProgress) status = await vault.beginRotation();
      await enqueueRotation();
      console.log(JSON.stringify(status));
    });
    return;
  }
  if (subcommand === 'recover' && options.length === 1 && options[0] === '--reload') {
    await withVault(async (vault) => {
      const status = await vault.reloadKeyring();
      if (status.rotationInProgress) await enqueueRotation();
      console.log(JSON.stringify(status));
    });
    return;
  }
  if (subcommand === 'recover' && options.length === 2 && options[0] === '--discard' && options[1] === '--confirm=DISCARD_CREDENTIALS') {
    await withVault(async (vault) => {
      const status = await vault.discardCredentialsAndGenerateKey();
      console.log(JSON.stringify(status));
    });
    return;
  }
  throw new Error('Usage: mentat secrets status | rotate | recover --reload | recover --discard --confirm=DISCARD_CREDENTIALS');
}

async function runCredentialsCommand(args: readonly string[]): Promise<void> {
  const [subcommand, ...options] = args;
  if (subcommand === 'list-instance' && options.length === 0) {
    await withVault(async (vault) => {
      console.log(JSON.stringify(await vault.listInstanceCredentials()));
    });
    return;
  }
  const ordinaryInstanceSet = options.length === 5 && options[0] === '--kind' &&
    options[2] === '--provider' && options[4] === '--secret-stdin';
  const describedEndpointSet = options.length === 7 && options[0] === '--kind' &&
    options[2] === '--provider' && options[4] === '--conditions-summary' && options[6] === '--secret-stdin';
  if (subcommand === 'set-instance' && (ordinaryInstanceSet || describedEndpointSet)) {
    const kind = options[1];
    const provider = options[3];
    const conditionsSummary = describedEndpointSet ? options[5] : undefined;
    if ((kind !== 'provider_api_key' && kind !== 'provider_endpoint') || !provider || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(provider)) {
      throw new Error('Choose a supported instance credential kind and provider.');
    }
    if (describedEndpointSet && kind !== 'provider_endpoint') throw new Error('Only provider endpoints may declare conditions.');
    const value = await readSecretInput();
    await withVault(async (vault) => {
      await vault.store(kind === 'provider_endpoint'
        ? { ownerKind: 'instance', kind, provider, value, ...(conditionsSummary === undefined ? {} : { conditionsSummary }) }
        : { ownerKind: 'instance', kind, provider, value });
    });
    console.log('Instance credential stored.');
    return;
  }
  if (subcommand === 'disconnect-instance' && options.length === 2 && options[0] === '--id' && options[1]) {
    await withVault(async (vault) => {
      const removed = await vault.deleteInstanceCredential(options[1]!);
      console.log(removed ? 'Instance credential removed.' : 'Instance credential not found.');
    });
    return;
  }
  throw new Error('Usage: mentat credentials list-instance | set-instance --kind <provider_api_key|provider_endpoint> --provider <name> [--conditions-summary <text>] --secret-stdin | disconnect-instance --id <credential-id>');
}
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function eraseTarget(args: readonly string[]): Promise<void> {
  if (args.length !== 2 || (args[0] !== '--project' && args[0] !== '--session' && args[0] !== '--return-plan')) {
    throw new Error('Usage: mentat erase --project <id> | --session <id> | --return-plan <account-id>');
  }
  const [option, objectId] = args;
  if (option === '--return-plan') {
    if (!objectId || !uuidPattern.test(objectId)) throw new Error('Provide a valid UUID.');
    const database = createDatabase();
    try {
      const result = await eraseReturnPlan(database.pool, { accountId: objectId, now: currentTime() });
      if (result === 'not_found') throw new Error('Account not found.');
      // Nothing saved: the learner's state (question asked or not, «Non ora» or no choice) is left exactly as it is.
      if (result === 'no_plan') throw new Error('Nessun piano «se… allora» salvato per questo account: non c’è nulla da cancellare e lo stato resta invariato.');
      console.log('Return plan erased.');
    } finally {
      await database.pool.end();
    }
    return;
  }
  if (!objectId || !uuidPattern.test(objectId)) throw new Error('Provide a valid UUID.');
  const objectType = option === '--project' ? 'project' : 'session';
  const database = createDatabase();
  try {
    const result = await eraseTargetedObject(database.pool, {
      objectType,
      objectId,
      now: currentTime(),
    });
    if (result === 'not_found') {
      throw new Error(`${objectType === 'project' ? 'Project' : 'Session'} not found.`);
    }
    const label = objectType === 'project' ? 'Project' : 'Session';
    console.log(result === 'erased' ? `${label} erased.` : `${label} already erased.`);
  } finally {
    await database.pool.end();
  }
}

async function showCostMeasurements(): Promise<void> {
  assertSelfHosted();
  const database = createDatabase();
  try {
    const result = await database.pool.query<{ provenance: string; invocations: number; usd: string | null }>(
      `SELECT COALESCE(cost_provenance, 'unknown') AS provenance,
              count(*)::int AS invocations, sum(cost_usd)::text AS usd
       FROM (SELECT cost_provenance, cost_usd FROM provider_attempts
             UNION ALL SELECT cost_provenance, cost_usd FROM context_summary_attempts WHERE outcome <> 'unavailable') attempts
       GROUP BY COALESCE(cost_provenance, 'unknown')`,
    );
    const provenances = ['provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown'] as const;
    const byProvenance = Object.fromEntries(provenances.map((provenance) => {
      const row = result.rows.find((item) => item.provenance === provenance);
      return [provenance, {
        invocations: row?.invocations ?? 0,
        usd: provenance === 'unknown' || provenance === 'unavailable' ? null : Number(row?.usd ?? 0),
      }];
    })) as Record<typeof provenances[number], { invocations: number; usd: number | null }>;
    console.log(JSON.stringify({
      invocations: result.rows.reduce((sum, row) => sum + row.invocations, 0),
      spentUsd: (byProvenance.provider_reported.usd ?? 0) + (byProvenance.catalog_estimate.usd ?? 0),
      subscriptionEquivalentUsd: byProvenance.subscription_equivalent.usd,
      byProvenance,
      withoutKnownCost: byProvenance.unknown.invocations + byProvenance.unavailable.invocations,
    }));
  } finally {
    await database.pool.end();
  }
}

async function showJobMeasurements(): Promise<void> {
  assertSelfHosted();
  const database = createDatabase();
  try {
    const result = await database.pool.query<{ type: string; running: number; waiting: number; completed: number; mean_wait_ms: number | null; mean_duration_ms: number | null }>(
      `SELECT work_type AS type,
              count(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NULL)::int AS running,
              count(*) FILTER (WHERE started_at IS NULL AND completed_at IS NULL)::int AS waiting,
              count(*) FILTER (WHERE completed_at IS NOT NULL)::int AS completed,
              avg(EXTRACT(epoch FROM (started_at - queued_at)) * 1000)::float8 AS mean_wait_ms,
              avg(EXTRACT(epoch FROM (completed_at - started_at)) * 1000)::float8 AS mean_duration_ms
       FROM worker_executions GROUP BY work_type ORDER BY work_type`,
    );
    const imports = await database.pool.query<{ content_limit: number; transfer_limit: number; silence: number }>(
      `SELECT count(*) FILTER (WHERE outcome->>'errorCode' = 'repository_content_limit')::int AS content_limit,
              count(*) FILTER (WHERE outcome->>'errorCode' = 'repository_transfer_limit')::int AS transfer_limit,
              count(*) FILTER (WHERE outcome->>'errorCode' = 'repository_silence')::int AS silence
       FROM work_items WHERE work_type = 'import_repository'`,
    );
    console.log(JSON.stringify({
      running: result.rows.reduce((sum, row) => sum + row.running, 0),
      waiting: result.rows.reduce((sum, row) => sum + row.waiting, 0),
      repositoryImports: {
        contentLimit: imports.rows[0]?.content_limit ?? 0,
        transferLimit: imports.rows[0]?.transfer_limit ?? 0,
        silence: imports.rows[0]?.silence ?? 0,
      },
      // I21: the QA simulations of provider outcomes that replaced an invocation, apart from the real faults.
      simulations: await countProviderSimulations(database.pool),
      byType: Object.fromEntries(result.rows.map((row) => [row.type, {
        running: row.running,
        waiting: row.waiting,
        completed: row.completed,
        meanWaitMs: row.mean_wait_ms,
        meanDurationMs: row.mean_duration_ms,
      }])),
    }));
  } finally {
    await database.pool.end();
  }
}

/**
 * F25: the aggregated operational status, the same object as `GET /api/admin/status`; without `--json`, in words. With `--check` the exit
 * code says it too, for scripts and monitoring: 0 ready, 1 degraded or not ready.
 */
async function showStatus(json: boolean, check: boolean): Promise<void> {
  const build = readBuildInfo();
  const capabilities = instanceCapabilities();
  const { pool } = createDatabase(undefined, 2);
  pool.on('error', () => undefined);
  try {
    const status = await readOperationalStatus({
      database: pool,
      now: currentTime(),
      knownMigrations: knownMigrations(),
      build,
      capabilities,
      vaultStatus: () => new CredentialVault(pool).status(),
      testMode: testModeStatus(),
    });
    if (check && status.overall !== 'ready') process.exitCode = 1;
    if (json) {
      console.log(JSON.stringify(status));
      return;
    }
    const words = describeOperationalStatus(status);
    console.log(`Stato complessivo: ${words.overall}`);
    for (const entry of words.entries) {
      console.log(`${entry.label}: ${entry.summary}`);
      for (const detail of entry.details) console.log(`  - ${detail}`);
    }
    // ORIGIN: the origin the origin check expects, from MENTAT_PUBLIC_URL (shared by app and CLI in Compose) or from each request's Host.
    console.log(describeExpectedOrigin(process.env.MENTAT_PUBLIC_URL));
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'build-info' && args.length === 0) {
    console.log(JSON.stringify(readBuildInfo()));
    return;
  }
  if (command === 'status' && args.every((arg) => arg === '--json' || arg === '--check') && new Set(args).size === args.length) {
    await showStatus(args.includes('--json'), args.includes('--check'));
    return;
  }
  if (command === 'capabilities' && (args.length === 0 || (args.length === 1 && args[0] === '--json'))) {
    const capabilities = instanceCapabilities();
    if (args.includes('--json')) console.log(JSON.stringify(capabilities));
    else for (const [name, capability] of Object.entries(capabilities)) console.log(`${name}: ${capability.available ? 'available' : capability.reason}`);
    return;
  }
  if (command === 'retention' && args.length === 1 && args[0] === 'apply') {
    const database = createDatabase();
    try {
      const now = currentTime();
      const result = await applyTechnicalRetention(database.pool, now);
      // F23: the deletion register keeps an entry for the backups' horizon plus the grace period of an account deletion, then drops it.
      await expireDeletionLog(database.pool, { now, graceDays: readLimits().accountDeletionGraceDays });
      console.log(JSON.stringify(result));
    } finally {
      await database.pool.end();
    }
    return;
  }
  if (command === 'deletion-log' && args.length === 1 && args[0] === '--json') {
    // F23: the minimal deletion register, oldest first: random identifiers, kind and date only.
    const database = createDatabase();
    try {
      console.log(JSON.stringify(await readDeletionLog(database.pool)));
    } finally {
      await database.pool.end();
    }
    return;
  }
  if (command === 'measurements' && args.length === 1 && args[0] === 'costs') {
    await showCostMeasurements();
    return;
  }
  if (command === 'measurements' && args.length === 1 && args[0] === 'jobs') {
    await showJobMeasurements();
    return;
  }
  if (command === 'erase') {
    await eraseTarget(args);
    return;
  }
  // F24: dump, restore with the deletion register, expiry of the backups, update with downtime and one version.
  if (command === 'dump') {
    await runDumpCommand(args);
    return;
  }
  if (command === 'restore') {
    await runRestoreCommand(args);
    return;
  }
  if (command === 'backups') {
    await runBackupsCommand(args);
    return;
  }
  if (command === 'update') {
    await runUpdateCommand(args);
    return;
  }
  if (command === 'memory-policy') {
    // V14: the administrator's view of the FSRS policies: the active one, each registered one with its full configuration, and the
    // projects the background rebuild has still to migrate.
    if (args[0] !== 'status') throw new Error('Usage: mentat memory-policy status');
    const database = createDatabase();
    try {
      console.log(JSON.stringify(await readMemoryPolicyStatus(database.pool)));
    } finally {
      await database.pool.end();
    }
    return;
  }

  if (command === 'verify-release') {
    await runVerifyReleaseCommand(args);
    return;
  }
  if (command === 'models') {
    await runModelsCommand(args);
    return;
  }
  if (command === 'target-links') {
    await runTargetLinks(args);
    return;
  }
  if (command === 'reference-cases') {
    await runReferenceCasesCommand(args);
    return;
  }
  if (command === 'secrets') {
    await runSecretsCommand(args);
    return;
  }
  if (command === 'credentials') {
    await runCredentialsCommand(args);
    return;
  }
  if (command === 'bootstrap-token' && args.every((arg) => arg === '--json')) {
    await createBootstrapToken(args.includes('--json'));
    return;
  }
  if (command === 'reset-password' && args.length === 2 && args[0] === '--email' && args[1]) {
    await resetPassword(args[1]);
    return;
  }
  if (command === 'create-test-account') {
    await createTestAccount(args);
    return;
  }
  if (command === 'deactivate-account' && args.length === 2 && args[0] === '--email' && args[1]) {
    await setAccountActive(args[1], false);
    return;
  }
  if (command === 'reactivate-account' && args.length === 2 && args[0] === '--email' && args[1]) {
    await setAccountActive(args[1], true);
    return;
  }

  console.error('Usage: mentat status [--json] [--check] | mentat build-info | mentat capabilities [--json] | mentat retention apply | mentat deletion-log --json | mentat dump --output <file> | mentat restore --input <dump> [--latest-backup <dump>] [--json] | mentat backups expire --dir <directory> | mentat update [--json] | mentat erase --project <id> | --session <id> | --return-plan <account-id> | mentat bootstrap-token [--json] | mentat reset-password --email <email> | mentat create-test-account --email <email> --password <password> --birth-year <year> [--json] | mentat deactivate-account --email <email> | mentat reactivate-account --email <email> | mentat secrets <status|rotate|recover> | mentat credentials <list-instance|set-instance|disconnect-instance> | mentat models <list|configure|verify|status> | mentat target-links <list|confirm> | mentat reference-cases <candidates|sample|add-prepared|set-prompt-author|label|publish> | mentat measurements <costs|jobs> | mentat verify-release --commit <sha> --email <email> --password-stdin --model <real|controlled> [--base-url <url>] [--output <file>]');
  process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Command failed.');
  process.exitCode = 1;
});
