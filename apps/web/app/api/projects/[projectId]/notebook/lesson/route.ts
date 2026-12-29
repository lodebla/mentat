import { Value } from '@sinclair/typebox/value';
import { NotebookLessonRequestSchema, UuidSchema } from '@mentat/contract';
import { lessonProject } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, readJson } from '../../../../../../src/lib/http';
import { generateLesson } from '../../../../../../src/lib/notebook-lesson';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Accedi per continuare.', 401);
  const { projectId } = await context.params;
  if (!Value.Check(UuidSchema, projectId) || !await lessonProject(state.database.pool, session.accountId, projectId)) {
    return errorResponse('not_found', 'Notebook non trovato.', 404);
  }
  const body = await readJson(request, 4096);
  if (!Value.Check(NotebookLessonRequestSchema, body)) return errorResponse('invalid_request', 'Controlla i brani selezionati.', 400);
  return generateLesson(state, session.accountId, projectId, body, request);
}
