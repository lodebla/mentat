import { Value } from '@sinclair/typebox/value';
import { InstanceCredentialRequestSchema } from '@mentat/contract';
import { credentialErrorResponse, credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse, readJson } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  return jsonResponse(await context.runtime.vault.listInstanceCredentials());
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(InstanceCredentialRequestSchema, input)) {
    return jsonResponse({ error: 'invalid_request', message: 'Choose a provider and enter a credential value.' }, 400);
  }
  try {
    const credential = await context.runtime.vault.store({
      ownerKind: 'instance',
      kind: input.kind,
      provider: input.provider,
      value: input.value,
    });
    return jsonResponse(credential);
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
