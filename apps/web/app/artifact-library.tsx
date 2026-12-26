'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ArtifactLibraryView, LibraryChange, LibraryItem, LibraryTarget } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

const TYPES: Record<string, string> = {
  diagram: 'Diagramma', chart: 'Grafico', interactive_chart: 'Grafico interattivo', interactive: 'Interattivo',
  animation: 'Animazione', steps: 'Passaggi', compare: 'Confronto', predict: 'Previsione', coding: 'Codice',
};
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;
const typeLabel = (type: string) => TYPES[type] ?? 'Altro';
function linkableHere(item: LibraryItem, target: LibraryTarget): boolean {
  return target.level === item.level && !item.bindings.some((binding) => binding.targetId === target.id && binding.targetRevision === target.revision);
}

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
      if (error instanceof MentatApiError && error.status === 409) return 'La libreria o l’artefatto sono cambiati in un’altra scheda. Ricarica e riprova.';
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
  return { view, setView, problem, setProblem, retry: () => { setProblem(''); setReload((value) => value + 1); } };
}

type Filter = 'all' | 'available' | 'linked' | 'compatible';

function LibraryDialog({ projectId, client, close }: { projectId: string; client: MentatClient; close(): void }) {
  const { view, setView, problem, setProblem, retry } = useLibraryView(projectId, client);
  const send = useLibraryCommand(projectId, client);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [level, setLevel] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  async function run(change: LibraryChange, done: string) {
    setBusy(true); setProblem(''); setMessage('');
    const failure = await send(change);
    try {
      setView(await client.getArtifactLibrary(projectId));
      if (!failure) setMessage(done);
    } catch {
      if (!failure) setMessage(`${done} Ricarica per vedere la libreria aggiornata.`);
    }
    if (failure) setProblem(failure);
    setBusy(false);
  }
  const compatible = (item: LibraryItem) => item.available && item.ownerProjectId !== projectId
    && (view?.targets ?? []).some((target) => linkableHere(item, target));
  const needle = query.trim().toLocaleLowerCase('it');
  const shown = (view?.entries ?? []).filter((item) => (!type || item.type === type) && (!level || String(item.level) === level)
    && (filter !== 'available' || item.available) && (filter !== 'linked' || item.bindings.length > 0) && (filter !== 'compatible' || compatible(item))
    && (!needle || [item.title, item.summary, item.target, item.concept, item.ownerProjectTitle, typeLabel(item.type), item.language]
      .some((text) => text.toLocaleLowerCase('it').includes(needle))));
  const types = [...new Set((view?.entries ?? []).map((item) => item.type))];
  return <Frame title="Libreria privata" close={close} problem={problem} retry={() => { setMessage(''); retry(); }}
    status={busy ? 'Salvataggio…' : !view && !problem ? 'Caricamento…' : message}>
    <p className="artifact-library-note">Qui trovi solo gli artefatti che hai salvato tu, da tutti i tuoi progetti. Nulla viene pubblicato o condiviso: se colleghi un artefatto, il Tutor potrà usarne il contenuto per quell’obiettivo. Le copie già consegnate restano in chat anche dopo la rimozione.</p>
    {view && view.entries.length === 0 && <p className="artifact-library-empty">La libreria è vuota. Per aggiungere un artefatto usa «Salva in libreria» accanto all’artefatto nel Tutor.</p>}
    {view && view.entries.length > 0 && <>
      <div className="artifact-library-filters" role="search">
        <label>Cerca <input data-testid="library-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Titolo, concetto, obiettivo…" /></label>
        <label>Tipo <select data-testid="library-type" value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">Tutti</option>{types.map((value) => <option key={value} value={value}>{typeLabel(value)}</option>)}
        </select></label>
        <label>Livello <select data-testid="library-level" value={level} onChange={(event) => setLevel(event.target.value)}>
          <option value="">Tutti</option><option value="1">1</option><option value="2">2</option><option value="3">3</option>
        </select></label>
        <label>Mostra <select data-testid="library-filter" value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
          <option value="all">Tutti</option><option value="available">Disponibili</option>
          <option value="linked">Collegati a questo progetto</option><option value="compatible">Collegabili qui</option>
        </select></label>
      </div>
      <p className="artifact-library-count">{shown.length === 1 ? '1 artefatto' : `${shown.length} artefatti`}</p>
      <ul className="artifact-library-list">
        {shown.map((item) => <LibraryEntry key={`${item.id}:${item.version}`} item={item} projectId={projectId} targets={view.targets} busy={busy || !!problem} run={run} />)}
      </ul>
    </>}
  </Frame>;
}

