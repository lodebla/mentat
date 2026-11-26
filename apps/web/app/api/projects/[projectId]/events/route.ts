import { Value } from '@sinclair/typebox/value';
import { listEvaluationProviderWaits, listProjectModelVerificationWorks, type ProjectModelVerificationWorkRecord } from '@mentat/db';
import { ProvisionalProjectEventSchema, type ProvisionalProjectEvent } from '@mentat/contract';
import { authenticatedSession, currentSessionTokenHash } from '../../../../../src/lib/auth';
import { controlEvent, confirmedProjectEvent, isProjectSnapshotEventType, projectEventFromRow, type ProjectEventRow } from '../../../../../src/lib/project-events';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime, isWebDraining } from '../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const projectStreamProtocolVersion = 1;
const deliveryIndexRetentionDays = 7;
interface ProvisionalWorkState {
  attemptNumber: number | null;
  text: string;
  interrupted: boolean;
  retracted: boolean;
  progressSeconds: number | null;
  busyAttempt: number | null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const { projectId } = await context.params;
  const owner = await runtimeState.database.pool.query(
    `SELECT 1
     FROM projects p
     LEFT JOIN LATERAL (
       SELECT transition
       FROM object_lifecycle_events
       WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE p.id = $1 AND p.account_id = $2 AND lifecycle.transition IS DISTINCT FROM 'archived'`,
    [projectId, session.accountId],
  );
  if (owner.rowCount === 0) {
    return errorResponse('not_found', 'Project not found.', 404);
  }

