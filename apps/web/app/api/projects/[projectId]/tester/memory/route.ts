import { readTesterMemory } from '@mentat/db';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** I19: FSRS memory, snapshots and review plan per target, three difficulties per answer, the recall of fast and easy answers. The view of the owner, enabled and on. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const { fastAnswerDurationFactor, fastAnswerSeconds } = readLimits();
  const outcome = await readTesterMemory(runtimeState.database.pool, session.accountId, projectId, { fastAnswerDurationFactor, fastAnswerSeconds });
  if (outcome.kind === 'forbidden') return errorResponse('forbidden', 'Turn the tester view on to read memory and review plan.', 403);
  if (outcome.kind === 'not_found') return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(outcome.view);
}
