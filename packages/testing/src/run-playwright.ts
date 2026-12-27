import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment, createTestWebBuild, vapidKeys, type TestEnvironmentOptions } from './index.js';

/** Specs that need an optional service of the instance configured, or the real coverage of targets (TAUGHT); every other spec runs without them. */
const specEnvironments: Readonly<Record<string, TestEnvironmentOptions>> = {
  'PLUGINS.spec.ts': { pluginDirectory: join(process.cwd(), 'tests/fixtures/plugin-api') },
  'V08-push.spec.ts': { push: { ...vapidKeys(), subject: 'mailto:operator@example.test', endpointOrigins: [] } },
  'R09-pretest.spec.ts': { coverage: 'recorded' },
  'T09-exercise-return.spec.ts': { coverage: 'recorded' },
  'TAUGHT-practice.spec.ts': { coverage: 'recorded' },
  'H07-practice.spec.ts': { coverage: 'recorded' },
  'H07-stop.spec.ts': { coverage: 'recorded' },
};

/** Specs that meet the V10 «se… allora» box: in every other spec each new account has already answered «Non ora», so the Tutor starts at once. */
const returnPlanDueSpecs: Readonly<Record<string, true>> = { 'V10-return-plan.spec.ts': true };

const repositoryRoot = process.cwd();
const testDirectory = join(repositoryRoot, 'tests/e2e');
const testFiles = (await readdir(testDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
  .map((entry) => join('tests/e2e', entry.name))
  .sort();

if (testFiles.length === 0) throw new Error('No Playwright spec files were found.');
// `--shard=<i>/<n>` keeps every n-th file from the i-th: CI spreads the suite over n jobs.
const shardArgument = process.argv.slice(2).find((argument) => argument.startsWith('--shard='));
const [shardIndex = 1, shardCount = 1] = (shardArgument?.slice('--shard='.length).split('/') ?? []).map(Number);
if (!Number.isInteger(shardIndex) || !Number.isInteger(shardCount) || shardIndex < 1 || shardIndex > shardCount) throw new Error(`Invalid shard: ${shardArgument}`);
const requestedFiles = process.argv.slice(2).filter((argument) => argument !== shardArgument);
const selectedFiles = (requestedFiles.length === 0 ? testFiles : requestedFiles.map((requested) => {
  const match = testFiles.find((file) => file === requested || file === join('tests/e2e', requested));
  if (!match) throw new Error(`Unknown Playwright spec file: ${requested}`);
  return match;
})).filter((_, index) => index % shardCount === shardIndex - 1);
// A build the caller already made (see docs/development.md) is used as it is and left in place.
const build = process.env.MENTAT_TEST_WEB_BUILD_DIR ? null : await createTestWebBuild();
if (build) process.env.MENTAT_TEST_WEB_BUILD_DIR = build.distDirectory;

const failedFiles: string[] = [];

try {
  for (const [fileIndex, testFile] of selectedFiles.entries()) {
    const environment = await createTestEnvironment({ startWeb: true, startWorker: true, ...specEnvironments[basename(testFile)] });
    const fixtures = join(repositoryRoot, 'test-results', 'fixtures');
    let temporary: string | undefined;
    try {
      await mkdir(fixtures, { recursive: true });
      temporary = await mkdtemp(join(fixtures, 'pw-'));
      if (!returnPlanDueSpecs[basename(testFile)]) await answerReturnPlanForNewAccounts(environment.databaseUrl);
      const code = await createBootstrapCode(environment);
      const baseUrl = environment.baseUrl;
      if (!baseUrl) throw new Error('The Playwright web server did not start.');
      const childEnvironment = {
        ...process.env,
        TMPDIR: temporary,
        MENTAT_BASE_URL: baseUrl,
        MENTAT_E2E_BOOTSTRAP_TOKEN: code,
        DATABASE_URL: environment.databaseUrl,
        MENTAT_MASTER_KEY_FILE: environment.masterKeyFile,
        MENTAT_TEST_MODE: '1',
      };
      const outputDirectory = join('test-results', `${fileIndex}-${basename(testFile, '.spec.ts')}`);
      const playwright = spawn('pnpm', ['exec', 'playwright', 'test', testFile, '--output', outputDirectory], {
        cwd: repositoryRoot,
        env: childEnvironment,
        stdio: 'inherit',
      });
      const [exitCode, signal] = await once(playwright, 'exit');
      if (exitCode !== 0) {
        console.error(`[${testFile}]\n${environment.logs.replace(/\?[^\s]*/g, '?[redacted]')}`);
        failedFiles.push(testFile);
        console.error(`Playwright exited with ${signal ?? exitCode}.`);
      }
    } finally {
      await environment.close();
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }
} finally {
  if (build) {
    delete process.env.MENTAT_TEST_WEB_BUILD_DIR;
    await build.close();
  }
}

if (failedFiles.length > 0) throw new Error(`Playwright failed in: ${failedFiles.join(', ')}`);
