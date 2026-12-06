import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { SiteResult } from './check';

/**
 * The committed list of call sites that are unchecked today (`packages/sql-check/baseline.json`), one entry per call site: file, enclosing
 * declaration, how it reaches SQL (`via`), the call's text and a fingerprint of it that does not depend on the line, the unchecked parts,
 * and how many identical calls the declaration holds. Moving code does not touch it; replacing one unchecked call by another does. The run
 * fails when the current inventory and the baseline differ in either direction: a new unchecked site must be checked or added to the
 * baseline in the same change (`pnpm sql:check --update-baseline`), and a site that became checked leaves it.
 */
export interface BaselineEntry {
  readonly file: string;
  readonly scope: string;
  readonly via: string;
  /** The call's text with blanks collapsed, shortened for the reader; the fingerprint covers all of it. */
  readonly call: string;
  readonly fingerprint: string;
  /** The unchecked parts, `+`-joined: `sql+arity+rows`, `arity`, `rows`… */
  readonly unchecked: string;
  /** Identical calls (same fingerprint) in the same declaration. */
  readonly count: number;
  /** Why, for the reader; not compared. */
  readonly reasons: readonly string[];
}

const CALL_EXCERPT = 160;

const keyOf = (entry: Pick<BaselineEntry, 'file' | 'scope' | 'fingerprint' | 'unchecked'>) =>
  `${entry.file}\t${entry.scope}\t${entry.fingerprint}\t${entry.unchecked}`;

export function baselineOf(results: readonly SiteResult[]): BaselineEntry[] {
  const entries = new Map<string, Omit<BaselineEntry, 'reasons'> & { count: number; reasons: Set<string> }>();
  for (const result of results) {
    if (!result.unchecked.length) continue;
    const text = result.site.node.getText().replace(/\s+/g, ' ').trim();
    const fingerprint = createHash('sha256').update(`${result.site.via}\0${text}`).digest('hex').slice(0, 16);
    const call = text.length > CALL_EXCERPT ? `${text.slice(0, CALL_EXCERPT - 1)}…` : text;
    const entry = { file: result.site.file, scope: result.site.scope, via: result.site.via, call, fingerprint, unchecked: result.unchecked.join('+') };
    const current = entries.get(keyOf(entry)) ?? { ...entry, count: 0, reasons: new Set<string>() };
    current.count += 1;
    for (const status of [result.sql, result.arity, result.rows]) {
      const reason = /^(?:unchecked|utility) \((.*)\)$/.exec(status)?.[1];
      if (reason) current.reasons.add(reason);
    }
    entries.set(keyOf(entry), current);
  }
  return [...entries.values()]
    .map((entry) => ({ ...entry, reasons: [...entry.reasons].sort() }))
    .sort((left, right) => keyOf(left).localeCompare(keyOf(right)));
}

export interface BaselineDifference {
  /** Unchecked sites beyond what the baseline allows. */
  readonly added: readonly { readonly entry: BaselineEntry; readonly extra: number }[];
  /** Baseline entries the code no longer has (checked now, changed, moved to another declaration or removed). */
  readonly stale: readonly { readonly entry: BaselineEntry; readonly gone: number }[];
}

export function compareBaseline(current: readonly BaselineEntry[], committed: readonly BaselineEntry[]): BaselineDifference {
  const committedByKey = new Map(committed.map((entry) => [keyOf(entry), entry]));
  const currentByKey = new Map(current.map((entry) => [keyOf(entry), entry]));
  return {
    added: current.flatMap((entry) => {
      const extra = entry.count - (committedByKey.get(keyOf(entry))?.count ?? 0);
      return extra > 0 ? [{ entry, extra }] : [];
    }),
    stale: committed.flatMap((entry) => {
      const gone = entry.count - (currentByKey.get(keyOf(entry))?.count ?? 0);
      return gone > 0 ? [{ entry, gone }] : [];
    }),
  };
}

export function readBaseline(path: string): BaselineEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const sites = parsed && typeof parsed === 'object' && 'sites' in parsed ? parsed.sites : undefined;
  if (!Array.isArray(sites)) throw new Error(`${path}: no "sites" array`);
  return sites.map((site: unknown, index) => {
    if (!site || typeof site !== 'object') throw new Error(`${path}: site ${index} is not an object`);
    const { file, scope, via, call, fingerprint, unchecked, count, reasons } = site as Record<string, unknown>;
    if (typeof file !== 'string' || typeof scope !== 'string' || typeof via !== 'string' || typeof call !== 'string'
      || typeof fingerprint !== 'string' || typeof unchecked !== 'string' || typeof count !== 'number') {
      throw new Error(`${path}: site ${index} needs file, scope, via, call, fingerprint, unchecked and count`);
    }
    return { file, scope, via, call, fingerprint, unchecked, count, reasons: Array.isArray(reasons) ? reasons.map(String) : [] };
  });
}

export function writeBaseline(path: string, entries: readonly BaselineEntry[]): void {
  const comment = 'Call sites of pg that pnpm sql:check cannot check today. Generated by `pnpm sql:check --update-baseline`; see docs/development.md.';
  writeFileSync(path, `${JSON.stringify({ comment, sites: entries }, null, 2)}\n`);
}
