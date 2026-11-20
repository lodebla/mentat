import { readConversationPage } from '@mentat/db';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_PAGE_ENTRIES = 200;

/** An older page of the log of a session: `?sessionId=…&before=<olderCursor>[&limit=…]`. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  const query = new URL(request.url).searchParams;
  const sessionId = query.get('sessionId') ?? '';
  const before = Number(query.get('before'));
  const limit = query.has('limit') ? Number(query.get('limit')) : undefined;
  if (!uuidPattern.test(projectId) || !uuidPattern.test(sessionId)) return errorResponse('not_found', 'Conversation not found.', 404);
  if (!Number.isSafeInteger(before) || before < 1 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ENTRIES))) {
    return errorResponse('invalid_request', 'Pass the cursor of an older page in `before` and, optionally, a `limit` from 1 to 200.', 400);
  }
  const page = await readConversationPage(runtimeState.database.pool, { accountId: session.accountId, projectId, sessionId, before, ...(limit === undefined ? {} : { limit }) });
  return page ? jsonResponse(page) : errorResponse('not_found', 'Conversation not found.', 404);
}
