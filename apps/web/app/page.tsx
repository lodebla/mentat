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

  const projects = await listProjectSummaries(runtimeState.database, account.accountId);
  return <ProjectDashboard account={account} initialProjects={projects} />;
}
