import { authenticatedSession } from '../../../../../src/lib/auth';
import { controlEvent, confirmedProjectEvent, projectEventFromRow, type ProjectEventRow } from '../../../../../src/lib/project-events';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const projectStreamProtocolVersion = 1;
const deliveryIndexRetentionDays = 7;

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
    'SELECT 1 FROM projects WHERE id = $1 AND account_id = $2',
    [projectId, session.accountId],
  );
  if (owner.rowCount === 0) {
    return errorResponse('not_found', 'Project not found.', 404);
  }

  const url = new URL(request.url);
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
  let onNotification: ((notifiedProjectId: string) => void) | undefined;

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
        request.signal.removeEventListener('abort', onAbort);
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
      const onAbort = () => close();
      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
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
          if (cursor === latestSeq) return;

          const events = await runtimeState.database.pool.query<ProjectEventRow>(
            `SELECT e.seq, e.event_id, e.project_id, e.schema_version, e.session_id, e.event_type,
                    e.occurred_at, e.recorded_at, e.caused_by, e.refs,
                    CASE WHEN starts_with(e.event_type, 'project_') THEN jsonb_build_object(
                      'projectId', p.id,
                      'topic', p.topic,
                      'goal', p.goal,
                      'status', p.status,
                      'asOfSeq', (SELECT COALESCE(max(current_event.seq), 0)::int
                                  FROM project_events current_event WHERE current_event.project_id = p.id),
                      'createdAt', p.created_at,
                      'updatedAt', p.updated_at
                    ) ELSE e.data END AS data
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

          if (events.rows.some((row) => row.event_type.startsWith('project_'))) {
            const snapshot = await readProjectSnapshot(runtimeState.database, session.accountId, projectId);
            if (!snapshot) throw new Error('The authorized project disappeared while projecting an event.');
            for (const row of events.rows) {
              if (row.event_type.startsWith('project_')) row.data = { ...snapshot };
            }
          }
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
            send(confirmedProjectEvent(event));
            cursor = row.seq;
            expectedSeq += 1;
          }
        } catch (error) {
          console.error('Project event stream polling failed:', error);
          close();
        } finally {
          polling = false;
        }
      };

      send('retry: 3000\n\n');
      onNotification = (notifiedProjectId) => {
        if (notifiedProjectId === projectId) void poll();
      };
      runtimeState.projectEventNotifications.on('project', onNotification);
      timer = setInterval(() => void poll(), 500);
      pingTimer = setInterval(() => send(': ping\n\n'), 15_000);
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) close();
      else void poll();
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (pingTimer) clearInterval(pingTimer);
      if (onNotification) runtimeState.projectEventNotifications.off('project', onNotification);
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
