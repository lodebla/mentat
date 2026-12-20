import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import { readArtifactLibrary } from '@mentat/db';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Accedi per continuare.', 401);
  const { projectId } = await context.params;
  const missing = () => errorResponse('not_found', 'Progetto o sessione non disponibile.', 404);
  if (!Value.Check(UuidSchema, projectId)) return missing();
  const data = await readArtifactLibrary(state.database.pool, { accountId: session.accountId, projectId });
  return data ? jsonResponse(data) : missing();
}
