import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { jsonResponse } from '../../../../../src/lib/http';
import { enqueueCredentialRotation } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  try {
    let status = await context.runtime.vault.status();
    if (!status.rotationInProgress) status = await context.runtime.vault.beginRotation();
    await enqueueCredentialRotation(context.runtime);
    return jsonResponse(status, 202);
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
