import { readTutorTrace } from '@mentat/db';
import { authenticatedSession } from './auth';
import { errorResponse, jsonResponse } from './http';
import { getRuntime } from './runtime';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * I21: the Tutor's turn trace of one session, to read (`view`) or to download as a JSON attachment (`download`). The owner's only, with
 * the tester view enabled and on, checked at every request as for the operations view (I12); the administrator and other accounts get
 * nothing. Redacted on the server; never part of an ordinary response.
 */
export async function testerTraceResponse(request: Request, context: { params: Promise<{ projectId: string }> }, as: 'view' | 'download'): Promise<Response> {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  const sessionId = new URL(request.url).searchParams.get('sessionId') ?? '';
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  if (!uuidPattern.test(sessionId)) return errorResponse('invalid_request', 'Name the session of the trace with `sessionId`.', 400);
  const outcome = await readTutorTrace(runtime.database.pool, { accountId: session.accountId, projectId, sessionId, now: runtime.clock.now() });
  if (outcome.kind === 'forbidden') return errorResponse('forbidden', 'Turn the tester view on to read the turn trace.', 403);
  if (outcome.kind === 'not_found') return errorResponse('not_found', 'Session not found.', 404);
  if (as === 'view') return jsonResponse(outcome.trace);
  return new Response(`${JSON.stringify(outcome.trace, null, 2)}\n`, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="mentat-traccia-${sessionId}.json"`,
      'cache-control': 'no-store',
    },
  });
}
