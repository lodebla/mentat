import { INSTANCE_KIND_HEADER, instanceKind } from '../../../../packages/instance/src/instance-kind';
import { getRuntime, isWebDraining, memoryPolicyIsCurrent, schemaIsCompatible } from '../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (isWebDraining()) {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  try {
    const runtimeState = await getRuntime();
    await runtimeState.database.pool.query('SELECT 1');
    // F24: database reachable and schema of this build; an older or newer schema is not served. V14: nor a database whose active FSRS
    // policy is not this build's (`mentat update` registers it).
    if (!(await schemaIsCompatible(runtimeState.database.pool)) || !(await memoryPolicyIsCurrent(runtimeState.database.pool))) {
      return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
    }
    // FINAL: the instance says what it is; the nightly simulated learners run only where it says `test`.
    return new Response('ready', { status: 200, headers: { 'cache-control': 'no-store', [INSTANCE_KIND_HEADER]: instanceKind() } });
  } catch {
    return new Response('not ready', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
