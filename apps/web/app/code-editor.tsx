'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { CodeFile, CodeOutput, CodeRun, CodeWorkspace, CodingPlan } from '@mentat/contract';
import { codingFilesProblem, validCodePath } from '../../../packages/contract/src/coding';

type Kind = 'run' | 'test';
/** A finished run, with the exact code it ran: results show only while the workspace still holds that code. */
type Finished = { kind: Kind; files: readonly CodeFile[]; entry: string; ran: string; stage: number; output: CodeOutput };
type Form = { kind: 'new' | 'rename' | 'import'; value: string } | { kind: 'delete' } | { kind: 'restore' };
type Line = { kind: 'in' | 'out' | 'err'; text: string };
type Ask = { question: string; code: boolean; output: boolean };

const INDENT = '  ';
const EXECUTABLE = /\.(?:js|mjs|cjs)$/;
const MAX_TERMINAL_LINES = 400;
const MAX_SHOWN_LOG = 20_000;
const MAX_QUESTION = 600;
const MAX_EXCERPT = 1_500;
const MAX_OUTPUT_EXCERPT = 500;
const HELP = [
  'Comandi disponibili:',
  '  ls              elenca i file dell\'esercizio',
  '  cat <file>      mostra il contenuto di un file',
  '  run [file]      esegue il file principale, o il file indicato',
  '  test [nome]     esegue i test della tappa mostrata, o solo quello indicato',
  '  clear           pulisce il terminale',
  '  aiuto           mostra questo elenco',
  'Il terminale lavora solo sulla copia dell\'esercizio: niente rete, niente comandi di sistema.',
];

const sameCode = (left: readonly CodeFile[], right: readonly CodeFile[]) =>
  left.length === right.length && left.every((file, index) => file.path === right[index]!.path && file.content === right[index]!.content);
