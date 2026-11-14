'use client';

import { useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { performanceConcepts } from '@mentat/engine';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

type Pending = { kind: 'generate'; commandId: string; expectedPerformanceVersion: number; expectedRoadmapVersion?: number; modification?: string } | { kind: 'approve'; commandId: string; expectedVersion: number };

export function RoadmapReview({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [modification, setModification] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const roadmap = snapshot.roadmap;
  const key = `mentat.roadmap-command.${snapshot.projectId}`;

  async function send(command: Pending) {
    setBusy(true);
    try {
      localStorage.setItem(key, JSON.stringify(command));
      if (command.kind === 'generate') {
        await client.generateRoadmap(snapshot.projectId, { commandId: command.commandId, expectedPerformanceVersion: command.expectedPerformanceVersion, ...(command.expectedRoadmapVersion !== undefined ? { expectedRoadmapVersion: command.expectedRoadmapVersion } : {}), ...(command.modification ? { modification: command.modification } : {}) });
        setMessage('Generazione richiesta; attendo il risultato confermato.');
      } else {
        await client.approveRoadmap(snapshot.projectId, { commandId: command.commandId, expectedVersion: command.expectedVersion });
        setMessage('Approvazione inviata; attendo lo stato confermato.');
      }
      localStorage.removeItem(key);
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict')) {
        localStorage.removeItem(key);
        onReload(await client.getProject(snapshot.projectId));
      }
      setMessage(error instanceof Error ? error.message : 'Comando non confermato. Puoi riprovare.');
    } finally { setBusy(false); }
  }

  function issue(kind: 'generate' | 'approve') {
    const saved = localStorage.getItem(key);
    if (saved) {
      try { void send(JSON.parse(saved) as Pending); return; } catch { localStorage.removeItem(key); }
    }
    if (kind === 'generate') void send({ kind, commandId: newCommandId(), expectedPerformanceVersion: snapshot.performances?.version ?? 0, ...(roadmap ? { expectedRoadmapVersion: roadmap.version } : {}), ...(modification.trim() ? { modification: modification.trim() } : {}) });
    else if (roadmap) void send({ kind, commandId: newCommandId(), expectedVersion: roadmap.version });
  }

  return <section aria-label={`Roadmap per ${snapshot.topic}`}>
    <h3>Roadmap</h3>
    {!roadmap && <p>Genera il percorso sulla base dei risultati scelti.</p>}
    {roadmap?.status === 'pending' && <p>Generazione in corso. Puoi disconnetterti: il lavoro continuerà.</p>}
    {roadmap?.status === 'failed' && <p role="alert">Generazione non riuscita: {roadmap.failure}. Nessuna proposta utilizzabile.</p>}
    {roadmap?.proposal && <>
      <p>{roadmap.status === 'approved' ? 'Roadmap approvata' : 'Proposta da esaminare'}. Durata totale: {roadmap.proposal.concepts.reduce((sum, node) => sum + node.estimatedMinutes, 0)} minuti.</p>
      <p>Livello 2: richiamo e spiegazione diretta. Livello 3: applicazione o rielaborazione.</p>
      {roadmap.issues.length > 0 && <div role="status"><strong>Avvisi</strong><ul>{roadmap.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}</ul></div>}
      <ul>{roadmap.proposal.concepts.map((node) => <li key={node.id}>
        <strong>{node.title}</strong> — {node.estimatedMinutes} minuti
        {node.prerequisiteIds.length > 0 && <p>Prerequisiti: {node.prerequisiteIds.join(', ')}</p>}
        <ul>{roadmap.proposal!.targets.filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement} — livello minimo L{target.requiredLevel}</li>)}</ul>
      </li>)}</ul>
      <ul>{roadmap.proposal.performances.map((performance) => {
        const conceptIds = performanceConcepts(roadmap.proposal!, performance);
        return <li key={performance.id}>
          {performance.description}: {conceptIds.length ? `${conceptIds.length} nodi necessari` : 'prestazione non coperta'}
          {conceptIds.length > 0 && <ol>{conceptIds.map((id) => <li key={id}>{roadmap.proposal!.concepts.find((concept) => concept.id === id)?.title}</li>)}</ol>}
        </li>;
      })}</ul>
    </>}
    {roadmap?.status !== 'approved' && <>
      {roadmap?.status === 'proposed' && <><label htmlFor={`roadmap-modification-${snapshot.projectId}`}>Chiedi una modifica</label><textarea id={`roadmap-modification-${snapshot.projectId}`} maxLength={5000} value={modification} onChange={(event) => setModification(event.target.value)} /></>}
      <button type="button" disabled={busy || !snapshot.performances?.confirmed.length || roadmap?.status === 'pending'} onClick={() => issue('generate')}>{roadmap?.status === 'proposed' ? 'Richiedi modifica' : 'Genera roadmap'}</button>
      {roadmap?.status === 'proposed' && <button type="button" disabled={busy || roadmap.issues.some((issue) => issue.severity === 'blocking')} onClick={() => issue('approve')}>Approva roadmap</button>}
    </>}
    <p aria-live="polite">{message}</p>
  </section>;
}
