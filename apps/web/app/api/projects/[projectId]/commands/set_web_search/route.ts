import { SetWebSearchRequestSchema } from '@mentat/contract';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { setWebSearch } from '../../../../../../src/lib/web-search-permission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, SetWebSearchRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    setWebSearch(state.database.pool, { accountId, projectId, ...input, now }));
}
