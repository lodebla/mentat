import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import { readCodeWorkspace } from '@mentat/db';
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
  const params = new URL(request.url).searchParams;
  const artifactId = params.get('artifactId');
  const sessionId = params.get('sessionId');
  const missing = () => errorResponse('not_found', 'Esercizio non disponibile.', 404);
  if (!Value.Check(UuidSchema, projectId) || !Value.Check(UuidSchema, artifactId) || !Value.Check(UuidSchema, sessionId)) return missing();
  const workspace = await readCodeWorkspace(state.database.pool, { accountId: session.accountId, projectId, sessionId, artifactId });
  return workspace ? jsonResponse(workspace) : missing();
}
