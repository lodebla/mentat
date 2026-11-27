import { readTelemetryDeletionEvents } from '@mentat/db';
import { authenticatedSession, currentSessionTokenHash, sessionStillValid } from '../../../../../src/lib/auth';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime, isWebDraining } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const POLL_MS = 1_000;
const EVENTS_PER_POLL = 100;
const headers = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/**
 * I16: the changes of the account's telemetry deletion requests after the cursor (`Last-Event-ID`, or `after`), as
 * `telemetry_deletion_updated` { requestId, local, remote }, with the cursor as the event id. A remote state is never `confirmed`.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  const tokenHash = currentSessionTokenHash(request);
  if (!session || !tokenHash) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const cursorText = request.headers.get('last-event-id') ?? new URL(request.url).searchParams.get('after') ?? '0';
  if (!/^\d{1,18}$/.test(cursorText)) return errorResponse('invalid_cursor', 'The event cursor must be a non-negative sequence.', 400);
  if (isWebDraining()) return new Response('retry: 3000\n\n', { headers });

  const encoder = new TextEncoder();
  let cursor = cursorText;
  let closed = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(pingTimer);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const close = () => {
        if (closed) return;
        stop();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          // A revoked session, or an account deactivated or closing, ends the stream at the next poll (spec review 12).
          if (isWebDraining() || !await sessionStillValid(state, tokenHash, session.accountId)) {
            close();
            return;
          }
          for (const event of await readTelemetryDeletionEvents(state.database.pool, session.accountId, cursor, EVENTS_PER_POLL)) {
            send(`id: ${event.order}\nevent: telemetry_deletion_updated\ndata: ${JSON.stringify({ requestId: event.requestId, local: event.local, remote: event.remote })}\n\n`);
            cursor = event.order;
          }
        } catch (error) {
          console.error('Telemetry deletion stream polling failed:', error instanceof Error ? error.message : 'unknown');
          close();
        } finally {
          polling = false;
        }
      };
      timer = setInterval(() => void poll(), POLL_MS);
      pingTimer = setInterval(() => send(': ping\n\n'), 15_000);
      request.signal.addEventListener('abort', close, { once: true });
      if (request.signal.aborted) close();
      else void poll();
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { headers });
}
