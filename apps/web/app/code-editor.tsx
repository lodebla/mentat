'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { CodeFile, CodeOutput, CodeRun, CodeWorkspace, CodingPlan } from '@mentat/contract';
import { codingFilesProblem, validCodePath } from '../../../packages/contract/src/coding';

type Finished = { order: number; output: CodeOutput };
type Checked = Finished & { only: string | undefined };
type Printed = Finished & { file: string; prediction: string };
const stageLabels = {
  locked: 'non ancora raggiunta', pending: 'da verificare', checking: 'verifica in corso',
  partial: 'verifica parziale', failed: 'test non superati', done: 'test superati',
};
type Form = { kind: 'new' | 'rename' | 'import'; value: string } | { kind: 'delete' } | { kind: 'restore' };
type Line = { kind: 'in' | 'out' | 'err'; text: string };
type Reference = {
  stage: number;
  source: string;
  excerpt: string;
  result: { label: string; output: CodeOutput } | undefined;
};
type Ask = { question: string; code: boolean; output: boolean; reference: Reference | null };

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

const clamp = (value: number, max: number) => Math.min(Math.max(0, Number.isInteger(value) ? value : 0), Math.max(0, max));
const prefix = (text: string, max: number, start = 0) => text.slice(start, start + max).replace(/[\uD800-\uDBFF]$/, '');
const cut = (text: string, max: number) => (text.length > max ? `${prefix(text, max)}\n… (troncato)` : text);
const tail = (text: string, max: number) => (text.length > max ? `… (troncato)\n${text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '')}` : text);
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

function lineAt(text: string, offset: number) {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text[i] === '\n') line++;
  return line;
}

/** Selection offsets refer to the textarea's LF text, not the original file's CRLF. */
function codeExcerpt(editor: HTMLTextAreaElement, file: CodeFile, starter: CodeFile | undefined) {
  const { value, selectionStart, selectionEnd } = editor;
  const selected = selectionStart !== selectionEnd;
  const start = selected ? selectionStart : 0;
  const end = selected ? selectionEnd : value.length;
  const text = prefix(value, Math.min(end - start, MAX_EXCERPT), start);
  const clipped = end - start > text.length;
  const first = lineAt(value, start);
  const last = first + lineAt(text, text.length - 1) - 1;
  const location = `${file.path} (righe ${first}–${last})`;
  const origin = !starter ? 'File aggiunto alla mia copia' : starter.content === file.content ? 'File iniziale non modificato' : 'File modificato rispetto al codice iniziale';
  return {
    selected,
    source: `${selected ? 'Selezione' : 'File'}: ${location}${clipped ? ` · estratto di massimo ${MAX_EXCERPT} caratteri` : ''}`,
    excerpt: `${origin}: ${location}\n--- inizio codice ---\n${text}${clipped ? '\n… (troncato)' : ''}\n--- fine codice ---`,
  };
}

/**
 * The coding exercise: the learner's private copy of the files, the Tutor's stages with their readable tests, the output of the
 * sandboxed runs and a small terminal over the same runner. Every change goes through `onChange` with the version untouched; a
 * run or a copy that comes back after the code changed is discarded, never applied to the wrong files.
 */
