import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { createRepositoryReader } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { getRuntime } from '../../../../src/lib/runtime';
import { NumberedCode } from '../../../code-citations';

export const dynamic = 'force-dynamic';

export default async function RepositoryPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ path?: string | string[] }> }) {
  const runtime = await getRuntime();
  const account = await authenticatedSession(runtime, new Request('http://mentat.local/', { headers: new Headers(await headers()) }));
  if (!account) redirect('/login');
  const { projectId } = await params;
  const { path } = await searchParams;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId) || typeof path !== 'string' || !path) notFound();
  const reader = createRepositoryReader(runtime.database.pool, account.accountId, projectId);
  const resolved = await reader.resolveReferences({ codeRefs: [{ path }] });
  const citation = resolved.citations[0];
  if (resolved.error || !citation) notFound();
  const listing = citation.kind === 'directory' ? await reader.listFiles({ path }) as { entries: string[] } : null;
  return <main>
    <a href="/" data-testid="repository-file-back">Torna ai progetti</a>
    <h1>{path}</h1>
    <p>{citation.source ? 'Allegato del progetto, in sola lettura.' : 'Copia corrente del progetto, in sola lettura.'}</p>
    {citation.targetPath && <p>Alias di {citation.targetPath}</p>}
    {citation.content !== undefined && <NumberedCode content={citation.content} lineAnchors region={{ label: `Codice di ${path}`, testId: 'repository-file-code' }} />}
    {listing && <ul>{listing.entries.map((entry) => <li key={entry}>{entry}</li>)}</ul>}
  </main>;
}
