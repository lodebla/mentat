import { Value } from '@sinclair/typebox/value';
import { ResetTestProjectRequestSchema } from '@mentat/contract';
import { resetTestProject } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * I23: puts a project of the calling test account back to its approved roadmap; the receipt says what was removed and kept. Only on a
 * test account, its owner, with the tester view enabled and on; never a project of another account.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(ResetTestProjectRequestSchema, body)) return errorResponse('invalid_request', 'Send a UUIDv7 commandId and the projectId.', 400);
  const outcome = await resetTestProject(state.database.pool, { accountId: session.accountId, request: body, now: state.clock.now() });
  switch (outcome.kind) {
    case 'reset':
      return jsonResponse(outcome.receipt);
    case 'not_allowed':
      return errorResponse('simulation_not_allowed', 'A project reset exists only on a test account, with the tester view enabled and on.', 403);
    case 'not_found':
      return errorResponse('not_found', 'Project not found.', 404);
    case 'roadmap_not_approved':
      return errorResponse('roadmap_not_approved', 'Only a project with an approved roadmap can be reset to it.', 409);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
  }
}
