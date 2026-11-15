import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { getCurrentProviderDisclosure, isProviderDisclosureAcknowledged } from './provider-disclosures';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';

type Queryable = Pool | PoolClient;

export async function readConversation(client: Queryable, projectId: string): Promise<Record<string, unknown>> {
  const active = await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [projectId]);
  const sessionId = active.rows[0]?.id ?? null;
  const entries = sessionId ? await client.query<{ id: string; session_id: string; seq: number; author: string; text: string; action: string | null; options: string[] | null }>(
    'SELECT id, session_id, seq, author, text, action, options FROM tutor_entries WHERE session_id = $1 ORDER BY seq', [sessionId],
  ) : { rows: [] };
  return { sessionId, entries: entries.rows.map((entry) => ({ entryId: entry.id, sessionId: entry.session_id, seq: Number(entry.seq), author: entry.author, text: entry.text, ...(entry.action ? { action: entry.action } : {}), ...(entry.options ? { options: entry.options } : {}) })) };
}

export async function sendTutorMessage(pool: Pool, input: { accountId: string; projectId: string; commandId: string; sessionId: string; expectedActivationVersion: number; text: string; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, sessionId, expectedActivationVersion, text, now } = input;
  const payload = { sessionId, expectedActivationVersion, text };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'send_tutor_message', payload, now }, async (scope) => {
    const disclosure = await getCurrentProviderDisclosure(scope.client, 'tutor', true);
    if (!disclosure) return { kind: 'invalid_request', message: 'Configure a tutor model first.' };
    if (!await isProviderDisclosureAcknowledged(scope.client, accountId, 'tutor', disclosure.disclosureId)) return { kind: 'provider_disclosure_required', role: 'tutor', disclosureId: disclosure.disclosureId };
    if (new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(text)) !== text) return { kind: 'invalid_request', message: 'Text must be valid UTF-8.' };
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [projectId]);
    const version = project.rows[0]?.activation_version;
    if (version === undefined) return { kind: 'not_found' };
    if (version !== expectedActivationVersion) return { kind: 'stale', currentVersion: version };
    const session = await scope.client.query("SELECT id FROM learning_sessions WHERE id = $1 AND project_id = $2 AND account_id = $3 AND status = 'active'", [sessionId, projectId, accountId]);
    if (!session.rowCount) return { kind: 'not_found' };
    const active = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE session_id = $1 AND status IN ('accepted', 'running')", [sessionId]);
    if (active.rows[0]) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: active.rows[0].id, message: 'The tutor is responding.' };
    const turnId = randomUUID();
    const entryId = randomUUID();
    await scope.client.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at) VALUES ($1,$2,$3,$4,$5,'accepted',$6)", [turnId, sessionId, projectId, accountId, version, now]);
    const next = await scope.client.query<{ seq: number }>('SELECT (COALESCE(max(seq), 0) + 1)::int AS seq FROM project_events WHERE project_id = $1', [projectId]);
    await scope.client.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1,$2,$3,$4,$5,'learner',$6)", [entryId, sessionId, projectId, turnId, next.rows[0]!.seq, text]);
    const event = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs: { projectId, sessionId, entryId, turnId }, data: await readConversation(scope.client, projectId) });
    const receipt = { status: 'accepted', commandId, projectId, refs: { projectId, sessionId, entryId, turnId }, workId: turnId, seq: event.seq, acceptedAt: now.toISOString() };
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'accepted', receipt, queueWorkId: null };
  });
}
