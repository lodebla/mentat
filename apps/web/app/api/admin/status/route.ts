import { readOperationalStatus } from '../../../../../../packages/instance/src/operational-status';
import { testModeStatus } from '../../../../../../packages/instance/src/test-mode';
import { credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse } from '../../../../src/lib/http';
import { knownMigrationNames } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** F25: the aggregated operational status, for the administrator only (the same object as `mentat status --json`). */
export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'admin');
  if (context instanceof Response) return context;
  const { runtime: state } = context;
  return jsonResponse(await readOperationalStatus({
    database: state.database.pool,
    now: state.clock.now(),
    knownMigrations: knownMigrationNames(),
    build: state.build,
    capabilities: await state.capabilities,
    vaultStatus: () => state.vault.status(),
    testMode: testModeStatus(),
  }));
}
