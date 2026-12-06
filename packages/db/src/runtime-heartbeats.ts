import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * F24: the heartbeat of the web and worker processes in Postgres (§16.13). Each process writes the build version it serves and refreshes
 * the instant every few seconds; a graceful stop removes the row. `mentat update` refuses to migrate while a process of another version
 * beat less than `HEARTBEAT_FRESH_SECONDS` ago, so two versions never run against the same schema.
 */
export const HEARTBEAT_FRESH_SECONDS = 30;
const HEARTBEAT_INTERVAL_MILLISECONDS = 10_000;

export interface RuntimeHeartbeat {
  readonly kind: 'web' | 'worker';
  readonly version: string;
  readonly beatAt: Date;
}

/**
 * `onBeat` runs after each beat written (the first included): F25 touches the file the Compose healthcheck of the worker reads.
 * `testSwitches` (B-TESTMODE): the names of the test switches of this process while its test mode must be visible, otherwise null.
 */
export async function startRuntimeHeartbeat(pool: Pool, input: {
  readonly kind: 'web' | 'worker'; readonly version: string; readonly now: () => Date; readonly testSwitches: readonly string[] | null; readonly onBeat?: () => void;
}): Promise<{ stop(): Promise<void> }> {
  const processId = randomUUID();
  const startedAt = input.now();
  await pool.query(
    'INSERT INTO runtime_heartbeats (process_id, kind, version, started_at, beat_at, test_switches) VALUES ($1, $2, $3, $4, $4, $5)',
    [processId, input.kind, input.version, startedAt, input.testSwitches]);
  input.onBeat?.();
  const timer = setInterval(() => {
    pool.query('UPDATE runtime_heartbeats SET beat_at = $2 WHERE process_id = $1', [processId, input.now()])
      .then(() => input.onBeat?.())
      .catch((error: unknown) => { console.error('Heartbeat failed:', error instanceof Error ? error.message : 'unknown'); });
  }, HEARTBEAT_INTERVAL_MILLISECONDS);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await pool.query('DELETE FROM runtime_heartbeats WHERE process_id = $1', [processId]);
    },
  };
}

/** The processes of a version other than `version` whose heartbeat is younger than `HEARTBEAT_FRESH_SECONDS` at `now`. */
export async function otherVersionHeartbeats(client: Pick<PoolClient, 'query'>, input: { readonly version: string; readonly now: Date }): Promise<RuntimeHeartbeat[]> {
  const table = await client.query<{ present: boolean }>("SELECT to_regclass('public.runtime_heartbeats') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return [];
  const rows = (await client.query<{ kind: 'web' | 'worker'; version: string; beat_at: Date }>(
    `SELECT kind, version, beat_at FROM runtime_heartbeats
     WHERE version <> $1 AND beat_at > $2::timestamptz - make_interval(secs => $3) ORDER BY beat_at DESC`,
    [input.version, input.now, HEARTBEAT_FRESH_SECONDS])).rows;
  return rows.map((row) => ({ kind: row.kind, version: row.version, beatAt: row.beat_at }));
}

/** Removes the rows of processes that died without a graceful stop: those older than `HEARTBEAT_FRESH_SECONDS` at `now`. */
export async function removeStaleHeartbeats(client: Pick<PoolClient, 'query'>, now: Date): Promise<number> {
  const table = await client.query<{ present: boolean }>("SELECT to_regclass('public.runtime_heartbeats') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return 0;
  return (await client.query('DELETE FROM runtime_heartbeats WHERE beat_at <= $1::timestamptz - make_interval(secs => $2)', [now, HEARTBEAT_FRESH_SECONDS])).rowCount ?? 0;
}
