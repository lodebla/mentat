// B-TESTMODE (review B7): test mode is read in one place and is visible when active.
// - web and worker write one line at start when test mode is active, naming the active switches, never their values;
// - on a process that does not declare itself a test instance (`MENTAT_INSTANCE_KIND` other than `test`), active test mode makes
//   `GET /api/admin/status` and `mentat status` `degraded`, with `testMode: { reason: 'modalità di test attiva', switches }`: the reading
//   process's own, and those each fresh web or worker process reports in its heartbeat (they may run with other environments);
// - a malformed JSON override is named, never parsed, by the status and the start-up line;
// - on the harness instances, which declare themselves `test`, and without test mode, the status is unchanged (no `testMode`).
import { spawn, type ChildProcess } from 'node:child_process';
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
const MALFORMED_VALUE = '{"solver": valore-malformato-43';
const REASON = 'modalità di test attiva';
let environment: TestEnvironment;
let buildFile = '';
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
/** A process of this instance outside the harness, with its own environment: only the variables given, over the connection. */
function startOutside(entry: string, args: readonly string[], variables: Record<string, string>): { child: ChildProcess; output: () => string } {
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATABASE_URL: environment.databaseUrl, MENTAT_MASTER_KEY_FILE: environment.masterKeyFile,
    MENTAT_EXPORT_DIR: environment.exportDirectory, MENTAT_BUILD_INFO_FILE: buildFile, MENTAT_DEPLOYMENT_MODE: 'self-hosted', ...variables } as unknown as NodeJS.ProcessEnv;
  const child = spawn(process.execPath, ['--import', 'tsx', resolve(entry), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  return { child, output: () => output };
}
async function cliOutside(args: readonly string[], variables: Record<string, string>): Promise<string> {
  const cli = startOutside('apps/cli/src/index.ts', args, variables);
  if (cli.child.exitCode === null) await once(cli.child, 'exit');
  return cli.output();
}

describe('B-TESTMODE acceptance: modalità di test centralizzata e visibile', () => {
  beforeAll(async () => {
    // The switch lists below are exact: the harness's default coverage switch (MENTAT_TEST_TARGETS_COVERED) stays off here.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, coverage: 'recorded' });
    await client().bootstrap({ code: await createBootstrapCode(environment), email: 'testmode-admin@example.test', password: PASSWORD, birthYear: 1980 });
    buildFile = join(mkdtempSync(join(tmpdir(), 'testmode-build-')), 'build-info.json');
    writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'https://example.test/mentat', commit: '', version: '0.0.0-test' }));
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

  it('CLI senza modalità di test: nessuna sezione, anche con interruttori presenti; con un override JSON malformato lo nomina senza leggerlo', async () => {
    const off = { MENTAT_INSTANCE_KIND: 'production', MENTAT_TEST_TELEMETRY_INFORMATION_VERSION: TELEMETRY_VALUE };
    expect(JSON.parse(await cliOutside(['status', '--json'], off))).not.toHaveProperty('testMode');
    expect(await cliOutside(['status'], off)).not.toMatch(/modalità di test/i);

    const malformed = { MENTAT_TEST_MODE: '1', MENTAT_TEST_NOW: environment.clock.now().toISOString(), MENTAT_INSTANCE_KIND: 'production',
      MENTAT_TEST_PROMPT_REVISIONS: MALFORMED_VALUE };
    const output = await cliOutside(['status', '--json'], malformed);
    expect(JSON.parse(output)).toMatchObject({ overall: 'degraded', testMode: { reason: REASON, switches: ['MENTAT_TEST_PROMPT_REVISIONS'] } });
    expect(output).not.toContain('valore-malformato-43');
  });

  it('worker con modalità di test su un processo non dichiarato di test, app dichiarata di test: API e CLI degraded con gli interruttori del worker', async () => {
    const worker = startOutside('apps/worker/src/main.ts', [], { MENTAT_TEST_MODE: '1', MENTAT_TEST_NOW: environment.clock.now().toISOString(),
      MENTAT_INSTANCE_KIND: 'production', MENTAT_TEST_TELEMETRY_INFORMATION_VERSION: TELEMETRY_VALUE });
    try {
      await expect.poll(worker.output, { timeout: 90_000 }).toContain('WORKER_READY');
      expect(worker.output()).toMatch(/Modalità di test attiva.*MENTAT_TEST_TELEMETRY_INFORMATION_VERSION/);
      expect(worker.output()).not.toContain(TELEMETRY_VALUE);
      const testMode = { reason: REASON, switches: ['MENTAT_TEST_TELEMETRY_INFORMATION_VERSION'] };
      // The web app and the harness CLI declare themselves `test`: what they report comes from the worker's heartbeat.
      expect(await apiStatus()).toMatchObject({ overall: 'degraded', testMode });
      expect(await cliStatus()).toMatchObject({ overall: 'degraded', testMode });
      expect(await environment.runCli(['status'])).toMatch(/modalità di test attiva[\s\S]*MENTAT_TEST_TELEMETRY_INFORMATION_VERSION/);
    } finally {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        const exit = once(worker.child, 'exit');
        worker.child.kill('SIGTERM');
        await exit;
      }
    }
    // Its graceful stop removes its heartbeat: the status is the harness's again.
    expect(await apiStatus()).not.toHaveProperty('testMode');
  }, 180_000);

  it('istanza non dichiarata di test con interruttori attivi: degraded «modalità di test attiva» da API e CLI; il log nomina gli interruttori senza valori', async () => {
    await environment.restart({ instanceKind: 'production', telemetryInformationVersion: TELEMETRY_VALUE, reviewerPromptVersion: REVIEWER_VALUE });
    cookie = '';
    await client().login({ identifier: 'testmode-admin@example.test', password: PASSWORD });
    const switches = ['MENTAT_TEST_REVIEWER_PROMPT_VERSION', 'MENTAT_TEST_TELEMETRY_INFORMATION_VERSION'];
    const status = await apiStatus();
    expect(status.overall).toBe('degraded');
    expect(status.testMode).toEqual({ reason: REASON, switches });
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
});
