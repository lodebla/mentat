import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, type PoolClient } from 'pg';
import type { MemoryPolicyDefinition } from '@mentat/engine';
import { buildMemoryPolicy, memoryPolicyMismatch } from './memory-policies';

/**
 * The schema of this build (F24): the SQL migrations shipped with it, applied in order and recorded in `mentat_schema_migrations`.
 * `pnpm db:migrate` and `mentat update` apply them under the same advisory lock; web and worker compare the recorded names with this
 * build's before serving: an older schema makes them wait for the update, a newer one (a database migrated by a later version) is fatal.
 */
const migrationDirectory = resolve(fileURLToPath(new URL('../migrations/', import.meta.url)));

/** The key of the advisory lock that serializes every migration run (`pnpm db:migrate` and `mentat update`). */
export const MIGRATION_ADVISORY_LOCK = 475839102;

export type SchemaState =
  | { readonly kind: 'current' }
  | { readonly kind: 'older'; readonly missing: readonly string[] }
  | { readonly kind: 'newer'; readonly unknown: readonly string[] };

/** The migrations of this build, in the order they apply. */
export function knownMigrations(): string[] {
  return readdirSync(migrationDirectory).filter((file) => file.endsWith('.sql')).sort();
}

type Queryable = Pick<PoolClient, 'query'>;

/** The migrations recorded in the database; none when it was never migrated. */
export async function appliedMigrations(client: Queryable): Promise<string[]> {
  const table = await client.query<{ present: boolean }>("SELECT to_regclass('public.mentat_schema_migrations') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return [];
  return (await client.query<{ name: string }>('SELECT name FROM mentat_schema_migrations ORDER BY name')).rows.map(({ name }) => name);
}

/** Compares a set of applied migrations with this build's: a name this build does not know means a newer schema. */
export function compareSchema(applied: readonly string[], known: readonly string[] = knownMigrations()): SchemaState {
  const knownSet = new Set(known);
  const appliedSet = new Set(applied);
  const unknown = applied.filter((name) => !knownSet.has(name));
  if (unknown.length > 0) return { kind: 'newer', unknown };
  const missing = known.filter((name) => !appliedSet.has(name));
  return missing.length > 0 ? { kind: 'older', missing } : { kind: 'current' };
}

export async function readSchemaState(client: Queryable): Promise<SchemaState> {
  return compareSchema(await appliedMigrations(client));
}

/**
 * Applies the missing migrations in the caller's transaction, which MUST hold `pg_advisory_xact_lock(MIGRATION_ADVISORY_LOCK)`.
 * Returns the names applied.
 */
export async function applyMigrations(client: Queryable, now: Date): Promise<string[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS mentat_schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL
    )
  `);
  const applied: string[] = [];
  for (const name of knownMigrations()) {
    const present = await client.query('SELECT 1 FROM mentat_schema_migrations WHERE name = $1', [name]);
    if (present.rowCount !== 0) continue;
    await client.query(readFileSync(resolve(migrationDirectory, name), 'utf8'));
    await client.query('INSERT INTO mentat_schema_migrations (name, applied_at) VALUES ($1, $2)', [name, now]);
    applied.push(name);
  }
  return applied;
}

/** A newer schema than this build's: the process must not serve it (fatal at start). */
export class IncompatibleSchemaError extends Error {}

/** SQLSTATEs of a server that answers but cannot take the connection yet (starting up, too many connections): waited like an unreachable one. */
const TRANSIENT_CONNECTION_STATES = new Set(['57P03', '53300']);
const MAX_RECONNECT_DELAY_SECONDS = 30;

/**
 * Before a web or worker process serves: waits while the database is unreachable (F25: growing back-off 1, 2, 4… up to 30 s, each retry
 * logged without the connection URL), waits while the schema is older than this build's (the update service has not run yet, or is
 * running) and fails with `IncompatibleSchemaError` when it is newer. V14: with the schema current, waits too while the FSRS policy of
 * this build (`memoryPolicy`, the build's by default) is not the active registered one: computing with another library, configuration or
 * rule under the registered name would reinterpret the past; only `mentat update` registers it. Checked on a connection of its own,
 * closed before returning. A server that refuses the connection (credentials, missing database) is a configuration error: thrown, not
 * waited.
 */
export async function waitForCompatibleSchema(
  connectionString: string,
  input: { readonly process: string; readonly pollMilliseconds?: number; readonly memoryPolicy?: MemoryPolicyDefinition },
): Promise<void> {
  const memoryPolicy = input.memoryPolicy ?? await buildMemoryPolicy();
  let announced = false;
  let reconnectDelaySeconds = 1;
  while (true) {
    const client = new Client({ connectionString, application_name: `mentat-${input.process}-schema-check`, connectionTimeoutMillis: 10_000 });
    client.on('error', () => undefined);
    let state: SchemaState;
    let registeredPolicy: string | null = null;
    try {
      try {
        await client.connect();
      } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
        // A SQLSTATE (five characters with a digit, unlike EPIPE or ECONNREFUSED): the server answered and refused.
        if (code && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) && !TRANSIENT_CONNECTION_STATES.has(code)) throw error;
        console.log(`Database non raggiungibile per ${input.process === 'worker' ? 'il worker' : 'l’app web'} (${code ?? (error instanceof Error ? error.message : 'errore sconosciuto')}): nuovo tentativo tra ${reconnectDelaySeconds} s.`);
        await delay(reconnectDelaySeconds * 1_000);
        reconnectDelaySeconds = Math.min(reconnectDelaySeconds * 2, MAX_RECONNECT_DELAY_SECONDS);
        continue;
      }
      reconnectDelaySeconds = 1;
      state = await readSchemaState(client);
      if (state.kind === 'current') registeredPolicy = await memoryPolicyMismatch(client, memoryPolicy);
    } finally {
      await client.end().catch(() => undefined);
    }
    if (state.kind === 'current' && registeredPolicy === null) return;
    if (state.kind === 'newer') {
      throw new IncompatibleSchemaError(`The database schema is newer than this build (${state.unknown.join(', ')}): the ${input.process} does not serve it. Run the version that migrated it, or go back with \`mentat restore\` of the dump taken before the update.`);
    }
    if (!announced) {
      console.log(state.kind === 'older'
        ? `The database schema is older than this build (${state.missing.length} migrations missing): the ${input.process} waits for \`mentat update\`.`
        : `The FSRS policy of this build differs from the registered one (${registeredPolicy}): the ${input.process} waits for \`mentat update\` to register it.`);
      announced = true;
    }
    await delay(input.pollMilliseconds ?? 1_000);
  }
}
