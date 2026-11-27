import type { PoolClient } from 'pg';

/**
 * The one advisory lock of a command identity (account, commandId), whatever the route or module that handles the command: two requests
 * with the same commandId wait for each other, even when one names a different command, so the second reads the first's row in
 * `commands` and answers with its receipt or `command_id_reused` instead of colliding on the primary key.
 */
export async function lockCommandId(client: Pick<PoolClient, 'query'>, accountId: string, commandId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([accountId, commandId])]);
}
