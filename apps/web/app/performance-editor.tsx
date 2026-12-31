'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSnapshot, TargetPerformance } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { PerformanceDraftSchema, performanceView, readTabDraft, samePerformances, saveTabDraft, type PerformanceDraft } from './preparation-draft';
import { RoadmapReview } from './roadmap-review';
import { learnerError } from './learner-error';
import { Icon } from './icons';
import { Badge, Field, Spinner } from './ui';

const STATEMENT_MAX = 5000;

export function PreparationSteps({ accountId, snapshot, client, onReload }: {
  accountId: string;
  snapshot: ProjectSnapshot;
  client: MentatClient;
  onReload: (snapshot: ProjectSnapshot) => void;
}) {
  const key = `mentat.performance-draft.${accountId}.${snapshot.projectId}`;
  const [local, setLocal] = useState<PerformanceDraft>(() => {
    const stored = readTabDraft(key, PerformanceDraftSchema);
    const items = stored?.selection?.items;
    if (items && new Set(items.map(item => item.id)).size !== items.length) return { selection: null, answer: null };
    return stored ?? { selection: null, answer: null };
  });
  const [saved, setSaved] = useState(true);
  const [busy, setBusy] = useState<'confirm' | 'propose' | null>(null);
  const [message, setMessage] = useState('');
  const [editing, setEditing] = useState(false);
  const { version = 0, confirmed = [], proposed = [], proposalStatus } = snapshot.performances ?? {};
  const confirmedCount = confirmed.length;
  const { state, items: draft } = performanceView(snapshot.performances, local.selection);
  const conflict = state === 'conflict';
  const unsaved = state !== 'current' && state !== 'settled';
  const ready = snapshot.status === 'ready';
  const approved = snapshot.roadmap?.status === 'approved';
  const proposalPending = proposalStatus === 'pending';
  const diagnosticAnswer = local.answer ?? snapshot.performances?.diagnostic?.[0]?.answer ?? '';
  const blank = draft.filter(({ statement }) => !statement.trim()).length;
  const canConfirm = ready && !approved && !conflict && busy === null && draft.length > 0 && !blank && (!confirmedCount || unsaved);

  function persist(next: PerformanceDraft) {
    setLocal(next);
    setSaved(saveTabDraft(key, next.selection || next.answer !== null ? next : null));
  }

  function change(items: TargetPerformance[]) {
    setEditing(true);
    setMessage('');
    const selection = confirmedCount && samePerformances(items, confirmed) ? null : { version, items };
    persist({ ...local, selection });
  }

  function discard() {
    persist({ ...local, selection: null });
    setEditing(false);
    setMessage('');
  }

  useEffect(() => {
    if (state !== 'settled') return;
    persist({ ...local, selection: null });
    setEditing(false);
    if (!local.selection?.commandId || approved) return;
    setMessage('Competenze confermate.');
    const next = document.querySelector<HTMLElement>(`[data-testid="roadmap-generate-${snapshot.projectId}"]`);
    next?.scrollIntoView({ block: 'center' });
    next?.focus({ preventScroll: true });
  }, [state, snapshot.projectId, approved]);

  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    if (!added) return;
    document.getElementById(`performance-${snapshot.projectId}-${added}`)?.focus();
    setAdded(null);
  }, [added, snapshot.projectId]);

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canConfirm) return;
    const commandId = local.selection?.commandId ?? newCommandId();
    persist({ ...local, selection: { version, items: draft, commandId } });
    setBusy('confirm');
    setMessage('');
    try {
      await client.confirmPerformances(snapshot.projectId, { commandId, expectedVersion: version, performances: draft });
    } catch (error) {
      if (error instanceof MentatApiError && error.code !== 'stale') setMessage(learnerError(error.code));
    }
    try {
      onReload(await client.getProject(snapshot.projectId));
    } catch {
      setMessage('Non riesco ad aggiornare l’elenco. Ricarica la pagina per verificarlo.');
    } finally {
      setBusy(null);
    }
  }

  /** `unasked`: the proposal Mentat prepares by itself for a new project; its refusal (another tab asked first) is not the learner's error. */
  async function propose(unasked = false) {
    setBusy('propose');
    try {
      const question = `Quale esperienza hai già con ${snapshot.topic}?`;
      await client.proposePerformances(snapshot.projectId, {
        commandId: newCommandId(),
        diagnostic: !unasked && diagnosticAnswer.trim() ? [{ question, answer: diagnosticAnswer.trim() }] : [],
      });
      // The progress is said once, by the line of the pending proposal.
      setMessage('');
    } catch (error) {
      if (!unasked) setMessage(learnerError(error instanceof MentatApiError ? error.code : null));
    } finally { setBusy(null); }
  }

  // A new project gets its proposals without being asked: the learner starts from a list to trim, not from an empty form.
  const askedUnprompted = useRef(false);
  const waitsForImport = Boolean(snapshot.repositoryImport && !snapshot.repositorySource);
  useEffect(() => {
    if (askedUnprompted.current || local.selection || local.answer !== null || !ready || snapshot.archivedAt || snapshot.roadmap || waitsForImport || proposalStatus !== undefined || confirmedCount > 0) return;
    askedUnprompted.current = true;
    void propose(true);
  });

  const summary = !approved && confirmedCount > 0 && !unsaved && (!editing || state === 'settled');
  const offered = proposed.filter((performance) => !draft.some((item) => item.id === performance.id));
  const diagnosticId = `diagnostic-${snapshot.projectId}`;
  const summaryId = `performance-summary-${snapshot.projectId}`;

  // During the preparation the step that waits for the learner is the one card with the accent; a confirmed step reads as done.
  const level = snapshot.roadmap?.status === 'approved' ? undefined : confirmedCount === 0 || unsaved || (editing && !summary) ? 'active' : 'done';
  const editor = <section className="card setup-step" data-level={level} aria-label={`Competenze per ${snapshot.topic}`}>
    <header className="card-header">
      <div className="card-heading">
        <h3><span className="setup-step-number" aria-hidden="true">1</span>Competenze</h3>
        <p className="card-description">La roadmap usa solo le competenze che confermi.</p>
      </div>
      <div className="card-actions">
        {approved ? <Badge tone="success" dot>Bloccate dalla roadmap</Badge>
          : conflict ? <Badge tone="warning" dot>Da confrontare</Badge>
          : confirmedCount > 0 && !unsaved ? <Badge tone="success" dot>{confirmedCount === 1 ? '1 confermata' : `${confirmedCount} confermate`}</Badge>
            : unsaved ? <Badge tone="warning" dot>Bozza</Badge>
            : draft.length > 0 ? <Badge tone="warning" dot>Da confermare</Badge>
              : <Badge>Nessuna</Badge>}
      </div>
    </header>
    {!saved && <p role="alert">Il browser non può salvare la bozza. Copia il testo prima di uscire.</p>}
    {!ready && <p role="status">{snapshot.status === 'creating'
      ? 'Progetto in preparazione: potrai scegliere le competenze quando sarà pronto.'
      : 'Creazione del progetto non riuscita: le competenze non sono disponibili.'}</p>}

    {approved ? (
      // Locked by the approved roadmap: what is confirmed, read only, and how it can change; nothing that looks editable.
      <form className="setup-locked" onSubmit={(event) => event.preventDefault()}>
        <ol className="setup-locked-list" aria-label="Competenze della roadmap">
          {(snapshot.performances?.confirmed ?? []).map((performance) => <li key={performance.id}>{performance.statement}</li>)}
        </ol>
        <div className="setup-locked-foot">
          <p className="setup-meta"><Icon name="lock" />Le competenze di una roadmap approvata cambiano solo con una modifica della roadmap confermata.</p>
          <button type="submit" className="secondary" data-testid={`performance-confirm-${snapshot.projectId}`} disabled>Conferma competenze</button>
        </div>
        {unsaved && <details>
          <summary>Bozza non applicata prima dell’approvazione</summary>
          <ol className="setup-locked-list">{draft.map(item => <li key={item.id}>{item.statement}</li>)}</ol>
          <button type="button" className="ghost" onClick={discard}>Elimina bozza</button>
        </details>}
      </form>
    ) : summary ? (
      // Confirmed and unchanged: the step is done, so it takes little room and the roadmap below leads.
      <div className="setup-locked">
        <ol className="setup-locked-list" aria-label="Competenze confermate">
          {(snapshot.performances?.confirmed ?? []).map((performance) => <li key={performance.id}>{performance.statement}</li>)}
        </ol>
        <div className="setup-locked-foot">
          {local.answer && local.answer.trim() !== snapshot.performances?.diagnostic?.[0]?.answer && <p className="setup-meta">Esperienza iniziale non inviata. La ritrovi in «Modifica competenze».</p>}
          <button type="button" className="ghost" data-testid={`performance-edit-${snapshot.projectId}`} onClick={() => { setEditing(true); setMessage(''); }}>Modifica competenze</button>
        </div>
      </div>
    ) : conflict ? (
      <div className="setup-locked">
        <p role="alert">Le competenze sono cambiate altrove. Confronta le due versioni prima di scegliere.</p>
        <strong>Versione confermata</strong>
        <ol className="setup-locked-list" aria-label="Versione confermata">
          {confirmed.map(item => <li key={item.id}>{item.statement}</li>)}
        </ol>
        <strong>La tua bozza</strong>
        {draft.length ? <ol className="setup-locked-list" aria-label="La tua bozza">
          {draft.map(item => <li key={item.id}>{item.statement.trim() ? item.statement : 'Competenza vuota'}</li>)}
        </ol> : <p className="setup-empty">La tua bozza non contiene competenze.</p>}
        <p className="setup-meta">Se continui con la bozza, dovrai ancora confermarla. Se usi le competenze confermate, perderai la bozza.</p>
        <div className="actions">
          <button type="button" disabled={busy !== null} onClick={() => change(draft)}>Continua con la mia bozza</button>
          <button type="button" className="ghost" disabled={busy !== null} onClick={discard}>Usa le competenze confermate</button>
        </div>
      </div>
    ) : <>
      {proposalPending && <p className="setup-progress" role="status"><Spinner />Mentat prepara alcune proposte dai tuoi obiettivi: pochi secondi. Intanto puoi scriverne di tue.</p>}
      {/* Often nobody asked for this proposal (Mentat prepares it for a new project): its failure is a plain note, not an alarm. */}
      {proposalStatus === 'failed' && <p role="status">Le proposte non sono arrivate, per un errore tecnico. Scrivi tu le competenze, oppure chiedile di nuovo qui sotto.</p>}
      {state === 'uncertain' && busy !== 'confirm' && <p role="status">Conferma da verificare. Puoi riprovare con lo stesso elenco. La conferma verrà registrata una sola volta.</p>}
      {confirmedCount === 0 && !unsaved && proposed.length > 0 && <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Ti propongo queste competenze. Correggi il testo, togli quelle che non ti servono o aggiungi le tue.</span></p>}

      <form className="setup-form" onSubmit={(event) => void confirm(event)}>
        <fieldset className="setup-fieldset" disabled={!ready || busy === 'confirm'} aria-describedby={summaryId}>
          <legend className="visually-hidden">Le tue competenze</legend>
          {draft.length === 0
            ? !proposalPending && <p className="setup-empty">{offered.length ? 'Non hai selezionato competenze. Scegline una qui sotto o scrivine una tua.' : 'Aggiungi una competenza o chiedi proposte al Tutor.'}</p>
            : <ol className="setup-rows">
              {draft.map((performance, index) => {
                // The same performance id may appear in two projects of the dashboard: the element id is scoped to the project, so each label names its own field.
                const inputId = `performance-${snapshot.projectId}-${performance.id}`;
                return <li key={performance.id} className="setup-row">
                  <label htmlFor={inputId}>Competenza {index + 1}</label>
                  <textarea id={inputId} data-testid={`performance-statement-${performance.id}`} rows={1} value={performance.statement} required maxLength={STATEMENT_MAX}
                    placeholder="Inizia con un verbo: spiegare, scrivere, scegliere…"
                    onChange={(event) => { const statement = event.target.value; change(draft.map((item) => item.id === performance.id ? { ...item, statement } : item)); }} />
                  {/* The name is text, not aria-label: getByLabel('Competenza 1') must find only the field. */}
                  <button type="button" className="icon-button" data-testid={`performance-remove-${performance.id}`} title={`Rimuovi competenza ${index + 1}`}
                    onClick={() => change(draft.filter((item) => item.id !== performance.id))}><Icon name="trash" /><span className="visually-hidden">Rimuovi competenza {index + 1}</span></button>
                </li>;
              })}
            </ol>}
          {offered.length > 0 && <div className="setup-proposals">
            <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> {draft.length > 0 ? 'Altre competenze che potresti voler raggiungere:' : 'Ecco alcune competenze che potresti voler raggiungere:'}</span></p>
            <ul className="list-rows">{offered.map((performance) => <li key={performance.id}>
              <span className="row-main">{performance.statement}</span>
              <span className="row-actions">
                <button type="button" className="small" data-testid={`performance-add-proposed-${performance.id}`} onClick={() => change([...draft, performance])}>
                  <Icon name="plus" />Aggiungi questa competenza
                </button>
              </span>
            </li>)}</ul>
          </div>}
          {snapshot.performances?.estimatedStartingPoint && proposed.length > 0 && <p className="setup-meta">Stima del Tutor, non una verifica: {snapshot.performances.estimatedStartingPoint}</p>}
          {/* Only what is still due; when everything is confirmed the header badge says so. */}
          <p className="setup-meta" id={summaryId}>
            {draft.length === 0 ? 'Serve almeno una competenza per creare la roadmap.'
              : blank > 0 ? (blank === 1 ? '1 competenza è vuota: scrivila o rimuovila.' : `${blank} competenze sono vuote: scrivile o rimuovile.`)
                : state === 'editing' && saved ? 'Bozza salvata in questa scheda. Non ancora confermata.' : ''}
          </p>
          <div className="actions setup-actions">
            {/* `newCommandId`, not `crypto.randomUUID`: a self-hosted instance on plain HTTP is not a secure context, and there the browser has no `randomUUID`. */}
            <button type="button" className="ghost" data-testid={`performance-add-${snapshot.projectId}`} onClick={() => { const id = newCommandId(); change([...draft, { id, statement: '' }]); setAdded(id); }}><Icon name="plus" />Aggiungi competenza</button>
            {/* An empty selection confirmed nothing and left the learner without a next step: the command waits for a first performance. */}
            <button type="submit" className="primary" data-testid={`performance-confirm-${snapshot.projectId}`} disabled={!canConfirm} aria-busy={busy === 'confirm'}>Conferma competenze</button>
            {confirmedCount > 0 && unsaved && <button type="button" className="ghost" onClick={discard}>Annulla modifiche</button>}
            {confirmedCount > 0 && !unsaved && <button type="button" className="ghost" data-testid={`performance-edit-close-${snapshot.projectId}`} onClick={() => setEditing(false)}>Chiudi</button>}
          </div>
        </fieldset>
      </form>

      <div className="setup-ask">
        <p className="setup-tutor-line"><Icon name="chat" /><span><strong>Mentat:</strong> Quale esperienza hai già con questo argomento? La risposta è facoltativa e non è una prova di apprendimento: serve a proporti competenze più adatte.</span></p>
        <Field id={diagnosticId} label="Esperienza iniziale (facoltativa)" count={diagnosticAnswer.length} max={STATEMENT_MAX}>
          <textarea id={diagnosticId} data-testid={`performance-diagnostic-${snapshot.projectId}`} className="setup-textarea" disabled={!ready || busy === 'confirm'} maxLength={STATEMENT_MAX} value={diagnosticAnswer}
            placeholder="Per esempio: ne ho letto qualcosa, ma non l’ho mai usato davvero." onChange={(event) => persist({ ...local, answer: event.target.value })} />
        </Field>
        <div className="actions">
          <button type="button" data-testid={`performance-propose-${snapshot.projectId}`} disabled={busy !== null || !ready || proposalPending} aria-busy={busy === 'propose' || proposalPending}
            onClick={() => void propose()}><Icon name="sparkle" />{proposed.length > 0 ? 'Chiedi nuove proposte' : 'Chiedi competenze al Tutor'}</button>
        </div>
      </div>
    </>}
    <p className="setup-feedback" aria-live="polite">{!conflict && message}</p>
  </section>;

  return <>
    {editor}
    {!approved && <RoadmapReview snapshot={snapshot} client={client} onReload={onReload} hasDraft={unsaved} />}
  </>;
}
