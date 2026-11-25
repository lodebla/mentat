import { spawn } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Pool } from 'pg';
import { createBootstrapCode, createTestEnvironment, createTestWebBuild, type TestEnvironmentOptions } from './index.js';

/** The instance's VAPID key pair (P-256), as an administrator would generate it. */
function vapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') };
}

/** Specs that need an optional service of the instance configured; every other spec runs without them. */
const specEnvironments: Readonly<Record<string, TestEnvironmentOptions>> = {
  'V08-push.spec.ts': { push: { ...vapidKeys(), subject: 'mailto:operator@example.test', endpointOrigins: [] } },
};

/** Specs that meet the V10 «se… allora» box: in every other spec each new account has already answered «Non ora», so the Tutor starts at once. */
const returnPlanDueSpecs: Readonly<Record<string, true>> = { 'V10-return-plan.spec.ts': true };

/** Test preparation: every account created in this database answers «Non ora» to the V10 box, as a learner would at its first session. */
async function answerReturnPlanForNewAccounts(databaseUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(`
      CREATE FUNCTION e2e_decline_return_plan() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO learner_return_plans (account_id, decision, updated_at) VALUES (NEW.id, 'declined', NEW.created_at) ON CONFLICT DO NOTHING;
        RETURN NEW;
      END $$;
      CREATE TRIGGER e2e_decline_return_plan AFTER INSERT ON accounts FOR EACH ROW EXECUTE FUNCTION e2e_decline_return_plan();`);
  } finally {
    await pool.end();
  }
}

const repositoryRoot = process.cwd();
const testDirectory = join(repositoryRoot, 'tests/e2e');
const testFiles = (await readdir(testDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
  .map((entry) => join('tests/e2e', entry.name))
  .sort();

if (testFiles.length === 0) throw new Error('No Playwright spec files were found.');
const requestedFiles = process.argv.slice(2);
const selectedFiles = requestedFiles.length === 0 ? testFiles : requestedFiles.map((requested) => {
  const match = testFiles.find((file) => file === requested || file === join('tests/e2e', requested));
  if (!match) throw new Error(`Unknown Playwright spec file: ${requested}`);
  return match;
});
const build = await createTestWebBuild();
process.env.MENTAT_TEST_WEB_BUILD_DIR = build.distDirectory;

const failedFiles: string[] = [];

try {
  for (const [fileIndex, testFile] of selectedFiles.entries()) {
    const environment = await createTestEnvironment({ startWeb: true, startWorker: true, ...specEnvironments[basename(testFile)] });
    try {
      if (!returnPlanDueSpecs[basename(testFile)]) await answerReturnPlanForNewAccounts(environment.databaseUrl);
      const code = await createBootstrapCode(environment);
      const baseUrl = environment.baseUrl;
      if (!baseUrl) throw new Error('The Playwright web server did not start.');
      const childEnvironment = {
        ...process.env,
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
    }
  }
} finally {
  delete process.env.MENTAT_TEST_WEB_BUILD_DIR;
  await build.close();
}

if (failedFiles.length > 0) throw new Error(`Playwright failed in: ${failedFiles.join(', ')}`);