function LibraryEntry({ item, projectId, targets, busy, run }: { item: LibraryItem; projectId: string; targets: LibraryTarget[]; busy: boolean; run(change: LibraryChange, done: string): Promise<void> }) {
  const own = item.ownerProjectId === projectId;
  const linkable = targets.filter((target) => linkableHere(item, target));
  const [targetId, setTargetId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const chosen = linkable.find((target) => target.id === targetId) ?? linkable[0];
  const ref = { id: item.id, version: item.version };
  return <li className="artifact-library-entry" data-available={item.available}>
    <h3>{item.title}</h3>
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
        <div><dt>Obiettivo</dt><dd>{item.target}</dd></div>
        <div><dt>Concetto</dt><dd>{item.concept}</dd></div>
        <div><dt>Progetto di origine</dt><dd>{own ? `${item.ownerProjectTitle} (questo progetto)` : item.ownerProjectTitle}</dd></div>
        <div><dt>Salvato il</dt><dd>{day(item.createdAt)}</dd></div>
        <div><dt>Riusi</dt><dd>{item.uses} · giudizi positivi: {item.useful}</dd></div>
        <div><dt>Versione</dt><dd>{item.version}</dd></div>
        <div><dt>Impronta</dt><dd><code title={item.fingerprint}>{item.fingerprint.slice(0, 12)}</code></dd></div>
      </dl>
    </details>
    {own ? <>
      <p className="artifact-library-hint">Salvato da questo progetto: puoi collegarlo solo da un altro tuo progetto.</p>
      {confirming
        ? <div className="artifact-library-confirm" role="group" aria-label="Conferma rimozione">
            <p>Rimuovere «{item.title}» dalla libreria privata? L’artefatto originale in questo progetto resta com’è.</p>
            <button data-testid={`library-remove-confirm-${item.id}`} type="button" className="danger small" disabled={busy} onClick={() => void run({ type: 'remove', ...ref }, 'Rimosso dalla libreria.')}>Rimuovi</button>
            <button data-testid={`library-remove-cancel-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => setConfirming(false)}>Annulla</button>
          </div>
        : <button data-testid={`library-remove-${item.id}`} type="button" className="ghost small" disabled={busy} onClick={() => setConfirming(true)}>Rimuovi dalla libreria…</button>}
    </> : <>
      {item.bindings.map((binding) => {
        const target = targets.find((candidate) => candidate.id === binding.targetId);
        return <p key={JSON.stringify([binding.targetId,binding.targetRevision])} className="artifact-library-binding">
          <span>Collegato a «{target?.title ?? 'obiettivo non più presente'}»{!target || target.revision !== binding.targetRevision || target.level !== item.level ? ' · l’obiettivo è cambiato, il Tutor non lo usa' : ''}</span>
          <button data-testid={`library-unlink-${item.id}-${binding.targetId}-${binding.targetRevision}`} type="button" className="ghost small" disabled={busy} onClick={() => void run({ type: 'unlink', ...ref, ...binding }, 'Collegamento rimosso.')}>Scollega</button>
        </p>;
      })}
      {item.available && (chosen
        ? <div className="artifact-library-link">
            <label>Collega all’obiettivo <select data-testid={`library-destination-${item.id}`} value={chosen.id} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
              {linkable.map((target) => <option key={target.id} value={target.id}>{target.title} · {target.statement}</option>)}
            </select></label>
            <button data-testid={`library-link-${item.id}`} type="button" className="small" disabled={busy}
              onClick={() => void run({ type: 'link', ...ref, targetId: chosen.id, targetRevision: chosen.revision }, item.labOffline ? 'Collegamento salvato. Il laboratorio è disattivato.' : 'Collegato: il Tutor può usarlo per questo obiettivo.')}>Collega</button>
          </div>
        : item.bindings.length === 0 && <p className="artifact-library-hint">Nessun obiettivo di livello {item.level} in questo progetto.</p>)}
      {item.bindings.length > 0 && <p className="artifact-library-feedback"><span>Ti è stato utile?</span>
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
    if (!target || !confirmed || !title.trim() || !languageOk) return;
    setBusy(true); setProblem('');
    const failure = await send({ type: 'save', artifactId, artifactVersion, title: title.trim(), language: language.trim(), confirmed: true, targetId: target.id, targetRevision: target.revision });
    if (failure) setProblem(failure); else setSaved(true);
    setBusy(false);
  }
  return <Frame title="Salva in libreria" close={close} problem={problem} retry={retry}
    status={busy ? 'Salvataggio…' : !view && !problem ? 'Caricamento…' : saved ? 'Salvato nella tua libreria privata.' : ''}>
    {saved ? <p>Puoi collegarlo a un obiettivo di un altro tuo progetto dalla «Libreria». Il Tutor riceverà il materiale scelto, non le tue risposte o i tuoi appunti.</p>
      : view && targets.length === 0 ? <p className="artifact-library-empty">Questo progetto non ha obiettivi attuali: per salvare serve un obiettivo a cui riferire l’artefatto.</p>
      : view && <form className="artifact-library-save" onSubmit={save}>
        <p className="artifact-library-note">Resta nella tua libreria privata: non viene pubblicato né condiviso con altre persone. Si salva la versione {artifactVersion} di questo artefatto.</p>
        <label>Titolo <input data-testid="library-title" value={title} maxLength={120} required onChange={(event) => setTitle(event.target.value)} /></label>
        <label>Obiettivo <select data-testid="library-target" value={target?.id ?? ''} onChange={(event) => setTargetId(event.target.value)}>
          {targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.title} · {candidate.statement} · livello {candidate.level}</option>)}
        </select></label>
        {target && <small>{target.statement}</small>}
        <label>Lingua <input data-testid="library-language" value={language} list="artifact-library-languages" maxLength={30} aria-invalid={!languageOk} onChange={(event) => setLanguage(event.target.value)} /></label>
        <datalist id="artifact-library-languages"><option value="it" /><option value="en" /><option value="fr" /><option value="de" /><option value="es" /></datalist>
        {!languageOk && <small role="alert">Usa un codice di lingua come «it» o «en-GB».</small>}
        <label className="artifact-library-consent"><input data-testid="library-consent" type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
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
