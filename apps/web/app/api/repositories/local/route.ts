import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (state.auth.deploymentMode !== 'self-hosted' || !process.env.MENTAT_REPOSITORY_ROOT || !session.username) {
    return errorResponse('not_found', 'Cartella locale non disponibile.', 404);
  }
  const id = randomUUID();
  await state.database.pool.query('INSERT INTO local_repository_listings (id, account_id) VALUES ($1, $2)', [id, session.accountId]);
  try {
    for (let attempts = 0; attempts < 80 && !request.signal.aborted; attempts++) {
      const result = await state.database.pool.query<{ repositories: string[] | null }>(
        'SELECT repositories FROM local_repository_listings WHERE id = $1 AND account_id = $2', [id, session.accountId],
      );
      const repositories = result.rows[0]?.repositories;
      if (repositories) return jsonResponse({ repositories });
      await delay(200);
    }
    return errorResponse('unavailable', 'Elenco cartelle non disponibile.', 503);
  } finally {
    await state.database.pool.query('DELETE FROM local_repository_listings WHERE id = $1 AND account_id = $2', [id, session.accountId]);
  }
}
