'use client';

import { useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { NOTEBOOK_LIMITS, notebookMarkdown, type NotebookDocument, type NotebookImport } from '@mentat/contract';
import { MentatApiError } from '@mentat/sdk';
import { notebookChanged, NotebookContext } from './notebook-context';
import { expandDraftImages } from './notebook-draft';
import { Icon } from './icons';
import { Field, Tabs } from './ui';

const methods = [
  { id: 'file', label: 'File', testId: 'notebook-import-file' },
  { id: 'url', label: 'Link', testId: 'notebook-import-url' },
  { id: 'text', label: 'Testo', testId: 'notebook-import-text' },
];

async function readFile(file: File): Promise<NotebookImport> {
  if (!file.size || file.size > NOTEBOOK_LIMITS.fileBytes) throw new Error('Scegli un file non vuoto di massimo 20 MiB.');
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Impossibile leggere ${file.name}.`));
    reader.readAsDataURL(file);
  });
  return { kind: 'file', name: file.name, contentBase64: data.slice(data.indexOf(',') + 1) };
}

export function ImportSources({ onOpen, onClose }: { onOpen: (sourceId: string) => void; onClose: () => void }) {
  const { change } = useContext(NotebookContext)!;
  const [method, setMethod] = useState('file');
  const [pending, setPending] = useState('');
  const [ocr, setOcr] = useState(true);
  const [error, setError] = useState('');
  const alert = useRef<HTMLParagraphElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current!.showModal(); }, []);
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setError('');
    const element = event.currentTarget;
    const form = new FormData(element);
    const files = form.getAll('file') as File[];
    const inputs: (File | NotebookImport)[] = method === 'file' ? files : method === 'url'
      ? [{ kind: 'url', url: String(form.get('url')).trim() }]
      : [{ kind: 'text', title: String(form.get('title')).trim(), text: String(form.get('text')) }];
    let sourceId: string | undefined;
    const failures: string[] = [];
    for (const [index, item] of inputs.entries()) {
      setPending(inputs.length > 1 ? `Importo ${index + 1} di ${inputs.length}…` : 'Importo…');
      try {
        const input = item instanceof File ? await readFile(item) : item;
        if (input.kind === 'text' && (!input.title || !/\S/.test(input.text))) throw new Error('Scrivi un titolo e un testo, non solo spazi.');
        const { refs } = await change({ action: 'import', input: { ...input, ocr } });
        sourceId = refs.sourceId;
      } catch (reason) {
        const message = reason instanceof MentatApiError ? (reason.status >= 500 ? 'Servizio non disponibile. Riprova.' : reason.message)
          : reason instanceof TypeError ? 'Connessione interrotta. Riprova per controllare se la copia è stata salvata.'
            : reason instanceof Error ? reason.message : 'Importazione non riuscita.';
        failures.push(item instanceof File ? `${item.name}: ${message}` : message);
      }
    }
    setPending('');
    if (failures.length) {
      if (files.length > 1) element.reset();
      setError(`${inputs.length > 1 ? `Importati ${inputs.length - failures.length} di ${inputs.length}. ` : ''}${failures.join(' ')}`);
      return;
    }
    onClose();
    if (sourceId && inputs.length === 1) onOpen(sourceId);
  }
  return <dialog className="notebook-modal" ref={dialog} aria-labelledby="notebook-add-title" onCancel={(event) => { if (pending) event.preventDefault(); else onClose(); }}>
    <div className="nb-row"><h2 id="notebook-add-title">Aggiungi una fonte</h2><button className="icon-button" type="button" data-testid="notebook-import-close" aria-label="Chiudi" disabled={!!pending} onClick={onClose}><Icon name="x" /></button></div>
    <Tabs idBase="notebook-input" label="Tipo di fonte" items={methods} value={method} onChange={(value) => { if (!pending) { setMethod(value); setError(''); } }} />
    <form onSubmit={submit} role="tabpanel" aria-label="Nuova fonte">
      <fieldset disabled={!!pending}>
        {method === 'file' ? <Field id="notebook-files" label="Scegli uno o più file" hint="Fino a 20 MiB ciascuno. PDF anche scansionati, Markdown, ePub, Word, Excel, PowerPoint, OpenDocument, HTML, immagini, CSV, codice e testo.">
          <input type="file" name="file" required multiple id="notebook-files" aria-describedby="notebook-files-hint" data-testid="notebook-file" />
        </Field> : method === 'url' ? <Field id="notebook-url" label="Indirizzo pubblico HTTPS" hint="Mentat salva una copia della pagina o del documento. Le modifiche successive non sono sincronizzate.">
          <input type="url" name="url" id="notebook-url" required aria-describedby="notebook-url-hint" maxLength={4096} placeholder="https://…" data-testid="notebook-url" />
        </Field> : <>
          <Field id="notebook-title" label="Titolo"><input id="notebook-title" name="title" maxLength={256} required data-testid="notebook-title" /></Field>
          <Field id="notebook-text" label="Testo della fonte"><textarea rows={7} id="notebook-text" name="text" maxLength={NOTEBOOK_LIMITS.documentText} required data-testid="notebook-text" /></Field>
        </>}
        <label className="nb-ocr"><input type="checkbox" className="switch" data-testid="notebook-ocr" checked={ocr} onChange={(event) => setOcr(event.target.checked)} />Riconosci il testo nelle immagini</label>
      </fieldset>
      {error && <p ref={alert} role="alert" tabIndex={-1} className="field-error">{error}</p>}
      <div className="nb-row"><button type="button" className="ghost" data-testid="notebook-import-cancel" disabled={!!pending} onClick={onClose}>Annulla</button>
        <button type="submit" className="primary" disabled={!!pending} aria-busy={!!pending} data-testid="notebook-import-submit">{pending || 'Importa'}</button></div>
    </form>
  </dialog>;
}

function download(markdown: string, filename = 'Appunti.md') {
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function openDraft(original: NotebookDocument) {
  return { original, initial: notebookMarkdown(original, 'editor') };
}

export function PersonalNotes({ page, version, onSaved }: { page: NotebookDocument; version: number | undefined; onSaved: () => void }) {
  const { change } = useContext(NotebookContext)!;
  const [{ original, initial }, setOpened] = useState(() => openDraft(page));
  const [draft, setDraft] = useState(initial);
  const saved = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const [comparison, setComparison] = useState<{ version: number; equal: boolean }>();
  const [status, setStatus] = useState<'ready' | 'saving' | 'unconfirmed' | 'conflict'>('ready');
  const saving = status === 'saving';
  const [error, setError] = useState('');
  const stale = status === 'conflict' || version !== original.version || page.version !== original.version;
  const canReload = page.version === version && page.version !== original.version;
  const dirty = draft !== initial;
  useEffect(() => {
    if (!dirty) return;
    const address = window.location.href;
    const unload = (event: BeforeUnloadEvent) => { if (!saved.current) event.preventDefault(); };
    const navigate = () => {
      if (saved.current || address === window.location.href) return;
      if (window.confirm('Scartare le modifiche non salvate ad Appunti.md?')) saved.current = true;
      else window.history.replaceState(window.history.state, '', address);
    };
    window.addEventListener('beforeunload', unload);
    window.addEventListener('hashchange', navigate, true);
    window.addEventListener('popstate', navigate, true);
    return () => {
      window.removeEventListener('beforeunload', unload);
      window.removeEventListener('hashchange', navigate, true);
      window.removeEventListener('popstate', navigate, true);
    };
  }, [dirty]);
  function expanded() {
    const result = expandDraftImages(draft, original.images);
    if ('error' in result) { setError(result.error); return; }
    return result.markdown;
  }
  async function save() {
    const markdown = expanded();
    if (markdown === undefined) return;
    setStatus('saving');
    setError('');
    try {
      await change({ action: 'save', expectedVersion: original.version, markdown });
      saved.current = true;
      onSaved();
    } catch (reason) {
      if (!(reason instanceof MentatApiError) || reason.status >= 500) setStatus('unconfirmed');
      else if (notebookChanged(reason)) setStatus('conflict');
      else { setStatus('ready'); setError(reason.message); }
    }
  }
  function compare() {
    const markdown = expanded();
    if (markdown !== undefined) setComparison({ version: page.version, equal: markdown === notebookMarkdown(page) });
  }
  function reload() {
    const opened = openDraft(page);
    setOpened(opened);
    setDraft(opened.initial);
    setStatus('ready');
    setError('');
    field.current?.focus();
  }
  const warning = version === undefined ? 'Appunti.md è stato eliminato in un’altra scheda. Puoi scaricare la bozza.'
    : status === 'unconfirmed' ? 'Manca la conferma del salvataggio.' + (stale ? '' : ' Puoi riprovare con lo stesso testo.')
    : canReload ? 'Il file è cambiato. Confrontalo con la bozza prima di ricaricare.'
    : stale ? 'Il file è cambiato. La bozza resta qui finché non la scarti.' : '';
  return <section className="nb-editor" aria-label="Modifica Appunti.md">
    <div className="nb-row"><label htmlFor="nb-markdown">Testo Markdown</label>
      <button type="button" className="small ghost" data-testid="notebook-download" onClick={() => {
        const markdown = expanded();
        if (markdown !== undefined) download(markdown);
      }}><Icon name="download" />{dirty || stale ? 'Scarica bozza' : 'Scarica .md'}</button></div>
    <textarea id="nb-markdown" ref={field} value={draft} disabled={saving} data-testid="notebook-editor" autoFocus placeholder="Scrivi e organizza qui i tuoi appunti in Markdown."
      onChange={(event) => { setDraft(event.target.value); setError(''); setComparison(undefined); }} />
    {original.images.length > 0 && <p className="field-hint">Sposta ogni immagine con il suo richiamo, per esempio ![grafico](immagine:1). Il file scaricato contiene le immagini.</p>}
    {error && <p role="alert" className="field-error">{error}</p>}
    {!saving && warning && <div className="nb-recovery">
      <div role="alert">{warning}</div>
      {canReload && <div role="status">{comparison?.version === page.version && (comparison.equal
        ? 'La bozza e il file salvato coincidono, immagini incluse.'
        : 'I file sono diversi. Scarica la bozza se vuoi conservarla.')}</div>}
      {canReload && <div className="nb-row">
        <button type="button" className="small" data-testid="notebook-compare-files" onClick={compare}>Confronta copie</button>
        <button type="button" className="small" data-testid="notebook-download-current" onClick={() => download(notebookMarkdown(page), 'Appunti-salvati.md')}><Icon name="download" />Scarica file salvato</button>
        <button type="button" className="small" data-testid="notebook-reload-notes" onClick={reload}>{dirty ? 'Ricarica e scarta la bozza' : 'Ricarica file'}</button>
      </div>}
    </div>}
    <div className="nb-row"><button type="button" className="ghost" disabled={saving} data-testid="notebook-cancel-edit" onClick={onSaved}>Annulla</button>
      <button type="button" className="primary" disabled={saving || stale} data-testid="notebook-save" onClick={() => void save()}>{saving ? 'Salvo…' : 'Salva'}</button></div>
  </section>;
}
