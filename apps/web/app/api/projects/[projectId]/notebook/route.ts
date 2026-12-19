import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import { readNotebook, readNotebookDocument } from '@mentat/db';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  const sourceId = new URL(request.url).searchParams.get('sourceId');
  const missing = () => errorResponse('not_found', 'Fonte non trovata.', 404);
  if (!Value.Check(UuidSchema, projectId) || (sourceId !== null && !Value.Check(UuidSchema, sourceId))) return missing();
  const input = { projectId, accountId: session.accountId };
  const data = sourceId === null ? await readNotebook(state.database.pool, input)
    : await readNotebookDocument(state.database.pool, { ...input, sourceId });
  return data ? jsonResponse(data) : missing();
}
