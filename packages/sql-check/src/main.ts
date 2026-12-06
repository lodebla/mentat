import { resolve } from 'node:path';
import ts from 'typescript';
import { type BaselineDifference, baselineOf, compareBaseline, readBaseline, writeBaseline } from './baseline';
import { SQL_HELPERS } from './helpers';
import { checkFiles, inProductScope, verdict } from './run';
import { repositoryRoot, withScratchDatabase } from './scratch';

/**
 * `pnpm sql:check [--update-baseline]`: checks every `pg` call site of `packages/` and `apps/` against a scratch database migrated from
 * this build's migrations, then drops it. Exit 0: no blocking finding and the baseline matches; 1: blocking findings or a baseline
 * difference; 2: the check could not run (no database, failed migration, broken transport, stale helper registry).
 * Needs `MENTAT_TEST_DATABASE_URL`, a Postgres URL allowed to CREATE DATABASE.
 */
const started = performance.now();
const args = process.argv.slice(2);
const update = args.includes('--update-baseline');
if (args.some((arg) => arg !== '--update-baseline')) {
  console.error('Uso: pnpm sql:check [--update-baseline]');
  process.exit(2);
}
const adminUrl = process.env.MENTAT_TEST_DATABASE_URL;
if (!adminUrl) {
  console.error('sql:check needs MENTAT_TEST_DATABASE_URL, a Postgres admin URL (see docs/development.md).');
  process.exit(2);
}

const baselinePath = resolve(repositoryRoot, 'packages/sql-check/baseline.json');
const config = ts.getParsedCommandLineOfConfigFile(resolve(repositoryRoot, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
const files = (config?.fileNames ?? []).filter((file) => inProductScope(file.slice(repositoryRoot.length + 1)));
for (const helper of SQL_HELPERS) {
  if (!files.includes(resolve(repositoryRoot, helper.file))) {
    console.error(`sql:check: the registered helper ${helper.name} is declared in ${helper.file}, which is not among the checked files.`);
    process.exit(2);
  }
}

try {
  const { results, findings } = await withScratchDatabase(repositoryRoot, adminUrl, (databaseUrl) =>
    checkFiles({ root: repositoryRoot, files, helpers: SQL_HELPERS, databaseUrl }));

  for (const { site, sql, arity, rows } of results) console.log(`${site.file}:${site.line} ${site.via} sql=${sql} arity=${arity} rows=${rows}`);
  console.log('');
  const notes = findings.filter((finding) => !finding.blocking);
  const errors = findings.filter((finding) => finding.blocking);
  for (const finding of notes) console.log(`note ${finding.file}:${finding.line} [${finding.code}] ${finding.message}`);
  for (const finding of errors) console.log(`error ${finding.file}:${finding.line} [${finding.code}] ${finding.message}`);

  const current = baselineOf(results);
  let difference: BaselineDifference = { added: [], stale: [] };
  if (update) {
    writeBaseline(baselinePath, current);
    console.log(`\nbaseline written: ${current.reduce((sum, entry) => sum + entry.count, 0)} unchecked site(s) in ${baselinePath}`);
  } else {
    difference = compareBaseline(current, readBaseline(baselinePath));
    const { added, stale } = difference;
    for (const { entry, extra } of added) {
      console.log(`error ${entry.file} (${entry.scope}) [unchecked] ${extra} new unchecked site(s) ${entry.call} — ${entry.unchecked}: ${entry.reasons.join('; ')}`);
    }
    for (const { entry, gone } of stale) {
      console.log(`error ${entry.file} (${entry.scope}) [baseline] ${gone} baseline site(s) no longer found unchecked: ${entry.call} (${entry.unchecked}); update the baseline`);
    }
    if (added.length || stale.length) console.log('Fix the new unchecked sites, or record them with `pnpm sql:check --update-baseline` in the same change.');
  }

  const count = (status: string) => results.filter((result) => result.sql.startsWith(status)).length;
  const rowsChecked = results.filter((result) => result.rows === 'checked' || result.rows === 'mismatch').length;
  console.log(`\nsites ${results.length}: sql checked ${count('checked')}, failed ${count('failed')}, utility ${count('utility')}, forwarded ${count('forwarded')}, unchecked ${count('unchecked')};`
    + ` rows compared ${rowsChecked}; unchecked sites ${results.filter((result) => result.unchecked.length).length}`);
  console.log(`blocking ${errors.length}, notes ${notes.length}, baseline differences ${difference.added.length + difference.stale.length};`
    + ` wall ${((performance.now() - started) / 1000).toFixed(1)} s, peak RSS ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
  process.exitCode = verdict(findings, difference);
} catch (error) {
  console.error('sql:check could not run:', error);
  process.exitCode = 2;
}
