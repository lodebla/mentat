import { UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';

export const runtime = 'nodejs';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ sourceId: string }> },
): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const { sourceId } = await context.params;
  if (!Value.Check(UuidSchema, sourceId)) return errorResponse('not_found', 'Git credential not found.', 404);
  try {
    const removed = await route.runtime.vault.deleteGitCredential(route.session.accountId, sourceId);
    if (!removed) return errorResponse('not_found', 'Git credential not found.', 404);
    return jsonResponse({ message: 'Token Git eliminato subito. Revocalo anche presso il servizio Git per questa origine.' });
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
