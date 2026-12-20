import { SetStudyCoachRequestSchema } from '@mentat/contract';
import { setStudyCoach } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, SetStudyCoachRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    setStudyCoach(state.database.pool, { accountId, projectId, ...input, now }), { clock: 'learner' });
}
