'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ArtifactLibraryView, LibraryChange, LibraryItem, LibraryTarget } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { allItems, libraryIndex, linkableHere, typeLabel, type LibraryFilters } from './library-filter';

const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;

const day = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' }).format(date); };

/** Sends a library change; a retry of the same change after a network failure reuses its commandId. */
function useLibraryCommand(projectId: string, client: MentatClient) {
  const pending = useRef<{ key: string; commandId: string } | undefined>(undefined);
  return async (change: LibraryChange): Promise<string> => {
    const key = JSON.stringify(change);
    if (pending.current?.key !== key) pending.current = { key, commandId: newCommandId() };
    try {
      await client.changeArtifactLibrary(projectId, { commandId: pending.current.commandId, change });
      pending.current = undefined;
      return '';
    } catch (error) {
      if (error instanceof MentatApiError && error.status < 500) pending.current = undefined;
      if (error instanceof MentatApiError && error.status === 409) {
        const conflict = error.details && 'conflictType' in error.details ? error.details.conflictType : null;
        if (conflict === 'library_item_exists' || conflict === 'artifact_not_available' || conflict === 'library_not_used') return error.message;
        return 'Non è stato possibile aggiornare la libreria. Ricarica e controlla i dati.';
      }
      if (error instanceof MentatApiError && error.status < 500) return 'La modifica non è consentita nello stato attuale. Ricarica per vedere la libreria aggiornata.';
      return 'Non posso confermare la modifica. Riprova: la stessa richiesta non verrà applicata due volte.';
    }
  };
}

function Frame({ title, close, status, problem, retry, children }: { title: string; close(): void; status: string; problem: string; retry(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (problem) ref.current?.scrollTo(0, 0);
  }, [problem]);
  return <dialog ref={ref} className="artifact-library" aria-label={title} onCancel={(event) => { event.preventDefault(); close(); }}>
    <header><h2>{title}</h2><button data-testid="library-close" className="ghost small" type="button" onClick={close}>Chiudi</button>
      <div role="status">{status}</div>
    </header>
    {problem && <p role="alert">{problem} <button data-testid="library-reload" type="button" className="small" onClick={retry}>Ricarica</button></p>}
    {children}
  </dialog>;
}

function useTrigger() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); requestAnimationFrame(() => trigger.current?.focus()); };
  return { open, setOpen, trigger, close };
}

function useLibraryView(projectId: string, client: MentatClient) {
  const [view, setView] = useState<ArtifactLibraryView>();
  const [problem, setProblem] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let mounted = true;
    client.getArtifactLibrary(projectId).then((next) => {
      if (mounted) { setProblem(''); setView(next); }
    }, () => { if (mounted) setProblem('Non riesco a leggere la libreria.'); });
    return () => { mounted = false; };
  }, [client, projectId, reload]);
  return { view, setView, problem, setProblem, retry: () => { setView(undefined); setProblem(''); setReload((value) => value + 1); } };
}


