import { headers } from 'next/headers';
import { dataExportDownloadPath, listAccountNotifications } from '@mentat/db';
import { authenticatedSession } from '../src/lib/auth';
import { getRuntime } from '../src/lib/runtime';
import { Icon } from './icons';

/**
 * F22: the in-app notice that the personal export is ready, on every page of a signed-in learner while its link lasts, wherever they are
 * when the worker completes it (the email is only sent when available). An account holds one archive at a time: the notice names it.
 */
export async function AccountNotices() {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, new Request('http://mentat.local/', { headers: new Headers(await headers()) }));
  if (!session) return null;
  const [ready] = await listAccountNotifications(runtime.database.pool, session.accountId, runtime.clock.now());
  if (!ready) return null;
  return (
    <aside aria-label="Notifiche" role="status" className="account-notice">
      <Icon name="download" />
      <p>
        La tua esportazione dei dati è pronta: <a href={dataExportDownloadPath(ready.exportId)} download data-testid="account-notice-export-download">scaricala</a> entro
        il {ready.expiresAt.replace('T', ' ').slice(0, 16)} UTC, poi il file viene cancellato. La trovi anche in <a href="/account#dati" data-testid="account-notice-account-link">Account</a>.
      </p>
    </aside>
  );
}