export function CodeEditor({ plan, workspace, dirty, readOnly, onChange, onRun, onFeedback, onImport }: {
  plan: CodingPlan;
  workspace: CodeWorkspace;
  dirty: boolean;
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
  const [running, setRunning] = useState<'run' | number | null>(null);
  const [importing, setImporting] = useState(false);
  const [lastRun, setLastRun] = useState<Printed | 'stale' | null>(null);
  const [tested, setTested] = useState<Partial<Record<number, Checked>>>();
  const [prediction, setPrediction] = useState('');
  const order = useRef(0);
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

  const run = running === 'run' || lastRun === 'stale' ? null : lastRun;
  const test = running === shownStage ? undefined : tested?.[shownStage];
  const noVerdict = test && !test.output.results.length;
  const current = plan.stages[shownStage];
  const resultOf = (name: string) => test?.output.results.find((result) => result.name === name);
  function stageState(index: number) {
    if (index > stage) return 'locked';
    if (running === index) return 'checking';
    const results = tested?.[index]?.output.results;
    if (!results?.length) return 'pending';
    if (results.some((result) => !result.passed)) return 'failed';
    return plan.stages[index]!.tests.every((spec) => results.some((result) => result.name === spec.name)) ? 'done' : 'partial';
  }
  const stagePassed = shownStage === stage && stageState(stage) === 'done';
  const review = stagePassed && stage === lastStage ? plan.stages.findIndex((_, index) => stageState(index) !== 'done') : -1;
  const starter = active ? plan.files.find((file) => file.path === active.path) : undefined;
  const busy = running !== null || importing;
  const reference = ask?.reference;
  const canPreview = !busy && !readOnly && !!reference && !!ask?.question.trim();

  const print = (...lines: Line[]) => setTerminal((previous) => [...previous, ...lines].slice(-MAX_TERMINAL_LINES));

  /** The single way out: refused in read-only mode, and refused when it would make valid files invalid. */
  function commit(next: Omit<CodeWorkspace, 'version'>): boolean {
    const base = workspaceRef.current;
    if (readOnlyRef.current) { setProblem('L\'esercizio è in sola lettura: le modifiche non vengono salvate.'); return false; }
    const nextProblem = codingFilesProblem(next.files, next.entry);
    if (nextProblem && !codingFilesProblem(base.files, base.entry)) { setProblem(nextProblem); return false; }
    setProblem(null);
    setNotice(null);
    // Files are replaced on edit. Saving a version or reaching another stage preserves their identity.
    if (next.files !== base.files || next.entry !== base.entry) {
      setTested(undefined);
      setLastRun((previous) => previous ? 'stale' : null);
      setPrediction('');
      setAsk((draft) => draft?.reference ? { ...draft, reference: null, code: false, output: false } : draft);
    }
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
  }

  async function execute(input: CodeRun, command: string) {
    if (busyRef.current) { print({ kind: 'err', text: 'Un’esecuzione è già in corso.' }); return; }
    print({ kind: 'in', text: command });
    const runProblem = codingFilesProblem(input.files, input.entry);
    if (runProblem) { setProblem(runProblem); print({ kind: 'err', text: runProblem }); return; }
    const testing = input.tests.length > 0;
    busyRef.current = true;
    setRunning(testing ? shownStage : 'run');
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
    if (!liveRef.current) return;
    setRunning(null);
    const now = workspaceRef.current;
    if (planRef.current !== startPlan || now.entry !== entry || now.files !== input.files) {
      const message = 'Il codice è cambiato durante l\'esecuzione: risultato scartato. Esegui di nuovo.';
      setNotice(message);
      print({ kind: 'err', text: message });
      return;
    }
    const finished = { order: ++order.current, output };
    if (testing) {
      // Each attempt replaces one stage. Separate runs of individual cases never add up to a suite.
      const only = input.tests.length === 1 ? input.tests[0]!.name : undefined;
      setTested((previous) => ({ ...previous, [shownStage]: { ...finished, only } }));
    } else {
      const main = input.entry === entry;
      setLastRun({ ...finished, file: input.entry, prediction: main ? prediction.trim() : '' });
      if (main) setPrediction('');
    }
    print(...outputLines(output));
  }

  function runEntry(file = workspace.entry) {
    return execute({ entry: file, files: workspace.files, tests: [] }, `run ${file}`);
  }

  function runTests(only?: string) {
    const tests = only ? current?.tests.filter((spec) => spec.name === only) : current?.tests;
    const command = `${only ? `test ${only}` : 'test'} · tappa ${shownStage + 1}`;
    if (!tests?.length) {
      print({ kind: 'in', text: command }, { kind: 'err', text: only ? `Nessun test si chiama «${only}» in questa tappa.` : 'Questa tappa non ha test.' });
      return;
    }
    return execute({ entry: workspace.entry, files: workspace.files, tests }, command);
  }

  function onTerminal(event: FormEvent) {
    event.preventDefault();
    const text = command.trim();
    setCommand('');
    setHistoryAt(null);
    if (!text) return;
    setHistory((previous) => [...previous.slice(-49), text]);
    const name = text.split(/\s/, 1)[0]!;
    const argument = text.slice(name.length).trimStart();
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
        void runEntry(argument || workspace.entry);
        return;
      case 'test':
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
    if (busyRef.current || !stagePassed || stage >= lastStage) return;
    if (commit({ ...workspace, stage: stage + 1 })) setViewed(stage + 1);
  }

  function startQuestion(question: string) {
    if (!active || !textRef.current) return;
    const { selected, source, excerpt } = codeExcerpt(textRef.current, active, starter);
    // Keep only the result offered here, never the prediction or a later run.
    const result = test && (!run || test.order > run.order)
      ? { label: `Test della tappa ${shownStage + 1} · ${workspace.entry}${test.only ? ` · ${test.only}` : ''}`, output: test.output }
      : run ? { label: `Esecuzione di ${run.file}`, output: run.output } : undefined;
    setAsk({ question, code: selected, output: false, reference: { stage: shownStage, source, excerpt, result } });
  }

  function previewQuestion(event: FormEvent) {
    event.preventDefault();
    if (!canPreview) return;
    const { stage, excerpt, result } = reference;
    const parts = [ask.question.trim(), `Tappa ${stage + 1} di ${plan.stages.length}: ${plan.stages[stage]!.task}`];
    if (ask.code || ask.output) {
      parts.push(`Copia privata: ${dirty ? 'modifiche locali sulla ' : ''}versione ${workspace.version} al momento della domanda.`);
    }
    if (ask.code) parts.push(excerpt);
    if (ask.output && result) parts.push(`${result.label}:\n${outputExcerpt(result.output)}`);
    onFeedback(parts.join('\n\n'));
    setAsk(null);
  }

  const formTitle = form?.kind === 'new' ? 'Nuovo file' : form?.kind === 'rename' ? `Rinomina ${active?.path ?? ''}` : form?.kind === 'import' ? 'Copia un file dal repository' : null;

  return (
    <section className="code-editor" aria-labelledby={`${id}-objective`} data-testid="code-editor" data-readonly={readOnly || undefined}>
      <header className="code-head">
        <div>
          <h2 id={`${id}-objective`}>{plan.objective}</h2>
          <p className="code-practice" data-testid="code-editor-practice">Esercitazione senza voto. I risultati valgono solo per il codice attuale.</p>
          {readOnly && <p className="code-readonly" data-testid="code-editor-readonly">Sola lettura: puoi leggere ed eseguire, non modificare.</p>}
        </div>
        {plan.stages.length > 0 && (
          <nav className="code-stages" aria-label="Tappe">
            <span data-testid="code-editor-progress">Tappa {shownStage + 1} di {plan.stages.length}</span>
            <ol>
              {plan.stages.map((_, index) => {
                const state = stageState(index);
                return <li key={index}>
                  <button type="button" className="ghost small" data-testid={`code-editor-stage-${index}`} aria-current={index === shownStage ? 'step' : undefined}
                    data-state={state} disabled={index > stage} aria-label={`Tappa ${index + 1}, ${stageLabels[state]}`}
                    onClick={() => setViewed(index)}>{index + 1}</button>
                </li>;
              })}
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
            <textarea key={active.path} id={`${id}-source`} ref={textRef} className="code-source" data-testid="code-editor-source" value={active.content} readOnly={readOnly}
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
            <h3 id={`${id}-task`}>Tappa {shownStage + 1}</h3>
            <p>{current.task}</p>
            <details key={shownStage} data-testid="code-editor-hint"><summary>Mostra un suggerimento</summary><p>{current.hint}</p></details>
          </section>
        )}

        <details className="code-predict" data-testid="code-editor-predict">
          <summary>Prevedi l’output (facoltativo)</summary>
          <label htmlFor={`${id}-prediction`}>Che cosa stamperà {workspace.entry} e perché?</label>
          <textarea id={`${id}-prediction`} data-testid="code-editor-prediction" rows={2} maxLength={240} value={prediction}
            autoComplete="off" spellCheck={false} disabled={busy} aria-describedby={`${id}-privacy`} onChange={(event) => setPrediction(event.target.value)} />
          <small id={`${id}-privacy`}>Resta solo qui. Se cambi il codice, la previsione si cancella.</small>
        </details>
        <div className="code-run actions">
          <button type="button" className="primary" data-testid="code-editor-run" disabled={busy} aria-busy={running === 'run'} onClick={() => void runEntry()}>Esegui</button>
          <button type="button" className="secondary" data-testid="code-editor-test" disabled={busy || !current?.tests.length} aria-busy={typeof running === 'number'} onClick={() => void runTests()}>Verifica i test</button>
          {!ask && <button type="button" className="secondary" data-testid="code-editor-ask" disabled={readOnly || busy}
            onClick={() => startQuestion('')}>Chiedi al Tutor</button>}
          {running !== null && <span role="status" className="code-running" data-testid="code-editor-running">{running === 'run' ? 'Esecuzione in corso…' : `Verifica della tappa ${running + 1} in corso…`}</span>}
        </div>
        {ask && <section className="code-ask" aria-labelledby={`${id}-ask`}>
          <form onSubmit={previewQuestion} data-testid="code-editor-ask-form">
            <label id={`${id}-ask`} htmlFor={`${id}-question`}>Domanda per il Tutor</label>
            <small id={`${id}-cue`}>Quale riga ti sorprende? Cosa ti aspettavi?</small>
            <textarea id={`${id}-question`} data-testid="code-editor-ask-question" value={ask.question} maxLength={MAX_QUESTION} autoFocus required
              aria-describedby={`${id}-cue`} onChange={(event) => setAsk({ ...ask, question: event.target.value })} />
            {reference ? <>
              <strong>Tappa {reference.stage + 1}</strong>
              <label><input type="checkbox" checked={ask.code} data-testid="code-editor-ask-code"
                onChange={(event) => setAsk({ ...ask, code: event.target.checked })} />
                <span>{reference.source}</span></label>
              <label><input type="checkbox" checked={ask.output} disabled={!reference.result} data-testid="code-editor-ask-output"
                onChange={(event) => setAsk({ ...ask, output: event.target.checked })} />
                <span>{reference.result?.label ?? 'Nessun risultato da includere'}</span></label>
            </> : <p role="status" className="code-stale">Il codice è cambiato. Seleziona le righe che ti interessano e aggiorna il riferimento.</p>}
            <button type="button" className="ghost small" data-testid="code-editor-ask-refresh" disabled={busy || readOnly}
              onClick={() => startQuestion(ask.question)}>Aggiorna riferimento</button>
            <small>Potrai modificare la bozza prima di aggiungerla alla chat.</small>
            <div className="actions">
              <button type="submit" className="primary small" data-testid="code-editor-ask-submit" disabled={!canPreview}>Prepara il messaggio</button>
              <button type="button" className="ghost small" onClick={() => setAsk(null)}>Annulla</button>
            </div>
          </form>
        </section>}
        {current && current.tests.length > 0 && (
          <section aria-labelledby={`${id}-tests`} className="code-tests">
            <h3 id={`${id}-tests`} aria-live="polite">Test{noVerdict ? ' non eseguiti' : test ? ` · ${test.output.results.filter((result) => result.passed).length} di ${current.tests.length} superati` : ''}</h3>
            {noVerdict && <p role="alert" className="code-diagnostic">{test.output.error}</p>}
            <ul data-testid="code-editor-tests">
              {current.tests.map((spec) => {
                const result = resultOf(spec.name);
                const state = !result ? 'pending' : result.passed ? 'passed' : 'failed';
                return (
                  <li key={`${shownStage}:${spec.name}`} data-state={state} data-testid={`code-editor-test-${spec.name}`}>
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
            {stagePassed && stage < lastStage && (
              <button type="button" className="primary" data-testid="code-editor-advance" disabled={readOnly || busy} onClick={advance}>Vai alla tappa {stage + 2}</button>
            )}
            {stagePassed && stage === lastStage && (review < 0
              ? <p role="status" data-testid="code-editor-complete">{lastStage === 0 ? 'Tutti i test superati.' : `Test superati in tutte le ${plan.stages.length} tappe.`}</p>
              : <>
                  <p role="status">Tappa {review + 1}: {stageState(review) === 'failed' ? 'un test non è passato.' : 'manca una verifica completa su questo codice.'}</p>
                  <button type="button" className="secondary small" data-testid="code-editor-review" onClick={() => setViewed(review)}>Rivedi la tappa {review + 1}</button>
                </>)}
            {shownStage < stage && <button type="button" className="ghost small" onClick={() => setViewed(stage)}>Torna alla tappa {stage + 1}</button>}
          </section>
        )}

        <section aria-labelledby={`${id}-output`} className="code-output" data-testid="code-editor-output">
          <h3 id={`${id}-output`}>Output{run ? ` di ${run.file}` : ''}</h3>
          {lastRun === 'stale' && running !== 'run' && <p className="code-stale" data-testid="code-editor-stale">Il codice è cambiato. Premi Esegui per aggiornare l’output.</p>}
          {run ? (
            <>
              {run.prediction && <>
                <p>La tua previsione</p>
                <pre className="code-pre" data-testid="code-editor-expected">{run.prediction}</pre>
                <p>Risultato effettivo</p>
              </>}
              <pre className="code-pre" data-testid="code-editor-log">{tail(run.output.log, MAX_SHOWN_LOG) || '(nessun output)'}</pre>
              {run.output.error && <p className="code-diagnostic" data-testid="code-editor-error">{run.output.error}</p>}
              {run.prediction && !run.output.error && <p>Quale riga spiega il risultato?</p>}
            </>
          ) : !lastRun && running !== 'run' && <p className="code-empty">Premi Esegui per vedere che cosa stampa il programma.</p>}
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
