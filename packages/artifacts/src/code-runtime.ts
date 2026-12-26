import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule, VmCallResult } from 'quickjs-emscripten-core';
import { boundedQuickJS } from './bounded-quickjs';
import { isModule, testBody } from './code-syntax';
import { codingFilesProblem, type CodeOutput, type CodeRun } from '../../contract/src/coding';

const TOTAL_MS = 2400;
const HEAP_BYTES = 32 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const MAX_LOG = 16_000;
const MAX_ERROR = 600;
const MAX_TESTS = 6;
const JOB_BATCH = 256;
const TRUNCATED = '\n… output troncato: superato il limite di 16 000 caratteri';
const TIMEOUT = 'Tempo esaurito: il programma non è terminato in tempo (ciclo infinito o lavoro senza fine?).';
const PENDING = 'Lavoro asincrono non concluso: una promessa è rimasta in attesa e non si risolverà mai.';
const NO_ASSERT = 'Il test non ha chiamato assert: nessuna verifica eseguita.';
const EXECUTABLE = /\.(?:js|mjs|cjs|json)$/;
const MAIN = '<main>';
const UNRESOLVED = '\u0001';

/**
 * Guest prelude, evaluated in every fresh VM. Host functions take and return strings only; formatting, error description
 * and the CommonJS loader run in the guest, under the execution budget.
 */
const PRELUDE = String.raw`(function (write, kind, resolve, compile, read, pass, fail, tested) {
  'use strict';
  const LIMIT = ${MAX_LOG};
  const cache = new Map();
  const dirname = (path) => { const at = path.lastIndexOf('/'); return at < 0 ? '' : path.slice(0, at); };
  const where = (stack) => {
    for (const line of String(stack).split('\n')) {
      const found = /at (?:.*\()?([^\s()<>]+?):(\d+):\d+\)?\s*$/.exec(line);
      if (found) return found[1] === 'test' ? 'riga ' + found[2] + ' del test' : found[1] + ', riga ' + found[2];
    }
    return '';
  };
  const describe = (error) => {
    try {
      if (error instanceof Error) {
        const place = where(error.stack);
        const head = error.name === 'AssertionError' ? 'Asserzione non riuscita: ' + String(error.message) : String(error.name) + ': ' + String(error.message);
        return place ? head + ' (' + place + ')' : head;
      }
      return 'Valore lanciato: ' + show(error, 1, []);
    } catch (_) { return 'Errore non descrivibile'; }
  };
  const show = (value, depth, seen) => {
    if (typeof value === 'string') return depth ? JSON.stringify(value) : value;
    if (typeof value === 'function') return '[Function ' + (value.name || 'anonima') + ']';
    if (typeof value === 'bigint') return value + 'n';
    if (typeof value === 'symbol') return value.toString();
    if (value === null || typeof value !== 'object') return String(value);
    if (value instanceof Error) return describe(value);
    if (seen.includes(value)) return '[Circolare]';
    if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]';
    seen.push(value);
    try {
      if (Array.isArray(value)) {
        const items = value.slice(0, 100).map((item) => show(item, depth + 1, seen));
        if (value.length > 100) items.push('… altri ' + (value.length - 100));
        return items.length ? '[ ' + items.join(', ') + ' ]' : '[]';
      }
      if (value instanceof Map) return 'Map(' + value.size + ') { ' + [...value].slice(0, 100).map(([k, v]) => show(k, depth + 1, seen) + ' => ' + show(v, depth + 1, seen)).join(', ') + ' }';
      if (value instanceof Set) return 'Set(' + value.size + ') { ' + [...value].slice(0, 100).map((v) => show(v, depth + 1, seen)).join(', ') + ' }';
      if (value instanceof Promise) return 'Promise { … }';
      const keys = Object.keys(value);
      const items = keys.slice(0, 100).map((key) => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)) + ': ' + show(value[key], depth + 1, seen));
      if (keys.length > 100) items.push('… altre ' + (keys.length - 100));
      return items.length ? '{ ' + items.join(', ') + ' }' : '{}';
    } finally { seen.pop(); }
  };
  const print = (...values) => {
    const line = values.map((value) => show(value, 0, [])).join(' ');
    write(line.length > LIMIT ? line.slice(0, LIMIT) : line);
  };
  const load = (path) => {
    const cached = cache.get(path);
    if (cached) return cached.exports;
    const type = kind(path);
    if (type === 'esm') throw new Error('require() non può caricare ' + path + ': è un modulo ES, usa import');
    const module = { exports: {}, id: path, filename: path, loaded: false };
    cache.set(path, module);
    try {
      if (type === 'json') {
        try { module.exports = JSON.parse(read(path)); } catch (error) { throw new SyntaxError('JSON non valido in ' + path + ': ' + error.message); }
      } else {
        const dir = dirname(path);
        compile(path).call(module.exports, module.exports, requireFrom(dir), module, path, dir);
      }
    } catch (error) { cache.delete(path); throw error; }
    module.loaded = true;
    return module.exports;
  };
  const requireFrom = (dir) => function require(specifier) {
    if (typeof specifier !== 'string') throw new TypeError('require() vuole un percorso tra virgolette, per esempio require("./util.js")');
    return load(resolve(dir, specifier));
  };
  const fixed = (name, value) => Object.defineProperty(globalThis, name, { value, writable: false, enumerable: false, configurable: false });
  fixed('console', Object.freeze({ log: print, info: print, debug: print, warn: print, error: print }));
  fixed('__mentat_load', load);
  if (tested) {
    fixed('require', requireFrom(''));
    function assert(condition, message) {
      const promise = condition instanceof PromiseClass;
      if (condition && !promise) { pass(); return; }
      const text = promise ? 'Hai passato una Promise: verifica il valore risolto con .then().' :
        message === undefined ? 'la condizione è falsa' : show(message, 0, []).slice(0, 300);
      fail(text);
      const error = new Error(text);
      error.name = 'AssertionError';
      throw error;
    }
    // This function stays on a handle held by the runner. The module cannot call assert
    // during initialization, or supply assertions on behalf of a test that calls entry().
    const all = Promise.all.bind(Promise);
    const PromiseClass = Promise;
    describe.test = async function (body) {
      let discarded = [];
      body(assert, value => {
        if (value instanceof PromiseClass) discarded.push(value);
        return value;
      });
      while (discarded.length) {
        const batch = discarded;
        discarded = [];
        await all(batch);
      }
    };
  }
  return describe;
})`;

