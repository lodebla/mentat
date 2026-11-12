import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface EventRow {
  seq: number;
  event_id: string;
  project_id: string;
  event_type: string;
  occurred_at: Date;
  caused_by: string;
  data: Record<string, unknown>;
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

  const encoder = new TextEncoder();
  let cursor = after;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!closed) {
          controller.enqueue(encoder.encode(text));
        }
      };
      send('retry: 3000\n\n');

      const poll = async () => {
        if (closed || polling) {
          return;
        }
        polling = true;
        try {
          const events = await runtimeState.database.pool.query<EventRow>(
            `SELECT e.seq, e.event_id, e.project_id, e.event_type, e.occurred_at, e.caused_by, e.data
             FROM project_events e JOIN projects p ON p.id = e.project_id
             WHERE e.project_id = $1 AND p.account_id = $2 AND e.seq > $3
             ORDER BY e.seq LIMIT 100`,
            [projectId, session.accountId, cursor],
          );
          for (const event of events.rows) {
            cursor = event.seq;
            const payload = {
              v: 1,
              seq: event.seq,
              eventId: event.event_id,
              projectId: event.project_id,
              type: event.event_type,
              occurredAt: event.occurred_at.toISOString(),
              causedBy: event.caused_by,
              data: event.data,
            };
            send(`id: ${event.seq}\nevent: ${event.event_type}\ndata: ${JSON.stringify(payload)}\n\n`);
          }
        } catch {
          send('event: error\ndata: {"error":"stream_unavailable"}\n\n');
          close();
        } finally {
          polling = false;
        }
      };
      const close = () => {
        if (closed) {
          return;
        }
        closed = true;
        if (timer) clearInterval(timer);
        if (pingTimer) clearInterval(pingTimer);
        request.signal.removeEventListener('abort', onAbort);
        try {
          controller.close();
        } catch {
          // The browser may have already cancelled the stream.
        }
      };
      const onAbort = () => close();

      timer = setInterval(() => void poll(), 500);
      pingTimer = setInterval(() => send(': ping\n\n'), 15_000);
      request.signal.addEventListener('abort', onAbort, { once: true });
      void poll();
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (pingTimer) clearInterval(pingTimer);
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
