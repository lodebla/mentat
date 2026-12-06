import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { getConstructionPlans } from 'pg-boss';

export const repositoryRoot = resolve(import.meta.dirname, '../../..');

export interface ScratchDatabase {
  readonly url: string;
  drop(): Promise<void>;
}

/**
 * A throwaway database with the schema of this build: the migrations applied by `packages/db/src/migrate.ts` (the code of
 * `pnpm db:migrate`, which stops at the first failing migration) plus the `pgboss` schema, which pg-boss creates at runtime and some
 * product queries read. A failure while preparing it, or an interruption of the process before `drop`, drops it.
 */
export async function createScratchDatabase(repositoryRoot: string, adminUrl: string): Promise<ScratchDatabase> {
  const name = `mentat_sqlcheck_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  // Bounded: a DROP stuck behind a lock fails the run instead of hanging it.
  const admin = new Client({ connectionString: adminUrl, application_name: 'mentat-sql-check', statement_timeout: 120_000, lock_timeout: 30_000 });
  await admin.connect();
  let creating: Promise<unknown> | undefined;
  let dropping: Promise<void> | undefined;
  const drop = () => {
    dropping ??= (async () => {
      process.off('SIGINT', interrupted);
      process.off('SIGTERM', interrupted);
      try {
        // A CREATE still in flight finishes (or fails) first: the DROP must come after it on the same connection.
        await creating?.catch(() => undefined);
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    })();
    return dropping;
  };
  const interrupted = (signal: NodeJS.Signals) => {
    console.error(`sql:check interrupted (${signal}): dropping ${name}`);
    void drop().finally(() => process.exit(130));
  };
  // Installed before CREATE DATABASE leaves: a signal while Postgres creates it, before the reply arrives, still drops it.
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    creating = admin.query(`CREATE DATABASE "${name}"`);
    await creating;
    await migrate(repositoryRoot, url.toString());
    await createPgBossSchema(url.toString());
  } catch (error) {
    await drop();
    throw error;
  }
  return { url: url.toString(), drop };
}

/** Runs `use` on a scratch database and drops it afterwards, also when `use` fails. */
export async function withScratchDatabase<T>(repositoryRoot: string, adminUrl: string, use: (databaseUrl: string) => Promise<T>): Promise<T> {
  const database = await createScratchDatabase(repositoryRoot, adminUrl);
  try {
    return await use(database.url);
  } finally {
    await database.drop();
  }
}

async function migrate(repositoryRoot: string, databaseUrl: string): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'packages/db/src/migrate.ts'], {
    cwd: repositoryRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  if (code !== 0) throw new Error(`migrations failed (${signal ?? `exit ${code}`}): see the error above`);
}

async function createPgBossSchema(databaseUrl: string): Promise<void> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(getConstructionPlans('pgboss'));
  } finally {
    await client.end();
  }
}