let quickjs: Promise<QuickJSWASMModule> | undefined;

const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const dirname = (path: string): string => { const at = path.lastIndexOf('/'); return at < 0 ? '' : path.slice(0, at); };
const friendly = (text: string): string => text
  .replace(/^InternalError: out of memory/, `Memoria esaurita: il programma ha superato il limite di ${HEAP_BYTES / 1024 / 1024} MiB`)
  .replace(/^InternalError: stack overflow/, 'Ricorsione troppo profonda: lo stack è esaurito');

class Refusal extends Error {}
const refuse = (message: string): never => { throw new Refusal(message); };

/** Exercise files by path, with module resolution confined to the virtual root. */
class Files {
  private readonly files: ReadonlyMap<string, string>;
  private readonly modules = new Map<string, boolean>();
  constructor(files: CodeRun['files']) { this.files = new Map(files.map((file) => [file.path, file.content])); }

  read(path: string): string {
    const content = this.files.get(path);
    if (content === undefined || !EXECUTABLE.test(path)) refuse(`Modulo non trovato: ${clip(path, 200)}`);
    return content!;
  }

  kind(path: string): 'esm' | 'cjs' | 'json' {
    const content = this.read(path);
    if (path.endsWith('.json')) return 'json';
    if (path.endsWith('.mjs')) return 'esm';
    if (path.endsWith('.cjs')) return 'cjs';
    let esm = this.modules.get(path);
    if (esm === undefined) { esm = isModule(content); this.modules.set(path, esm); }
    return esm ? 'esm' : 'cjs';
  }

