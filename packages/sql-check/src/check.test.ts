import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baselineOf, compareBaseline, readBaseline } from './baseline';
import { SQL_HELPERS, type SqlHelper } from './helpers';
import type { SiteResult } from './check';
import { checkFiles, verdict } from './run';
import { createScratchDatabase, repositoryRoot, type ScratchDatabase } from './scratch';

// SQL2: the regression suite of `pnpm sql:check`, against a scratch database migrated from this build's migrations. Fixtures are
// in-memory files placed inside the repository, so `pg` and its typings resolve as for product code.

let database: ScratchDatabase | undefined;
beforeAll(async () => {
  const adminUrl = process.env.MENTAT_TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('Set MENTAT_TEST_DATABASE_URL to a Postgres admin URL: the SQL checker tests need a real database.');
  database = await createScratchDatabase(repositoryRoot, adminUrl);
});
afterAll(async () => {
  await database?.drop();
});

const FIXTURE = 'packages/sql-check/src/fixture.ts';
const HEADER = "import type { Pool, QueryResult } from 'pg';\ndeclare const pool: Pool;\ndeclare const id: string;\n";

/** Checks in-memory files (repository-relative path → source); the exit code is computed against an empty baseline. */
async function check(files: Record<string, string>, helpers: readonly SqlHelper[] = []) {
  const overrides = new Map(Object.entries(files).map(([file, source]) => [resolve(repositoryRoot, file), source]));
  const run = await checkFiles({
    root: repositoryRoot, files: [...overrides.keys()], overrides, helpers, inScope: (file) => file in files, databaseUrl: database!.url,
  });
  return { ...run, blocking: run.findings.filter((finding) => finding.blocking), exit: verdict(run.findings, compareBaseline(baselineOf(run.results), [])) };
}

const statuses = (run: { results: readonly SiteResult[] }) => run.results.map(({ site, sql, arity, rows }) => ({ via: site.via, sql, arity, rows }));

