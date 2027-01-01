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

function WorkspaceDialog({ block, projectId, close: dismiss }: { block: CodingBlock; projectId: string; close: () => void }) {
  // The plan is immutable. A conversation refresh must not interrupt a test already running on its private copy.
  const [plan, setPlan] = useState<CodingPlan>();
  const [client] = useState(() => new MentatClient());
  const panel = useRef<HTMLDialogElement>(null);
  const leaving = useRef(false);
  const dialogTitle = useId();
  const controller = useRef<AbortController | null>(null);
  const prepare = useContext(PrepareCodeQuestion);
  const readOnly = useContext(ArtifactsReadOnly) || !prepare;
  const [workspace, setWorkspace] = useState<CodeWorkspace>();
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [replacement, setReplacement] = useState(0);
  const [loading, setLoading] = useState(true);
  const [copying, setCopying] = useState(false);
  const [problem, setProblem] = useState('');
  const [confirm, setConfirm] = useState<'close' | 'reset' | 'reload'>();
  const [draft, setDraft] = useState<string>();
  const pending = useRef<SaveCodeWorkspaceRequest | undefined>(undefined);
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
      setPlan(copy.plan);
      setWorkspace(copy.workspace);
      setDirty(false);
      pending.current = undefined;
      replaceEditor();
    }, () => { if (live) setProblem('Non posso caricare la copia salvata. Riprova o chiudi l’editor.'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [client, projectId, artifactId, sessionId, reload]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function update(next: CodeWorkspace) {
    setWorkspace(next);
    setDirty(true);
    setProblem('');
  }
  async function save(reset = false): Promise<boolean> {
    if (!plan || !workspace || readOnly || loading || saving || copying) return false;
    const { version, ...files } = workspace;
    setSaving(true);
    setProblem('');
    try {
      // Confirm a possibly committed command before sending newer edits. A real concurrent edit
      // still loses the version comparison on the second command and stays available locally.
      const previous = pending.current;
      if (previous) await client.saveCodeWorkspace(projectId, previous);
      let savedVersion = previous ? previous.expectedVersion + 1 : version;
      if (!previous || (reset ? previous.draft !== null : !previous.draft || previous.draft.files !== files.files
          || previous.draft.entry !== files.entry || previous.draft.stage !== files.stage)) {
        pending.current = { artifactId, sessionId, commandId: newCommandId(), expectedVersion: savedVersion, draft: reset ? null : files };
        await client.saveCodeWorkspace(projectId, pending.current);
        savedVersion++;
      }
      pending.current = undefined;
      const saved = reset ? { entry: plan.entry, files: plan.files, stage: 0 } : files;
      setWorkspace({ ...saved, version: savedVersion });
      if (reset) replaceEditor();
      setDirty(false);
      return true;
    } catch (error) {
      if (error instanceof MentatApiError && error.status >= 400 && error.status < 500) pending.current = undefined;
      setProblem(error instanceof MentatApiError && error.status === 409 ? error.message : 'Non posso confermare il salvataggio. Riprova o scarica i file prima di uscire.');
      return false;
    } finally { setSaving(false); }
  }
  function close() {
    // Close before React detaches the element, so the browser can restore focus to «Apri editor».
    leaving.current = true;
    panel.current?.close();
    dismiss();
  }
  function leave() {
    if (saving) return;
    if (draft !== undefined) { setDraft(undefined); return; }
    if (confirm) { setConfirm(undefined); return; }
    if (dirty) setConfirm('close'); else close();
  }
  function confirmed() {
    if (confirm === 'close') close();
    if (confirm === 'reset') void save(true);
    if (confirm === 'reload') setReload((n) => n + 1);
    setConfirm(undefined);
  }
  async function transfer() {
    if (!prepare || !draft?.trim() || readOnly) return;
    if (dirty && !await save()) return;
    if (controller.current?.signal.aborted) return;
    const warning = prepare(draft.trim());
    if (warning) { setProblem(warning); return; }
    close();
  }

  return <dialog ref={panel} className="code-dialog" aria-labelledby={dialogTitle} onCancel={(event) => { event.preventDefault(); leave(); }}
    onClose={(event) => {
      // An uncancelable platform close must not leave the editor mounted and inaccessible. Our own close can arrive here before
      // React unmounts: reopening then would take the focus back from the chat.
      const panel = event.currentTarget;
      if (!leaving.current && panel.isConnected && !panel.open) panel.showModal();
    }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); if (!event.repeat) leave(); return; }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (dirty && !confirm) void save(); }
    }}>
    <header className="code-toolbar">
      <strong id={dialogTitle}>Esercizio di codice</strong>
      <small role="status" data-testid="code-status">{loading ? 'Caricamento…' : saving ? 'Salvataggio…' : readOnly ? 'Sola lettura' : dirty ? 'Modifiche da salvare' : workspace?.version ? 'Salvato' : 'Copia privata · senza rete'}</small>
      {draft === undefined && <div className="actions">
        {workspace && <button type="button" className="small ghost" onClick={() => downloadWorkspace(workspace)}>Scarica file</button>}
        <button type="button" className="small ghost" disabled={saving || loading || copying || !!confirm} data-testid="code-reload" onClick={() => dirty ? setConfirm('reload') : setReload((n) => n + 1)}>Ricarica</button>
        {!readOnly && workspace && <>
          <button type="button" className="small ghost" disabled={saving || loading || copying || !!confirm} onClick={() => setConfirm('reset')} data-testid="code-reset">Ricomincia</button>
          <button type="button" className="small primary" disabled={!dirty || saving || loading || copying || !!confirm} data-testid="code-save" onClick={() => void save()}>Salva copia</button>
        </>}
        <button type="button" className="small secondary" disabled={saving} data-testid="code-close" onClick={leave}>Chiudi</button>
      </div>}
    </header>
    {problem && <p className="lab-warning" role="alert">{problem}</p>}
    {confirm && <div role="alertdialog" aria-label="Conferma azione" className="code-toolbar">
      <p>{confirm === 'reset' ? 'Ricominciare dalla prima tappa? Sostituirai la copia salvata con i file iniziali.' : 'Continuare senza salvare le modifiche locali?'}</p>
      <div className="actions"><button type="button" className="secondary" autoFocus onClick={() => setConfirm(undefined)}>Annulla</button>
        <button type="button" className="danger solid" onClick={confirmed} data-testid="code-accept">{confirm === 'reset' ? 'Ripristina file iniziali' : 'Scarta modifiche'}</button></div>
    </div>}
    {draft !== undefined && <div className="code-preview">
      <label>Bozza per il Tutor<textarea rows={10} value={draft} maxLength={10000} autoFocus readOnly={saving} onChange={(event) => setDraft(event.target.value)} /></label>
      <p>Controlla che non contenga dati riservati. Il Tutor riceve il testo solo quando premi Invia nella chat.</p>
      <div className="actions"><button type="button" className="secondary" disabled={saving} onClick={() => setDraft(undefined)}>Torna al codice</button>
        <button type="button" className="primary" disabled={!draft.trim() || saving || readOnly || loading} onClick={() => void transfer()} data-testid="code-transfer">{dirty ? 'Salva e prepara in chat' : 'Prepara in chat'}</button></div>
    </div>}
    {plan && workspace && <div className="code-area" hidden={draft !== undefined} inert={saving || loading || !!confirm}>
      <CodeEditor key={replacement} plan={plan} workspace={workspace} readOnly={readOnly} onChange={update}
        onRun={(input) => runInBrowser(input, controller.current!.signal)} onFeedback={(message) => setDraft(message.toWellFormed())}
        onImport={async (path) => {
          setCopying(true);
          try {
            const file = await client.readRepositoryFile(projectId, path);
            if (file.kind !== 'file') throw new Error('Apri il percorso originale, non un collegamento');
            return { path: file.path, content: file.content };
          } finally { setCopying(false); }
        }} />
    </div>}
  </dialog>;
}
