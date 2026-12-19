import { UpdateNotebookRequestSchema } from '@mentat/contract';
import { updateNotebook } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { importNotebookDocument, NotebookImportError } from '../../../../../../src/lib/notebook-import';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, UpdateNotebookRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    try {
      return await updateNotebook(state.database.pool, { accountId, projectId, ...input, now }, importNotebookDocument);
    } catch (error) {
      if (error instanceof NotebookImportError) return { kind: 'invalid_request', message: error.message };
      throw error;
    }
  }, { clock: 'instance', maxBytes: 32 * 1024 * 1024 });
}
