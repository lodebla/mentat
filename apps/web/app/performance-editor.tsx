'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSnapshot, TargetPerformance } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';
import { Icon } from './icons';
import { Badge, Field, Spinner } from './ui';

const STATEMENT_MAX = 5000;
const CONFIRM_PENDING = 'Selezione confermata; aggiornamento in corso.';

export function PerformanceEditor({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [draft, setDraft] = useState<TargetPerformance[]>(snapshot.performances?.confirmed ?? []);
  // The command in flight: its button shows the spinner, and every command waits for it.
  const [busy, setBusy] = useState<'confirm' | 'propose' | null>(null);
  const [message, setMessage] = useState('');
  // The version a «waiting» line was written against: once a newer confirmed version arrives the step is done and the next one takes the focus.
  const [waitingOn, setWaitingOn] = useState<number | null>(null);
  // Confirmed performances are shown as a short list; the learner opens the editor again to change them.
  const [editing, setEditing] = useState(false);
  const [diagnosticAnswer, setDiagnosticAnswer] = useState(snapshot.performances?.diagnostic?.[0]?.answer ?? '');
  const version = snapshot.performances?.version ?? 0;
  const loadedVersion = useRef(version);
  useEffect(() => {
    if (loadedVersion.current !== version) {
      loadedVersion.current = version;
      setDraft(snapshot.performances?.confirmed ?? []);
    }
  }, [snapshot.performances, version]);
  // The field of a performance just added takes the focus: the learner writes it at once.
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    if (!added) return;
    document.getElementById(`performance-${snapshot.projectId}-${added}`)?.focus();
    setAdded(null);
  }, [added, snapshot.projectId]);

  const ready = snapshot.status === 'ready';
  const approved = snapshot.roadmap?.status === 'approved';
  const proposalStatus = snapshot.performances?.proposalStatus;
  const proposalPending = proposalStatus === 'pending';
  const proposed = snapshot.performances?.proposed ?? [];
  const confirmedCount = snapshot.performances?.confirmed.length ?? 0;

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

  /** `unasked`: the proposal Mentat prepares by itself for a new project; its refusal (another tab asked first) is not the learner's error. */
  async function propose(unasked = false) {
    setBusy('propose');
    try {
      const question = `Quale esperienza hai già con ${snapshot.topic}?`;
      await client.proposePerformances(snapshot.projectId, {
        commandId: newCommandId(),
        diagnostic: diagnosticAnswer.trim() ? [{ question, answer: diagnosticAnswer.trim() }] : [],
      });
      // The progress is said once, by the line of the pending proposal.
      setMessage('');
    } catch (error) {
      if (!unasked) setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally { setBusy(null); }
  }

  // A new project gets its proposals without being asked: the learner starts from a list to trim, not from an empty form.
  const askedUnprompted = useRef(false);
  const waitsForImport = Boolean(snapshot.repositoryImport && !snapshot.repositorySource);
  useEffect(() => {
    if (askedUnprompted.current || !ready || snapshot.archivedAt || snapshot.roadmap || waitsForImport || proposalStatus !== undefined || confirmedCount > 0) return;
    askedUnprompted.current = true;
    void propose(true);
  });

  // Proposals arrive already selected, unless the learner has started a list of their own: then they stay offered below it.
  const proposedKey = proposed.map(({ id }) => id).join(',');
  const preselected = useRef(new Map<string, string>());
  const preselectedKey = useRef('');
  useEffect(() => {
    if (!proposedKey || preselectedKey.current === proposedKey || approved || confirmedCount > 0) return;
    preselectedKey.current = proposedKey;
    setDraft((current) => {
      const own = current.some(({ id, statement }) => statement.trim() !== '' && preselected.current.get(id) !== statement);
      if (own) return current;
      preselected.current = new Map(proposed.map(({ id, statement }) => [id, statement]));
      return [...proposed];
    });
  // The proposals are read when their identity changes, not at every snapshot.
  }, [proposedKey, approved, confirmedCount]);

  // The confirmation arrived: this step closes and the next one (the roadmap) comes into view with the focus on its command.
  useEffect(() => {
    if (waitingOn === null || waitingOn === version) return;
    setWaitingOn(null);
    setMessage('');
    setEditing(false);
    const next = document.querySelector<HTMLElement>(`[data-testid="roadmap-generate-${snapshot.projectId}"]`);
    next?.scrollIntoView({ block: 'center' });
    next?.focus({ preventScroll: true });
  }, [snapshot.projectId, version, waitingOn]);

  const confirmedKeys = new Set(snapshot.performances?.confirmed.map(({ id, statement }) => `${id}\n${statement}`) ?? []);
  // The draft differs from what is confirmed: the learner sees that «Conferma prestazioni» is still due.
  const unsaved = draft.length !== confirmedCount || draft.some(({ id, statement }) => !confirmedKeys.has(`${id}\n${statement}`));
  const blank = draft.filter(({ statement }) => !statement.trim()).length;
  const summary = !approved && confirmedCount > 0 && !unsaved && !editing;
  const offered = proposed.filter((performance) => !draft.some((item) => item.id === performance.id));
  const diagnosticId = `diagnostic-${snapshot.projectId}`;
  const summaryId = `performance-summary-${snapshot.projectId}`;

  // During the preparation the step that waits for the learner is the one card with the accent; a confirmed step reads as done.
  const level = snapshot.roadmap?.status === 'approved' ? undefined : confirmedCount === 0 || editing ? 'active' : 'done';
  return <section className="card setup-step" data-level={level} aria-label={`Prestazioni target per ${snapshot.topic}`}>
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
    ) : summary ? (
      // Confirmed and unchanged: the step is done, so it takes little room and the roadmap below leads.
      <div className="setup-locked">
        <ol className="setup-locked-list" aria-label="Prestazioni confermate">
          {(snapshot.performances?.confirmed ?? []).map((performance) => <li key={performance.id}>{performance.statement}</li>)}
        </ol>
        <div className="setup-locked-foot">
          <button type="button" className="ghost" data-testid={`performance-edit-${snapshot.projectId}`} onClick={() => setEditing(true)}>Modifica prestazioni</button>
        </div>
      </div>
    ) : <>
      {proposalPending && <p className="setup-progress" role="status"><Spinner />Mentat prepara alcune proposte dai tuoi obiettivi: pochi secondi. Intanto puoi scriverne di tue.</p>}
      {/* Often nobody asked for this proposal (Mentat prepares it for a new project): its failure is a plain note, not an alarm. */}
      {proposalStatus === 'failed' && <p role="status">Le proposte non sono arrivate, per un errore tecnico. Scrivi tu le prestazioni, oppure chiedile di nuovo qui sotto.</p>}
      {confirmedCount === 0 && proposed.some((performance) => draft.some((item) => item.id === performance.id)) && <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Ecco che cosa potresti voler saper fare. Sono già selezionate: correggi il testo, togli quelle che non ti servono, aggiungi le tue.</span></p>}

      <form className="setup-form" onSubmit={(event) => void confirm(event)}>
        <fieldset className="setup-fieldset" disabled={!ready} aria-describedby={summaryId}>
          <legend className="visually-hidden">Le tue prestazioni</legend>
          {draft.length === 0
            ? !proposalPending && <p className="setup-empty">Nessuna prestazione ancora: aggiungine una, oppure chiedile al Tutor.</p>
            : <ol className="setup-rows">
              {draft.map((performance, index) => {
                // The same performance id may appear in two projects of the dashboard: the element id is scoped to the project, so each label names its own field.
                const inputId = `performance-${snapshot.projectId}-${performance.id}`;
                return <li key={performance.id} className="setup-row">
                  <label htmlFor={inputId}>Prestazione {index + 1}</label>
                  <textarea id={inputId} data-testid={`performance-statement-${performance.id}`} rows={1} value={performance.statement} required maxLength={STATEMENT_MAX}
                    placeholder="Inizia con un verbo: spiegare, scrivere, scegliere…"
                    onChange={(event) => { const statement = event.target.value; setDraft((current) => current.map((item) => item.id === performance.id ? { ...item, statement } : item)); }} />
                  {/* The name is text, not aria-label: getByLabel('Prestazione 1') must find only the field. */}
                  <button type="button" className="icon-button" data-testid={`performance-remove-${performance.id}`} title={`Rimuovi prestazione ${index + 1}`}
                    onClick={() => setDraft((current) => current.filter((item) => item.id !== performance.id))}><Icon name="trash" /><span className="visually-hidden">Rimuovi prestazione {index + 1}</span></button>
                </li>;
              })}
            </ol>}
          {offered.length > 0 && <div className="setup-proposals">
            <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> {draft.length > 0 ? 'Altre prestazioni che potresti voler raggiungere:' : 'Ecco alcune prestazioni che potresti voler raggiungere:'}</span></p>
            <ul className="list-rows">{offered.map((performance) => <li key={performance.id}>
              <span className="row-main">{performance.statement}</span>
              <span className="row-actions">
                <button type="button" className="small" data-testid={`performance-add-proposed-${performance.id}`} disabled={!ready} onClick={() => setDraft((current) => [...current, performance])}>
                  <Icon name="plus" />Aggiungi questa prestazione
                </button>
              </span>
            </li>)}</ul>
          </div>}
          {snapshot.performances?.estimatedStartingPoint && proposed.length > 0 && <p className="setup-meta">Punto di partenza stimato: {snapshot.performances.estimatedStartingPoint}</p>}
          {/* Only what is still due; when everything is confirmed the header badge says so. */}
          <p className="setup-meta" id={summaryId}>
            {draft.length === 0 ? 'Serve almeno una prestazione per generare la roadmap.'
              : blank > 0 ? (blank === 1 ? '1 prestazione è vuota: scrivila o rimuovila.' : `${blank} prestazioni sono vuote: scrivile o rimuovile.`)
                : unsaved ? 'Modifiche non ancora confermate.' : ''}
          </p>
          <div className="actions setup-actions">
            {/* `newCommandId`, not `crypto.randomUUID`: a self-hosted instance on plain HTTP is not a secure context, and there the browser has no `randomUUID`. */}
            <button type="button" className="ghost" data-testid={`performance-add-${snapshot.projectId}`} onClick={() => { const id = newCommandId(); setDraft((current) => [...current, { id, statement: '' }]); setAdded(id); }}><Icon name="plus" />Aggiungi prestazione</button>
            {/* An empty selection confirmed nothing and left the learner without a next step: the command waits for a first performance. */}
            <button type="submit" className="primary" data-testid={`performance-confirm-${snapshot.projectId}`} disabled={busy !== null || draft.length === 0} aria-busy={busy === 'confirm'}>Conferma prestazioni</button>
            {confirmedCount > 0 && !unsaved && <button type="button" className="ghost" data-testid={`performance-edit-close-${snapshot.projectId}`} onClick={() => setEditing(false)}>Chiudi</button>}
          </div>
        </fieldset>
      </form>

      <div className="setup-ask">
        <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Quale esperienza hai già con questo argomento? La risposta è facoltativa e non è una prova di apprendimento: serve a proporti prestazioni più adatte.</span></p>
        <Field id={diagnosticId} label="Esperienza iniziale (facoltativa)" count={diagnosticAnswer.length} max={STATEMENT_MAX}>
          <textarea id={diagnosticId} data-testid={`performance-diagnostic-${snapshot.projectId}`} className="setup-textarea" disabled={!ready} maxLength={STATEMENT_MAX} value={diagnosticAnswer}
            placeholder="Per esempio: ne ho letto qualcosa, ma non l’ho mai usato davvero." onChange={(event) => setDiagnosticAnswer(event.target.value)} />
        </Field>
        <div className="actions">
          <button type="button" data-testid={`performance-propose-${snapshot.projectId}`} disabled={busy !== null || !ready || proposalPending} aria-busy={busy === 'propose' || proposalPending}
            onClick={() => void propose()}><Icon name="sparkle" />{proposed.length > 0 ? 'Chiedi nuove proposte' : 'Chiedi prestazioni al Tutor'}</button>
        </div>
      </div>
    </>}
    <p className="setup-feedback" aria-live="polite">{message}</p>
  </section>;
}
