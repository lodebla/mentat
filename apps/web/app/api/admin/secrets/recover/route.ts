import { Value } from '@sinclair/typebox/value';
import { RecoverSecretsRequestSchema } from '@mentat/contract';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';
import { enqueueCredentialRotation } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(RecoverSecretsRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose to reload the key file or explicitly discard credentials.', 400);
  }
  try {
    const status = input.action === 'reload'
      ? await context.runtime.vault.reloadKeyring()
      : await context.runtime.vault.discardCredentialsAndGenerateKey();
    if (status.rotationInProgress) await enqueueCredentialRotation(context.runtime);
    return jsonResponse(status);
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
