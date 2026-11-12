import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createBootstrapCode, createTestEnvironment } from './index.js';

const repositoryRoot = process.cwd();
const environment = await createTestEnvironment({ startWeb: true, startWorker: true });

try {
  const code = await createBootstrapCode(environment);
  const baseUrl = environment.baseUrl;
  if (!baseUrl) throw new Error('The Playwright web server did not start.');
  const childEnvironment = {
    ...process.env,
    MENTAT_BASE_URL: baseUrl,
    MENTAT_E2E_BOOTSTRAP_TOKEN: code,
  };
  const playwright = spawn('pnpm', ['exec', 'playwright', 'test'], {
    cwd: repositoryRoot,
    env: childEnvironment,
    stdio: 'inherit',
  });
  const [exitCode, signal] = await once(playwright, 'exit');
  if (exitCode !== 0) {
    console.error(environment.logs.replace(/\?[^\s]*/g, '?[redacted]'));
    throw new Error(`Playwright exited with ${signal ?? exitCode}.`);
  }
} finally {
  await environment.close();
}