  const url = new URL(request.url);
  if (isWebDraining()) {
    return new Response(`retry: 3000\n\n${controlEvent('closed', { v: 1, reason: 'server_shutdown' })}`, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  }
  const queryCursor = url.searchParams.get('after') ?? '0';
  const cursorText = request.headers.get('last-event-id') ?? queryCursor;
  const after = Number(cursorText);
  if (!Number.isSafeInteger(after) || after < 0) {
    return errorResponse('invalid_cursor', 'The event cursor must be a non-negative sequence.', 400);
  }

  const protocol = Number(url.searchParams.get('protocol') ?? String(projectStreamProtocolVersion));
  if (!Number.isSafeInteger(protocol) || protocol < 1) {
    return errorResponse('invalid_protocol', 'The stream protocol version must be a positive integer.', 400);
  }

  await runtimeState.database.pool.query(
    `DELETE FROM project_event_deliveries
     WHERE recorded_at < now() - ($1::int * interval '1 day')`,
    [deliveryIndexRetentionDays],
  );

  const encoder = new TextEncoder();
  let cursor = after;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let closed = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let onDraining: (() => void) | undefined;
  let onNotification: ((notifiedProjectId: string) => void) | undefined;
  let firstWorkPoll = true;
  const tokenHash = currentSessionTokenHash(request);
  const stillAuthorized = async (): Promise<boolean> => {
    const result = await runtimeState.database.pool.query(
      `SELECT 1 FROM sessions s JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = $1 AND s.account_id = $2 AND s.revoked_at IS NULL
         AND s.expires_at > $3 AND a.deactivated_at IS NULL AND NOT a.password_change_required`,
      [tokenHash, session.accountId, runtimeState.clock.now()],
    );
    return result.rowCount !== 0;
  };
  const workStates = new Map<string, ProvisionalWorkState>();
  const tutorStates = new Map<string, { attemptId: string; text: string; retracted: boolean }>();
  const tutorReadCounts = new Map<string, number>();
  const tutorBusyWaits = new Map<string, number>();
  const tutorRetractions = new Set<string>();
  const evaluationWaits = new Set<string>();

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      const send = (text: string) => {
        if (closed || !controller) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        if (pingTimer) clearInterval(pingTimer);
        if (onNotification) runtimeState.projectEventNotifications.off('project', onNotification);
        if (onDraining) runtimeState.projectEventNotifications.off('draining', onDraining);
        try {
          controller?.close();
        } catch {
          // The browser may already have cancelled the stream.
        }
      };
      const sendControl = (type: 'resync' | 'client_outdated' | 'closed', data: unknown) => {
        send(controlEvent(type, data));
        close();
      };
      // F23: the stream of an account whose deletion was requested ends with `closed`, so the client does not reconnect.
      const endUnauthorized = async () => {
        const closing = await runtimeState.database.pool.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [session.accountId]);
        if (closing.rowCount) sendControl('closed', { v: 1, reason: 'account_closing' });
        else close();
      };
      send('retry: 3000\n\n');
      const onAbort = () => close();
      const sendProvisional = (event: ProvisionalProjectEvent): boolean => {
        if (!Value.Check(ProvisionalProjectEventSchema, event)) {
          sendControl('resync', { v: 1, reason: 'unknown_event_type' });
          return false;
        }
        send(`event: provisional\ndata: ${JSON.stringify(event)}\n\n`);
        return !closed;
      };
      const retractTutorText = async (turnId?: string) => {
        const attempts = await runtimeState.database.pool.query<{ id: string; turn_id: string; after_seq: number }>(
          `SELECT a.id, t.id AS turn_id, event.seq AS after_seq
           FROM provider_attempts a JOIN tutor_turns t ON t.id=a.tutor_turn_id
           JOIN learning_sessions s ON s.id=t.session_id AND s.status='active'
           JOIN projects p ON p.id=t.project_id AND p.activation_version=t.activation_version
           JOIN LATERAL (SELECT seq FROM project_events WHERE project_id=t.project_id
             AND event_type='conversation_updated' AND (refs->>'turnId'=t.id::text OR refs->>'nextTurnId'=t.id::text) ORDER BY seq LIMIT 1) event ON true
           WHERE t.project_id=$1 AND a.partial_text_retracted AND a.validation='refused'
             AND COALESCE(a.partial_text, '') <> '' AND event.seq <= $2
             AND (($3::uuid IS NULL AND t.status='running') OR t.id=$3)
           ORDER BY a.attempt_number`, [projectId, cursor, turnId ?? null],
        );
        if (!await stillAuthorized()) { await endUnauthorized(); return; }
        for (const attempt of attempts.rows) {
          if (tutorRetractions.has(attempt.id)) continue;
          if (!sendProvisional({ v: 1, projectId, kind: 'tutor_retracted', turnId: attempt.turn_id, afterSeq: Number(attempt.after_seq), position: 0, text: '' })) return;
          tutorRetractions.add(attempt.id);
          tutorStates.delete(attempt.turn_id);
        }
      };
      const sendWorkText = (
        work: ProjectModelVerificationWorkRecord,
        kind: 'work_delta' | 'work_retracted' | 'work_snapshot' | 'work_interrupted',
        text: string,
        position: number,
      ): boolean => sendProvisional({
        v: 1,
        projectId,
        kind,
        workId: work.workId,
        afterSeq: work.afterSeq,
        position,
        text,
      });
      const pollWork = async () => {
        const works = await listProjectModelVerificationWorks(runtimeState.database.pool, projectId);
        if (!await stillAuthorized()) { await endUnauthorized(); return; }
        const currentWorkIds = new Set(works.map((work) => work.workId));
        for (const workId of workStates.keys()) {
          if (!currentWorkIds.has(workId)) workStates.delete(workId);
        }
        const initial = firstWorkPoll;
        const now = runtimeState.clock.now().getTime();
        // Imports and «Aggiorna dati» have no provisional text: their progress is the elapsed time of the running work.
        const imports = await runtimeState.database.pool.query<{ id: string; accepted_seq: number; started_at: Date }>(
          `SELECT id, accepted_seq, started_at FROM work_items
           WHERE project_id = $1 AND work_type IN ('import_repository', 'refresh_artifact_data') AND status = 'running' AND started_at IS NOT NULL`,
          [projectId],
        );
        for (const importing of imports.rows) {
          if (!sendProvisional({
            v: 1, projectId, kind: 'work_progress', workId: importing.id,
            afterSeq: Number(importing.accepted_seq),
            elapsedSeconds: Math.max(0, Math.floor((now - importing.started_at.getTime()) / 1_000)),
          })) return;
        }
        for (const wait of await listEvaluationProviderWaits(runtimeState.database.pool, projectId, new Date(now))) {
          const key = `${wait.workId}:${wait.retryAt.toISOString()}`;
          if (evaluationWaits.has(key)) continue;
          if (!sendProvisional({
            v: 1, projectId, kind: 'provider_busy', workId: wait.workId, afterSeq: wait.afterSeq,
            waitSeconds: Math.max(0, Math.ceil((wait.retryAt.getTime() - now) / 1_000)),
          })) return;
          evaluationWaits.add(key);
        }
        for (const work of works) {
          let state = workStates.get(work.workId);
          if (!state) {
            state = {
              attemptNumber: work.attemptNumber,
              text: '',
              interrupted: false,
              retracted: false,
              progressSeconds: null,
              busyAttempt: null,
            };
            workStates.set(work.workId, state);
          } else if (state.attemptNumber !== work.attemptNumber) {
            if (state.text && !sendWorkText(work, 'work_retracted', '', 0)) return;
            state.attemptNumber = work.attemptNumber;
            state.text = '';
            state.interrupted = false;
            state.retracted = false;
            state.progressSeconds = null;
            state.busyAttempt = null;
          }

          const text = work.partialText && !work.partialTextRetracted && work.validation !== 'refused'
            ? work.partialText
            : '';
          if (work.partialTextRetracted && !state.retracted) {
            if ((state.text || work.partialText) && !sendWorkText(work, 'work_retracted', '', 0)) return;
            state.text = '';
            state.interrupted = false;
            state.retracted = true;
          }

          if (work.status === 'failed' || work.status === 'uncertain') {
            if (text && (!state.interrupted || state.text !== text)) {
              if (!sendWorkText(work, 'work_interrupted', text, text.length)) return;
              state.text = text;
              state.interrupted = true;
            }
            continue;
          }

          const finished = work.status !== 'queued' && work.status !== 'running';
          if (finished) {
            if (state.text && !sendWorkText(work, 'work_retracted', '', 0)) return;
            state.text = '';
            state.retracted = true;
            continue;
          }

          if (text && !state.interrupted && !state.retracted) {
            if (!state.text) {
              const kind = initial ? 'work_snapshot' : 'work_delta';
              const position = initial ? text.length : 0;
              if (!sendWorkText(work, kind, text, position)) return;
              state.text = text;
            } else if (text.startsWith(state.text)) {
              const delta = text.slice(state.text.length);
              if (delta && !sendWorkText(work, 'work_delta', delta, state.text.length)) return;
              state.text = text;
            } else if (!sendWorkText(work, 'work_snapshot', text, text.length)) {
              return;
            } else {
              state.text = text;
            }
          }

          if (work.status === 'queued' && work.attemptStatus === 'rejected' &&
              work.attemptNumber !== null && state.busyAttempt !== work.attemptNumber) {
            const waitSeconds = Math.max(0, Math.ceil((work.availableAt.getTime() - now) / 1_000));
            if (!sendProvisional({
              v: 1,
              projectId,
              kind: 'provider_busy',
              workId: work.workId,
              afterSeq: work.afterSeq,
              waitSeconds,
            })) return;
            state.busyAttempt = work.attemptNumber;
          }
          if (work.status === 'running' && work.startedAt) {
            const elapsedSeconds = Math.max(0, Math.floor((now - work.startedAt.getTime()) / 1_000));
            if (state.progressSeconds !== elapsedSeconds) {
              if (!sendProvisional({
                v: 1,
                projectId,
                kind: 'work_progress',
                workId: work.workId,
                afterSeq: work.afterSeq,
                elapsedSeconds,
              })) return;
              state.progressSeconds = elapsedSeconds;
            }
          }
        }
        await retractTutorText();
        const turns = await runtimeState.database.pool.query<{ id: string; after_seq: number; attempt_id: string; partial_text: string | null; partial_text_retracted: boolean; read_sources: string[]; provider_wait_ms: number | null; attempt_status: string }>(
          `SELECT t.id, t.read_sources, t.provider_wait_ms, event.seq AS after_seq, attempt.id AS attempt_id, attempt.status AS attempt_status, attempt.partial_text, attempt.partial_text_retracted
           FROM tutor_turns t
           JOIN learning_sessions s ON s.id=t.session_id AND s.status='active'
           JOIN projects p ON p.id=t.project_id AND p.activation_version=t.activation_version
           JOIN LATERAL (SELECT seq FROM project_events WHERE project_id=t.project_id AND event_type='conversation_updated' AND (refs->>'turnId'=t.id::text OR refs->>'nextTurnId'=t.id::text) ORDER BY seq LIMIT 1) event ON true
           JOIN LATERAL (SELECT id, status, partial_text, partial_text_retracted FROM provider_attempts WHERE tutor_turn_id=t.id ORDER BY attempt_number DESC LIMIT 1) attempt ON true
           WHERE t.project_id=$1 AND t.status='running' AND event.seq <= $2`, [projectId, cursor],
        );
        if (!await stillAuthorized()) { await endUnauthorized(); return; }
        for (const turn of turns.rows) {
          if (turn.provider_wait_ms !== null) {
            if (tutorBusyWaits.get(turn.id) !== turn.provider_wait_ms) {
              if (!sendProvisional({ v: 1, projectId, kind: 'provider_busy', turnId: turn.id, afterSeq: Number(turn.after_seq), waitSeconds: Math.ceil(turn.provider_wait_ms / 1000) })) return;
              tutorBusyWaits.set(turn.id, turn.provider_wait_ms);
            }
          } else tutorBusyWaits.delete(turn.id);
          if (turn.attempt_status !== 'sending' && turn.attempt_status !== 'received') continue;
          if (turn.read_sources.length > (tutorReadCounts.get(turn.id) ?? 0)) {
            if (!sendProvisional({ v: 1, projectId, kind: 'tutor_reads', turnId: turn.id, afterSeq: Number(turn.after_seq), sources: turn.read_sources })) return;
            tutorReadCounts.set(turn.id, turn.read_sources.length);
          }
          let previous = tutorStates.get(turn.id);
          if (previous?.attemptId !== turn.attempt_id) previous = undefined;
          if (turn.partial_text_retracted) {
            if (previous?.text && !previous.retracted && !tutorRetractions.has(turn.attempt_id) && !sendProvisional({ v: 1, projectId, kind: 'tutor_retracted', turnId: turn.id, afterSeq: Number(turn.after_seq), position: 0, text: '' })) return;
            tutorStates.set(turn.id, { attemptId: turn.attempt_id, text: '', retracted: true });
          } else if (turn.partial_text) {
            const text = turn.partial_text;
            const delta = previous && !previous.retracted && text.startsWith(previous.text) ? text.slice(previous.text.length) : null;
            if (delta === null) {
              if (!sendProvisional({ v: 1, projectId, kind: 'turn_snapshot', turnId: turn.id, afterSeq: Number(turn.after_seq), position: text.length, text })) return;
            } else if (delta && !sendProvisional({ v: 1, projectId, kind: 'tutor_delta', turnId: turn.id, afterSeq: Number(turn.after_seq), position: previous!.text.length, text: delta })) return;
            tutorStates.set(turn.id, { attemptId: turn.attempt_id, text, retracted: false });
          }
        }
        firstWorkPoll = false;
      };
      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          if (!await stillAuthorized()) { await endUnauthorized(); return; }
          if (protocol !== projectStreamProtocolVersion) {
            sendControl('client_outdated', {
              v: 1,
              reason: 'protocol_incompatible',
              requiredProtocol: projectStreamProtocolVersion,
            });
            return;
          }

