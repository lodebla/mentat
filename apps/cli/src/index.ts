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
  if (command === 'deactivate-account' && args.length === 2 && args[0] === '--email' && args[1]) {
    await setAccountActive(args[1], false);
    return;
  }
  if (command === 'reactivate-account' && args.length === 2 && args[0] === '--email' && args[1]) {
    await setAccountActive(args[1], true);
    return;
  }

  console.error('Usage: mentat bootstrap-token [--json] | mentat reset-password --email <email> | mentat deactivate-account --email <email> | mentat reactivate-account --email <email>');
  process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Command failed.');
  process.exitCode = 1;
});
