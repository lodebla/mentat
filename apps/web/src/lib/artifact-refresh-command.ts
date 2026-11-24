import { randomUUID } from 'node:crypto';
import type { AcceptedReceipt, RefreshArtifactDataRequest } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, readConversation, readObjectLifecycleEvent } from '@mentat/db';
import { errorResponse, jsonResponse } from './http';
import { enqueueWork, type WebRuntime } from './runtime';

export const artifactDataRefreshWorkType = 'refresh_artifact_data';

function conflict(message: string, conflictType: string, factId: string): Response {
  return jsonResponse({ error: 'conflict', message, conflictType, factId }, 409);
}

/**
 * «Aggiorna dati»: accepted at once, the worker downloads, checks and describes the new data before publishing a version.
 * One refresh at a time per chart: the same commandId returns its receipt, another command a conflict.
 */
export async function acceptArtifactDataRefresh(runtime: WebRuntime, accountId: string, projectId: string, input: RefreshArtifactDataRequest): Promise<Response> {
  const now = runtime.clock.now();
  const payload = { artifactId: input.artifactId };
  const client = await runtime.database.pool.connect();
  let receipt: AcceptedReceipt;
  let shouldQueue: boolean;
  let workId: string;
  try {
    await client.query('BEGIN');
    const account = (await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE', [accountId])).rows[0];
    if (!account || account.deactivated_at) {
      await client.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled.', 403);
    }
    if (account.password_change_required) {
      await client.query('ROLLBACK');
      return errorResponse('password_change_required', 'Choose a new password before refreshing chart data.', 403);
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([accountId, input.commandId])]);
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, accountId]);
    const lifecycle = project.rowCount ? await readObjectLifecycleEvent(client, { projectId, objectType: 'project', objectId: projectId }) : null;
    if (!project.rowCount || lifecycle?.transition === 'archived') {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
    }
    const previous = (await client.query<{ command_type: string; payload: Record<string, unknown>; project_id: string; receipt: AcceptedReceipt; work_id: string; work_status: string | null; queued_at: Date | null }>(
      `SELECT c.command_type, c.payload, c.project_id, c.receipt, c.work_id, w.status AS work_status, w.queued_at
       FROM commands c LEFT JOIN work_items w ON w.id = c.work_id WHERE c.account_id = $1 AND c.command_id = $2`,
      [accountId, input.commandId])).rows[0];
    if (previous) {
      if (previous.command_type !== artifactDataRefreshWorkType || previous.project_id !== projectId || canonicalJson(previous.payload) !== canonicalJson(payload)) {
        await client.query('ROLLBACK');
        return errorResponse('command_id_reused', 'This commandId was already used with a different operation or payload.', 409);
      }
      receipt = previous.receipt;
      workId = previous.work_id;
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
      await client.query('COMMIT');
    } else {
      // Only a published chart of the project whose data came from `dataSource`; reported, broken or retired charts are not refreshed.
      const artifact = (await client.query<{ session_id: string; content_version: number }>(
        `SELECT s.session_id, s.content_version FROM static_artifacts s
         WHERE s.id = $1 AND s.project_id = $2 AND s.status = 'ready' AND s.retired_at IS NULL AND s.data_source IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.chart_id = s.id AND x.kind IN ('report', 'browser_failure'))
         FOR UPDATE OF s`, [input.artifactId, projectId])).rows[0];
      if (!artifact) {
        await client.query('ROLLBACK');
        return errorResponse('not_found', 'No chart with data from the internet can be refreshed here.', 404);
      }
      const active = (await client.query<{ work_id: string }>(
        `SELECT work_id FROM artifact_data_refreshes WHERE artifact_id = $1 AND status IN ('accepted', 'running')`, [input.artifactId])).rows[0];
      if (active) {
        await client.query('ROLLBACK');
        return conflict('The data of this chart is already being refreshed.', 'artifact_refresh_in_progress', active.work_id);
      }
      workId = randomUUID();
      // The event carries the conversation the learner is looking at, so it is filed under that session, not under the session the
      // chart was born in: a reused chart refreshed from another session must not copy that session's messages into the chart's own.
      const sessionId = (await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [projectId])).rows[0]?.id ?? null;
      const refs = { projectId, ...(sessionId ? { sessionId } : {}), artifactId: input.artifactId, workId };
      await client.query(
        `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at)
         VALUES ($1, $2, $3, $4, $5, 'accepted', (SELECT COALESCE(max(seq), 0) + 1 FROM project_events WHERE project_id = $4), $6)`,
        [workId, accountId, input.commandId, projectId, artifactDataRefreshWorkType, now]);
      await client.query(
        `INSERT INTO artifact_data_refreshes (work_id, artifact_id, project_id, status, from_version, accepted_at) VALUES ($1, $2, $3, 'accepted', $4, $5)`,
        [workId, input.artifactId, projectId, artifact.content_version, now]);
      const event = await appendProjectEvent(client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: input.commandId,
        refs, data: await readConversation(client, projectId, sessionId ?? undefined) });
      receipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs, seq: event.seq, acceptedAt: now.toISOString() };
      await client.query(
        `INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9)`,
        [accountId, input.commandId, artifactDataRefreshWorkType, JSON.stringify(payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
      await client.query('COMMIT');
      shouldQueue = true;
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Chart data refresh could not be accepted:', error);
    return errorResponse('command_not_accepted', 'The chart data refresh could not be accepted.', 503);
  } finally {
    client.release();
  }
  if (shouldQueue) {
    try {
      await enqueueWork(runtime, workId);
    } catch {
      return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
    }
  }
  return jsonResponse(receipt, 202);
}
