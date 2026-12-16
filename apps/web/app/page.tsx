import { headers } from 'next/headers';
import { authenticatedSession } from '../src/lib/auth';
import { listProjectSummaries } from '../src/lib/projects';
import { readTelemetryPreferences } from '../src/lib/telemetry';
import { getRuntime } from '../src/lib/runtime';
import ProjectDashboard from './project-dashboard';
import { TelemetrySettings } from './telemetry-settings';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const runtimeState = await getRuntime();
  const request = new Request('http://mentat.local/', { headers: new Headers(await headers()) });
  const account = await authenticatedSession(runtimeState, request, { allowPasswordChangeRequired: true });
  if (!account) {
    return (
      <main>
        <h1>Mentat</h1>
        <p>Accedi con il tuo account per continuare.</p>
        <p><a href="/login">Accedi</a> · <a href="/bootstrap">Configura il primo account</a></p>
      </main>
    );
  }
  if (account.passwordChangeRequired) {
    return (
      <main>
        <h1>Mentat</h1>
        <h2>È richiesta una nuova password</h2>
        <p>La password temporanea consente solo di aggiornare la password. Gli altri accessi sono stati chiusi.</p>
        <a href="/account">Scegli una nuova password e controlla gli accessi</a>
      </main>
    );
  }

  const preferences = await readTelemetryPreferences(runtimeState, account.accountId, account.isAdmin);
  if (!preferences) {
    return <main><h1>Mentat</h1><p role="status">Le scelte telemetriche non sono disponibili.</p><a href="/telemetry">Apri le preferenze telemetriche</a></main>;
  }
  if (preferences.requiresChoice) {
    return <TelemetrySettings initial={preferences} required />;
  }
  const [projects, permissions] = await Promise.all([
    listProjectSummaries(runtimeState.database, account.accountId),
    runtimeState.database.pool.query<{ tester_view_enabled: boolean }>('SELECT tester_view_enabled FROM accounts WHERE id = $1', [account.accountId]),
  ]);
  return <ProjectDashboard account={account} initialProjects={projects} testerViewEnabled={!!permissions.rows[0]?.tester_view_enabled} localRepositoriesEnabled={
    runtimeState.auth.deploymentMode === 'self-hosted' && !!process.env.MENTAT_REPOSITORY_ROOT && !!account.username
  } />;
}
