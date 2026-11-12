import { Value } from '@sinclair/typebox/value';
import { GitCredentialRequestSchema } from '@mentat/contract';
import { credentialErrorResponse, credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse, readJson } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  return jsonResponse(await context.runtime.vault.listGitCredentials(context.session.accountId));
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(GitCredentialRequestSchema, input)) {
    return jsonResponse({ error: 'invalid_request', message: 'Enter a source ID, HTTPS origin, and Git token.' }, 400);
  }
  try {
    const credential = await context.runtime.vault.store({
      ownerKind: 'account',
      kind: 'git_token',
      accountId: context.session.accountId,
      sourceId: input.sourceId,
      origin: input.origin,
      token: input.token,
    });
    return jsonResponse(credential);
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
