import { authenticatedSession } from '../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../src/lib/http';
import { getRuntime } from '../../../src/lib/runtime';
import { BuildInfoError, learnMentatBuild } from '../../../../../packages/instance/src/build-info';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What «Impara Mentat» would study in this installation, so the client knows whether to ask for URL and reference. */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  try {
    return jsonResponse(learnMentatBuild(runtimeState.build));
  } catch (error) {
    if (error instanceof BuildInfoError) return errorResponse('configuration_error', error.message, 503);
    throw error;
  }
}