const clamp = (value: number, max: number) => Math.min(Math.max(0, Number.isInteger(value) ? value : 0), Math.max(0, max));
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (troncato)` : text);
const tail = (text: string, max: number) => (text.length > max ? `… (troncato)\n${text.slice(-max)}` : text);
const failure = (error: unknown) => (error instanceof Error && error.message ? error.message : 'errore sconosciuto').slice(0, 300);

/** What a run printed, as terminal lines: the real output, then the error and each test's verdict. */
function outputLines(output: CodeOutput): Line[] {
  const lines: Line[] = [];
  if (output.log) lines.push({ kind: 'out', text: tail(output.log, MAX_SHOWN_LOG) });
  if (output.error) lines.push({ kind: 'err', text: output.error });
  for (const result of output.results) {
    lines.push(result.passed ? { kind: 'out', text: `✓ ${result.name}` } : { kind: 'err', text: `✗ ${result.name}${result.error ? `: ${result.error}` : ''}` });
  }
  if (!lines.length) lines.push({ kind: 'out', text: '(nessun output)' });
  return lines;
}

/** Short summary of the last output for the Tutor draft: failures first, then the end of the log. */
function outputExcerpt(output: CodeOutput): string {
  const failed = output.results.filter((result) => !result.passed).map((result) => `✗ ${result.name}${result.error ? `: ${result.error}` : ''}`);
  const passed = output.results.length - failed.length;
  const parts = [
    output.results.length ? `Test superati: ${passed} di ${output.results.length}` : '',
    ...failed,
    output.error ? `Errore: ${output.error}` : '',
    output.log ? `Output:\n${tail(output.log, 300)}` : '',
  ].filter(Boolean);
  return cut(parts.join('\n') || '(nessun output)', MAX_OUTPUT_EXCERPT);
}

/**
 * The coding exercise: the learner's private copy of the files, the Tutor's stages with their readable tests, the output of the
 * sandboxed runs and a small terminal over the same runner. Every change goes through `onChange` with the version untouched; a
 * run or a copy that comes back after the code changed is discarded, never applied to the wrong files.
 */
export function CodeEditor({ plan, workspace, readOnly, onChange, onRun, onFeedback, onImport }: {
  plan: CodingPlan;
  workspace: CodeWorkspace;
  readOnly: boolean;
  onChange: (workspace: CodeWorkspace) => void;
  onRun: (input: CodeRun) => Promise<CodeOutput>;
  onFeedback: (message: string) => void;
  onImport: (path: string) => Promise<CodeFile>;
}) {
  const id = useId();
  const lastStage = plan.stages.length - 1;
  const stage = clamp(workspace.stage, lastStage);
  const [viewed, setViewed] = useState(stage);
  const shownStage = clamp(viewed, stage);
  const [activePath, setActivePath] = useState(workspace.entry);
  const active = workspace.files.find((file) => file.path === activePath) ?? workspace.files.find((file) => file.path === workspace.entry) ?? workspace.files[0];
  const [form, setForm] = useState<Form | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [running, setRunning] = useState<Kind | null>(null);
  const [importing, setImporting] = useState(false);
  const [lastRun, setLastRun] = useState<Finished | null>(null);
  const [lastTest, setLastTest] = useState<Finished | null>(null);
  const [lastKind, setLastKind] = useState<Kind>();
  const [terminal, setTerminal] = useState<Line[]>([{ kind: 'out', text: 'Scrivi aiuto per l\'elenco dei comandi.' }]);
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyAt, setHistoryAt] = useState<number | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [tabMoves, setTabMoves] = useState(false);

  const textRef = useRef<HTMLTextAreaElement>(null);
  const terminalRef = useRef<HTMLPreElement>(null);
  const formRef = useRef(form);
  const workspaceRef = useRef(workspace);
  const planRef = useRef(plan);
  const liveRef = useRef(true);
  const busyRef = useRef(false);
  const readOnlyRef = useRef(readOnly);
  const pendingSelectionRef = useRef<[number, number] | null>(null);
  const selectionRef = useRef<{ path: string; start: number; end: number } | null>(null);
  formRef.current = form;
  workspaceRef.current = workspace;
  readOnlyRef.current = readOnly;
  planRef.current = plan;

  useEffect(() => { liveRef.current = true; return () => { liveRef.current = false; }; }, []);
  // A restored or advanced workspace shows its own active stage.
  useEffect(() => { setViewed(stage); }, [stage]);
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || !textRef.current) return;
    pendingSelectionRef.current = null;
    textRef.current.setSelectionRange(pending[0], pending[1]);
  }, [workspace]);
  useLayoutEffect(() => { terminalRef.current?.scrollTo({ top: terminalRef.current.scrollHeight }); }, [terminal]);

  const isFresh = (finished: Finished | null): finished is Finished =>
    !!finished && finished.entry === workspace.entry && sameCode(finished.files, workspace.files);
  const run = isFresh(lastRun) ? lastRun : null;
  const test = isFresh(lastTest) && lastTest.stage === shownStage ? lastTest : null;
  const latest = lastKind === 'test' ? test : run;
  const stale = (!!lastRun && !run) || (!!lastTest && !isFresh(lastTest));
  const current = plan.stages[shownStage];
  const resultOf = (name: string) => test?.output.results.find((result) => result.name === name);
  const allPassed = (index: number) => {
    const tests = plan.stages[index]?.tests ?? [];
    return isFresh(lastTest) && lastTest.stage === index && tests.length > 0
      && tests.every((spec) => lastTest.output.results.some((result) => result.name === spec.name && result.passed));
  };
  const stagePassed = allPassed(stage);
  const starter = active ? plan.files.find((file) => file.path === active.path) : undefined;
  const busy = running !== null || importing;

  const print = (...lines: Line[]) => setTerminal((previous) => [...previous, ...lines].slice(-MAX_TERMINAL_LINES));

  /** The single way out: refused in read-only mode, and refused when it would make valid files invalid. */
  function commit(next: Omit<CodeWorkspace, 'version'>): boolean {
    const base = workspaceRef.current;
    if (readOnlyRef.current) { setProblem('L\'esercizio è in sola lettura: le modifiche non vengono salvate.'); return false; }
    const nextProblem = codingFilesProblem(next.files, next.entry);
    if (nextProblem && !codingFilesProblem(base.files, base.entry)) { setProblem(nextProblem); return false; }
    setProblem(null);
    setNotice(null);
    if (form?.kind === 'restore' || form?.kind === 'delete') setForm(null);
    const updated = { version: base.version, files: next.files, entry: next.entry, stage: next.stage };
    workspaceRef.current = updated;
    onChange(updated);
    return true;
  }

  function setContent(path: string, content: string, selection?: [number, number]) {
    const base = workspaceRef.current;
    const files = base.files.map((file) => (file.path === path ? { ...file, content } : file));
    if (commit({ ...base, files }) && selection) pendingSelectionRef.current = selection;
  }

  function onEditorKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void runEntry(); return; }
    if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'm') { event.preventDefault(); setTabMoves(!tabMoves); return; }
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey || readOnly || tabMoves || !active) return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = event.currentTarget;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    if (!event.shiftKey && start === end) {
      setContent(active.path, value.slice(0, start) + INDENT + value.slice(end), [start + INDENT.length, start + INDENT.length]);
      return;
    }
    const block = value.slice(lineStart, end);
    const lines = block.split('\n');
    const changed = event.shiftKey ? lines.map((line) => line.replace(/^ {1,2}|^\t/, '')) : lines.map((line) => INDENT + line);
    const removedFirst = lines[0]!.length - changed[0]!.length;
    const joined = changed.join('\n');
    const nextStart = event.shiftKey ? Math.max(lineStart, start + removedFirst) : start + INDENT.length;
    setContent(active.path, value.slice(0, lineStart) + joined + value.slice(end), [nextStart, end + joined.length - block.length]);
  }

  function trackCursor(target: HTMLTextAreaElement) {
    const before = target.value.slice(0, target.selectionStart);
    const line = before.split('\n').length;
    setCursor({ line, column: target.selectionStart - before.lastIndexOf('\n') });
    if (active) selectionRef.current = { path: active.path, start: target.selectionStart, end: target.selectionEnd };
  }

  /** Runs through `onRun` only; the answer is kept only if the same code is still in the workspace. */
  async function execute(kind: Kind, input: CodeRun, stageIndex: number): Promise<CodeOutput | null> {
    if (busyRef.current) return null;
    const runProblem = codingFilesProblem(input.files, input.entry);
    if (runProblem) { setProblem(runProblem); print({ kind: 'err', text: runProblem }); return null; }
    busyRef.current = true;
    setRunning(kind);
    setNotice(null);
    setProblem(null);
    const startPlan = planRef.current;
    const entry = workspaceRef.current.entry;
    let output: CodeOutput;
    try {
      output = await onRun(input);
    } catch (error) {
      output = { log: '', error: `L'esecuzione non è partita: ${failure(error)}. Riprova.`, results: [] };
    } finally {
      busyRef.current = false;
    }
    if (!liveRef.current) return null;
    setRunning(null);
    const now = workspaceRef.current;
    if (planRef.current !== startPlan || now.entry !== entry || !sameCode(now.files, input.files)) {
      const message = 'Il codice è cambiato durante l\'esecuzione: risultato scartato. Esegui di nuovo.';
      setNotice(message);
      print({ kind: 'err', text: message });
      return null;
    }
    const finished: Finished = { kind, files: input.files, entry, ran: input.entry, stage: stageIndex, output };
    if (kind === 'run') setLastRun(finished); else setLastTest(finished);
    setLastKind(kind);
    return output;
  }

  async function runEntry(file = workspace.entry) {
    print({ kind: 'in', text: `run ${file}` });
    const output = await execute('run', { entry: file, files: workspace.files, tests: [] }, shownStage);
    if (output) print(...outputLines(output));
  }

  async function runTests(only?: string) {
    const tests = (current?.tests ?? []).filter((spec) => !only || spec.name === only);
    print({ kind: 'in', text: only ? `test ${only}` : 'test' });
    if (!tests.length) { print({ kind: 'err', text: only ? `Nessun test si chiama «${only}» in questa tappa.` : 'Questa tappa non ha test.' }); return; }
    const output = await execute('test', { entry: workspace.entry, files: workspace.files, tests: tests.map(({ name, source }) => ({ name, source })) }, shownStage);
    if (output) print(...outputLines(output));
  }

  function onTerminal(event: FormEvent) {
    event.preventDefault();
    const text = command.trim();
    setCommand('');
    setHistoryAt(null);
    if (!text) return;
    setHistory((previous) => [...previous.slice(-49), text]);
    const [name = '', ...args] = text.split(/\s+/);
    const argument = args.join(' ');
    switch (name) {
      case 'aiuto': case 'help':
        print({ kind: 'in', text }, ...HELP.map((line) => ({ kind: 'out' as const, text: line })));
        return;
      case 'clear':
        setTerminal([]);
        return;
      case 'ls':
        print({ kind: 'in', text }, ...workspace.files.map((file) => ({ kind: 'out' as const, text: file.path === workspace.entry ? `${file.path}  (principale)` : file.path })));
        return;
      case 'cat': {
        const file = workspace.files.find((candidate) => candidate.path === argument);
        print({ kind: 'in', text }, file ? { kind: 'out', text: tail(file.content, MAX_SHOWN_LOG) || '(file vuoto)' } : { kind: 'err', text: argument ? `Il file «${argument}» non esiste. Scrivi ls per vedere i file.` : 'Indica un file: cat <file>.' });
        return;
      }
      case 'run':
        if (busyRef.current) { print({ kind: 'err', text: 'Un\'esecuzione è già in corso.' }); return; }
        void runEntry(argument || workspace.entry);
        return;
      case 'test':
        if (busyRef.current) { print({ kind: 'err', text: 'Un\'esecuzione è già in corso.' }); return; }
        void runTests(argument || undefined);
        return;
      default:
        print({ kind: 'in', text }, { kind: 'err', text: `Comando sconosciuto: ${name}. Scrivi aiuto per l'elenco.` });
    }
  }

  function onTerminalKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (!history.length) return;
    event.preventDefault();
    const at = event.key === 'ArrowUp' ? Math.max(0, (historyAt ?? history.length) - 1) : (historyAt ?? history.length) + 1;
    if (at >= history.length) { setHistoryAt(null); setCommand(''); return; }
    setHistoryAt(at);
    setCommand(history[at]!);
  }

  async function submitForm(event: FormEvent) {
    event.preventDefault();
    if (!form || !active) return;
    if (form.kind === 'delete') {
      if (commit({ ...workspace, files: workspace.files.filter((file) => file.path !== active.path) })) { setActivePath(workspace.entry); setForm(null); }
      return;
    }
    if (form.kind === 'restore') {
      if (starter) { setContent(active.path, starter.content); setForm(null); }
      return;
    }
    const path = form.value.trim();
    if (!validCodePath(path)) { setProblem('Percorso non valido: usa un percorso relativo come src/util.js, senza «..», «\\» o barre iniziali.'); return; }
    if (form.kind === 'import') { await importFile(path); return; }
    if (workspace.files.some((file) => file.path === path)) { setProblem(`Esiste già un file «${path}»: scegli un altro nome.`); return; }
    if (form.kind === 'new') {
      if (commit({ ...workspace, files: [...workspace.files, { path, content: '' }] })) { setActivePath(path); setForm(null); }
      return;
    }
    const files = workspace.files.map((file) => (file.path === active.path ? { ...file, path } : file));
    if (commit({ ...workspace, files, entry: workspace.entry === active.path ? path : workspace.entry })) { setActivePath(path); setForm(null); }
  }

  /** The repository is only read: the copy becomes a new file of the exercise, never over an existing one. */
  async function importFile(path: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setImporting(true);
    setProblem(null);
    setNotice(null);
    const startPlan = planRef.current;
    const startWorkspace = workspaceRef.current;
    let file: CodeFile | null = null;
    let error = '';
    try { file = await onImport(path); } catch (caught) { error = failure(caught); } finally { busyRef.current = false; }
    if (!liveRef.current) return;
    setImporting(false);
    const now = workspaceRef.current;
    if (planRef.current !== startPlan || now !== startWorkspace || formRef.current !== form) {
      setProblem('Hai cambiato il file, il percorso o il codice. Non ho aggiunto la copia. Riprova se ti serve ancora.');
      return;
    }
    if (!file) { setProblem(`Copia non riuscita. ${error}`); return; }
    if (now.files.some((existing) => existing.path === file.path)) { setProblem(`Esiste già un file «${file.path}» nell'esercizio: rinominalo o eliminalo, poi riprova.`); return; }
    if (commit({ ...now, files: [...now.files, { ...file, repositoryPath: file.path }] })) {
      setActivePath(file.path);
      setForm(null);
      setNotice(`Copiato «${file.path}» nell'esercizio. Il repository non è stato modificato. L'esportazione dell'account includerà solo il percorso, anche se modifichi il file. Per conservarlo usa «Scarica file».`);
    }
  }

  function advance() {
    if (!stagePassed || stage >= lastStage) return;
    if (commit({ ...workspace, stage: stage + 1 })) setViewed(stage + 1);
  }

  function askDraft(draft: Ask): string {
    const parts = [draft.question.trim().slice(0, MAX_QUESTION)];
    if (current) parts.push(`Tappa ${shownStage + 1} di ${plan.stages.length}: ${current.task}`);
    if (draft.code && active) {
      const selected = selectionRef.current;
      const useSelection = selected && selected.path === active.path && selected.end > selected.start;
      // Textarea offsets use LF even for repository files with CRLF.
      const content = useSelection ? active.content.replace(/\r\n?/g, '\n') : active.content;
      const text = useSelection ? content.slice(selected.start, selected.end) : content;
      const firstLine = useSelection ? content.slice(0, selected.start).split('\n').length : 1;
      const lastLine = firstLine + text.split('\n').length - 1;
      const origin = !starter ? 'File aggiunto alla mia copia' : starter.content === active.content ? 'File iniziale non modificato' : 'File modificato rispetto al codice iniziale';
      parts.push(`${origin}: ${active.path} (righe ${firstLine}–${lastLine})\n--- inizio codice ---\n${cut(text, MAX_EXCERPT)}\n--- fine codice ---`);
    }
    if (draft.output && latest) {
      const label = latest.kind === 'test' ? `test della tappa ${latest.stage + 1}` : 'esecuzione';
      parts.push(`Ultimo risultato (${label}, ${latest.ran}):\n${outputExcerpt(latest.output)}`);
    }
    return parts.join('\n\n');
  }

  const formTitle = form?.kind === 'new' ? 'Nuovo file' : form?.kind === 'rename' ? `Rinomina ${active?.path ?? ''}` : form?.kind === 'import' ? 'Copia un file dal repository' : null;

  return (
    <section className="code-editor" aria-labelledby={`${id}-objective`} data-testid="code-editor" data-readonly={readOnly || undefined}>
      <header className="code-head">
        <div>
          <h2 id={`${id}-objective`}>{plan.objective}</h2>
          {readOnly && <p className="code-readonly" data-testid="code-editor-readonly">Sola lettura: puoi leggere ed eseguire, non modificare.</p>}
        </div>
        {plan.stages.length > 0 && (
          <nav className="code-stages" aria-label="Tappe">
            <span data-testid="code-editor-progress">Tappa {stage + 1} di {plan.stages.length}</span>
            <ol>
              {plan.stages.map((_, index) => (
                <li key={index}>
                  <button type="button" className="ghost small" data-testid={`code-editor-stage-${index}`} aria-current={index === shownStage ? 'step' : undefined}
                    data-state={index < stage ? 'done' : index === stage ? 'active' : 'locked'} disabled={index > stage}
                    aria-label={`Tappa ${index + 1}${index < stage ? ', completata' : index > stage ? ', non ancora raggiunta' : ', in corso'}`}
                    onClick={() => setViewed(index)}>{index + 1}</button>
                </li>
              ))}
            </ol>
          </nav>
        )}
      </header>

      <aside className="code-files" aria-label="File dell'esercizio">
        <ul data-testid="code-editor-files">
          {workspace.files.map((file) => (
            <li key={file.path}>
              <button type="button" className="ghost small" data-testid={`code-editor-file-${file.path}`} aria-current={file.path === active?.path ? 'true' : undefined}
                onClick={() => { setActivePath(file.path); setForm(null); }}>
                <span>{file.path}</span>{file.path === workspace.entry && <span className="badge" data-tone="accent">principale</span>}
              </button>
            </li>
          ))}
        </ul>
        <div className="code-file-actions">
          <button type="button" className="secondary small" data-testid="code-editor-new" disabled={readOnly || busy} onClick={() => { setProblem(null); setForm({ kind: 'new', value: 'nuovo.js' }); }}>Nuovo file</button>
          <button type="button" className="secondary small" data-testid="code-editor-import" disabled={readOnly || busy} onClick={() => { setProblem(null); setForm({ kind: 'import', value: '' }); }}>Copia dal repository</button>
        </div>
      </aside>

      <div className="code-main">
        {active ? (
          <>
            <div className="code-toolbar">
              <label htmlFor={`${id}-source`} className="code-path">{active.path}</label>
              <button type="button" className="ghost small" data-testid="code-editor-rename" disabled={readOnly || busy} onClick={() => { setProblem(null); setForm({ kind: 'rename', value: active.path }); }}>Rinomina</button>
              <button type="button" className="ghost small" data-testid="code-editor-make-entry" disabled={readOnly || busy || active.path === workspace.entry || !EXECUTABLE.test(active.path)}
                onClick={() => commit({ ...workspace, entry: active.path })}>Rendi principale</button>
              {starter && starter.content !== active.content && (
                <button type="button" className="ghost small" data-testid="code-editor-restore" disabled={readOnly || busy} onClick={() => setForm({ kind: 'restore' })}>Ripristina l&apos;iniziale</button>
              )}
              <button type="button" className="ghost small danger" data-testid="code-editor-delete" disabled={readOnly || busy || active.path === workspace.entry || workspace.files.length < 2}
                title={active.path === workspace.entry ? 'Il file principale non si elimina: prima rendi principale un altro file.' : undefined}
                onClick={() => setForm({ kind: 'delete' })}>Elimina</button>
            </div>
            {form && (form.kind === 'delete' || form.kind === 'restore') && (
              <form className="code-confirm" role="alertdialog" aria-labelledby={`${id}-confirm`} onSubmit={(event) => void submitForm(event)} data-testid="code-editor-confirm">
                <p id={`${id}-confirm`}>{form.kind === 'delete' ? `Eliminare «${active.path}»? Il contenuto va perso.` : `Sostituire «${active.path}» con il testo iniziale della tappa? Le tue modifiche a questo file vanno perse.`}</p>
                <div className="actions">
                  <button type="submit" className="danger solid small" data-testid="code-editor-confirm-yes" disabled={readOnly}>{form.kind === 'delete' ? 'Elimina il file' : 'Sostituisci'}</button>
                  <button type="button" className="ghost small" data-testid="code-editor-confirm-no" autoFocus onClick={() => setForm(null)}>Annulla</button>
                </div>
              </form>
            )}
            {form && formTitle && 'value' in form && (
              <form className="code-form" onSubmit={(event) => void submitForm(event)} data-testid={`code-editor-form-${form.kind}`}>
                <label htmlFor={`${id}-path`}>{formTitle}</label>
                <div>
                  <input id={`${id}-path`} value={form.value} autoFocus spellCheck={false} autoComplete="off" maxLength={200} data-testid="code-editor-path"
                    aria-describedby={problem ? `${id}-path-problem` : undefined}
                    placeholder={form.kind === 'import' ? 'percorso/nel/repository.js' : 'src/util.js'} onChange={(event) => setForm({ ...form, value: event.target.value })} />
                  <button type="submit" className="primary small" data-testid="code-editor-form-submit" disabled={busy || !form.value.trim()} aria-busy={importing}>
                    {form.kind === 'import' ? 'Copia' : form.kind === 'new' ? 'Crea' : 'Rinomina'}
                  </button>
                  <button type="button" className="ghost small" onClick={() => setForm(null)} disabled={importing}>Annulla</button>
                </div>
                {form.kind === 'import' && <small>Il file viene copiato nell&apos;esercizio; il repository resta com&apos;è.</small>}
              </form>
            )}
            {problem && <p id={`${id}-path-problem`} role="alert" className="code-problem" data-testid="code-editor-problem">{problem}</p>}
            <textarea id={`${id}-source`} ref={textRef} className="code-source" data-testid="code-editor-source" value={active.content} readOnly={readOnly}
              spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off" wrap="off" aria-describedby={`${id}-keys`}
              onChange={(event) => { setContent(active.path, event.target.value); trackCursor(event.target); }}
              onKeyDown={onEditorKey} onSelect={(event) => trackCursor(event.currentTarget)} />
            <p className="code-status" id={`${id}-keys`}>
              <span>Riga {cursor.line}, colonna {cursor.column}</span>
              <span data-testid="code-editor-tab-mode">{tabMoves || readOnly ? 'Tab passa al controllo successivo' : 'Tab rientra, Maiusc+Tab riduce'}; Ctrl+M cambia il tasto Tab; Ctrl+Invio esegue.</span>
            </p>
          </>
        ) : <p className="code-empty">Nessun file nell&apos;esercizio.</p>}
        {notice && <p role="status" data-testid="code-editor-notice">{notice}</p>}
      </div>

      <div className="code-side">
        {current && (
          <section className="code-task" aria-labelledby={`${id}-task`} data-testid="code-editor-task">
            <h3 id={`${id}-task`}>Tappa {shownStage + 1}{shownStage < stage ? ' (completata)' : ''}</h3>
            <p>{current.task}</p>
            <details data-testid="code-editor-hint"><summary>Mostra un suggerimento</summary><p>{current.hint}</p></details>
          </section>
        )}

        <div className="code-run actions">
          <button type="button" className="primary" data-testid="code-editor-run" disabled={busy} aria-busy={running === 'run'} onClick={() => void runEntry()}>Esegui</button>
          <button type="button" className="secondary" data-testid="code-editor-test" disabled={busy || !current?.tests.length} aria-busy={running === 'test'} onClick={() => void runTests()}>Verifica i test</button>
          {!ask && <button type="button" className="secondary" data-testid="code-editor-ask" disabled={readOnly || busy}
            onClick={() => setAsk({ question: '', code: true, output: !!latest })}>Chiedi al Tutor</button>}
          {running && <span role="status" className="code-running" data-testid="code-editor-running">{running === 'run' ? 'Esecuzione in corso…' : 'Test in corso…'}</span>}
        </div>
        {ask && <section className="code-ask" aria-labelledby={`${id}-ask`}>
            <form onSubmit={(event) => { event.preventDefault(); if (ask.question.trim()) { onFeedback(askDraft(ask)); setAsk(null); } }} data-testid="code-editor-ask-form">
              <label id={`${id}-ask`} htmlFor={`${id}-question`}>Domanda per il Tutor</label>
              <textarea id={`${id}-question`} data-testid="code-editor-ask-question" value={ask.question} maxLength={MAX_QUESTION} autoFocus required
                onChange={(event) => setAsk({ ...ask, question: event.target.value })} />
              <label><input type="checkbox" checked={ask.code} data-testid="code-editor-ask-code" onChange={(event) => setAsk({ ...ask, code: event.target.checked })} />
                Includi {selectionRef.current?.path === active?.path && (selectionRef.current?.end ?? 0) > (selectionRef.current?.start ?? 0) ? 'il codice selezionato' : `il file ${active?.path ?? ''}`} (al massimo {MAX_EXCERPT} caratteri)</label>
              <label><input type="checkbox" checked={ask.output} disabled={!latest} data-testid="code-editor-ask-output" onChange={(event) => setAsk({ ...ask, output: event.target.checked })} />Includi un riassunto dell&apos;ultimo risultato</label>
              <small>Prima dell&apos;invio vedrai il messaggio completo.</small>
              <div className="actions">
                <button type="submit" className="primary small" data-testid="code-editor-ask-submit" disabled={!ask.question.trim()}>Prepara il messaggio</button>
                <button type="button" className="ghost small" onClick={() => setAsk(null)}>Annulla</button>
              </div>
            </form>

        </section>}
        {current && current.tests.length > 0 && (
          <section aria-labelledby={`${id}-tests`} className="code-tests">
            <h3 id={`${id}-tests`}>Test{test ? ` · ${test.output.results.filter((result) => result.passed).length} di ${current.tests.length} superati` : ''}</h3>
            <ul data-testid="code-editor-tests">
              {current.tests.map((spec) => {
                const result = resultOf(spec.name);
                const state = !result ? 'pending' : result.passed ? 'passed' : 'failed';
                return (
                  <li key={spec.name} data-state={state} data-testid={`code-editor-test-${spec.name}`}>
                    <details open={state === 'failed'}>
                      <summary>
                        <span>{spec.name}</span>
                        <span className="badge" data-tone={state === 'passed' ? 'success' : state === 'failed' ? 'danger' : undefined}>{state === 'passed' ? 'Superato' : state === 'failed' ? 'Non superato' : 'Da eseguire'}</span>
                      </summary>
                      {result?.error && <p className="code-diagnostic">{result.error}</p>}
                      <pre className="code-pre">{spec.source}</pre>
                    </details>
                  </li>
                );
              })}
            </ul>
            {shownStage === stage && stagePassed && (stage < lastStage
              ? <button type="button" className="primary" data-testid="code-editor-advance" disabled={readOnly} onClick={advance}>Vai alla tappa {stage + 2}</button>
              : <p role="status" data-testid="code-editor-complete">Tutti i test dell&apos;ultima tappa sono superati.</p>)}
            {shownStage < stage && <button type="button" className="ghost small" onClick={() => setViewed(stage)}>Torna alla tappa {stage + 1}</button>}
          </section>
        )}

        <section aria-labelledby={`${id}-output`} className="code-output" data-testid="code-editor-output">
          <h3 id={`${id}-output`}>Output{run && run.ran !== run.entry ? ` di ${run.ran}` : ''}</h3>
          {stale && <p className="code-stale" data-testid="code-editor-stale">Il codice è cambiato: esegui di nuovo per vedere i risultati aggiornati.</p>}
          {run ? (
            <>
              <pre className="code-pre" data-testid="code-editor-log">{tail(run.output.log, MAX_SHOWN_LOG) || '(nessun output)'}</pre>
              {run.output.error && <p className="code-diagnostic" data-testid="code-editor-error">{run.output.error}</p>}
            </>
          ) : !stale && <p className="code-empty">Premi Esegui per vedere che cosa stampa il programma.</p>}
        </section>

        <section aria-labelledby={`${id}-terminal`} className="code-terminal">
          <h3 id={`${id}-terminal`}>Terminale</h3>
          <pre ref={terminalRef} className="code-pre" data-testid="code-editor-terminal-log" aria-live="polite">
            {terminal.map((line, index) => <span key={index} data-kind={line.kind}>{line.kind === 'in' ? `$ ${line.text}` : line.text}{'\n'}</span>)}
          </pre>
          <form onSubmit={onTerminal}>
            <label htmlFor={`${id}-command`} className="visually-hidden">Comando del terminale</label>
            <span aria-hidden="true">$</span>
            <input id={`${id}-command`} data-testid="code-editor-terminal-input" value={command} spellCheck={false} autoCapitalize="off" autoComplete="off" maxLength={300}
              placeholder="aiuto" onChange={(event) => setCommand(event.target.value)} onKeyDown={onTerminalKey} />
          </form>
        </section>

      </div>
    </section>
  );
}
