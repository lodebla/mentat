import { Client } from 'pg';
import type { BaselineDifference } from './baseline';
import { type Catalog, readCatalog } from './catalog';
import { checkSites, type Finding, type SiteResult } from './check';
import type { SqlHelper } from './helpers';
import { createProgram, inventory } from './inventory';
import { type Describer, describer } from './transport';

/**
 * The files whose `pg` call sites `pnpm sql:check` checks: the code under `packages/` and `apps/`. Test files are out of scope: their SQL
 * often reads session state the checker's database does not have (temporary tables created earlier in the test, `SET`), and they assert
 * their queries by running them.
 */
export function inProductScope(file: string): boolean {
  return /^(packages|apps)\//.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.endsWith('.d.ts');
}

/** The exit code of a completed `pnpm sql:check`: 1 on any blocking finding or any difference from the baseline, else 0. */
export function verdict(findings: readonly Finding[], difference: BaselineDifference): 0 | 1 {
  return findings.some((finding) => finding.blocking) || difference.added.length > 0 || difference.stale.length > 0 ? 1 : 0;
}

export interface CheckInput {
  readonly root: string;
  /** Absolute paths of the files to scan. */
  readonly files: readonly string[];
  readonly overrides?: ReadonlyMap<string, string>;
  readonly helpers: readonly SqlHelper[];
  readonly inScope?: (file: string) => boolean;
  /** A database with the migrated schema; only Parse/Describe and two catalog reads reach it. */
  readonly databaseUrl: string;
  /** For the connection, each catalog read and each Parse/Describe; 15 s by default. */
  readonly deadlineMs?: number;
}

export async function checkFiles(input: CheckInput): Promise<{ results: SiteResult[]; findings: Finding[] }> {
  const program = createProgram(input);
  const sites = inventory(program, { root: input.root, inScope: input.inScope ?? inProductScope, helpers: input.helpers });
  const deadlineMs = input.deadlineMs ?? 15_000;
  // A server that accepts TCP and never answers must fail the run, not hang it: the connection and the catalog reads are bounded too.
  const client = new Client({ connectionString: input.databaseUrl, application_name: 'mentat-sql-check', connectionTimeoutMillis: deadlineMs, query_timeout: deadlineMs });
  await client.connect();
  let catalog: Catalog;
  let wire: Describer;
  try {
    catalog = await readCatalog(client);
    wire = describer(client, deadlineMs);
  } catch (error) {
    await client.end();
    throw error;
  }
  try {
    return await checkSites(sites, wire, catalog, program.getTypeChecker());
  } finally {
    await wire.close();
  }
}
