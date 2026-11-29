'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { performanceConcepts } from '@mentat/engine';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';
import { ConceptCodeRefs } from './concept-code-refs';

type Pending = { kind: 'generate'; commandId: string; expectedPerformanceVersion: number; expectedRoadmapVersion?: number; modification?: string } | { kind: 'approve'; commandId: string; expectedVersion: number };

export function RoadmapReview({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [modification, setModification] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const roadmap = snapshot.roadmap;
  const key = `mentat.roadmap-command.${snapshot.projectId}`;
  useEffect(() => {
    const saved = localStorage.getItem(key);
    if (saved) {
      try { setPending(JSON.parse(saved) as Pending); } catch { localStorage.removeItem(key); }
    }
  }, [key]);

  async function send(command: Pending) {
    setBusy(true);
    setMessage('Invio della richiesta in corso.');
    const warning = window.setTimeout(() => setMessage('La richiesta sta impiegando più tempo del previsto. Le connessioni potrebbero essere occupate: chiudi le altre schede di Mentat o chiedi all’amministratore di abilitare HTTP/2.'), 5_000);
    try {
      localStorage.setItem(key, JSON.stringify(command));
      setPending(command);
      if (command.kind === 'generate') {
        await client.generateRoadmap(snapshot.projectId, { commandId: command.commandId, expectedPerformanceVersion: command.expectedPerformanceVersion, ...(command.expectedRoadmapVersion !== undefined ? { expectedRoadmapVersion: command.expectedRoadmapVersion } : {}), ...(command.modification ? { modification: command.modification } : {}) });
        setMessage('Generazione richiesta; attendo il risultato confermato.');
      } else {
        await client.approveRoadmap(snapshot.projectId, { commandId: command.commandId, expectedVersion: command.expectedVersion });
        setMessage('Approvazione inviata; attendo lo stato confermato.');
      }
      localStorage.removeItem(key);
      setPending(null);
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict')) {
        localStorage.removeItem(key);
        setPending(null);
        onReload(await client.getProject(snapshot.projectId));
      }
      setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally {
      window.clearTimeout(warning);
      setBusy(false);
    }
  }

  async function issue(kind: 'generate' | 'approve') {
    const current = pending ? await client.getProject(snapshot.projectId) : snapshot;
    if (pending) onReload(current);
    const currentRoadmap = current.roadmap;
    if (currentRoadmap?.status === 'approved') {
      localStorage.removeItem(key);
      setPending(null);
      setMessage('La roadmap è già approvata.');
      return;
    }
    if (kind === 'generate') void send({ kind, commandId: newCommandId(), expectedPerformanceVersion: current.performances?.version ?? 0, ...(currentRoadmap ? { expectedRoadmapVersion: currentRoadmap.version } : {}), ...(modification.trim() ? { modification: modification.trim() } : {}) });
    else if (currentRoadmap) void send({ kind, commandId: newCommandId(), expectedVersion: currentRoadmap.version });
  }

  const applied = snapshot.roadmapPatch?.status === 'applied' && snapshot.roadmapPatch.appliedRoadmapVersion === roadmap?.version ? snapshot.roadmapPatch : null;
  const addedConcepts = new Set(applied?.effects.flatMap((effect) => effect.type === 'concept_added' ? [effect.conceptId] : effect.type === 'concepts_split' ? effect.newConceptIds : []) ?? []);
  const addedPerformances = new Set(applied?.effects.flatMap((effect) => effect.type === 'performance_changed' && effect.action === 'added' ? [effect.performanceId] : []) ?? []);
  return <section aria-label={`Roadmap per ${snapshot.topic}`}>
    <h3>Roadmap</h3>
    {!roadmap && <p>Genera il percorso sulla base dei risultati scelti.</p>}
    {roadmap?.status === 'pending' && <p>Generazione in corso. Puoi disconnetterti: il lavoro continuerà.</p>}
    {roadmap?.status === 'failed' && <p role="alert">{learnerError(roadmap.failure)}</p>}
    {roadmap?.proposal && <>
      <p>{roadmap.status === 'approved' ? 'Roadmap approvata' : 'Proposta da esaminare'}. Durata totale: {roadmap.proposal.concepts.reduce((sum, node) => sum + node.estimatedMinutes, 0)} minuti.</p>
      <p>Livello 2: richiamo e spiegazione diretta. Livello 3: applicazione o rielaborazione.</p>
      {roadmap.issues.length > 0 && <div role="status"><strong>Avvisi</strong><ul>{roadmap.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}</ul></div>}
      <ul>{roadmap.proposal.concepts.map((node) => <li key={node.id}>
        <strong>{node.title}</strong> — {node.estimatedMinutes} minuti
        {node.prerequisiteIds.length > 0 && <p>Prerequisiti: {node.prerequisiteIds.join(', ')}</p>}
        <ConceptCodeRefs codeRefs={node.codeRefs} projectId={snapshot.projectId} />
        <ul>{roadmap.proposal!.targets.filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement} — livello minimo L{target.requiredLevel}</li>)}</ul>
      </li>)}</ul>
      <ul>{roadmap.proposal.performances.map((performance) => {
        const conceptIds = performanceConcepts(roadmap.proposal!, performance);
        return <li key={performance.id}>
          {performance.description}: {conceptIds.length ? `${conceptIds.length} nodi necessari` : 'prestazione non coperta'}{addedPerformances.has(performance.id) ? ' — nuova copertura' : ''}
          {conceptIds.length > 0 && <ol>{conceptIds.map((id) => <li key={id}>{roadmap.proposal!.concepts.find((concept) => concept.id === id)?.title}{addedConcepts.has(id) ? ' (nuovo nodo)' : ''}</li>)}</ol>}
        </li>;
      })}</ul>
      {applied && <p>Copertura aggiornata dalla patch confermata (roadmap versione {applied.appliedRoadmapVersion}). Milestone e accessi già ottenuti restano invariati; i nuovi nodi partono senza evidenze ereditate.</p>}
    </>}
    {roadmap?.status !== 'approved' && <>
      {roadmap?.status === 'proposed' && <><label htmlFor={`roadmap-modification-${snapshot.projectId}`}>Chiedi una modifica</label><textarea id={`roadmap-modification-${snapshot.projectId}`} data-testid={`roadmap-modification-${snapshot.projectId}`} maxLength={5000} value={modification} onChange={(event) => setModification(event.target.value)} /></>}
      <button type="button" data-testid={`roadmap-generate-${snapshot.projectId}`} disabled={busy || !snapshot.performances?.confirmed.length || roadmap?.status === 'pending'} onClick={() => void issue('generate')}>{roadmap?.status === 'proposed' ? 'Richiedi modifica' : 'Genera roadmap'}</button>
      {roadmap?.status === 'proposed' && <button type="button" data-testid={`roadmap-approve-${snapshot.projectId}`} disabled={busy || roadmap.issues.some((issue) => issue.severity === 'blocking')} onClick={() => void issue('approve')}>Approva roadmap</button>}
    </>}
    {pending && <button type="button" data-testid={`roadmap-retry-${snapshot.projectId}`} disabled={busy} onClick={() => void send(pending)}>Ripeti {pending.kind === 'approve' ? 'approvazione' : 'richiesta di generazione'} non confermata</button>}
    <p aria-live="polite">{message}</p>
  </section>;
}
