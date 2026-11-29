import { readAttachmentContent } from '@mentat/db';
import { authenticatedSession } from '../../../../../../../src/lib/auth';
import { errorResponse } from '../../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The original attachment as exportable data: the exact accepted bytes, for the owner only. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string; attachmentId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId, attachmentId } = await context.params;
  const content = uuidPattern.test(projectId) && uuidPattern.test(attachmentId)
    ? await readAttachmentContent(state.database.pool, session.accountId, projectId, attachmentId) : null;
  if (!content) return errorResponse('not_found', 'Attachment not found.', 404);
  return new Response(new Uint8Array(content.bytes), { headers: {
    'content-type': 'text/plain; charset=utf-8',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(content.name)}`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  } });
}
