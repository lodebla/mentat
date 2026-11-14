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
  const owner = await context.runtime.database.pool.query<{ url: string | null }>(
    `SELECT url FROM repository_sources WHERE id = $1 AND account_id = $2
     UNION ALL
     SELECT NULL AS url FROM projects p WHERE p.id = $1 AND p.account_id = $2
       AND NOT EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id = p.id)
     LIMIT 1`,
    [input.sourceId, context.session.accountId],
  );
  const source = owner.rows[0];
  if (!source) return jsonResponse({ error: 'not_found', message: 'Git source not found.' }, 404);
  if (source.url && new URL(source.url).origin !== new URL(input.origin).origin) {
    return jsonResponse({ error: 'invalid_request', message: 'The credential origin must match the Git source.' }, 400);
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
