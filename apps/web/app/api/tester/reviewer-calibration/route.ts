import { readTesterReviewerCalibration } from '@mentat/db';
import { reviewerPromptVersion } from '@mentat/llm';
import { readLimits } from '../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * I17: agreement, leniency and technical failures of the Reviewer on the reference set, and whether set, model or prompt changed since.
 * The view of an account with the tester view enabled and on. A reading only: a verification starts from its approval or the CLI.
 */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const outcome = await readTesterReviewerCalibration(runtimeState.database.pool, session.accountId, {
    minimumCases: readLimits().reviewerCalibrationMinimumCases,
    promptVersion: reviewerPromptVersion(),
  });
  if (outcome.kind === 'forbidden') return errorResponse('forbidden', 'Turn the tester view on to read the Reviewer calibration.', 403);
  return jsonResponse(outcome.view);
}
