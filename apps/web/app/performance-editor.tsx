'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSnapshot, TargetPerformance } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';
import { Icon } from './icons';
import { Badge, Field } from './ui';

const STATEMENT_MAX = 5000;
const CONFIRM_PENDING = 'Selezione confermata; aggiornamento in corso.';

export function PerformanceEditor({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [draft, setDraft] = useState<TargetPerformance[]>(snapshot.performances?.confirmed ?? []);
  // The command in flight: its button shows the spinner, and every command waits for it.
  const [busy, setBusy] = useState<'confirm' | 'propose' | null>(null);
  const [message, setMessage] = useState('');
  // The version a «waiting» line was written against: once a newer confirmed version arrives the line is stale and is not shown.
  const [waitingOn, setWaitingOn] = useState<number | null>(null);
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
    if (approved) return;
    setBusy('confirm');
    try {
      await client.confirmPerformances(snapshot.projectId, { commandId: newCommandId(), expectedVersion: version, performances: draft });
      setMessage(CONFIRM_PENDING);
      setWaitingOn(version);
    } catch (error) {
      setWaitingOn(null);
      if (error instanceof MentatApiError && error.code === 'stale') {
        setMessage('La selezione è cambiata in un’altra scheda. Stato aggiornato.');
        onReload(await client.getProject(snapshot.projectId));
      } else setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally { setBusy(null); }
  }

  async function propose() {
    setBusy('propose');
    try {
      const question = `Quale esperienza hai già con ${snapshot.topic}?`;
      await client.proposePerformances(snapshot.projectId, {
        commandId: newCommandId(),
        diagnostic: diagnosticAnswer.trim() ? [{ question, answer: diagnosticAnswer.trim() }] : [],
      });
      // The progress is said once, by «Proposta in corso.» beside the button while the proposal is pending.
      setMessage('');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally { setBusy(null); }
  }

  const ready = snapshot.status === 'ready';
  const approved = snapshot.roadmap?.status === 'approved';
  // «aggiornamento in corso» only until the confirmed version moves: then the badge and the page notice say it.
  const feedback = message === CONFIRM_PENDING && waitingOn !== null && waitingOn !== version ? '' : message;
  const proposalPending = snapshot.performances?.proposalStatus === 'pending';
  const confirmedCount = snapshot.performances?.confirmed.length ?? 0;
  const confirmedKeys = new Set(snapshot.performances?.confirmed.map(({ id, statement }) => `${id}\n${statement}`) ?? []);
  // The draft differs from what is confirmed: the learner sees that «Conferma prestazioni» is still due.
  const unsaved = draft.length !== confirmedCount || draft.some(({ id, statement }) => !confirmedKeys.has(`${id}\n${statement}`));
  const blank = draft.filter(({ statement }) => !statement.trim()).length;
  const diagnosticId = `diagnostic-${snapshot.projectId}`;
  const summaryId = `performance-summary-${snapshot.projectId}`;

  return <section className="card setup-step" aria-label={`Prestazioni target per ${snapshot.topic}`}>
    <header className="card-header">
      <div className="card-heading">
        <h3><span className="setup-step-number" aria-hidden="true">1</span>Prestazioni target</h3>
        <p className="card-description">Che cosa vuoi saper fare alla fine del percorso. La roadmap si costruisce su queste.</p>
      </div>
      <div className="card-actions">
        {approved ? <Badge tone="success" dot>Bloccate dalla roadmap</Badge>
          : confirmedCount > 0 && !unsaved ? <Badge tone="success" dot>{confirmedCount === 1 ? '1 confermata' : `${confirmedCount} confermate`}</Badge>
            : draft.length > 0 ? <Badge tone="warning" dot>Da confermare</Badge>
              : <Badge>Nessuna</Badge>}
      </div>
    </header>
    {!ready && <p role="status">{snapshot.status === 'creating'
      ? 'Progetto in preparazione: potrai scegliere le prestazioni quando sarà pronto.'
      : 'Creazione del progetto non riuscita: le prestazioni non sono disponibili.'}</p>}

    {approved ? (
      // Locked by the approved roadmap: what is confirmed, read only, and how it can change; nothing that looks editable.
      <form className="setup-locked" onSubmit={(event) => event.preventDefault()}>
        <ol className="setup-locked-list" aria-label="Prestazioni della roadmap">
          {(snapshot.performances?.confirmed ?? []).map((performance) => <li key={performance.id}>{performance.statement}</li>)}
        </ol>
        <div className="setup-locked-foot">
          <p className="setup-meta"><Icon name="lock" />Le prestazioni di una roadmap approvata possono essere modificate solo tramite una patch confermata.</p>
          <button type="submit" className="secondary" data-testid={`performance-confirm-${snapshot.projectId}`} disabled>Conferma prestazioni</button>
        </div>
      </form>
    ) : <>
      <div className="setup-ask">
        <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Quale esperienza hai già con {snapshot.topic}? La risposta è facoltativa e non è una prova di apprendimento.</span></p>
        <Field id={diagnosticId} label="Esperienza iniziale (facoltativa)" count={diagnosticAnswer.length} max={STATEMENT_MAX}>
          <textarea id={diagnosticId} data-testid={`performance-diagnostic-${snapshot.projectId}`} className="setup-textarea" disabled={!ready} maxLength={STATEMENT_MAX} value={diagnosticAnswer}
            placeholder="Per esempio: ne ho letto qualcosa, ma non l’ho mai usato davvero." onChange={(event) => setDiagnosticAnswer(event.target.value)} />
        </Field>
        <div className="actions">
          <button type="button" data-testid={`performance-propose-${snapshot.projectId}`} disabled={busy !== null || !ready || proposalPending} aria-busy={busy === 'propose' || proposalPending}
            onClick={() => void propose()}><Icon name="sparkle" />Chiedi prestazioni al Tutor</button>
          {proposalPending && <span className="setup-inline-note">Proposta in corso.</span>}
        </div>
        {snapshot.performances?.proposalStatus === 'failed' && <p role="alert">La proposta non è disponibile per un errore tecnico. Le prestazioni confermate non sono state modificate.</p>}
        {snapshot.performances?.proposed && snapshot.performances.proposed.length > 0 && <div className="setup-proposals">
          <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Ecco alcune prestazioni che potresti voler raggiungere:</span></p>
          <ul className="list-rows">{snapshot.performances.proposed.map((performance) => {
            const added = draft.some((item) => item.id === performance.id);
            return <li key={performance.id}>
              <span className="row-main">{performance.statement}</span>
              <span className="row-actions">
                <button type="button" className="small" data-testid={`performance-add-proposed-${performance.id}`} disabled={!ready || added} onClick={() => setDraft((current) => [...current, performance])}>
                  <Icon name={added ? 'check' : 'plus'} />Aggiungi questa prestazione
                </button>
              </span>
            </li>;
          })}</ul>
          {snapshot.performances.estimatedStartingPoint && <p className="setup-meta">Punto di partenza stimato: {snapshot.performances.estimatedStartingPoint}</p>}
        </div>}
      </div>

      <form className="setup-form" onSubmit={(event) => void confirm(event)}>
        <fieldset className="setup-fieldset" disabled={!ready} aria-describedby={summaryId}>
          <legend className="visually-hidden">Le tue prestazioni</legend>
          {draft.length === 0
            ? <p className="setup-empty">Nessuna prestazione ancora: aggiungine una, oppure chiedile al Tutor.</p>
            : <ol className="setup-rows">
              {draft.map((performance, index) => {
                // The same performance id may appear in two projects of the dashboard: the element id is scoped to the project, so each label names its own field.
                const inputId = `performance-${snapshot.projectId}-${performance.id}`;
                return <li key={performance.id} className="setup-row">
                  <label htmlFor={inputId}>Prestazione {index + 1}</label>
                  <input id={inputId} data-testid={`performance-statement-${performance.id}`} value={performance.statement} required maxLength={STATEMENT_MAX}
                    placeholder="Inizia con un verbo: spiegare, scrivere, scegliere…"
                    onChange={(event) => { const statement = event.target.value; setDraft((current) => current.map((item) => item.id === performance.id ? { ...item, statement } : item)); }} />
                  {/* The name is text, not aria-label: getByLabel('Prestazione 1') must find only the field. */}
                  <button type="button" className="icon-button" data-testid={`performance-remove-${performance.id}`} title={`Rimuovi prestazione ${index + 1}`}
                    onClick={() => setDraft((current) => current.filter((item) => item.id !== performance.id))}><Icon name="trash" /><span className="visually-hidden">Rimuovi prestazione {index + 1}</span></button>
                </li>;
              })}
            </ol>}
          {/* Only what is still due; when everything is confirmed the header badge says so. */}
          <p className="setup-meta" id={summaryId}>
            {draft.length === 0 ? 'Serve almeno una prestazione per generare la roadmap.'
              : blank > 0 ? (blank === 1 ? '1 prestazione è vuota: scrivila o rimuovila.' : `${blank} prestazioni sono vuote: scrivile o rimuovile.`)
                : unsaved ? 'Modifiche non ancora confermate.' : ''}
          </p>
          <div className="actions setup-actions">
            <button type="button" className="ghost" data-testid={`performance-add-${snapshot.projectId}`} onClick={() => setDraft((current) => [...current, { id: crypto.randomUUID(), statement: '' }])}><Icon name="plus" />Aggiungi prestazione</button>
            <button type="submit" data-testid={`performance-confirm-${snapshot.projectId}`} disabled={busy !== null} aria-busy={busy === 'confirm'}>Conferma prestazioni</button>
          </div>
        </fieldset>
      </form>
    </>}
    <p className="setup-feedback" aria-live="polite">{feedback}</p>
  </section>;
}
