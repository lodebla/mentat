import { authenticatedSession, currentSessionTokenHash } from '../../../src/lib/auth';
import { errorResponse } from '../../../src/lib/http';
import { getRuntime, isWebDraining } from '../../../src/lib/runtime';
import {
  accountStreamFraming, drainingStreamResponse, expireProjectDeliveryIndex, ownedProjectStates, maxStreamProjects, openProjectEventStream,
  parseAccountStreamEventId, projectStreamProtocolVersion, type ProjectCursor,
} from '../../../src/lib/project-stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One stream for every project a page follows (`?project=<projectId>:<after>` per project): HTTP/1.1 gives a page six
 * connections per origin, so one stream per project starved the page's other requests. Only owned projects are named.
 * A tab that held a cursor when its project was archived needs a resync to drop the stale view.
 */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const url = new URL(request.url);
  const requested = new Map<string, number>();
  for (const value of url.searchParams.getAll('project')) {
    const [projectId, afterText, extra] = value.split(':');
    const after = Number(afterText);
    if (!projectId || extra !== undefined || !Number.isSafeInteger(after) || after < 0) {
      return errorResponse('invalid_cursor', 'Name each project as `<projectId>:<after>` with a non-negative sequence.', 400);
    }
    requested.set(projectId.toLowerCase(), after);
  }
  if (requested.size === 0 || requested.size > maxStreamProjects) {
    return errorResponse('invalid_request', `Follow between 1 and ${maxStreamProjects} projects.`, 400);
  }
  const protocol = Number(url.searchParams.get('protocol') ?? String(projectStreamProtocolVersion));
  if (!Number.isSafeInteger(protocol) || protocol < 1) {
    return errorResponse('invalid_protocol', 'The stream protocol version must be a positive integer.', 400);
  }
  // A browser reconnecting by itself sends the cursors it last received; they win over the ones of the URL.
  const lastEventId = request.headers.get('last-event-id');
  if (lastEventId !== null) {
    const resumed = parseAccountStreamEventId(lastEventId);
    if (!resumed) return errorResponse('invalid_cursor', 'The event cursor is not one this stream wrote.', 400);
    for (const [projectId, after] of resumed) {
      if (requested.has(projectId)) requested.set(projectId, after);
    }
  }
  if (isWebDraining()) return drainingStreamResponse();

  const owned = await ownedProjectStates(runtimeState, session.accountId, [...requested.keys()]);
  const projects: ProjectCursor[] = [];
  for (const [projectId, after] of requested) {
    const state = owned.get(projectId);
    if (state === 'active') projects.push({ projectId, after });
    else if (state === 'archived' && after > 0) projects.push({ projectId, after, archived: true });
  }
  await expireProjectDeliveryIndex(runtimeState);
  return openProjectEventStream({
    request,
    runtimeState,
    accountId: session.accountId,
    tokenHash: currentSessionTokenHash(request),
    protocol,
    projects,
    framing: accountStreamFraming,
  });
}
