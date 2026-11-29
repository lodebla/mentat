'use client';

import { useState } from 'react';
import type { RepositoryChangeReport, RepositoryImportReportView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const labels = { moved: 'Spostato', renamed: 'Rinominato', changed: 'Cambiato', deleted: 'Cancellato' } as const;

export function RepositoryReferenceReport({ projectId, client, current }: {
  projectId: string; client: MentatClient; current: RepositoryChangeReport;
}) {
  const [older, setOlder] = useState<RepositoryImportReportView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const report = older ? older.changeReport : current;
  async function openPrevious(snapshotId: string): Promise<void> {
    setLoading(true);
    setError(false);
    try { setOlder(await client.getRepositoryImportReport(projectId, undefined, snapshotId)); }
    catch { setError(true); }
    finally { setLoading(false); }
  }

  return <details>
    <summary data-testid={`repository-reference-report-${projectId}`}>Resoconto dei riferimenti</summary>
    {older && <>
      <p>Copia precedente · commit <code>{older.commit.slice(0, 7)}</code> · {older.counts.files} file · {older.counts.excluded} esclusi</p>
      {older.entries.length > 0 && <ul aria-label="Esclusioni della copia precedente">
        {older.entries.map(({ path, reason }) => <li key={path}><code>{path}</code> — {reason}</li>)}
      </ul>}
    </>}
    {report?.references.length ? <ul aria-label="Riferimenti aggiornati">
      {report.references.map((change) => {
        const { reference: ref } = change;
        return <li key={JSON.stringify(change)}>
          {labels[change.status]}: <code>{ref.path}{ref.startLine === undefined ? '' : `:${ref.startLine}${ref.endLine === undefined ? '' : `–${ref.endLine}`}`}</code>
          {'updatedReference' in change && <> → <code>{change.updatedReference.path}{change.updatedReference.startLine === undefined ? '' : `:${change.updatedReference.startLine}${change.updatedReference.endLine === undefined ? '' : `–${change.updatedReference.endLine}`}`}</code></>}
          {change.status === 'deleted' && (change.reason === 'excluded-path' || change.reason === 'excluded-directory') && <> (escluso dalla copia)</>}
        </li>;
      })}
    </ul> : <p>Nessun riferimento è cambiato in questa copia.</p>}
    {report && <button type="button" data-testid={`repository-reference-previous-${projectId}`} disabled={loading} onClick={() => void openPrevious(report.previousSnapshotId)}>Consulta la copia precedente</button>}
    {older && <button type="button" data-testid={`repository-reference-current-${projectId}`} disabled={loading} onClick={() => { setOlder(null); setError(false); }}>Torna al resoconto corrente</button>}
    {loading && <p role="status">Caricamento del resoconto…</p>}
    {error && <p role="alert">Non siamo riusciti a leggere il resoconto della copia precedente. Riprova.</p>}
  </details>;
}
