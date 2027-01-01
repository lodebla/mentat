import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import { readNotebook, readNotebookDocument, readNotebookLinkImage } from '@mentat/db';
import { notebookRaster } from '../../../../../src/lib/notebook-raster';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  const params = new URL(request.url).searchParams;
  const sourceId = params.get('sourceId');
  const linkId = params.get('image');
  const missing = () => errorResponse('not_found', 'Fonte non trovata.', 404);
  if (!Value.Check(UuidSchema, projectId) || (sourceId !== null && !Value.Check(UuidSchema, sourceId))) return missing();
  const input = { projectId, accountId: session.accountId };
  if (linkId !== null) {
    if (sourceId !== null || !Value.Check(UuidSchema, linkId)) return missing();
    const dataUrl = await readNotebookLinkImage(state.database.pool, { ...input, linkId });
    const picture = dataUrl && await notebookRaster(dataUrl, params.has('thumbnail') ? 'thumbnail' : 'reader');
    if (!picture) return missing();
    return new Response(picture.bytes, { headers: {
      'content-type': 'image/jpeg', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'none'; sandbox",
    } });
  }
  const data = sourceId === null ? await readNotebook(state.database.pool, input)
    : await readNotebookDocument(state.database.pool, { ...input, sourceId });
  return data ? jsonResponse(data) : missing();
}
