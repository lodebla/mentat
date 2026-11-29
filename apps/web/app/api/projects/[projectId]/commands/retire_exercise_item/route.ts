import { RetireExerciseItemRequestSchema } from '@mentat/contract';
import { retireExerciseItem } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, RetireExerciseItemRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    retireExerciseItem(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      itemId: input.itemId,
      note: input.note,
      now,
    }),
  );
}
