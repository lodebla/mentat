import { getRuntime, isWebDraining } from '../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (isWebDraining()) {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  try {
    const runtimeState = await getRuntime();
    await runtimeState.database.pool.query('SELECT 1');
    return new Response('ready', { status: 200, headers: { 'cache-control': 'no-store' } });
  } catch {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