function LibraryDialog({ projectId, client, close }: { projectId: string; client: MentatClient; close(): void }) {
  const { view, setView, problem, setProblem, retry } = useLibraryView(projectId, client);
  const send = useLibraryCommand(projectId, client);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [filters, setFilters] = useState(allItems);
  const search = useRef<HTMLInputElement>(null);
  const index = useMemo(() => view && libraryIndex(view, projectId), [view, projectId]);
  const shown = useMemo(() => index?.matching(filters) ?? [], [index, filters]);
  const active = filters.query || filters.type || filters.level || filters.language || filters.show !== 'all';
  async function run(change: LibraryChange, done: string) {
    setBusy(true); setProblem(''); setMessage('');
    const failure = await send(change);
    try {
      setView(await client.getArtifactLibrary(projectId));
      if (!failure) setMessage(done);
    } catch {
      setView(undefined);
      if (!failure) { setMessage(done); setProblem('Non riesco a leggere la libreria aggiornata.'); }
    }
    if (failure) setProblem(failure);
    setBusy(false);
  }
  return <Frame title="Libreria privata" close={close} problem={problem} retry={() => { setMessage(''); retry(); }}
    status={busy ? 'Salvataggio…' : !view && !problem ? 'Caricamento…' : message}>
    <p className="artifact-library-note">Solo tu vedi questa libreria. Se colleghi un artefatto, il Tutor può usarlo per l’obiettivo scelto. Se lo rimuovi, le copie già in chat restano.</p>
    {view && view.entries.length === 0 && <p className="artifact-library-empty">La libreria è vuota. Per aggiungere un artefatto usa «Salva in libreria» accanto all’artefatto nel Tutor.</p>}
    {view && index && view.entries.length > 0 && <>
      <div className="artifact-library-filters" role="search">
        <label>Cerca <input ref={search} data-testid="library-search" type="search" value={filters.query} onChange={(event) => setFilters({ ...filters, query: event.target.value })}
          placeholder="Titolo, progetto, obiettivo…" /></label>
        <label>Mostra <select data-testid="library-filter" value={filters.show} onChange={(event) => setFilters({ ...filters, show: event.target.value as LibraryFilters['show'] })}>
          <option value="all">Tutti</option><option value="available">Disponibili</option>
          <option value="linked">Collegati a questo progetto</option><option value="compatible">Collegabili qui</option>
        </select></label>
        <label>Tipo <select data-testid="library-type" value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}>
          <option value="">Tutti</option>
          {filters.type && !index.types.includes(filters.type) && <option value={filters.type}>{typeLabel(filters.type)}</option>}
          {index.types.map((value) => <option key={value} value={value}>{typeLabel(value)}</option>)}
        </select></label>
        <label>Livello <select data-testid="library-level" value={filters.level} onChange={(event) => setFilters({ ...filters, level: event.target.value })}>
          <option value="">Tutti</option><option value="1">1</option><option value="2">2</option><option value="3">3</option>
        </select></label>
        <label>Lingua <select data-testid="library-language-filter" value={filters.language} onChange={(event) => setFilters({ ...filters, language: event.target.value })}>
          <option value="">Tutte</option>
          {filters.language && !index.languages.includes(filters.language) && <option>{filters.language}</option>}
          {index.languages.map((value) => <option key={value}>{value}</option>)}
        </select></label>
      </div>
      <div className="artifact-library-count">
        <span aria-live="polite">{!shown.length ? 'Nessun artefatto corrisponde ai filtri.' : shown.length === 1 ? '1 artefatto' : `${shown.length} artefatti`}</span>
        {active && <button data-testid="library-clear-filters" className="ghost small" type="button" onClick={() => { setFilters(allItems); search.current?.focus(); }}>Azzera filtri</button>}
      </div>
      <ul className="artifact-library-list">
        {shown.map((item) => <LibraryEntry key={`${item.id}:${item.version}`} item={item} projectId={projectId} targets={view.targets} busy={busy || !!problem} run={run} />)}
      </ul>
    </>}
  </Frame>;
}

