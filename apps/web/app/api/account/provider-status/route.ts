import { getPersonalProviderStatus } from '@mentat/db';
import { credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const status = await getPersonalProviderStatus(
    context.runtime.database.pool,
    context.session.accountId,
    context.runtime.clock.now(),
  );
  return jsonResponse({
    state: status.state,
    observedAt: status.observedAt?.toISOString() ?? null,
    retryAt: status.retryAt?.toISOString() ?? null,
  });
}
