import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The declared states of a prerequisite for opening Mentat to other learners (I24): declared, never computed from metrics. */
export type OpeningPrerequisiteState = 'non verificato' | 'in verifica' | 'verificato';

export interface OpeningPrerequisite {
  readonly name: string;
  readonly state: OpeningPrerequisiteState;
  /** Material available in the repository: what the code does and what the tests check, never a verification. */
  readonly evidence: string;
  /** The recorded verification: `YYYY-MM-DD, who, docs/evidence/<file>`, or empty. */
  readonly verification: string;
  /** Why the declared state was not shown as written: a «verificato» without a recorded verification is read as «non verificato». */
  readonly note: string | null;
}

export type OpeningPrerequisitesReading =
  | { readonly available: true; readonly source: string; readonly prerequisites: readonly OpeningPrerequisite[] }
  | { readonly available: false; readonly source: string };

const STATES: readonly OpeningPrerequisiteState[] = ['non verificato', 'in verifica', 'verificato'];
const DEFAULT_FILE = join('docs', 'opening-prerequisites.md');
/** Date, who verified, and the evidence file of the verification under `docs/evidence/`. */
const VERIFICATION = /^(\d{4}-\d{2}-\d{2}),\s*([^,]+?),\s*`?(docs\/evidence\/[^\s`]+)`?$/;

/**
 * The single source of the opening prerequisites is `docs/opening-prerequisites.md` (`MENTAT_OPENING_PREREQUISITES_FILE` overrides it),
 * looked up from the working directory and its two parents, as the web app may run from `apps/web`. The list is read-only: no state is
 * derived from a metric. The «Evidenze» column is material and never verifies anything: a «verificato» counts only with a «Verifica» cell
 * naming the date, who verified and a file under `docs/evidence/` that exists; otherwise it reads «non verificato».
 */
export function readOpeningPrerequisites(environment: Readonly<Record<string, string | undefined>> = process.env, cwd = process.cwd()): OpeningPrerequisitesReading {
  const configured = environment.MENTAT_OPENING_PREREQUISITES_FILE;
  const candidates = configured ? [resolve(cwd, configured)] : [cwd, resolve(cwd, '..'), resolve(cwd, '../..')].map((directory) => join(directory, DEFAULT_FILE));
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return { available: false, source: configured ?? DEFAULT_FILE };
  // The repository root: the parent of `docs/`.
  const root = resolve(dirname(path), '..');
  const rows = readFileSync(path, 'utf8').split('\n')
    .filter((line) => line.trim().startsWith('|') && !/^\|\s*:?-/.test(line.trim()))
    .map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()))
    .slice(1);
  const prerequisites = rows.map(([name = '', declared = '', evidence = '', verification = '']): OpeningPrerequisite => {
    const state = STATES.find((candidate) => candidate === declared.toLowerCase());
    if (!state) return { name, state: 'non verificato', evidence, verification, note: `Stato dichiarato non riconosciuto («${declared}»).` };
    if (state !== 'verificato') return { name, state, evidence, verification, note: null };
    const record = VERIFICATION.exec(verification);
    return record && existsSync(join(root, record[3]!))
      ? { name, state, evidence, verification, note: null }
      : { name, state: 'non verificato', evidence, verification, note: 'Dichiarato «verificato» senza una verifica registrata (data, chi l’ha eseguita, file esistente in docs/evidence/).' };
  });
  return { available: true, source: configured ?? DEFAULT_FILE, prerequisites };
}
