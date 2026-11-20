import { ArchiveAttachmentRequestSchema } from '@mentat/contract';
import { archiveAttachment } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { enqueueWork } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ArchiveAttachmentRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const { outcome, queuedWorkIds } = await archiveAttachment(state.database.pool, { accountId, projectId, commandId: input.commandId, attachmentId: input.attachmentId, now });
    // The first replacement is enqueued by the shared command shell; the others are durable works a lost enqueue cannot lose (the dispatcher recovers them).
    for (const workId of queuedWorkIds.slice(1)) await enqueueWork(state, workId).catch(() => undefined);
    return outcome;
  });
}
