import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createBootstrapCode, createTestEnvironment } from './index.js';

const repositoryRoot = process.cwd();
const testDirectory = join(repositoryRoot, 'tests/e2e');
const testFiles = (await readdir(testDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
  .map((entry) => join('tests/e2e', entry.name))
  .sort();

if (testFiles.length === 0) throw new Error('No Playwright spec files were found.');
const failedFiles: string[] = [];

for (const testFile of testFiles) {
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  try {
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
    const playwright = spawn('pnpm', ['exec', 'playwright', 'test', testFile], {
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

if (failedFiles.length > 0) throw new Error(`Playwright failed in: ${failedFiles.join(', ')}`);
