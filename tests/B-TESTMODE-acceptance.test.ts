// B-TESTMODE (review B7): test mode is read in one place and is visible when active.
// - web and worker write one line at start when test mode is active, naming the active switches, never their values;
// - on an instance that does not declare itself a test instance (`MENTAT_INSTANCE_KIND` other than `test`), active test mode makes
//   `GET /api/admin/status` and `mentat status` `degraded`, with `testMode: { reason: 'modalità di test attiva', switches }`;
// - on the harness instances, which declare themselves `test`, and without test mode, the status is unchanged (no `testMode`).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Status = { overall: string; testMode?: { reason: string; switches: string[] } };

const PASSWORD = 'a-long-testmode-password';
const TELEMETRY_VALUE = 'telemetria-valore-riservato-41';
const REVIEWER_VALUE = 'reviewer-valore-riservato-42';
let environment: TestEnvironment;
let cookie = '';

function client(): MentatClient {
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}
async function apiStatus(): Promise<Status> {
  const response = await fetch(`${environment.baseUrl}/api/admin/status`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return await response.json() as Status;
}
const cliStatus = async () => JSON.parse(await environment.runCli(['status', '--json'])) as Status;
async function cliCheckOk(): Promise<boolean> {
  try { await environment.runCli(['status', '--check']); return true; } catch { return false; }
}
/** The start output of each process of the environment, by name. */
function startLines(name: 'web' | 'worker'): string[] {
  return environment.logs.split(/\n(?=\[(?:web|worker)\]\n)/).filter((section) => section.startsWith(`[${name}]\n`))
    .flatMap((section) => section.split('\n')).filter((line) => /modalità di test/i.test(line));
}

describe('B-TESTMODE acceptance: modalità di test centralizzata e visibile', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    await client().bootstrap({ code: await createBootstrapCode(environment), email: 'testmode-admin@example.test', password: PASSWORD, birthYear: 1980 });
  }, 300_000);

  afterAll(async () => {
    await environment?.close();
  });

  it('istanza di test: una riga all’avvio di web e worker, stato invariato', async () => {
    for (const name of ['web', 'worker'] as const) {
      expect(startLines(name), name).toEqual([expect.stringMatching(/Modalità di test attiva.*nessun interruttore/)]);
    }
    const status = await apiStatus();
    expect(status.overall).toBe('ready');
    expect(status).not.toHaveProperty('testMode');
    expect(await cliStatus()).not.toHaveProperty('testMode');
    expect(await cliCheckOk()).toBe(true);
  });

  it('istanza non dichiarata di test con interruttori attivi: degraded «modalità di test attiva» da API e CLI; il log nomina gli interruttori senza valori', async () => {
    await environment.restart({ instanceKind: 'production', telemetryInformationVersion: TELEMETRY_VALUE, reviewerPromptVersion: REVIEWER_VALUE });
    cookie = '';
    await client().login({ identifier: 'testmode-admin@example.test', password: PASSWORD });
    const switches = ['MENTAT_TEST_REVIEWER_PROMPT_VERSION', 'MENTAT_TEST_TELEMETRY_INFORMATION_VERSION'];
    const status = await apiStatus();
    expect(status.overall).toBe('degraded');
    expect(status.testMode).toEqual({ reason: 'modalità di test attiva', switches });
    const cli = await cliStatus();
    expect(cli.overall).toBe('degraded');
    expect(cli.testMode).toEqual(status.testMode);
    expect(await environment.runCli(['status'])).toMatch(/modalità di test attiva/);
    expect(await cliCheckOk()).toBe(false);
    for (const name of ['web', 'worker'] as const) {
      const lines = startLines(name);
      // The restarted process writes its own line: the last one, with both switches.
      const last = lines.at(-1)!;
      for (const switchName of switches) expect(last, name).toContain(switchName);
      expect(lines.join('\n'), name).not.toMatch(new RegExp(`${TELEMETRY_VALUE}|${REVIEWER_VALUE}`));
    }
  }, 300_000);

  it('senza modalità di test lo stato della CLI non ha la sezione e non la nomina, anche con interruttori presenti', async () => {
    const buildFile = join(mkdtempSync(join(tmpdir(), 'testmode-build-')), 'build-info.json');
    writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'https://example.test/mentat', commit: '', version: '0.0.0-test' }));
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATABASE_URL: environment.databaseUrl,
      MENTAT_MASTER_KEY_FILE: environment.masterKeyFile, MENTAT_BUILD_INFO_FILE: buildFile, MENTAT_INSTANCE_KIND: 'production',
      MENTAT_TEST_TELEMETRY_INFORMATION_VERSION: TELEMETRY_VALUE } as unknown as NodeJS.ProcessEnv;
    const run = async (args: string[]) => {
      const child = spawn(process.execPath, ['--import', 'tsx', resolve('apps/cli/src/index.ts'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
      await once(child, 'exit');
      return output;
    };
    const json = JSON.parse(await run(['status', '--json'])) as Status;
    expect(json).not.toHaveProperty('testMode');
    expect(json.overall).toEqual(expect.any(String));
    expect(await run(['status'])).not.toMatch(/modalità di test/i);
  });
});
