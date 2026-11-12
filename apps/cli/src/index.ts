import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { fixedClock, systemClock } from '@mentat/engine';
import { createDatabase } from '@mentat/db';

const bootstrapLifetimeMilliseconds = 15 * 60 * 1000;

function currentTime(): Date {
  if (process.env.MENTAT_TEST_MODE === '1' && process.env.MENTAT_TEST_NOW) {
    return fixedClock(new Date(process.env.MENTAT_TEST_NOW)).now();
  }
  return systemClock.now();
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
    const accounts = await database.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM accounts');
    if ((accounts.rows[0]?.count ?? 0) > 0) {
      throw new Error('Bootstrap is closed because an account already exists.');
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

      if ((account.deactivated_at === null) !== active) {
        if (active) {
          await client.query('UPDATE accounts SET deactivated_at = NULL WHERE id = $1', [account.id]);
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

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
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

  console.error('Usage: mentat bootstrap-token [--json] | mentat reset-password --email <email> | mentat create-test-account --email <email> --password <password> --birth-year <year> [--json] | mentat deactivate-account --email <email> | mentat reactivate-account --email <email>');
  process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Command failed.');
  process.exitCode = 1;
});
