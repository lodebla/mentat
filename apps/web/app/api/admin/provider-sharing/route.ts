import { Value } from '@sinclair/typebox/value';
import { ProviderSharingSchema } from '@mentat/contract';
import { getProviderSharing, setProviderSharing } from '@mentat/db';
import { credentialRouteContext } from '../../../../src/lib/credentials';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** SHARE: whether the administrator's personal provider link also serves the accounts that have not linked their own. */
export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  return jsonResponse(await getProviderSharing(context.runtime.database.pool));
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(ProviderSharingSchema, input)) {
    return errorResponse('invalid_request', 'Say whether providers extend to the other accounts.', 400);
  }
  await setProviderSharing(context.runtime.database.pool, input.extendToAccounts);
  return jsonResponse(input);
}
