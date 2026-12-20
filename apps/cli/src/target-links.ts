import { createDatabase, getActiveAdministratorAccountId, reviewTargetLinks } from '@mentat/db';
import { instanceClock } from '../../../packages/instance/src/clock';
import { deploymentMode } from '../../../packages/instance/src/telemetry';

export async function runTargetLinks(args: readonly string[]) {
  const [action, projectId, raw, targetId] = args;
  if (!projectId || !(((action === 'list' || action === 'confirmed') && args.length === 2) || (action === 'confirm' && args.length === 3)
      || (action === 'revoke' && args.length === 4 && raw && targetId))) {
    throw new Error('Uso: mentat target-links list|confirmed ID-PROGETTO | confirm ID-PROGETTO JSON | revoke ID-PROGETTO ID-LAVORO ID-OBIETTIVO');
  }
  if (deploymentMode() !== 'self-hosted') throw new Error('Controllo locale disponibile solo per progetti propri.');
  const { pool } = createDatabase();
  try {
    const accountId = await getActiveAdministratorAccountId(pool);
    if (!accountId) throw new Error('Nessun amministratore attivo.');
    const check: unknown = action === 'confirm' ? JSON.parse(raw!) : undefined;
    if (action === 'confirm' && (!check || typeof check !== 'object' || !('verified' in check) || check.verified !== true)) {
      throw new Error('Conferma personalmente il legame con verified: true.');
    }
    const result = await reviewTargetLinks(pool, { projectId, accountId, now: instanceClock().now(),
      confirmed: action === 'confirmed', ...(action === 'revoke' ? { revoke: { workId: raw!, targetId: targetId! } } : {}),
      check: check as Parameters<typeof reviewTargetLinks>[1]['check'] });
    console.log(JSON.stringify(result));
  } finally { await pool.end(); }
}
