import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const session = await authenticatedSession(await getRuntime(), request, { allowPasswordChangeRequired: true });
  return session ? jsonResponse(session) : errorResponse('unauthorized', 'Sign in to continue.', 401);
}
