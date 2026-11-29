import { UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';

export const runtime = 'nodejs';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ credentialId: string }> },
): Promise<Response> {
  const route = await credentialRouteContext(request, 'admin');
  if (route instanceof Response) return route;
  const { credentialId } = await context.params;
  if (!Value.Check(UuidSchema, credentialId)) return errorResponse('not_found', 'Credential not found.', 404);
  try {
    const removed = await route.runtime.vault.deleteInstanceCredential(credentialId);
    if (!removed) return errorResponse('not_found', 'Credential not found.', 404);
    return jsonResponse({ message: 'Instance credential removed.' });
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
