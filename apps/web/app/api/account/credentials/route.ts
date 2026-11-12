import { Value } from '@sinclair/typebox/value';
import { PersonalOAuthCredentialRequestSchema } from '@mentat/contract';
import { credentialErrorResponse, credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse, readJson } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  return jsonResponse(await context.runtime.vault.listPersonalCredentials(context.session.accountId));
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(PersonalOAuthCredentialRequestSchema, input)) {
    return jsonResponse({ error: 'invalid_request', message: 'Enter a valid provider access token.' }, 400);
  }
  try {
    const credential = await context.runtime.vault.store({
      ownerKind: 'account',
      kind: 'provider_oauth',
      accountId: context.session.accountId,
      provider: input.provider,
      accessToken: input.accessToken,
      ...(input.refreshToken === undefined ? {} : { refreshToken: input.refreshToken }),
    });
    return jsonResponse(credential);
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
