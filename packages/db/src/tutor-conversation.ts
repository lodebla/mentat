import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { getCurrentProviderDisclosure, isProviderDisclosureAcknowledged } from './provider-disclosures';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';
import type { CodeCitation } from '@mentat/contract';

type Queryable = Pool | PoolClient;

export async function readConversation(client: Queryable, projectId: string, requestedSessionId?: string): Promise<Record<string, unknown>> {
  const active = requestedSessionId ? null : await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [projectId]);
  const sessionId = requestedSessionId ?? active?.rows[0]?.id ?? null;
  const entries = sessionId ? await client.query<{ id: string; session_id: string; seq: number; author: string; text: string; action: string | null; options: string[] | null; interrupted: boolean; citations: CodeCitation[] }>(
    'SELECT id, session_id, seq, author, text, action, options, interrupted, citations FROM tutor_entries WHERE session_id = $1 ORDER BY seq', [sessionId],
  ) : { rows: [] };
  const latest = sessionId ? await client.query<{ status: string; unavailability: string | null; retry_after_ms: number | null; completed_at: Date | null }>(
    `SELECT t.status, COALESCE(t.failure_unavailability, attempt.unavailability) AS unavailability, attempt.retry_after_ms, attempt.completed_at
     FROM tutor_turns t LEFT JOIN tutor_entries e ON e.turn_id = t.id
     LEFT JOIN LATERAL (SELECT unavailability, retry_after_ms, completed_at FROM provider_attempts
       WHERE tutor_turn_id=t.id ORDER BY attempt_number DESC LIMIT 1) attempt ON true
     WHERE t.session_id = $1 GROUP BY t.id, attempt.unavailability, attempt.retry_after_ms, attempt.completed_at
     ORDER BY (t.status IN ('accepted', 'running')) DESC,
       (SELECT max(event.seq) FROM project_events event WHERE event.project_id=t.project_id AND event.refs->>'turnId'=t.id::text) DESC NULLS LAST,
       max(e.seq) DESC NULLS LAST, t.started_at DESC LIMIT 1`, [sessionId],
  ) : { rows: [] };
  const reads = sessionId ? await client.query<{ id: string; read_sources: string[] }>(
    "SELECT id, read_sources FROM tutor_turns WHERE session_id=$1 AND jsonb_array_length(read_sources)>0 ORDER BY started_at, id", [sessionId],
  ) : { rows: [] };
  const artifacts = sessionId ? await client.query<{ id: string; entry_id: string; type: string; status: string; source: string | null; svg: string | null; semantic_summary: string | null; citations: CodeCitation[] }>(
    'SELECT id, entry_id, type, status, source, svg, semantic_summary, citations FROM static_artifacts WHERE session_id=$1 ORDER BY id', [sessionId],
  ) : { rows: [] };
  const status = latest.rows[0]?.status;
  const failure = latest.rows[0];
  const unavailable = status === 'failed' ? failure?.unavailability : undefined;
  const unavailability = unavailable === 'provider_busy' || unavailable === 'quota_exhausted' || unavailable === 'reconnect_required' ? unavailable : undefined;
  const message = failure?.unavailability === 'reconnect_required'
    ? 'Il tuo account non risponde più: ricollegalo o scegli un altro provider'
    : failure?.unavailability === 'quota_exhausted'
      ? `Quota del tuo abbonamento esaurita: si rinnova ${failure.completed_at && failure.retry_after_ms ? `alle ${new Date(failure.completed_at.getTime() + failure.retry_after_ms).toISOString()}` : 'più tardi'}`
      : failure?.unavailability === 'provider_busy'
        ? 'Il provider è ancora occupato. Riprova più tardi'
        : failure?.unavailability
          ? 'La configurazione del Tutor non è valida: contatta l’amministratore'
          : 'Il Tutor non è riuscito a rispondere';
  return { sessionId, status: status === 'failed' ? 'failed' : status === 'accepted' || status === 'running' ? 'responding' : 'idle', ...(unavailability ? { unavailability } : {}), ...(status === 'failed' ? { message } : {}), ...(reads.rows.length ? { reads: reads.rows.map((row) => ({ turnId: row.id, sources: row.read_sources })) } : {}), entries: entries.rows.map((entry) => ({ entryId: entry.id, sessionId: entry.session_id, seq: Number(entry.seq), author: entry.author, text: entry.text, ...(entry.interrupted ? { interrupted: true } : {}), ...(entry.action ? { action: entry.action } : {}), ...(entry.options ? { options: entry.options } : {}),
    ...(entry.citations.length ? { citations: entry.citations } : {}),
    ...(artifacts.rows.some((artifact) => artifact.entry_id === entry.id) ? { artifacts: artifacts.rows.filter((artifact) => artifact.entry_id === entry.id).map((artifact) => ({
    artifactId: artifact.id, type: artifact.type, status: artifact.status,
    ...(artifact.citations.length ? { citations: artifact.citations } : {}),
    ...(artifact.status === 'ready' ? { source: artifact.source, svg: artifact.svg, semanticSummary: artifact.semantic_summary } : {}),
    note: artifact.status === 'ready' ? 'Controllato che funzioni, non che sia corretto' : artifact.status === 'fallback' ? 'Non è stato possibile preparare l’artefatto dopo i tentativi disponibili. Prosegui con il testo.' : 'Sto preparando il diagramma…',
  })) } : {}) })) };
}

