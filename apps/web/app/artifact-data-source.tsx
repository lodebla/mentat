'use client';

import { useContext, useMemo, useRef, useState } from 'react';
import type { StaticArtifact } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { ArtifactsReadOnly } from './artifact-read-only';

const REFRESH_STATUS: Record<NonNullable<StaticArtifact['refresh']>['status'], string> = {
  running: 'Aggiornamento dei dati in corso…',
  updated: 'Dati aggiornati',
  up_to_date: 'Già aggiornato',
  failed: 'Aggiornamento non riuscito',
};

/**
 * Source and date of the copy the worker downloaded, shown under the chart as text: the browser never contacts the source.
 * «Aggiorna dati» only sends the command; what the learner reads about its outcome comes from the chart's `refresh`, which
 * the project stream updates once the worker has finished.
 */
export function ArtifactDataSource({ artifact, projectId }: { artifact: StaticArtifact; projectId: string | undefined }) {
  const readOnly = useContext(ArtifactsReadOnly);
  const client = useMemo(() => new MentatClient(), []);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | undefined>(undefined);
  if (!artifact.dataSource) return null;
  const refresh = artifact.refresh;
  const running = refresh?.status === 'running';
  const send = async () => {
    if (!projectId) return;
    pending.current ??= newCommandId();
    setSending(true);
    setError('');
    try {
      await client.refreshArtifactData(projectId, { commandId: pending.current, artifactId: artifact.artifactId });
      pending.current = undefined;
    } catch {
      setError('La richiesta di aggiornamento non è stata confermata. Riprova.');
    } finally { setSending(false); }
  };
  return <div className="artifact-data-source">
    <p><small>{artifact.dataSource.label}: <span translate="no">{artifact.dataSource.url}</span></small></p>
    {!readOnly && projectId && artifact.status === 'ready' && <button type="button" className="small" data-testid={`artifact-data-refresh-${artifact.artifactId}`} disabled={sending || running} aria-busy={sending || running} onClick={() => void send()}>Aggiorna dati</button>}
    {refresh && <p role="status">{refresh.status === 'failed' && refresh.message ? `${REFRESH_STATUS.failed}: ${refresh.message}` : REFRESH_STATUS[refresh.status]}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
