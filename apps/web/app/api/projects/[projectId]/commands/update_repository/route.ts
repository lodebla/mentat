import { Value } from '@sinclair/typebox/value';
import { UpdateRepositoryRequestSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, readJson } from '../../../../../../src/lib/http';
import { acceptRepositoryUpdate } from '../../../../../../src/lib/repository-update-command';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(UpdateRepositoryRequestSchema, input)) return errorResponse('invalid_request', 'Provide a commandId, an optional reference and, for «Impara Mentat», an optional repository URL.', 400);
  return acceptRepositoryUpdate(runtime, session, projectId, { type: 'update_repository', input });
}
