import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The formal models of `.agents/skills/verify-*`, checked by tla-ts. A model does not read the code, so a pass is refused while a
 * covered file differs from the fingerprint taken when a reader last compared the two. Every broken variant must fail as declared.
 *
 *   pnpm verify:models [<skill>…]            check
 *   pnpm verify:models --confirm <skill>     take the fingerprints again: the last step of a review, never a way to turn it green
 */
type Model = {
  readonly model: string;
  /** Variants of the model without one protection of the code, each with the text of the violation it must cause. */
  readonly broken: readonly { readonly name: string; readonly replace: string; readonly with: string; readonly violates: string }[];
};

const root = '.agents/skills';
const args = process.argv.slice(2);
const confirm = args.includes('--confirm');
const named = args.filter((argument) => argument !== '--confirm');
const available = readdirSync(root).filter((name) => existsSync(join(root, name, 'models.json'))).sort();
for (const name of named) if (!available.includes(name)) throw new Error(`Nessun modello in ${root}/${name}`);
if (confirm && named.length === 0) throw new Error('--confirm richiede il nome della skill confrontata con il codice');
if (available.length === 0) throw new Error('Nessun modello formale trovato');

const digest = (file: string) => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'assente';

function check(source: string, config: string, name: string): { ok: boolean; output: string } {
  const work = mkdtempSync(join(tmpdir(), 'mentat-model-'));
  try {
    writeFileSync(join(work, `${name}.tla`), source);
    cpSync(config, join(work, `${name}.cfg`));
    const run = spawnSync(process.execPath, [join(process.cwd(), 'node_modules/tla-ts/dist/cli.js'), '-workers', '1', `${name}.tla`],
      { cwd: work, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    if (run.error) throw run.error;
    return { ok: run.status === 0 && run.stdout.includes('No error has been found'), output: run.stdout + run.stderr };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

let failed = false;
for (const skill of named.length > 0 ? named : available) {
  const folder = join(root, skill);
  const fingerprint = join(folder, 'covered.sha256');
  const covered = readFileSync(fingerprint, 'utf8').trim().split('\n').map((line) => line.split(/\s+/) as [string, string]);
  if (confirm) {
    const missing = covered.filter(([, file]) => !existsSync(file));
    if (missing.length > 0) throw new Error(`File coperti assenti: ${missing.map(([, file]) => file).join(', ')}`);
    writeFileSync(fingerprint, covered.map(([, file]) => `${digest(file)}  ${file}\n`).join(''));
  } else {
    const changed = covered.filter(([expected, file]) => digest(file) !== expected);
    if (changed.length > 0) {
      failed = true;
      console.error(`${skill}: VERIFICA NON CONFERMATA. Confronta con il modello: ${changed.map(([, file]) => file).join(', ')}`);
      continue;
    }
  }
  for (const { model, broken } of JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8')) as Model[]) {
    const source = readFileSync(join(folder, `${model}.tla`), 'utf8');
    const config = join(folder, `${model}.cfg`);
    if (broken.length === 0) throw new Error(`${skill}/${model}: manca una variante rotta`);
    const intact = check(source, config, model);
    console.log(`${skill}/${model}: ${intact.ok ? `nessuna violazione, ${/(\d[\d,]*) distinct states found/.exec(intact.output)?.[1] ?? '?'} stati` : 'VIOLAZIONE'}`);
    if (!intact.ok) { failed = true; console.error(intact.output); }
    for (const variant of broken) {
      if (source.split(variant.replace).length !== 2) throw new Error(`${skill}/${model}: il testo di «${variant.name}» deve comparire una volta`);
      const result = check(source.replace(variant.replace, () => variant.with), config, model);
      const caught = !result.ok && result.output.includes(variant.violates);
      console.log(`  senza «${variant.name}»: ${caught ? 'scoperto' : 'NON SCOPERTO'}`);
      if (!caught) { failed = true; console.error(result.output); }
    }
  }
}
process.exitCode = failed ? 1 : 0;