function LibraryEntry({ item, projectId, targets, busy, run }: { item: LibraryItem; projectId: string; targets: LibraryTarget[]; busy: boolean; run(change: LibraryChange, done: string): Promise<void> }) {
  const own = item.ownerProjectId === projectId;
  const linkable = targets.filter((target) => linkableHere(item, target));
  const [selection, setSelection] = useState<LibraryTarget>();
  const [confirming, setConfirming] = useState(false);
  // A new library snapshot requires a new choice, even if a revised target keeps its id.
  const chosen = selection && linkable.includes(selection) ? selection : undefined;
  const ref = { id: item.id, version: item.version };
  return <li className="artifact-library-entry" data-available={item.available}>
    <h3>{item.title}</h3>
    <p className="artifact-library-origin"><span>{item.ownerProjectTitle}{own && ' (questo progetto)'}</span> · Versione {item.version}</p>
    <p>Obiettivo di origine: {item.target}</p>
    <p className="artifact-library-badges">
      <span className={item.available ? 'badge ok' : 'badge off'}>{item.available ? 'Disponibile' : 'Non disponibile'}</span>
      <span className="badge">{typeLabel(item.type)}</span><span className="badge">Livello {item.level}</span><span className="badge" lang={item.language}>{item.language}</span>
    </p>
    {item.summary && <p>{item.summary}</p>}
    {!item.available && <p className="artifact-library-warning">Non si può collegare: è superato da una versione più recente, incompleto o segnalato.</p>}
    {item.available && item.labOffline && <p className="artifact-library-warning">Laboratorio disattivato. I collegamenti restano salvati, ma il Tutor non può usare il materiale finché il laboratorio non torna attivo.</p>}
    <details>
      <summary data-testid={`library-details-${item.id}`}>Dettagli</summary>
      <dl>
        <div><dt>Concetto</dt><dd>{item.concept}</dd></div>
        <div><dt>Salvato il</dt><dd>{day(item.createdAt)}</dd></div>
        <div><dt>Riusi</dt><dd>{item.uses} · giudizi positivi: {item.useful}</dd></div>
        <div><dt>Impronta</dt><dd><code title={item.fingerprint}>{item.fingerprint.slice(0, 12)}</code></dd></div>
      </dl>
      <small>I riusi indicano quante volte il Tutor ha mostrato una copia, non cosa sai fare senza aiuto.</small>
    </details>
    {own ? <>
      <p className="artifact-library-hint">Puoi collegarlo solo da un altro tuo progetto.</p>
      {confirming
        ? <div className="artifact-library-confirm" role="group" aria-label="Conferma rimozione">
            <p>Rimuovere «{item.title}» dalla libreria privata? Il Tutor non potrà più riusarlo dalla libreria. L’originale e le copie già in chat restano.</p>
            <button data-testid={`library-remove-confirm-${item.id}`} type="button" className="danger small" disabled={busy} onClick={() => void run({ type: 'remove', ...ref }, 'Rimosso dalla libreria.')}>Rimuovi</button>
            <button data-testid={`library-remove-cancel-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => setConfirming(false)}>Annulla</button>
          </div>
        : <button data-testid={`library-remove-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => setConfirming(true)}>Rimuovi dalla libreria…</button>}
    </> : <>
      {item.bindings.map((binding) => {
        const current = targets.find((t) => t.id === binding.targetId && t.revision === binding.targetRevision && t.level === item.level);
        const name = current ? `${current.title} · ${current.statement}` : 'Obiettivo cambiato o rimosso';
        return <p key={JSON.stringify([binding.targetId,binding.targetRevision])} className="artifact-library-binding">
          <span>{current ? `Collegato a ${name}` : `${name}. Il Tutor non usa questo collegamento.`}</span>
          <button data-testid={`library-unlink-${item.id}-${binding.targetId}-${binding.targetRevision}`} type="button" className="ghost small" disabled={busy} aria-label={`Scollega: ${name}`}
            onClick={() => void run({ type: 'unlink', ...ref, ...binding }, 'Collegamento rimosso. Le copie già in chat restano.')}>Scollega</button>
        </p>;
      })}
      {item.available && (linkable.length > 0
        ? <div className="artifact-library-link">
            <label>Collega all’obiettivo <select data-testid={`library-destination-${item.id}`} value={chosen?.id ?? ''} disabled={busy}
              onChange={(event) => setSelection(linkable.find((target) => target.id === event.target.value))}>
              <option value="">Scegli un obiettivo</option>
              {linkable.map((target) => <option key={target.id} value={target.id}>{target.title} · {target.statement}</option>)}
            </select></label>
            {chosen && <div className="artifact-library-preview" aria-live="polite">
              <strong>In questo progetto:</strong> <span>{chosen.statement}</span>
              <small>Quale condizione rende valido l’esempio originale? Collega solo se la stessa regola vale anche qui.</small>
            </div>}
            <button data-testid={`library-link-${item.id}`} type="button" className="small" disabled={busy || !chosen}
              onClick={() => chosen && void run({ type: 'link', ...ref, targetId: chosen.id, targetRevision: chosen.revision }, item.labOffline ? 'Collegamento salvato. Il laboratorio è disattivato.' : 'Collegato: il Tutor può usarlo per questo obiettivo.')}>Collega</button>
          </div>
        : item.bindings.length === 0 && <p className="artifact-library-hint">Nessun obiettivo di livello {item.level} in questo progetto.</p>)}
      {item.usedHere && <p className="artifact-library-feedback"><span>Ti è stato utile?</span>
        <button data-testid={`library-useful-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => void run({ type: 'feedback', ...ref, useful: true }, 'Grazie, valutazione registrata.')}>Utile</button>
        <button data-testid={`library-not-useful-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => void run({ type: 'feedback', ...ref, useful: false }, 'Grazie, valutazione registrata.')}>Non utile</button>
      </p>}
    </>}
  </li>;
}

type SaveProps = { projectId: string; artifactId: string; artifactVersion: number; summary: string };