          const latestResult = await runtimeState.database.pool.query<{ latest_seq: number }>(
            `SELECT COALESCE(max(seq), 0)::int AS latest_seq
             FROM project_events WHERE project_id = $1`,
            [projectId],
          );
          const latestSeq = latestResult.rows[0]?.latest_seq ?? 0;
          if (cursor > latestSeq) {
            sendControl('resync', { v: 1, reason: 'cursor_unknown' });
            return;
          }
          if (cursor > 0) {
            const knownCursor = await runtimeState.database.pool.query(
              'SELECT 1 FROM project_events WHERE project_id = $1 AND seq = $2',
              [projectId, cursor],
            );
            if (knownCursor.rowCount === 0) {
              sendControl('resync', { v: 1, reason: 'cursor_unknown' });
              return;
            }
          }
          if (cursor < latestSeq) {
            const events = await runtimeState.database.pool.query<ProjectEventRow>(
              `SELECT e.seq, e.event_id, e.project_id, e.schema_version, e.session_id, e.event_type,
                      e.occurred_at, e.recorded_at, e.caused_by, e.refs, e.support_deleted,
                      e.data AS data
               FROM project_event_deliveries d
               JOIN project_events e ON e.project_id = d.project_id AND e.seq = d.seq
               JOIN projects p ON p.id = e.project_id
               WHERE d.project_id = $1 AND p.account_id = $2 AND d.seq > $3
               ORDER BY d.seq LIMIT 100`,
              [projectId, session.accountId, cursor],
            );
            if (events.rows.length === 0 || events.rows[0]?.seq !== cursor + 1) {
              sendControl('resync', { v: 1, reason: 'cursor_expired' });
              return;
            }

            if (events.rows.some((row) => isProjectSnapshotEventType(row.event_type))) {
              const snapshot = await readProjectSnapshot(runtimeState.database, session.accountId, projectId, true);
              if (!snapshot) throw new Error('The authorized project disappeared while projecting an event.');
              for (const row of events.rows) {
                if (isProjectSnapshotEventType(row.event_type)) row.data = { ...snapshot };
              }
            }
            if (!await stillAuthorized()) { await endUnauthorized(); return; }
            let expectedSeq = cursor + 1;
            for (const row of events.rows) {
              if (row.seq !== expectedSeq) {
                sendControl('resync', { v: 1, reason: 'delivery_gap' });
                return;
              }
              if (row.schema_version > projectStreamProtocolVersion) {
                sendControl('client_outdated', {
                  v: 1,
                  reason: 'protocol_incompatible',
                  requiredProtocol: row.schema_version,
                });
                return;
              }
              const event = projectEventFromRow(row);
              if (!event) {
                sendControl('resync', { v: 1, reason: 'unknown_event_type' });
                return;
              }
              // A fast correction may finish between polls; withdraw its saved text before the final fact.
              if (event.type === 'conversation_updated' && event.data.status !== 'responding' && event.refs.turnId) await retractTutorText(event.refs.turnId);
              send(confirmedProjectEvent(event));
              cursor = row.seq;
              expectedSeq += 1;
            }

          }
          await pollWork();
        } catch (error) {
          console.error('Project event stream polling failed:', error);
          close();
        } finally {
          polling = false;
        }
      };

      onDraining = () => sendControl('closed', { v: 1, reason: 'server_shutdown' });
      runtimeState.projectEventNotifications.on('draining', onDraining);
      onNotification = (notifiedProjectId) => {
        if (notifiedProjectId === projectId) void poll();
      };
      runtimeState.projectEventNotifications.on('project', onNotification);
      timer = setInterval(() => void poll(), 500);
      pingTimer = setInterval(() => send(': ping\n\n'), 15_000);
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) {
        close();
      } else if (isWebDraining()) {
        sendControl('closed', { v: 1, reason: 'server_shutdown' });
      } else {
        void poll();
      }
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (pingTimer) clearInterval(pingTimer);
      if (onNotification) runtimeState.projectEventNotifications.off('project', onNotification);
      if (onDraining) runtimeState.projectEventNotifications.off('draining', onDraining);
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
