import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isMentatPlugin, type MentatPlugin } from '@mentat/contract';

type Registry = { plugins: readonly MentatPlugin[]; tutor: string; exercise_generator: string };
const empty: Registry = { plugins: [], tutor: '', exercise_generator: '' };
let installed: { path: string; registry: Registry } | undefined;

// The same snapshot describes both the role's verification and the tools it will see. Deploy changes by restarting all roles.
export function pluginRegistry(environment: NodeJS.ProcessEnv = process.env): Registry {
  const path = environment.MENTAT_PLUGINS_DIR;
  if (!path) return empty;
  if (installed?.path === path) return installed.registry;
  if (!isAbsolute(path)) throw new Error('MENTAT_PLUGINS_DIR deve essere un percorso assoluto.');
  // Neither filesystem errors nor parser excerpts belong in the operator's log.
  let files;
  try { files = readdirSync(path, { withFileTypes: true }).filter((entry) => entry.name.endsWith('.json')); }
  catch { throw new Error('Cartella dei plugin non accessibile. Controlla il percorso e i permessi.'); }
  if (files.length > 16) throw new Error('Installa al massimo 16 plugin.');
  const plugins: MentatPlugin[] = [];
  for (const file of files) {
    if (!file.isFile()) throw new Error('La cartella dei plugin accetta solo file JSON regolari.');
    let fd: number | undefined;
    try {
      fd = openSync(join(path, file.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Dimensione non valida.');
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)));
      if (!isMentatPlugin(value) || plugins.some((entry) => entry.id === value.id)) throw new Error('Plugin non valido o duplicato.');
      plugins.push(value);
    } catch { throw new Error('Plugin non leggibile, non valido, duplicato o superiore a 256 KiB.'); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  plugins.sort((a, b) => a.id < b.id ? -1 : 1);
  const tutor = plugins.flatMap(({ id, version, tools, artifacts }) => tools || artifacts ? [{ id, version, tools, artifacts }] : []);
  const drafts = plugins.flatMap(({ id, version, exercises }) => exercises ? [{ id, version, exercises }] : []);
  const count = plugins.reduce((n, p) => n + (p.tools?.length ?? 0) + (p.artifacts?.length ?? 0) + (p.exercises?.length ?? 0), 0);
  if (count > 24) throw new Error('Superato il limite di 24 strumenti, artefatti ed esercizi installati.');
  const fingerprint = (members: object[]) => members.length ? `+p1.${createHash('sha256').update(JSON.stringify(members)).digest('hex').slice(0, 24)}` : '';
  const registry = { plugins, tutor: fingerprint(tutor), exercise_generator: fingerprint(drafts) };
  installed = { path, registry };
  return registry;
}
