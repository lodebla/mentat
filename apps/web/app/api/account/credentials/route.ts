import { credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  return jsonResponse(await context.runtime.vault.listPersonalCredentials(context.session.accountId));
}

