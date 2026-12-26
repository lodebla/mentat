import { Value } from '@sinclair/typebox/value';
import { AdoptPathRequestSchema, DecidePathRequestSchema, FollowPathRequestSchema, PathSelectionSchema, PublishPathRequestSchema } from '@mentat/contract';
import { PathMaterialError } from '@mentat/db';
import { adoptPath } from '../../../../src/lib/adopt-path';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { canProposePath, decidePath, followPath, PathSizeError, previewPath, publishPath } from '../../../../src/lib/path-registry';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ action: string }> }) {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('authentication_required', 'Accedi per usare i percorsi.', 401);
  const { action } = await context.params;
  const invalid = () => errorResponse('invalid_request', 'Controlla i dati del percorso e le conferme richieste.', 400);
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return invalid();
  const body = await readJson(request, 1_572_864);
  const pool = state.database.pool;
  const now = state.clock.now();
  const selfHosted = state.auth.deploymentMode === 'self-hosted';
  const forbidden = () => errorResponse('forbidden', 'Non puoi effettuare questa operazione.', 403);
  const reply = (result: unknown) => result ? jsonResponse(result) : errorResponse('path_unavailable',
    'Percorso o materiali non disponibili. Aggiorna i dati prima di riprovare.', 409);
  if ((action === 'preview' || action === 'publish') && !canProposePath(session, selfHosted)) return forbidden();
  try {
    switch (action) {
      case 'preview':
        return Value.Check(PathSelectionSchema, body) ? reply(await previewPath(pool, session, body)) : invalid();
      case 'publish':
        return Value.Check(PublishPathRequestSchema, body) ? reply(await publishPath(pool, session, body, now)) : invalid();
      case 'decide':
        if (!Value.Check(DecidePathRequestSchema, body)) return invalid();
        if (body.action !== 'withdraw' && !session.isAdmin) return forbidden();
        if (body.action === 'reject' && (!body.reason.isWellFormed() || body.reason.includes('\0'))) return invalid();
        return reply(await decidePath(pool, session, body, now, selfHosted));
      case 'adopt':
        return Value.Check(AdoptPathRequestSchema, body) ? reply(await adoptPath(pool, session.accountId, body, now)) : invalid();
      case 'follow':
        return Value.Check(FollowPathRequestSchema, body) ? reply(await followPath(pool, session, body)) : invalid();
      default: return errorResponse('not_found', 'Operazione non disponibile.', 404);
    }
  } catch (error) {
    if (error instanceof PathMaterialError) {
      if (action === 'decide') return reply(null);
      return errorResponse('path_material_refused', error.message, 422);
    }
    if (error instanceof PathSizeError) return errorResponse('path_too_large', 'Riduci i contenuti dell’edizione a 1,5 MiB.', 413);
    throw error;
  }
}
