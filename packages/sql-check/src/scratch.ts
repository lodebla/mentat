import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { getConstructionPlans } from 'pg-boss';

export const repositoryRoot = resolve(import.meta.dirname, '../../..');

/**
 * A throwaway database with the schema of this build: the migrations applied by `packages/db/src/migrate.ts` (the code of
 * `pnpm db:migrate`, which stops at the first failing migration) plus the `pgboss` schema, which pg-boss creates at runtime and some
 * product queries read. The database is dropped when `use` ends, fails, or the process is interrupted.
 */
export async function withScratchDatabase<T>(repositoryRoot: string, adminUrl: string, use: (databaseUrl: string) => Promise<T>): Promise<T> {
  const name = `mentat_sqlcheck_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const databaseUrl = url.toString();
  // Bounded: a DROP stuck behind a lock fails the run instead of hanging it.
  const admin = new Client({ connectionString: adminUrl, application_name: 'mentat-sql-check', statement_timeout: 120_000, lock_timeout: 30_000 });
  await admin.connect();
  let created = false;
  const drop = async () => {
    if (!created) return;
    created = false;
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  };
  const interrupted = (signal: NodeJS.Signals) => {
    console.error(`sql:check interrupted (${signal}): dropping ${name}`);
    void drop().finally(() => process.exit(130));
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    await migrate(repositoryRoot, databaseUrl);
    await createPgBossSchema(databaseUrl);
    return await use(databaseUrl);
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    try {
      await drop();
    } finally {
      await admin.end();
    }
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
