import { describe, expect, it } from 'vitest';
import type { CodeRun } from '../../contract/src/coding';
import { runCode } from './code-runtime';

const file = (path: string, content: string) => ({ path, content });
const run = (entry: string, files: CodeRun['files'], tests: CodeRun['tests'] = []) => runCode({ entry, files, tests });
const TIMEOUT = /^Tempo esaurito/;

describe('runCode', () => {
  it('runs a CommonJS entry with directory index, JSON, module cache and cycles, printing the real stdout', async () => {
    const output = await run('main.js', [
      file('main.js', [
        'const lib = require("./lib");',
        'const again = require("./lib/index.js");',
        'const { a } = require("./cycle/a");',
        'console.log("somma", lib.add(2, 3), lib === again, a);',
        'console.warn({ n: require("./data.json").n, list: [1, "due"], nested: { ok: true } }, [], null);',
        'console.error(typeof process, typeof fetch, typeof setTimeout, typeof require, __filename);',
      ].join('\n')),
      file('lib/index.js', 'exports.add = (x, y) => x + y;'),
      file('cycle/a.js', 'exports.a = "parziale"; const b = require("./b"); exports.a = "a+" + b.seen;'),
      file('cycle/b.js', 'exports.seen = require("./a").a;'),
      file('data.json', '{ "n": 7 }'),
      file('note.md', '# non eseguibile'),
    ]);
    expect(output).toEqual({
      log: 'somma 5 true a+parziale\n{ n: 7, list: [ 1, "due" ], nested: { ok: true } } [] null\nundefined undefined undefined function main.js\n',
      results: [],
    });
  });

  it('runs ES modules importing ES, CommonJS and JSON files, and tests see the default export as entry', async () => {
    const files = [
      file('src/main.mjs', 'import { square } from "./math.js";\nimport config from "../config.json";\nimport legacy from "./legacy.cjs";\nconsole.log("avvio", config.base, legacy.name);\nexport default (x) => square(x) + config.base;'),
      file('src/math.js', 'export const square = (x) => x * x;'),
      file('src/legacy.cjs', 'module.exports = { name: "cjs" };'),
      file('config.json', '{ "base": 1 }'),
    ];
    expect(await run('src/main.mjs', files)).toEqual({ log: 'avvio 1 cjs\n', results: [] });

    const output = await run('src/main.mjs', files, [
      { name: 'Somma corretta', source: 'assert(entry(3) === 10, "entry(3) deve valere 10");' },
      { name: 'Somma sbagliata', source: 'console.log("valore", entry(3));\nassert(entry(3) === 11, "entry(3) deve valere 11");' },
      { name: 'Nessuna verifica', source: 'entry(1);' },
    ]);
    expect(output).toEqual({
      log: '▶ Somma corretta\navvio 1 cjs\n▶ Somma sbagliata\navvio 1 cjs\nvalore 10\n▶ Nessuna verifica\navvio 1 cjs\n',
      results: [
        { name: 'Somma corretta', passed: true },
        { name: 'Somma sbagliata', passed: false, error: 'Asserzione non riuscita: entry(3) deve valere 11 (riga 2 del test)' },
        { name: 'Nessuna verifica', passed: false, error: 'Il test non ha chiamato assert: nessuna verifica eseguita.' },
      ],
    });
  });

  it('gives each test a fresh VM: pristine modules and no globals left by an earlier test', async () => {
    const output = await run('counter.js', [file('counter.js', 'let count = 0;\nmodule.exports = () => ++count;')], [
      { name: 'Primo', source: 'globalThis.leak = 1;\nassert(entry() === 1);\nassert(require("./counter.js")() === 2, "stesso modulo in cache");' },
      { name: 'Secondo', source: 'assert(typeof leak === "undefined", "variabile globale rimasta");\nassert(entry() === 1, "modulo non nuovo");' },
    ]);
    expect(output.error).toBeUndefined();
    expect(output.results).toEqual([{ name: 'Primo', passed: true }, { name: 'Secondo', passed: true }]);
  });

  it('never lets a failed assertion, unresolved work or a rejected promise pass', async () => {
    const output = await run('main.js', [file('main.js', 'exports.value = () => 1;')], [
      { name: 'Asserzione catturata', source: 'try { assert(false, "falsa") } catch (error) {}\nassert(true);' },
      { name: 'Promessa in sospeso', source: 'assert(true);\nnew Promise(() => {});' },
      { name: 'Asincrono', source: '(async () => { await null; assert(entry.value() === 2, "vale 1"); })();' },
      { name: 'Errore', source: 'assert(true);\nentry.missing();' },
    ]);
    expect(output.error).toBeUndefined();
    expect(output.results).toEqual([
      { name: 'Asserzione catturata', passed: false, error: 'Asserzione non riuscita: falsa' },
      { name: 'Promessa in sospeso', passed: false, error: 'Lavoro asincrono non concluso: una promessa è rimasta in attesa e non si risolverà mai.' },
      { name: 'Asincrono', passed: false, error: 'Asserzione non riuscita: vale 1 (riga 1 del test)' },
      { name: 'Errore', passed: false, error: "TypeError: not a function (riga 2 del test)" },
    ]);
  });

  it('requires the test to check the resolved value rather than the promise', async () => {
    const output = await run('main.js', [file('main.js', 'module.exports = async () => false;')], [
      { name: 'Promessa', source: 'assert(entry());' },
      { name: 'Catturata', source: 'try { assert(entry()); } catch {} assert(true);' },
      { name: 'Valore', source: 'entry().then(value => assert(value === false));' },
    ]);
    expect(output.results).toMatchObject([
      { passed: false, error: expect.stringContaining('Promise') },
      { passed: false, error: expect.stringContaining('Promise') },
      { passed: true },
    ]);
  });

  it('only counts assertions from the test, not from module initialization or the exported function', async () => {
    for (const source of ['assert(true); module.exports = () => 0;', 'module.exports = () => assert(true);', 'module.exports = () => 5;']) {
      const { results } = await run('main.js', [file('main.js', source)], [{ name: 'Senza verifica', source: 'entry();' }]);
      expect(results[0]).toMatchObject({ passed: false, error: expect.stringMatching(/assert/) });
    }
  });

  it('keeps script errors even before the last expression and allows a handled rejection', async () => {
    const output = await run('main.js', [file('main.js', 'module.exports = async () => { throw Error("niente"); };')], [
      { name: 'Risultato ignorato', source: 'assert(true); Promise.resolve().then(() => { throw Error("perso"); }); 0;' },
      { name: 'Funzione asincrona', source: 'if (true) { void entry(); } assert(true);' },
      { name: 'Gestito', source: 'const p = entry(); p.catch(e => assert(e.message === "niente")); 0;' },
      { name: 'In sospeso', source: 'new Promise(() => {}); assert(true);' },
    ]);
    expect(output.results).toMatchObject([
      { passed: false, error: expect.stringContaining('perso') }, { passed: false, error: expect.stringContaining('niente') },
      { passed: true }, { passed: false, error: expect.stringContaining('in attesa') },
    ]);
  });

  it('resolves inline ES syntax, without interpreting a template or comment as an export', async () => {
    const files = [file('main.js', 'console.log("avvio"); import /* qui */ n from "./n.js"; export default () => n;'),
      file('n.js', 'const uno=1; export/* modulo */default uno;')];
    expect((await run('main.js', files, [{ name: 'Modulo', source: 'assert(entry() === 1)' }])).results[0]?.passed).toBe(true);
    expect((await run('main.js', [file('main.js', '/*\nexport default 0;\n*/\nmodule.exports = `\nexport const x\n`; console.log(typeof module);')])).log).toContain('object');
  });

  it('refuses packages, builtins, URLs, absolute paths, non-executable files and paths outside the exercise', async () => {
    const refusal = async (code: string) => (await run('main.js', [file('main.js', code), file('notes.txt', 'testo')])).error;
    expect(await refusal('require("fs")')).toMatch(/^Error: Pacchetto non disponibile: «fs»/);
    expect(await refusal('require("node:fs")')).toMatch(/^Error: Import non disponibile: «node:fs»/);
    expect(await refusal('require("/etc/passwd")')).toMatch(/^Error: Usa un percorso relativo/);
    expect(await refusal('require("../fuori.js")')).toMatch(/esce dalla cartella dell'esercizio/);
    expect(await refusal('require("./notes.txt")')).toMatch(/non è eseguibile/);
    expect(await refusal('__mentat_load("notes.txt")')).toMatch(/^Error: Modulo non trovato: notes\.txt/);
    expect((await run('main.mjs', [file('main.mjs', 'import "https://example.com/x.js";')])).error).toMatch(/^Error: Import non disponibile: «https:\/\/example\.com\/x\.js»/);
    expect((await run('main.mjs', [file('main.mjs', 'import "lodash";')])).error).toMatch(/^Error: Pacchetto non disponibile: «lodash»/);
  });

  it('reports a syntax error in the entry as an invalid program and fails every test', async () => {
    const output = await run('main.js', [file('main.js', 'const x = 1;\nlet y = ;')], [
      { name: 'A', source: 'assert(true);' },
      { name: 'B', source: 'assert(true);' },
    ]);
    const error = "Errore di sintassi: unexpected token in expression: ';' (main.js, riga 2)";
    expect(output).toEqual({ log: '▶ A\n', error, results: [{ name: 'A', passed: false, error }, { name: 'B', passed: false, error }] });
  });

  it('rejects an invalid exercise without running anything', async () => {
    const output = await run('main.py', [file('main.py', 'print(1)')], [{ name: 'A', source: 'assert(true);' }]);
    expect(output.log).toBe('');
    expect(output.error).toEqual(expect.any(String));
    expect(output.results).toEqual([{ name: 'A', passed: false, error: output.error }]);
    const tests = Array.from({ length: 7 }, (_, i) => ({ name: `Caso ${i}`, source: 'assert(true);' }));
    const tooMany = await run('main.js', [file('main.js', 'console.log("partito")')], tests);
    expect(tooMany.log).toBe('');
    expect(tooMany.error).toContain('6 test');
    expect(tooMany.results).toEqual(tests.map(({ name }) => ({ name, passed: false, error: tooMany.error })));
  });

  it('stops an endless program within the wall budget and still runs the later tests', async () => {
    const started = performance.now();
    expect((await run('main.js', [file('main.js', 'console.log("prima");\nwhile (true) {}')])).error).toMatch(TIMEOUT);
    const output = await run('main.js', [file('main.js', 'exports.ok = true;')], [
      { name: 'Ciclo', source: 'assert(true);\nfor (;;) {}' },
      { name: 'Getter', source: 'throw { get message() { for (;;) {} } };' },
      { name: 'Dopo', source: 'assert(entry.ok);' },
    ]);
    expect(performance.now() - started).toBeLessThan(2 * 2500 + 500);
    expect(output.error).toMatch(TIMEOUT);
    expect(output.results[0]).toMatchObject({ name: 'Ciclo', passed: false, error: expect.stringMatching(TIMEOUT) });
    expect(output.results[1]).toMatchObject({ name: 'Getter', passed: false });
    expect(output.results[2]).toEqual({ name: 'Dopo', passed: true });
  });

  it('bounds recursion, memory and output, then keeps working', async () => {
    expect((await run('main.js', [file('main.js', 'function deep() { return deep() + 1; }\ndeep();')])).error).toMatch(/^Ricorsione troppo profonda/);
    expect((await run('main.js', [file('main.js', 'const blocks = [];\nwhile (true) blocks.push(new ArrayBuffer(1024 * 1024));')])).error).toBe('Memoria esaurita: il programma ha superato il limite di 32 MiB (main.js, riga 2)');
    const noisy = await run('main.js', [file('main.js', 'for (let i = 0; i < 100000; i++) console.log("riga " + i);')]);
    expect(noisy.error).toBeUndefined();
    expect(noisy.log.length).toBeLessThanOrEqual(16_000);
    expect(noisy.log).toMatch(/^riga 0\nriga 1\n[^]*output troncato[^]*$/);
    expect(await run('main.js', [file('main.js', 'console.log("ancora", 1 + 1);')])).toEqual({ log: 'ancora 2\n', results: [] });
  });

  it('reports top-level await rejections and errors with their file and line', async () => {
    expect((await run('main.mjs', [file('main.mjs', 'await null;\nthrow new RangeError("fuori scala");')])).error).toBe('RangeError: fuori scala (main.mjs, riga 2)');
    expect((await run('main.js', [file('main.js', 'require("./b");'), file('b.js', '\n\nnull.x;')])).error).toMatch(/^TypeError: .* \(b\.js, riga 3\)$/);
  });
});