function SaveDialog({ projectId, artifactId, artifactVersion, summary, close }: SaveProps & { close(): void }) {
  const client = useMemo(() => new MentatClient(), []);
  const { view, problem, setProblem, retry } = useLibraryView(projectId, client);
  const send = useLibraryCommand(projectId, client);
  const [title, setTitle] = useState(() => summary.trim().slice(0, 120));
  const [targetId, setTargetId] = useState('');
  const [language, setLanguage] = useState('it');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const targets = view?.targets ?? [];
  const target = targets.find((candidate) => candidate.id === targetId) ?? targets[0];
  const languageOk = LANGUAGE.test(language.trim());
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || problem || !target || !confirmed || !title.trim() || !languageOk) return;
    setBusy(true); setProblem('');
    const failure = await send({ type: 'save', artifactId, artifactVersion, title: title.trim(), language: language.trim(), confirmed: true, targetId: target.id, targetRevision: target.revision });
    if (failure) setProblem(failure); else setSaved(true);
    setBusy(false);
  }
  return <Frame title="Salva in libreria" close={close} problem={problem} retry={() => { setConfirmed(false); retry(); }}
    status={busy ? 'Salvataggio…' : !view && !problem ? 'Caricamento…' : saved ? 'Salvato nella tua libreria privata.' : ''}>
    {saved ? <p>Puoi collegarlo a un obiettivo di un altro tuo progetto dalla «Libreria». Il Tutor riceverà il materiale scelto, non le tue risposte o i tuoi appunti.</p>
      : view && targets.length === 0 ? <p className="artifact-library-empty">Questo progetto non ha obiettivi attuali: per salvare serve un obiettivo a cui riferire l’artefatto.</p>
      : view && <form className="artifact-library-save" onSubmit={save}>
        <p className="artifact-library-note">Salvi la versione {artifactVersion} nella tua libreria privata. Non la condividi con altre persone.</p>
        <label>Titolo <input data-testid="library-title" value={title} disabled={busy} maxLength={120} required onChange={(event) => setTitle(event.target.value)} aria-describedby="library-title-hint" /></label>
        <small id="library-title-hint">Quale dettaglio distingue questo caso? Usalo nel titolo per ritrovarlo.</small>
        <label>Obiettivo <select data-testid="library-target" disabled={busy} value={target?.id ?? ''} onChange={(event) => setTargetId(event.target.value)}>
          {targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.title} · {candidate.statement} · livello {candidate.level}</option>)}
        </select></label>
        {target && <small>{target.statement}</small>}
        <label>Lingua <input data-testid="library-language" disabled={busy} value={language} list="artifact-library-languages" maxLength={30} aria-invalid={!languageOk} onChange={(event) => setLanguage(event.target.value)} /></label>
        <datalist id="artifact-library-languages"><option value="it" /><option value="en" /><option value="fr" /><option value="de" /><option value="es" /></datalist>
        {!languageOk && <small role="alert">Usa un codice di lingua come «it» o «en-GB».</small>}
        <label className="artifact-library-consent"><input data-testid="library-consent" type="checkbox" disabled={busy} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>Confermo che l’artefatto è indipendente da questo progetto e privo di dati privati: appunti, risposte, codice personale, allegati o citazioni del repository.</span></label>
        <div className="actions">
          <button data-testid="library-save" type="submit" disabled={busy || !!problem || !confirmed || !title.trim() || !languageOk} aria-busy={busy}>Salva</button>
          <button data-testid="library-cancel" type="button" className="ghost" disabled={busy} onClick={close}>Annulla</button>
        </div>
      </form>}
  </Frame>;
}

export function ArtifactLibraryButton({ projectId, client }: { projectId: string; client: MentatClient }) {
  const { open, setOpen, trigger, close } = useTrigger();
  return <><button data-testid="library-open" ref={trigger} type="button" aria-haspopup="dialog" className="ghost small artifact-library-open" onClick={() => setOpen(true)}>Libreria</button>
    {open && createPortal(<LibraryDialog key={projectId} projectId={projectId} client={client} close={close} />, document.body)}</>;
}

export function SaveArtifactButton(props: SaveProps) {
  const { open, setOpen, trigger, close } = useTrigger();
  return <><button data-testid={`library-save-${props.artifactId}`} ref={trigger} type="button" aria-haspopup="dialog" className="ghost small artifact-library-open" onClick={() => setOpen(true)}>Salva in libreria</button>
    {open && createPortal(<SaveDialog key={`${props.projectId}:${props.artifactId}:${props.artifactVersion}`} {...props} close={close} />, document.body)}</>;
}
