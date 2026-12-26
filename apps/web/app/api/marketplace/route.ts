import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../src/lib/http';
import { readMarketplace, readPathMaterials, readPathRelease } from '../../../src/lib/path-reading';
import { getRuntime } from '../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('authentication_required', 'Accedi per consultare i percorsi.', 401);
  const query = new URL(request.url).searchParams;
  const db = state.database.pool;
  if (!query.size) return jsonResponse(await readMarketplace(db, session));
  const release = query.get('releaseId');
  const key = release ?? query.get('projectId');
  if (query.size !== 1 || !Value.Check(UuidSchema, key)) return errorResponse('invalid_request', 'Scegli un percorso o una copia.', 400);
  const body = release ? await readPathRelease(db, session, key) : await readPathMaterials(db, session.accountId, key);
  return body ? jsonResponse(body) : errorResponse('not_found', 'Percorso non disponibile.', 404);
}
