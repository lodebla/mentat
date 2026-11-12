import { headers } from 'next/headers';
import { authenticatedSession } from '../src/lib/auth';
import { listProjectSummaries } from '../src/lib/projects';
import { getRuntime } from '../src/lib/runtime';
import ProjectDashboard from './project-dashboard';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const runtimeState = await getRuntime();
  const request = new Request('http://mentat.local/', { headers: new Headers(await headers()) });
  const account = await authenticatedSession(runtimeState, request);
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

  const projects = await listProjectSummaries(runtimeState.database, account.accountId);
  return <ProjectDashboard account={account} initialProjects={projects} />;
}
