'use client';

import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import type { CodingPlan, CodeWorkspace, SaveCodeWorkspaceRequest, TutorBlock } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { ArtifactsReadOnly } from './artifact-read-only';
import { CodeEditor } from './code-editor';
import { runInBrowser } from './code-runner';

export const PrepareCodeQuestion = createContext<((text: string) => string | undefined) | null>(null);
type CodingBlock = Extract<TutorBlock, { type: 'coding' }>;

export function CodingExercise({ block, projectId }: { block: CodingBlock; projectId: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <p>{block.objective}</p>
    <div className="actions"><button type="button" className="secondary" data-testid="open-code" onClick={() => setOpen(true)}>Apri editor</button>
      <small>JavaScript · {block.stageCount === 1 ? '1 tappa' : `${block.stageCount} tappe`}</small>
    </div>
    {open && <WorkspaceDialog key={block.sessionId} block={block} projectId={projectId} close={() => setOpen(false)} />}
  </>;
}

function downloadWorkspace(workspace: CodeWorkspace) {
  const blob = new Blob([JSON.stringify(workspace, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'esercizio.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function WorkspaceComparison({ local, saved }: { local: CodeWorkspace; saved: CodeWorkspace }) {
  const files = new Map<string, { local?: string; saved?: string }>();
  for (const file of local.files) files.set(file.path, { local: file.content });
  for (const file of saved.files) {
    const pair = files.get(file.path);
    if (pair) pair.saved = file.content;
    else files.set(file.path, { saved: file.content });
  }
  const changes = [...files].filter(([, pair]) => pair.local !== pair.saved);
  return <section className="code-compare" data-testid="code-differences" aria-label="Confronto delle copie">
    <h2>Confronta le copie</h2>
    <div className="code-pair">
      <p><strong>In questa scheda</strong><br />Tappa {local.stage + 1} · Principale: <code>{local.entry}</code></p>
      <p><strong>Salvata · versione {saved.version}</strong><br />Tappa {saved.stage + 1} · Principale: <code>{saved.entry}</code></p>
    </div>
    {changes.length === 0 && <p>I file hanno lo stesso contenuto.</p>}
    {changes.map(([path, pair], index) => <details key={path} open={index === 0}>
      <summary><code>{path}</code> · {pair.local === undefined ? 'Solo nella copia salvata' : pair.saved === undefined ? 'Solo in questa scheda' : 'Modificato'}</summary>
      <div className="code-pair">
        <figure><figcaption>In questa scheda</figcaption><FileText text={pair.local} /></figure>
        <figure><figcaption>Salvata</figcaption><FileText text={pair.saved} /></figure>
      </div>
    </details>)}
  </section>;
}

function FileText({ text }: { text: string | undefined }) {
  if (text === undefined) return <p>File assente</p>;
  if (!text) return <p>File vuoto</p>;
  return <pre tabIndex={0}>{text}</pre>;
}

function WorkspaceDialog({ block, projectId, close: dismiss }: { block: CodingBlock; projectId: string; close: () => void }) {
  // The plan is immutable. A conversation refresh must not interrupt a test already running on its private copy.
  const [plan, setPlan] = useState<CodingPlan>();
  const [client] = useState(() => new MentatClient());
  const panel = useRef<HTMLDialogElement>(null);
  const closing = useRef(false);
  const dialogTitle = useId();
  const controller = useRef<AbortController | null>(null);
  const prepare = useContext(PrepareCodeQuestion);
  const readOnly = useContext(ArtifactsReadOnly) || !prepare;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [workspace, setWorkspace] = useState<CodeWorkspace>();
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [load, setLoad] = useState<{ kind: 'open' | 'compare' } | { kind: 'reviewed'; version: number }>({ kind: 'open' });
  const [replacement, setReplacement] = useState(0);
  const [loading, setLoading] = useState(true);
  const [copying, setCopying] = useState(false);
  const [problem, setProblem] = useState('');
  const [confirm, setConfirm] = useState<'close' | 'reset' | 'reload'>();
  const [draft, setDraft] = useState<string>();
  const [unresolved, setUnresolved] = useState<SaveCodeWorkspaceRequest | 'conflict'>();
  const [comparison, setComparison] = useState<CodeWorkspace>();
  const conflict = unresolved === 'conflict';
  const pending = conflict ? undefined : unresolved;
  const protectedCopy = dirty || saving || !!unresolved;
  const blocked = saving || loading || copying || !!confirm;
  const canPrepare = !conflict && (!pending || dirty);
  const canSave = dirty && !conflict && !comparison && !blocked;
  const warning = conflict ? 'La copia salvata è cambiata altrove. Confronta le copie o scarica i file di questa scheda.'
    : pending?.draft === null ? 'Non posso confermare il ripristino. Qui vedi ancora i file di prima. Confronta le copie o riprova con Ricomincia.'
    : pending ? 'Non posso confermare il salvataggio. Riprova o scarica i file prima di uscire.' : '';
  const { artifactId, sessionId } = block;

  function replaceEditor() {
    controller.current?.abort();
    controller.current = new AbortController();
    setReplacement((n) => n + 1);
  }

  useEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    return () => { controller.current?.abort(); dialog.close(); };
  }, []);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setProblem('');
    void client.getCodeWorkspace(projectId, { artifactId, sessionId }).then((copy) => {
      if (!live) return;
      if (load.kind === 'compare' || (load.kind === 'reviewed' && copy.workspace.version !== load.version)) {
        setComparison(copy.workspace);
        if (load.kind === 'reviewed') setProblem('La copia salvata è cambiata di nuovo. Controlla la nuova versione prima di sceglierla.');
        return;
      }
      setPlan(copy.plan);
      setWorkspace(copy.workspace);
      setDirty(false);
      setUnresolved(undefined);
      setComparison(undefined);
      replaceEditor();
    }, () => { if (live) setProblem('Non posso caricare la copia salvata. Riprova o chiudi l’editor.'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [client, projectId, artifactId, sessionId, load]);
  useEffect(() => {
    if (!protectedCopy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [protectedCopy]);

  function update(next: CodeWorkspace) {
    setWorkspace(next);
    setDirty(true);
    setProblem('');
  }
  async function save(reset = false): Promise<boolean> {
    if (!plan || !workspace || readOnly || saving || loading || copying || conflict || comparison) return false;
    const { version, ...files } = workspace;
    setSaving(true);
    setProblem('');
    let command: SaveCodeWorkspaceRequest | undefined;
    try {
      let expectedVersion = version;
      if (pending) {
        const current = await client.getCodeWorkspace(projectId, { artifactId, sessionId });
        if (current.workspace.version > version + 1) {
          setUnresolved('conflict');
          return false;
        }
        const retry = reset ? pending.draft === null : pending.draft?.files === files.files
          && pending.draft.entry === files.entry && pending.draft.stage === files.stage;
        // If the user changed their mind, replay only to recover a receipt. Once the version
        // has advanced, the server cannot execute a missing command with the old version.
        if (retry || current.workspace.version > version) {
          command = pending;
          await client.saveCodeWorkspace(projectId, command);
          expectedVersion++;
          if (!retry) setWorkspace({ ...workspace, version: expectedVersion });
        }
        if (!retry) command = undefined;
      }
      if (!command) {
        command = { artifactId, sessionId, commandId: newCommandId(), expectedVersion, draft: reset ? null : files };
        await client.saveCodeWorkspace(projectId, command);
        expectedVersion++;
      }
      setUnresolved(undefined);
      const saved = reset ? { entry: plan.entry, files: plan.files, stage: 0 } : files;
      setWorkspace({ ...saved, version: expectedVersion });
      if (reset) replaceEditor();
      setDirty(false);
      return true;
    } catch (error) {
      if (!command) {
        setProblem('Non posso verificare la copia salvata. Riprova o scarica i file di questa scheda.');
      } else if (error instanceof MentatApiError && error.status >= 400 && error.status < 500) {
        const changed = error.details && 'conflictType' in error.details && error.details.conflictType === 'workspace_changed';
        if (changed) setUnresolved('conflict');
        else {
          if (command !== pending) setUnresolved(undefined);
          setProblem(error.message);
        }
      } else setUnresolved(command);
      return false;
    } finally { setSaving(false); }
  }
  function close() {
    // Close before React detaches the element, so the browser can restore focus to «Apri editor».
    closing.current = true;
    panel.current?.close();
    dismiss();
  }
  function leave() {
    if (saving || (loading && workspace)) return;
    if (confirm) { setConfirm(undefined); return; }
    if (draft !== undefined) { setDraft(undefined); return; }
    if (comparison) { setProblem(''); setComparison(undefined); return; }
    if (protectedCopy) setConfirm('close'); else close();
  }
  function confirmed() {
    if (confirm === 'close') close();
    if (confirm === 'reset') void save(true);
    if (confirm === 'reload') setLoad(comparison ? { kind: 'reviewed', version: comparison.version } : { kind: 'open' });
    setConfirm(undefined);
  }
  async function transfer() {
    if (!prepare || !draft?.trim() || readOnly || !canPrepare) return;
    if (dirty && !await save()) return;
    if (controller.current?.signal.aborted || readOnlyRef.current) return;
    const warning = prepare(draft.trim());
    if (warning) { setProblem(warning); return; }
    close();
  }

  const status = loading ? 'Caricamento…' : saving ? 'Salvataggio…' : !workspace ? 'Copia non disponibile'
    : readOnly ? 'Sola lettura' : conflict ? 'Copie diverse' : pending ? 'Conferma mancante'
    : dirty ? 'Modifiche da salvare' : workspace.version ? 'Salvato' : 'Copia privata · senza rete';
  const message = problem || (!comparison ? warning : '');

  return <dialog ref={panel} className="code-dialog" aria-labelledby={dialogTitle} onCancel={(event) => { event.preventDefault(); leave(); }}
    onClose={(event) => {
      // Only recover a platform close. Our own close event can arrive before React unmounts.
      const panel = event.currentTarget;
      if (!closing.current && panel.isConnected && !panel.open) panel.showModal();
    }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); if (!event.repeat) leave(); return; }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (canSave) void save(); }
    }}>
    <header className="code-toolbar">
      <strong id={dialogTitle}>Esercizio di codice</strong>
      <small role="status" data-testid="code-status">{status}</small>
      {draft === undefined && <div className="actions">
        {workspace && <button type="button" className="small ghost" onClick={() => downloadWorkspace(workspace)}>Scarica file</button>}
        {comparison ? <>
          <button type="button" className="small secondary" autoFocus disabled={blocked} data-testid="code-return" onClick={leave}>Torna al codice</button>
          <button type="button" className="small primary" disabled={blocked} data-testid="code-use-saved" onClick={() => setConfirm('reload')}>Usa copia salvata</button>
        </> : <>
          {!conflict && <button type="button" className="small ghost" disabled={blocked} data-testid="code-reload"
            onClick={() => protectedCopy ? setConfirm('reload') : setLoad({ kind: 'open' })}>Ricarica</button>}
          {unresolved && <button type="button" className="small secondary" disabled={blocked} data-testid="code-compare"
            onClick={() => setLoad({ kind: 'compare' })}>Confronta copie</button>}
          {!readOnly && workspace && !conflict && <>
            <button type="button" className="small ghost" disabled={blocked} onClick={() => setConfirm('reset')} data-testid="code-reset">Ricomincia</button>
            <button type="button" className="small primary" disabled={!canSave} data-testid="code-save" onClick={() => void save()}>Salva copia</button>
          </>}
          <button type="button" className="small secondary" disabled={saving || (loading && !!workspace)} data-testid="code-close" onClick={leave}>Chiudi</button>
        </>}
      </div>}
    </header>
    {message && <p className="lab-warning" role="alert">{message}</p>}
    {confirm && <div role="alertdialog" aria-label="Conferma azione" className="code-toolbar">
      <p>{confirm === 'reset' ? 'Ricominciare dalla prima tappa? Sostituirai la copia salvata con i file iniziali.'
        : comparison ? `Usare la versione ${comparison.version}? Perderai i file di questa scheda. Puoi prima scaricarli.`
        : unresolved ? 'Scartare i file di questa scheda? Potrebbero essere diversi dalla copia salvata.'
        : 'Continuare senza salvare le modifiche locali?'}</p>
      <div className="actions"><button type="button" className="secondary" autoFocus onClick={() => setConfirm(undefined)}>Annulla</button>
        <button type="button" className="danger solid" onClick={confirmed} data-testid="code-accept">{confirm === 'reset' ? 'Ripristina file iniziali' : 'Scarta modifiche'}</button></div>
    </div>}
    {comparison && workspace && <WorkspaceComparison key={comparison.version} local={workspace} saved={comparison} />}
    {draft !== undefined && <div className="code-preview">
      <label>Bozza per il Tutor<textarea rows={10} value={draft} maxLength={10000} autoFocus readOnly={saving} onChange={(event) => setDraft(event.target.value)} /></label>
      <p>Controlla che non contenga dati riservati. Il Tutor riceve il testo solo quando premi Invia nella chat.</p>
      {readOnly && <p role="status">La chat è in sola lettura. Puoi copiare la bozza, ma non aggiungerla alla chat.</p>}
      <div className="actions"><button type="button" className="secondary" disabled={saving} onClick={() => setDraft(undefined)}>Torna al codice</button>
        <button type="button" className="primary" disabled={!draft.trim() || saving || readOnly || loading || !canPrepare} onClick={() => void transfer()} data-testid="code-transfer">{dirty ? 'Salva e prepara in chat' : 'Prepara in chat'}</button></div>
    </div>}
    {plan && workspace && <div className="code-area" hidden={draft !== undefined || !!comparison} inert={saving || loading || !!confirm}>
      <CodeEditor key={replacement} plan={plan} workspace={workspace} dirty={dirty} readOnly={readOnly} onChange={update}
        onRun={(input) => runInBrowser(input, controller.current!.signal)} onFeedback={(message) => setDraft(message.toWellFormed())}
        onImport={async (path) => {
          setCopying(true);
          try {
            const file = await client.readRepositoryFile(projectId, path);
            if (file.kind !== 'file') throw new Error('Apri il percorso originale, non un collegamento.');
            return { path: file.path, content: file.content };
          } catch (error) {
            if (error instanceof MentatApiError && error.status === 404) {
              throw new Error('File non trovato nel repository. Controlla il percorso e riprova.');
            }
            if (error instanceof MentatApiError && error.status === 401) throw new Error('Accedi di nuovo per leggere il repository.');
            if (error instanceof TypeError || error instanceof MentatApiError) throw new Error('Non posso leggere il repository. Riprova tra poco.');
            throw error;
          } finally { setCopying(false); }
        }} />
    </div>}
  </dialog>;
}
