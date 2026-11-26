import { getRuntime, isWebDraining, schemaIsCompatible } from '../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (isWebDraining()) {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  try {
    const runtimeState = await getRuntime();
    await runtimeState.database.pool.query('SELECT 1');
    // F24: database reachable and schema of this build; an older or newer schema is not served.
    if (!(await schemaIsCompatible(runtimeState.database.pool))) {
      return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
    }
    return new Response('ready', { status: 200, headers: { 'cache-control': 'no-store' } });
  } catch {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
