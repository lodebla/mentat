import { readExerciseView } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string; exerciseId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId, exerciseId } = await context.params;
  if (!uuidPattern.test(projectId) || !uuidPattern.test(exerciseId)) return errorResponse('not_found', 'Exercise not found.', 404);
  const view = await readExerciseView(runtimeState.database.pool, session.accountId, projectId, exerciseId);
  return view ? jsonResponse(view) : errorResponse('not_found', 'Exercise not found.', 404);
}
