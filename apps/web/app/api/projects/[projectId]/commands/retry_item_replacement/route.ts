import { RetryItemReplacementRequestSchema } from '@mentat/contract';
import { retryItemReplacement } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, RetryItemReplacementRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    retryItemReplacement(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      workId: input.workId,
      now,
    }),
  );
}
