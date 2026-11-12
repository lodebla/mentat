import { UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';

export const runtime = 'nodejs';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ credentialId: string }> },
): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const { credentialId } = await context.params;
  if (!Value.Check(UuidSchema, credentialId)) return errorResponse('not_found', 'Credential not found.', 404);
  try {
    const removed = await route.runtime.vault.deletePersonalCredential(route.session.accountId, credentialId);
    if (!removed) return errorResponse('not_found', 'Credential not found.', 404);
    return jsonResponse({ message: 'OAuth scollegato. Revoca la sessione presso il provider se è supportato.' });
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
