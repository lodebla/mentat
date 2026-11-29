import { readOpeningPrerequisites } from '../../../../../../packages/instance/src/opening-prerequisites';
import { credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I24: the declared opening prerequisites, read-only and for the administrator only; nothing here opens or enables anything. */
export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  return jsonResponse(readOpeningPrerequisites());
}