  resolve(dir: string, specifier: string): string {
    const shown = clip(specifier, 120);
    if (!/^\.\.?(?:\/|$)/.test(specifier)) {
      if (/^[a-z][a-z\d+.-]*:/i.test(specifier)) refuse(`Import non disponibile: «${shown}». URL, file esterni e moduli integrati non si possono caricare.`);
      if (specifier.startsWith('/')) refuse(`Usa un percorso relativo (./ o ../) invece di «${shown}».`);
      refuse(`Pacchetto non disponibile: «${shown}». Qui si caricano solo i file dell'esercizio, con un percorso relativo come "./util.js".`);
    }
    const segments = dir === '' ? [] : dir.split('/');
    for (const part of specifier.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') { if (segments.length === 0) refuse(`Il percorso «${shown}» esce dalla cartella dell'esercizio.`); segments.pop(); } else segments.push(part);
    }
    const base = segments.join('/');
    if (base !== '' && this.files.has(base)) {
      if (!EXECUTABLE.test(base)) refuse(`«${clip(base, 200)}» non è eseguibile: si caricano solo file .js, .mjs, .cjs e .json.`);
      return base;
    }
    const prefix = base === '' ? '' : `${base}/`;
    const candidates = base === '' ? [] : ['.js', '.mjs', '.cjs', '.json'].map((extension) => base + extension);
    for (const candidate of [...candidates, ...['index.js', 'index.mjs', 'index.cjs', 'index.json'].map((name) => prefix + name)]) {
      if (this.files.has(candidate)) return candidate;
    }
    return refuse(`Modulo non trovato: «${shown}»${dir === '' ? '' : ` (cercato da ${clip(dir, 120)})`}.`);
  }
}

type VmOutcome = { failure?: string; step?: number; timedOut: boolean; passes: number; assertion?: string };

/**
 * One fresh runtime and context: runs `steps` in order within `budget` ms, stops at the first failure and always frees the VM.
 * `step` is the index of the step that failed.
 */
async function inVm(files: Files, budget: number, tested: boolean, write: (line: string) => void, steps: readonly ((context: QuickJSContext) => VmCallResult<QuickJSHandle>)[]): Promise<VmOutcome> {
  const module = await (quickjs ??= boundedQuickJS(HEAP_BYTES));
  const outcome: VmOutcome = { timedOut: false, passes: 0 };
  let interrupted = false;
  let deadline = Number.POSITIVE_INFINITY;
  let runtime: QuickJSRuntime | undefined;
  let context: QuickJSContext | undefined;
  let describe: QuickJSHandle | undefined;
  let broken = false;
  try {
    runtime = module.newRuntime();
    runtime.setMemoryLimit(HEAP_BYTES);
    runtime.setMaxStackSize(STACK_BYTES);
    runtime.setInterruptHandler(() => (interrupted ||= performance.now() > deadline));
    runtime.setModuleLoader(
      (name) => {
        if (name.startsWith(UNRESOLVED)) return { error: new Error(name.slice(UNRESOLVED.length)) };
        try {
          const kind = files.kind(name);
          return kind === 'esm' ? files.read(name) : `export default globalThis.__mentat_load(${JSON.stringify(name)});`;
        } catch (error) { return { error: error instanceof Error ? error : new Error('Modulo non caricabile') }; }
      },
      (base, requested) => {
        // A normalizer failure does not reach the guest: the loader reports it under a name no exercise path can have.
        try { return files.resolve(dirname(base), requested); } catch (error) { return UNRESOLVED + (error instanceof Error ? error.message : 'Modulo non trovato'); }
      },
    );
    const vm = context = runtime.newContext();
    const live = runtime;

    const text = (handle: QuickJSHandle | undefined): string => handle !== undefined && vm.typeof(handle) === 'string' ? vm.getString(handle) : refuse('Argomento non valido');
    const host = (name: string, body: (...args: string[]) => string | void | VmCallResult<QuickJSHandle>): QuickJSHandle => vm.newFunction(name, (...handles) => {
      const result = body(...handles.map(text));
      return typeof result === 'string' ? vm.newString(result) : result;
    });
    const functions = [
      host('write', (line) => { write(line); }),
      host('kind', (path) => files.kind(path)),
      host('resolve', (dir, specifier) => files.resolve(dir, specifier)),
      host('compile', (path) => vm.evalCode(`(function (exports, require, module, __filename, __dirname) {${files.read(path)}\n})`, path, { type: 'global' })),
      host('read', (path) => files.read(path)),
      host('pass', () => { outcome.passes += 1; }),
      host('fail', (message) => { outcome.assertion ??= message; }),
      tested ? vm.true : vm.false,
    ];
    try {
      const prelude = vm.unwrapResult(vm.evalCode(PRELUDE, '<mentat>', { type: 'global' }));
      try { describe = vm.unwrapResult(vm.callFunction(prelude, vm.undefined, ...functions)); } finally { prelude.dispose(); }
    } finally { for (const handle of functions) handle.dispose(); }

    const explain = (error: QuickJSHandle): string => {
      try {
        if (interrupted) return TIMEOUT;
        const described = vm.callFunction(describe!, vm.undefined, error);
        if (described.error) { described.error.dispose(); return interrupted ? TIMEOUT : 'Errore non descrivibile'; }
        const message = vm.typeof(described.value) === 'string' ? vm.getString(described.value) : 'Errore non descrivibile';
        described.value.dispose();
        return clip(friendly(message), MAX_ERROR);
      } finally { error.dispose(); }
    };
    const settle = (result: VmCallResult<QuickJSHandle>): string | undefined => {
      if (result.error) return explain(result.error);
      const value = result.value;
      try {
        while (live.hasPendingJob()) {
          if (interrupted || performance.now() > deadline) { interrupted = true; return TIMEOUT; }
          const done = live.executePendingJobs(JOB_BATCH);
          if (done.error) return explain(done.error);
        }
        if (interrupted) return TIMEOUT;
        const state = vm.getPromiseState(value);
        if (state.type === 'pending') return PENDING;
        if (state.type === 'rejected') return explain(state.error);
        if (!state.notAPromise) state.value.dispose();
        return undefined;
      } finally { value.dispose(); }
    };

    // The prelude above is fixed host code; the learner's budget starts with the first step.
    deadline = performance.now() + budget;
    for (const [index, step] of steps.entries()) {
      outcome.step = index;
      const evaluated = step(vm);
      if (index === 0 || evaluated.error) outcome.failure = settle(evaluated);
      else {
        const runTest = vm.getProp(describe, 'test');
        try { outcome.failure = settle(vm.callFunction(runTest, vm.undefined, evaluated.value)); }
        finally { runTest.dispose(); evaluated.value.dispose(); }
      }
      if (outcome.failure !== undefined) break;
    }
  } catch (error) {
    // The host stack or the WASM instance gave out mid-call: its state is unknown, so the instance is dropped, never reused.
    broken = true;
    outcome.failure = error instanceof RangeError ? 'Ricorsione troppo profonda: lo stack è esaurito' : error instanceof Refusal ? error.message : 'Errore interno dell\'interprete: esecuzione interrotta';
  } finally {
    outcome.timedOut = interrupted;
    if (broken) quickjs = undefined;
    else {
      // A runtime that cannot be freed cleanly aborts the WASM instance: the next run starts a new one.
      try { describe?.dispose(); context?.dispose(); runtime?.dispose(); } catch { quickjs = undefined; }
    }
  }
  return outcome;
}

/**
 * Runs learner JavaScript in a fresh bounded QuickJS VM per execution. With no tests the entry runs once; otherwise each test
 * runs in its own VM where `entry`, `require` and `assert` are globals. Never throws: problems come back as `error`.
 */
export async function runCode(input: CodeRun): Promise<CodeOutput> {
  const end = performance.now() + TOTAL_MS;
  let log = '';
  let full = false;
  const write = (line: string): void => {
    if (full) return;
    const room = MAX_LOG - TRUNCATED.length - log.length;
    if (line.length + 1 <= room) { log += `${line}\n`; return; }
    log += line.slice(0, Math.max(0, room)) + TRUNCATED;
    full = true;
  };
  const tests = Array.isArray(input?.tests) ? input.tests : [];
  const failedAll = (error: string): CodeOutput => ({ log, error, results: tests.map((test) => ({ name: typeof test?.name === 'string' ? clip(test.name, 200) : '', passed: false, error })) });

  try {
    const problem = !Array.isArray(input?.files) || !Array.isArray(input?.tests)
      ? 'Richiesta di esecuzione non valida.'
      : codingFilesProblem(input.files, input.entry)
        ?? (tests.length > MAX_TESTS ? `Al massimo ${MAX_TESTS} test per esecuzione.` : undefined)
        ?? (tests.some((test) => typeof test?.name !== 'string' || test.name.trim() === '' || test.name.length > 200 || typeof test.source !== 'string' || test.source.length > 100_000) ? 'Test non valido: servono un nome e un sorgente.' : undefined);
    if (problem !== undefined) return failedAll(clip(problem, MAX_ERROR));

    const files = new Files(input.files);
    const entry = input.entry;
    const esm = files.kind(entry) === 'esm';
    const start = (context: QuickJSContext, bind: boolean): VmCallResult<QuickJSHandle> => esm
      ? context.evalCode(bind
        ? `import * as ns from ${JSON.stringify(`./${entry}`)};\nconst keys = Object.keys(ns);\nglobalThis.entry = keys.length === 1 && keys[0] === 'default' ? ns.default : ns;`
        : `import ${JSON.stringify(`./${entry}`)};`, MAIN, { type: 'module' })
      : context.evalCode(bind ? `globalThis.entry = __mentat_load(${JSON.stringify(entry)}); undefined;` : `__mentat_load(${JSON.stringify(entry)}); undefined;`, MAIN, { type: 'global' });
    const share = (left: number): number => Math.max(0, end - performance.now()) / left;

    if (tests.length === 0) {
      const outcome = await inVm(files, share(1), false, write, [(context) => start(context, false)]);
      const error = outcome.timedOut ? TIMEOUT : outcome.failure;
      return error === undefined ? { log, results: [] } : { log, error, results: [] };
    }

    const results: CodeOutput['results'] = [];
    let error: string | undefined;
    for (const [index, test] of tests.entries()) {
      const name = clip(test.name, 200);
      if (error !== undefined && error !== TIMEOUT) { results.push({ name, passed: false, error }); continue; }
      if (performance.now() >= end) { error = TIMEOUT; results.push({ name, passed: false, error: TIMEOUT }); continue; }
      write(`▶ ${name}`);
      let body: string;
      try { body = testBody(test.source); }
      catch (problem) {
        if (!(problem instanceof SyntaxError)) throw problem;
        results.push({ name, passed: false, error: clip(`Errore di sintassi nel test: ${problem.message}`, MAX_ERROR) });
        continue;
      }
      const outcome = await inVm(files, share(tests.length - index), true, write, [
        (context) => start(context, true),
        (context) => context.evalCode(body, 'test', { type: 'global' }),
      ]);
      let failure = outcome.failure;
      if (outcome.timedOut) { failure = TIMEOUT; error = TIMEOUT; }
      else if (failure !== undefined && outcome.step === 0) {
        // The entry did not load: a syntax error makes the program invalid for every test, anything else fails this test.
        failure = clip(/^SyntaxError: /.test(failure) ? `Errore di sintassi: ${failure.slice(13)}` : `Il programma si è fermato prima del test: ${failure}`, MAX_ERROR);
        if (/^Errore di sintassi/.test(failure)) error = failure;
      }
      if (failure === undefined && outcome.assertion !== undefined) failure = clip(`Asserzione non riuscita: ${outcome.assertion}`, MAX_ERROR);
      if (failure === undefined && outcome.passes === 0) failure = NO_ASSERT;
      results.push(failure === undefined ? { name, passed: true } : { name, passed: false, error: failure });
    }
    return error === undefined ? { log, results } : { log, error, results };
  } catch {
    return failedAll('Errore interno dell\'interprete: esecuzione interrotta');
  }
}
