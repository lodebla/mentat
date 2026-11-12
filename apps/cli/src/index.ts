import { createHash, randomBytes } from 'node:crypto';
import { fixedClock, systemClock } from '@mentat/engine';
import { createDatabase } from '@mentat/db';

const bootstrapLifetimeMilliseconds = 15 * 60 * 1000;

function currentTime(): Date {
  if (process.env.MENTAT_TEST_MODE === '1' && process.env.MENTAT_TEST_NOW) {
    return fixedClock(new Date(process.env.MENTAT_TEST_NOW)).now();
  }
  return systemClock.now();
}

async function createBootstrapToken(json: boolean): Promise<void> {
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

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'bootstrap-token' || args.some((arg) => arg !== '--json')) {
    console.error('Usage: mentat bootstrap-token [--json]');
    process.exitCode = 2;
    return;
  }
  await createBootstrapToken(args.includes('--json'));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Command failed.');
  process.exitCode = 1;
});
