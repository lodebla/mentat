import { listAccountEvents } from '@mentat/db';
import { authenticatedSession, currentSessionTokenHash } from '../../../../../src/lib/auth';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime, isWebDraining } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const;

/**
 * F22: the account's stream of its exports (progress, completion, expiry, failure), from `Last-Event-ID` (the receipt's `cursor`, or the
 * id of the last event received) on. Only the signed-in owner's events; the stream closes when the session ends or the server drains.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const cursorText = request.headers.get('last-event-id') ?? new URL(request.url).searchParams.get('after') ?? '0';
  if (!/^\d{1,18}$/.test(cursorText)) return errorResponse('invalid_cursor', 'The event cursor must be a non-negative sequence.', 400);
  if (isWebDraining()) return new Response('retry: 3000\n\n', { headers: SSE_HEADERS });

  const tokenHash = currentSessionTokenHash(request);
  const stillAuthorized = async (): Promise<boolean> => (await state.database.pool.query(
    `SELECT 1 FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.account_id = $2 AND s.revoked_at IS NULL AND s.expires_at > $3
       AND a.deactivated_at IS NULL AND NOT a.password_change_required`,
    [tokenHash, session.accountId, state.clock.now()],
  )).rowCount !== 0;

  const encoder = new TextEncoder();
  let cursor = cursorText;
  let closed = false;
  let polling = false;
  let again = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let onNotification: ((accountId: string) => void) | undefined;
  let onDraining: (() => void) | undefined;
  const detach = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(pingTimer);
    if (onNotification) state.projectEventNotifications.off('account', onNotification);
    if (onDraining) state.projectEventNotifications.off('draining', onDraining);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        detach();
        try {
          controller.close();
        } catch {
          // The client may already have cancelled the stream.
        }
      };
      const poll = async (): Promise<void> => {
        if (closed) return;
        if (polling) {
          again = true;
          return;
        }
        polling = true;
        try {
          do {
            again = false;
            if (!await stillAuthorized()) { close(); return; }
            for (;;) {
              const events = await listAccountEvents(state.database.pool, { accountId: session.accountId, afterSeq: cursor, limit: 100 });
              for (const event of events) {
                send(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
                cursor = event.seq;
              }
              if (events.length < 100 || closed) break;
            }
          } while (again && !closed);
        } catch (error) {
          console.error('Account event stream polling failed:', error instanceof Error ? error.message : 'unknown');
          close();
        } finally {
          polling = false;
        }
      };
      send('retry: 3000\n\n');
      onDraining = () => close();
      state.projectEventNotifications.on('draining', onDraining);
      onNotification = (accountId) => { if (accountId === session.accountId) void poll(); };
      state.projectEventNotifications.on('account', onNotification);
      // Notifications are only a shortcut: a slow poll still delivers what a lost notification would have announced.
      timer = setInterval(() => void poll(), 2_000);
      pingTimer = setInterval(() => send(': ping\n\n'), 15_000);
      request.signal.addEventListener('abort', close, { once: true });
      if (request.signal.aborted) close();
      else void poll();
    },
    cancel() {
      detach();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}
