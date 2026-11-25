import { readArtifactVersion } from '@mentat/db';
import { authenticatedSession } from '../../../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** One immutable version of a chart or diagram of the project, current or replaced by «Aggiorna dati»: product data for replay. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string; artifactId: string; version: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId, artifactId, version } = await context.params;
  const number = Number(version);
  if (!uuidPattern.test(projectId) || !uuidPattern.test(artifactId) || !/^[1-9]\d{0,8}$/.test(version)) return errorResponse('not_found', 'Artifact version not found.', 404);
  const found = await readArtifactVersion(runtimeState.database.pool, { accountId: session.accountId, projectId, artifactId, version: number });
  return found ? jsonResponse(found) : errorResponse('not_found', 'Artifact version not found.', 404);
}