describe('pnpm sql:check', () => {
  it('passes a correct query, checked on SQL, parameters and row type', async () => {
    const run = await check({
      [FIXTURE]: `${HEADER}export const account = () => pool.query<{ id: string; email: string; created_at: Date; birth_year: number | null }>(
        'SELECT id, email, created_at, birth_year FROM accounts WHERE id = $1 AND is_admin = $2', [id, false]);\n`,
    });
    expect(statuses(run)).toEqual([{ via: 'query', sql: 'checked', arity: 'checked', rows: 'checked' }]);
    expect(run.blocking).toEqual([]);
    expect(run.exit).toBe(0);
  });

  it.each([
    ['an unknown column', "pool.query('SELECT nickname FROM accounts')", 'sql', /column "nickname" does not exist/],
    ['an unknown table', "pool.query('SELECT id FROM learner_review_prefs')", 'sql', /relation "learner_review_prefs" does not exist/],
    ['a syntax error', "pool.query('SELECT id FROM accounts WHERE id = $1 AND AND email = $2', [id, 'a'])", 'sql', /syntax error at or near "AND"/],
    ['one variant of a conditional text', "pool.query(Math.random() > 0.5 ? 'SELECT id FROM accounts' : 'SELECT nickname FROM accounts')", 'sql', /nickname.*one of 2 variants/],
    ['more placeholders than values', "pool.query('SELECT id FROM accounts WHERE id = $1 AND email = $2', [id])", 'param-count', /2 placeholder\(s\), the call passes 1 value/],
    ['more values than placeholders, in a config object', "pool.query({ text: 'SELECT id FROM accounts WHERE id = $1', values: [id, id] })", 'param-count', /1 placeholder\(s\), the call passes 2/],
    ['a number for a uuid', "pool.query('SELECT id FROM accounts WHERE id = $1', [42])", 'param-type', /\$1: 42 passed where Postgres expects uuid \(pg would send text/],
    ['a string for an integer', "pool.query('SELECT id FROM accounts WHERE birth_year = $1', [String(1990)])", 'param-type', /\$1: string passed where Postgres expects int4 \(project policy\)/],
    ['a row type naming a column the query does not return', "pool.query<{ id: string; owner_name: string }>('SELECT id FROM accounts')", 'row-missing', /declares «owner_name» but the query returns id/],
    ['a row type with the JS type pg does not deliver', "pool.query<{ total: number }>('SELECT count(*) AS total FROM accounts')", 'row-type', /«total» is declared number but int8 arrives from pg as string/],
    ['a row type inferred from the context', "(async (): Promise<QueryResult<{ id: number }>> => pool.query('SELECT id FROM accounts'))()", 'row-type', /«id» is declared number but uuid arrives from pg as string/],
  ])('blocks %s', async (_name, call, code, message) => {
    const run = await check({ [FIXTURE]: `${HEADER}export const site = () => ${call};\n` });
    expect(run.blocking).toEqual([expect.objectContaining({ code, message: expect.stringMatching(message), line: 4 })]);
    expect(run.exit).toBe(1);
  });

  it('reports catalog nullability as a note, never blocking', async () => {
    const run = await check({ [FIXTURE]: `${HEADER}export const name = () => pool.query<{ username: string }>('SELECT username FROM accounts');\n` });
    expect(run.findings).toEqual([expect.objectContaining({ code: 'nullable', blocking: false, message: expect.stringMatching(/«username»/) })]);
    expect(run.exit).toBe(0);
  });

  it('never checks a text that may change at runtime: mutable values and ambiguous configs are unchecked', async () => {
    const run = await check({
      [FIXTURE]: `${HEADER}
const config = { text: 'SELECT id FROM accounts' };
config.text = 'SELECT nickname FROM nowhere';
let text = 'SELECT id FROM accounts';
text = 'SELECT nickname FROM nowhere';
const base = { text: 'SELECT id FROM accounts' };
export const property = () => pool.query(config.text);
export const variable = () => pool.query(text);
export const spread = (override: { text: string }) => pool.query({ text: 'SELECT id FROM accounts', ...override });
export const configVariable = () => pool.query(base);
`,
    });
    expect(statuses(run).map(({ sql }) => sql)).toEqual([
      'unchecked (property not proven constant)',
      'unchecked (mutable or destructured variable)',
      'unchecked (config object with spreads, methods or computed keys)',
      'unchecked (query config not written at the call)',
    ]);
    expect(run.blocking).toEqual([]);
    // Unchecked and not in the baseline: the command fails until the site is checked or recorded.
    expect(run.exit).toBe(1);
  });

  it('identifies a helper by its declaration: a lookalike with the same name is not the helper', async () => {
    const helper = 'packages/sql-check/src/fixture-helper.ts';
    const run = await check({
      [helper]: `import type { Pool } from 'pg';
export async function rows<T>(pool: Pool, sql: string, params: readonly unknown[]): Promise<T[]> {
  return (await pool.query(\`SELECT * FROM (\${sql}) page\`, [...params])).rows;
}
`,
      [FIXTURE]: `${HEADER}import { rows as registered } from './fixture-helper';
async function rows(target: Pool, sql: string) { return target.query(sql); }
export const viaHelper = () => registered<{ id: string }>(pool, 'SELECT nickname FROM accounts', []);
export const viaLookalike = () => rows(pool, 'SELECT nickname FROM accounts');
export const asValue = () => [registered];
`,
    }, [{ file: helper, name: 'rows', sql: 1, params: { argument: 2 }, row: { typeArgument: 0 } }]);
    expect(statuses(run)).toEqual([
      { via: 'query', sql: 'forwarded to the callers of rows', arity: 'n/a', rows: 'n/a' },
      { via: 'query', sql: 'unchecked (function parameter)', arity: 'unchecked (SQL not known)', rows: 'none' },
      { via: 'rows', sql: 'failed', arity: 'n/a', rows: 'n/a' },
      { via: 'reference', sql: 'unchecked (SQL helper rows used as a value, not called)', arity: expect.stringMatching(/^unchecked/), rows: expect.stringMatching(/^unchecked/) },
    ]);
    expect(run.blocking).toEqual([expect.objectContaining({ code: 'sql', file: FIXTURE, line: 6, message: expect.stringMatching(/nickname/) })]);
  });

  it('does not compare the placeholders with a parameter array it cannot see', async () => {
    const run = await check({
      [FIXTURE]: `${HEADER}const params = [id];
export const variable = () => pool.query('SELECT id FROM accounts WHERE id = $1 AND email = $2', params);
export const spread = (more: string[]) => pool.query('SELECT id FROM accounts WHERE id = $1', [...more]);
`,
    });
    expect(statuses(run).map(({ sql, arity }) => [sql, arity])).toEqual([
      ['checked', 'unchecked (parameters not written as an array at the call)'],
      ['checked', 'unchecked (spread in the parameter array)'],
    ]);
    expect(run.blocking).toEqual([]);
    expect(run.exit).toBe(1);
  });

  it('lets an unchecked site pass only while the baseline records it, and fails on a baseline entry the code no longer has', async () => {
    const run = await check({ [FIXTURE]: `${HEADER}export const site = (sql: string) => pool.query(sql);\n` });
    const recorded = baselineOf(run.results);
    expect(recorded).toEqual([{ file: FIXTURE, scope: 'site', unchecked: 'sql+arity', count: 1, reasons: ['SQL not known', 'function parameter'] }]);
    expect(verdict(run.findings, compareBaseline(recorded, []))).toBe(1);
    expect(verdict(run.findings, compareBaseline(recorded, recorded))).toBe(0);
    expect(verdict(run.findings, compareBaseline([], recorded))).toBe(1);
  });
});

describe('the data export (the real past bug)', () => {
  const EXPORT = 'packages/db/src/data-export-categories.ts';
  const source = readFileSync(resolve(repositoryRoot, EXPORT), 'utf8');
  const committedBaseline = readBaseline(resolve(repositoryRoot, 'packages/sql-check/baseline.json')).filter((entry) => entry.file === EXPORT);
  const checkExport = (text: string) => checkFiles({
    root: repositoryRoot, files: [resolve(repositoryRoot, EXPORT)], overrides: new Map([[resolve(repositoryRoot, EXPORT), text]]),
    helpers: SQL_HELPERS, inScope: (file) => file === EXPORT, databaseUrl: database!.url,
  });

  it('passes as fixed, its helper-built queries checked at each call', async () => {
    const run = await checkExport(source);
    expect(run.findings.filter((finding) => finding.blocking)).toEqual([]);
    expect(run.results.filter(({ site, sql }) => site.via === 'jsonRecords' && sql === 'checked').length).toBeGreaterThan(10);
    expect(verdict(run.findings, compareBaseline(baselineOf(run.results), committedBaseline))).toBe(0);
  });

  it('fails with the bug that read projects.name through the rows helper', async () => {
    const broken = source.replace('p.topic AS project_name', 'p.name AS project_name');
    expect(broken).not.toBe(source);
    const run = await checkExport(broken);
    const line = broken.slice(0, broken.indexOf('for await (const session of rows<')).split('\n').length;
    expect(run.findings.filter((finding) => finding.blocking)).toEqual([
      expect.objectContaining({ code: 'sql', line, message: expect.stringMatching(/column p\.name does not exist/) }),
    ]);
    expect(verdict(run.findings, compareBaseline(baselineOf(run.results), committedBaseline))).toBe(1);
  });
});
