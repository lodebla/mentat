import { previewAttachmentArchive } from '@mentat/db';
import { authenticatedSession } from '../../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../../src/lib/runtime';
import { readLimits } from '../../../../../../../../../packages/instance/src/limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** What archiving the attachment would replace: shown before the confirmation. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string; attachmentId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId, attachmentId } = await context.params;
  const impact = uuidPattern.test(projectId) && uuidPattern.test(attachmentId)
    ? await previewAttachmentArchive(state.database.pool, { accountId: session.accountId, projectId, attachmentId, restoreWindowDays: readLimits().attachments.restoreWindowDays }) : null;
  if (!impact) return errorResponse('not_found', 'Attachment not found.', 404);
  return jsonResponse(impact);
}
