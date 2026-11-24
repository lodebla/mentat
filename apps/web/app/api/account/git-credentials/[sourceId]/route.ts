import { UuidSchema } from '@mentat/contract';
import { appendProjectEvent } from '@mentat/db';
import { Value } from '@sinclair/typebox/value';
import { credentialRouteContext } from '../../../../../src/lib/credentials';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { readProjectSnapshot } from '../../../../../src/lib/projects';

export const runtime = 'nodejs';

const disconnectedMessage = 'Token Git eliminato subito. Revocalo anche presso il servizio Git per questa origine.';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ sourceId: string }> },
): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const { sourceId } = await context.params;
  if (!Value.Check(UuidSchema, sourceId)) return errorResponse('not_found', 'Git source not found.', 404);
  const client = await route.runtime.database.pool.connect();
  const lock = `mentat:git-credential:${route.session.accountId}:${sourceId}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lock]);
    await client.query('BEGIN');
    const owner = await client.query<{ project_id: string }>(
      `SELECT project_id FROM repository_sources WHERE id = $1 AND account_id = $2
       UNION ALL SELECT id FROM projects WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [sourceId, route.session.accountId],
    );
    const projectId = owner.rows[0]?.project_id;
    if (!projectId) {
      // The source or project no longer exists (e.g. after a targeted erasure): still remove any token
      // the account kept for it, so a learner can always clean up an orphaned credential.
      await client.query(
        `DELETE FROM secret_credentials WHERE owner_kind = 'account' AND account_id = $1 AND kind = 'git_token' AND source_id = $2`,
        [route.session.accountId, sourceId],
      );
      await client.query('COMMIT');
      return jsonResponse({ message: disconnectedMessage });
    }
    // The project first, then its work, as «Archivia» does: the two never wait on each other in opposite order.
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, route.session.accountId]);
    const active = await client.query<{ id: string; work_id: string }>(
      `SELECT i.id, i.work_id FROM repository_imports i JOIN work_items w ON w.id = i.work_id
       WHERE i.project_id = $1 AND i.account_id = $2 AND i.private
         AND i.status IN ('accepted', 'running') AND w.status IN ('accepted', 'running') FOR UPDATE OF w`,
      [projectId, route.session.accountId],
    );
    if (!project.rowCount) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Git source not found.', 404);
    }
    const removed = await client.query(
      `DELETE FROM secret_credentials WHERE owner_kind = 'account' AND account_id = $1 AND kind = 'git_token' AND source_id = $2`,
      [route.session.accountId, sourceId],
    );
    const importing = active.rows[0];
    const now = route.runtime.clock.now();
    if (importing) {
      await client.query("UPDATE work_items SET status = 'completed', lease_token = NULL, completed_at = $2, outcome = $3::jsonb WHERE id = $1", [importing.work_id, now, JSON.stringify({ status: 'cancelled' })]);
      await client.query("UPDATE repository_imports SET status = 'cancelled', message = 'Credenziale Git scollegata: da ricollegare.', completed_at = $2, updated_at = $2 WHERE id = $1", [importing.id, now]);
      await client.query("SELECT pg_notify('repository_import_cancelled', $1)", [importing.work_id]);
    }
    if (removed.rowCount || importing) {
      await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [projectId, now]);
      // Disconnecting stays possible on an archived project: it is a distinct effect, never blocked by archiving.
      const snapshot = await readProjectSnapshot(client, route.session.accountId, projectId, true);
      if (!snapshot) throw new Error('Project unavailable');
      const seq = snapshot.asOfSeq + 1;
      await appendProjectEvent(client, {
        projectId, type: importing ? 'repository_import_cancelled' : 'repository_credential_disconnected', now,
        refs: { projectId, sourceId, ...(importing ? { repositoryImportId: importing.id, workId: importing.work_id } : {}) },
        data: { ...snapshot, asOfSeq: seq },
      });
    }
    await client.query('COMMIT');
    return jsonResponse({ message: disconnectedMessage });
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('credential_store_locked', 'Impossibile scollegare la credenziale Git.', 503);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lock]).catch(() => undefined);
    client.release();
  }
}