/** A visible interruption is product history, independent of expiring provider logs. */
export async function recordTutorInterruption(pool: Pool, turnId: string, attemptId: string, now: Date): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const turn = await client.query<{ project_id: string; session_id: string }>(
      `SELECT t.project_id, t.session_id FROM tutor_turns t JOIN projects p ON p.id=t.project_id
       JOIN learning_sessions s ON s.id=t.session_id
       WHERE t.id=$1 AND t.status='running' AND s.status='active' AND p.activation_version=t.activation_version FOR UPDATE OF p`, [turnId]);
    const row = turn.rows[0];
    if (row) {
      const inserted = await client.query(
        `INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, interrupted)
         SELECT a.id, $3, $4, $1, (SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$4), 'tutor', a.partial_text, true
         FROM provider_attempts a WHERE a.id=$2 AND a.tutor_turn_id=$1 AND COALESCE(a.partial_text,'')<>''
         ON CONFLICT (id) DO NOTHING`, [turnId, attemptId, row.session_id, row.project_id]);
      if (inserted.rowCount) await appendProjectEvent(client, { projectId: row.project_id, sessionId: row.session_id,
        type: 'conversation_updated', now, refs: { projectId: row.project_id, sessionId: row.session_id, turnId, entryId: attemptId },
        data: await readConversation(client, row.project_id) });
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

export async function sendTutorMessage(pool: Pool, input: { accountId: string; projectId: string; commandId: string; sessionId: string; expectedActivationVersion: number; text?: string; retry?: boolean; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, sessionId, expectedActivationVersion, text, retry = false, now } = input;
  const payload = { sessionId, expectedActivationVersion, ...(text === undefined ? {} : { text }) };
  return runCommand(pool, { accountId, projectId, commandId, commandType: retry ? 'retry_tutor' : text === undefined ? 'start_tutor' : 'send_tutor_message', payload, now }, async (scope) => {
    const exercise = await scope.client.query<{ id: string }>(
      `SELECT id FROM exercise_administrations WHERE project_id = $1 AND (session_id = $2 OR session_id IS NULL)
       AND evaluation_status IN ('awaiting_answer', 'pending') ORDER BY shown_at DESC LIMIT 1`, [projectId, sessionId],
    );
    if (exercise.rows[0]) return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: exercise.rows[0].id, message: 'The tutor cannot provide help during an exercise.' };
    const disclosure = await getCurrentProviderDisclosure(scope.client, 'tutor', true);
    if (!disclosure) return { kind: 'invalid_request', message: 'Configure a tutor model first.' };
    if (!await isProviderDisclosureAcknowledged(scope.client, accountId, 'tutor', disclosure.disclosureId)) return { kind: 'provider_disclosure_required', role: 'tutor', disclosureId: disclosure.disclosureId };
    if (text !== undefined && new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(text)) !== text) return { kind: 'invalid_request', message: 'Text must be valid UTF-8.' };
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [projectId]);
    const version = project.rows[0]?.activation_version;
    if (version === undefined) return { kind: 'not_found' };
    if (version !== expectedActivationVersion) return { kind: 'stale', currentVersion: version };
    const session = await scope.client.query("SELECT id FROM learning_sessions WHERE id = $1 AND project_id = $2 AND account_id = $3 AND status = 'active'", [sessionId, projectId, accountId]);
    if (!session.rowCount) return { kind: 'not_found' };
    const active = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE session_id = $1 AND status IN ('accepted', 'running')", [sessionId]);
    if (active.rows[0]) {
      if (!retry) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: active.rows[0].id, message: 'The tutor is responding.' };
      const existing = await scope.client.query<{ receipt: Record<string, unknown>; seq: number }>(
        "SELECT receipt, seq FROM commands WHERE project_id=$1 AND receipt->>'workId'=$2 ORDER BY seq DESC LIMIT 1", [projectId, active.rows[0].id]);
      const saved = existing.rows[0];
      if (!saved) throw new Error('Active tutor turn has no receipt.');
      await storeCommand(scope, saved.receipt, saved.seq, null);
      return { kind: 'accepted', receipt: saved.receipt, queueWorkId: null };
    }
    let confirmedReads: unknown[] = [];
    if (retry) {
      const latest = await scope.client.query<{ status: string; confirmed_reads: unknown[] }>(
        `SELECT t.status, t.confirmed_reads FROM tutor_turns t LEFT JOIN tutor_entries e ON e.turn_id=t.id
         WHERE t.session_id=$1 GROUP BY t.id ORDER BY
           (SELECT max(event.seq) FROM project_events event WHERE event.project_id=t.project_id AND event.refs->>'turnId'=t.id::text) DESC NULLS LAST,
           max(e.seq) DESC NULLS LAST, t.started_at DESC LIMIT 1`, [sessionId]);
      if (latest.rows[0]?.status !== 'failed') return { kind: 'invalid_request', message: 'No failed tutor turn to retry.' };
      confirmedReads = latest.rows[0].confirmed_reads;
    } else if (text === undefined) {
      const existing = await scope.client.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 LIMIT 1', [sessionId]);
      if (existing.rows[0]) return { kind: 'conflict', conflictType: 'tutor_already_started', factId: existing.rows[0].id, message: 'The conversation has already started.' };
    }
    const turnId = randomUUID();
    const entryId = text === undefined ? undefined : randomUUID();
    await scope.client.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, confirmed_reads) VALUES ($1,$2,$3,$4,$5,'accepted',$6,$7::jsonb)", [turnId, sessionId, projectId, accountId, version, now, JSON.stringify(confirmedReads)]);
    if (text !== undefined && entryId) {
      const next = await scope.client.query<{ seq: number }>('SELECT (COALESCE(max(seq), 0) + 1)::int AS seq FROM project_events WHERE project_id = $1', [projectId]);
      await scope.client.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1,$2,$3,$4,$5,'learner',$6)", [entryId, sessionId, projectId, turnId, next.rows[0]!.seq, text]);
    }
    const refs = { projectId, sessionId, turnId, ...(entryId ? { entryId } : {}) };
    const event = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs, data: await readConversation(scope.client, projectId) });
    const receipt = { status: 'accepted', commandId, projectId, refs, workId: turnId, seq: event.seq, acceptedAt: now.toISOString() };
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'accepted', receipt, queueWorkId: null };
  });
}
