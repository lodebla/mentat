import { SendTutorMessageRequestSchema } from '@mentat/contract';
import { sendTutorMessage } from '@mentat/db';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processTutorTurn } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, SendTutorMessageRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const { attachments, ...message } = input;
    const outcome = await sendTutorMessage(state.database.pool, {
      accountId, projectId, ...message, now, attachmentLimits: readLimits().attachments,
      attachments: attachments?.map((file) => ({ name: file.name, bytes: Buffer.from(file.contentBase64, 'base64') })),
    });
    if (outcome.kind === 'completed') {
      const refs = outcome.receipt.refs as Record<string, string>;
      if (refs.turnId) void processTutorTurn(state, refs.turnId);
    }
    return outcome;
  });
}
