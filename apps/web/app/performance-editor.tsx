'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSnapshot, TargetPerformance } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';

export function PerformanceEditor({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [draft, setDraft] = useState<TargetPerformance[]>(snapshot.performances?.confirmed ?? []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [diagnosticAnswer, setDiagnosticAnswer] = useState(snapshot.performances?.diagnostic?.[0]?.answer ?? '');
  const version = snapshot.performances?.version ?? 0;
  const loadedVersion = useRef(version);
  useEffect(() => {
    if (loadedVersion.current !== version) {
      loadedVersion.current = version;
      setDraft(snapshot.performances?.confirmed ?? []);
    }
  }, [snapshot.performances, version]);

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await client.confirmPerformances(snapshot.projectId, { commandId: newCommandId(), expectedVersion: version, performances: draft });
      setMessage('Selezione confermata; aggiornamento in corso.');
    } catch (error) {
      if (error instanceof MentatApiError && error.code === 'stale') {
        setMessage('La selezione è cambiata in un’altra scheda. Stato aggiornato.');
        onReload(await client.getProject(snapshot.projectId));
      } else setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally { setBusy(false); }
  }

  async function propose() {
    setBusy(true);
    try {
      const question = `Quale esperienza hai già con ${snapshot.topic}?`;
      await client.proposePerformances(snapshot.projectId, {
        commandId: newCommandId(),
        diagnostic: diagnosticAnswer.trim() ? [{ question, answer: diagnosticAnswer.trim() }] : [],
      });
      setMessage('Proposta richiesta; attendo il Tutor.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally { setBusy(false); }
  }

  return <section aria-label={`Prestazioni target per ${snapshot.topic}`}>
    <h3>Prestazioni target</h3>
    {snapshot.status !== 'ready' && <p role="status">{snapshot.status === 'creating'
      ? 'Progetto in preparazione: potrai scegliere le prestazioni quando sarà pronto.'
      : 'Creazione del progetto non riuscita: le prestazioni non sono disponibili.'}</p>}
    <p><strong>Mentat:</strong> Quale esperienza hai già con {snapshot.topic}? La risposta è facoltativa e non è una prova di apprendimento.</p>
    <label htmlFor={`diagnostic-${snapshot.projectId}`}>Esperienza iniziale (facoltativa)</label>
    <textarea id={`diagnostic-${snapshot.projectId}`} data-testid={`performance-diagnostic-${snapshot.projectId}`} disabled={snapshot.status !== 'ready'} maxLength={5000} value={diagnosticAnswer} onChange={(event) => setDiagnosticAnswer(event.target.value)} />
    <button type="button" data-testid={`performance-propose-${snapshot.projectId}`} disabled={busy || snapshot.status !== 'ready' || snapshot.performances?.proposalStatus === 'pending'} onClick={() => void propose()}>Chiedi prestazioni al Tutor</button>
    {snapshot.performances?.proposalStatus === 'pending' && <p>Proposta in corso.</p>}
    {snapshot.performances?.proposalStatus === 'failed' && <p role="alert">La proposta non è disponibile per un errore tecnico. Le prestazioni confermate non sono state modificate.</p>}
    {snapshot.performances?.proposed && snapshot.performances.proposed.length > 0 && <div>
      <p><strong>Mentat:</strong> Ecco alcune prestazioni che potresti voler raggiungere:</p>
      <ul>{snapshot.performances.proposed.map((performance) => <li key={performance.id}>
        {performance.statement}{' '}
        <button type="button" data-testid={`performance-add-proposed-${performance.id}`} disabled={snapshot.status !== 'ready' || draft.some((item) => item.id === performance.id)} onClick={() => setDraft((current) => [...current, performance])}>Aggiungi questa prestazione</button>
      </li>)}</ul>
      {snapshot.performances.estimatedStartingPoint && <p>Punto di partenza stimato: {snapshot.performances.estimatedStartingPoint}</p>}
    </div>}
    {snapshot.roadmap?.status === 'approved' && <p>Le prestazioni di una roadmap approvata possono essere modificate solo tramite una patch confermata.</p>}
    <form onSubmit={(event) => void confirm(event)}>
      <fieldset disabled={snapshot.status !== 'ready' || snapshot.roadmap?.status === 'approved'}>
      {draft.map((performance, index) => <div key={performance.id}>
        {/* The same performance id may appear in two projects of the dashboard: the element id is scoped to the project, so each label names its own field. */}
        <label htmlFor={`performance-${snapshot.projectId}-${performance.id}`}>Prestazione {index + 1}</label>
        <input id={`performance-${snapshot.projectId}-${performance.id}`} data-testid={`performance-statement-${performance.id}`} value={performance.statement} required maxLength={5000}
          onChange={(event) => { const statement = event.target.value; setDraft((current) => current.map((item) => item.id === performance.id ? { ...item, statement } : item)); }} />
        <button type="button" data-testid={`performance-remove-${performance.id}`} onClick={() => setDraft((current) => current.filter((item) => item.id !== performance.id))}>Rimuovi prestazione {index + 1}</button>
      </div>)}
      <button type="button" data-testid={`performance-add-${snapshot.projectId}`} onClick={() => setDraft((current) => [...current, { id: crypto.randomUUID(), statement: '' }])}>Aggiungi prestazione</button>
      <button type="submit" data-testid={`performance-confirm-${snapshot.projectId}`} disabled={busy}>Conferma prestazioni</button>
      </fieldset>
    </form>
    <p aria-live="polite">{message}</p>
  </section>;
}
