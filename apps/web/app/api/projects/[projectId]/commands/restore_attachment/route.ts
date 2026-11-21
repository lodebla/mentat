import { RestoreAttachmentRequestSchema } from '@mentat/contract';
import { restoreAttachment } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, RestoreAttachmentRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    restoreAttachment(state.database.pool, { accountId, projectId, commandId: input.commandId, attachmentId: input.attachmentId, now, limits: readLimits().attachments }));
}
