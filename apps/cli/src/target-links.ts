import { createDatabase, getActiveAdministratorAccountId, reviewTargetLinks } from '@mentat/db';
import { instanceClock } from '../../../packages/instance/src/clock';
import { deploymentMode } from '../../../packages/instance/src/telemetry';

export async function runTargetLinks(args: readonly string[]) {
  const [action, projectId, raw] = args;
  if (!projectId || !((action === 'list' && args.length === 2) || (action === 'confirm' && args.length === 3))) {
    throw new Error('Uso: mentat target-links list ID-PROGETTO | mentat target-links confirm ID-PROGETTO JSON');
  }
  if (deploymentMode() !== 'self-hosted') throw new Error('Controllo locale disponibile solo per progetti propri.');
  const { pool } = createDatabase();
  try {
    const accountId = await getActiveAdministratorAccountId(pool);
    if (!accountId) throw new Error('Nessun amministratore attivo.');
    const check: unknown = raw === undefined ? undefined : JSON.parse(raw);
    if (action === 'confirm' && (!check || typeof check !== 'object' || !('verified' in check) || check.verified !== true)) {
      throw new Error('Conferma personalmente il legame con verified: true.');
    }
    const result = await reviewTargetLinks(pool, { projectId, accountId, now: instanceClock().now(),
      check: check as Parameters<typeof reviewTargetLinks>[1]['check'] });
    console.log(JSON.stringify(result));
  } finally { await pool.end(); }
}
