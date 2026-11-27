import { readProgressReading } from '@mentat/db';
import { UnsupportedPeriodError } from '@mentat/engine';
import { learnerNow } from '../../../../../src/lib/account-clock';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const isoDate = (value: string | null) => value !== null && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;

/**
 * The learner's personal reading (I03): only the owner reads it, never another account (administrators included). `from`/`to` choose the
 * period; by default from the project's creation to now.
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const url = new URL(request.url);
  const from = isoDate(url.searchParams.get('from'));
  const to = isoDate(url.searchParams.get('to'));
  try {
    const reading = await readProgressReading(state.database.pool, { accountId: session.accountId, projectId, now: await learnerNow(state, session.accountId), ...(from ? { from } : {}), ...(to ? { to } : {}) });
    if (!reading) return errorResponse('not_found', 'Project not found.', 404);
    return jsonResponse(reading);
  } catch (error) {
    // A period of more than ten years is a mistake of the request: nothing was built for it.
    if (error instanceof UnsupportedPeriodError) return errorResponse('unsupported_period', `The period cannot be longer than ${error.maxDays} days.`, 400);
    throw error;
  }
}
