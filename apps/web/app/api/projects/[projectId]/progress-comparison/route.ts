import { readProgressReading } from '@mentat/db';
import { compareProgressReadings, UnsupportedPeriodError } from '@mentat/engine';
import { learnerNow } from '../../../../../src/lib/account-clock';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const isoDate = (value: string | null) => value !== null && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;

/**
 * I24: two periods of the learner's own readings side by side, of one project or of two of the owner's projects (`secondProjectId`).
 * Each period is the personal reading of I03 on its own dates, with the versions and denominators it kept; the comparison declares what
 * limits it and stays descriptive. Only the owner reads it: another account's project, administrators included, is not found.
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  const url = new URL(request.url);
  const secondProjectId = url.searchParams.get('secondProjectId') ?? projectId;
  if (!UUID.test(projectId) || !UUID.test(secondProjectId)) return errorResponse('not_found', 'Project not found.', 404);
  // Ownership first: another account's project is not found, whatever the query says.
  const owned = await state.database.pool.query('SELECT id FROM projects WHERE id = ANY($1::uuid[]) AND account_id = $2', [[projectId, secondProjectId], session.accountId]);
  if (owned.rowCount !== new Set([projectId.toLowerCase(), secondProjectId.toLowerCase()]).size) return errorResponse('not_found', 'Project not found.', 404);
  const [firstFrom, firstTo, secondFrom, secondTo] = ['firstFrom', 'firstTo', 'secondFrom', 'secondTo'].map((name) => isoDate(url.searchParams.get(name)));
  if (!firstFrom || !firstTo || !secondFrom || !secondTo) return errorResponse('invalid_period', 'firstFrom, firstTo, secondFrom and secondTo must be dates.', 400);
  if (firstFrom > firstTo || secondFrom > secondTo) return errorResponse('inverted_period', 'A period must start before it ends.', 400);
  try {
    const now = await learnerNow(state, session.accountId);
    const first = await readProgressReading(state.database.pool, { accountId: session.accountId, projectId, now, from: firstFrom, to: firstTo });
    const second = await readProgressReading(state.database.pool, { accountId: session.accountId, projectId: secondProjectId, now, from: secondFrom, to: secondTo });
    if (!first || !second) return errorResponse('not_found', 'Project not found.', 404);
    const { readTogether, comparability, interpretation } = compareProgressReadings(first, second, { sameProject: projectId.toLowerCase() === secondProjectId.toLowerCase() });
    return jsonResponse({
      first: { ...first, projectId, domain: first.velocity.domain, readTogether: readTogether[0] },
      second: { ...second, projectId: secondProjectId, domain: second.velocity.domain, readTogether: readTogether[1] },
      comparability,
      interpretation,
    });
  } catch (error) {
    if (error instanceof UnsupportedPeriodError) return errorResponse('unsupported_period', `The period cannot be longer than ${error.maxDays} days.`, 400);
    throw error;
  }
}
