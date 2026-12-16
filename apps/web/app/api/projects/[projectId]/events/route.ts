import { authenticatedSession, currentSessionTokenHash } from '../../../../../src/lib/auth';
import { errorResponse } from '../../../../../src/lib/http';
import { getRuntime, isWebDraining } from '../../../../../src/lib/runtime';
import {
  drainingStreamResponse, expireProjectDeliveryIndex, ownedProjectStates, openProjectEventStream, projectStreamProtocolVersion, singleProjectFraming,
} from '../../../../../src/lib/project-stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const { projectId } = await context.params;
  if ((await ownedProjectStates(runtimeState, session.accountId, [projectId])).get(projectId.toLowerCase()) !== 'active') {
    return errorResponse('not_found', 'Project not found.', 404);
  }

  const url = new URL(request.url);
  if (isWebDraining()) return drainingStreamResponse();
  const queryCursor = url.searchParams.get('after') ?? '0';
  const cursorText = request.headers.get('last-event-id') ?? queryCursor;
  const after = Number(cursorText);
  if (!Number.isSafeInteger(after) || after < 0) {
    return errorResponse('invalid_cursor', 'The event cursor must be a non-negative sequence.', 400);
  }

  const protocol = Number(url.searchParams.get('protocol') ?? String(projectStreamProtocolVersion));
  if (!Number.isSafeInteger(protocol) || protocol < 1) {
    return errorResponse('invalid_protocol', 'The stream protocol version must be a positive integer.', 400);
  }

  await expireProjectDeliveryIndex(runtimeState);
  return openProjectEventStream({
    request,
    runtimeState,
    accountId: session.accountId,
    tokenHash: currentSessionTokenHash(request),
    protocol,
    projects: [{ projectId, after }],
    framing: singleProjectFraming,
  });
}
