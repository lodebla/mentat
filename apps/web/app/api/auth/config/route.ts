import { acceptedOrigins, originOf } from '../../../../../../packages/instance/src/instance-origin';
import { publicAuthConfiguration } from '../../../../src/lib/config';
import { jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  // ORIGIN: the origins the origin check accepts for a request that reached the server like this one (the same proxy, the same Host), so
  // the login and bootstrap pages can compare them with the address in the browser before any attempt.
  const publicUrl = process.env.MENTAT_PUBLIC_URL;
  return jsonResponse({
    ...publicAuthConfiguration(runtimeState.auth),
    origin: { accepted: acceptedOrigins(request.headers.get('host') ?? undefined, publicUrl), publicUrl: originOf(publicUrl) },
  });
}
