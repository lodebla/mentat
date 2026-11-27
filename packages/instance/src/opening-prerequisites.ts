import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The declared states of a prerequisite for opening Mentat to other learners (I24): declared, never computed from metrics. */
export type OpeningPrerequisiteState = 'non verificato' | 'in verifica' | 'verificato';

export interface OpeningPrerequisite {
  readonly name: string;
  readonly state: OpeningPrerequisiteState;
  readonly evidence: string;
  /** Why the declared state was not shown as written: a «verificato» citing no file that exists is read as «non verificato». */
  readonly note: string | null;
}

export type OpeningPrerequisitesReading =
  | { readonly available: true; readonly source: string; readonly prerequisites: readonly OpeningPrerequisite[] }
  | { readonly available: false; readonly source: string };

const STATES: readonly OpeningPrerequisiteState[] = ['non verificato', 'in verifica', 'verificato'];
const DEFAULT_FILE = join('docs', 'opening-prerequisites.md');
const CITED_FILE = /\(([^)\s]+\.(?:md|pdf|txt))\)|`([^`]+\.(?:md|pdf|txt))`/g;

/**
 * The single source of the opening prerequisites is `docs/opening-prerequisites.md` (`MENTAT_OPENING_PREREQUISITES_FILE` overrides it),
 * looked up from the working directory and its two parents, as the web app may run from `apps/web`. The list is read-only: no state is
 * derived from a metric, and a «verificato» counts only with a cited evidence file that exists; otherwise it reads «non verificato».
 */
export function readOpeningPrerequisites(environment: Readonly<Record<string, string | undefined>> = process.env, cwd = process.cwd()): OpeningPrerequisitesReading {
  const configured = environment.MENTAT_OPENING_PREREQUISITES_FILE;
  const candidates = configured ? [resolve(cwd, configured)] : [cwd, resolve(cwd, '..'), resolve(cwd, '../..')].map((directory) => join(directory, DEFAULT_FILE));
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return { available: false, source: configured ?? DEFAULT_FILE };
  const root = configured ? dirname(path) : resolve(dirname(path), '..');
  const rows = readFileSync(path, 'utf8').split('\n')
    .filter((line) => line.trim().startsWith('|') && !/^\|\s*:?-/.test(line.trim()))
    .map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()))
    .slice(1);
  const prerequisites = rows.map(([name = '', declared = '', evidence = '']): OpeningPrerequisite => {
    const state = STATES.find((candidate) => candidate === declared.toLowerCase());
    if (!state) return { name, state: 'non verificato', evidence, note: `Stato dichiarato non riconosciuto («${declared}»).` };
    if (state !== 'verificato') return { name, state, evidence, note: null };
    const cited = [...evidence.matchAll(CITED_FILE)].map((match) => match[1] ?? match[2]!);
    const found = cited.some((file) => existsSync(join(dirname(path), file)) || existsSync(join(root, file)));
    return found ? { name, state, evidence, note: null } : { name, state: 'non verificato', evidence, note: 'Dichiarato «verificato» senza un’evidenza esistente.' };
  });
  return { available: true, source: configured ?? DEFAULT_FILE, prerequisites };
}
