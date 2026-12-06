// File: tests/F25-acceptance.test.ts
// Acceptance test di F25.
// Reali (integration/mvp):
// - GET /health (200 «ok» finché il processo vive); GET /ready (503 se il database non risponde o lo schema non coincide, F24);
// - `runtime_heartbeats` (F24); `mentat_schema_migrations`; GET /api/admin/secrets (`keyState`, `credentialCount`);
// - `mentat secrets recover --reload | --discard --confirm=DISCARD_CREDENTIALS`; `mentat capabilities --json`, `mentat build-info`;
// - `configureModel`/`verifyModel`/`getModelVerification`; `requestDataExport` (lavoro del worker);
// - harness: `killWorkers`, `stopWorkersGracefully`, `startWorker`, `restart({ artifactChecker: 'unavailable' })`.
// Superfici verificate:
// - GET /api/admin/status (solo amministratore) e `mentat status --json` restituiscono lo stesso oggetto:
//   { overall: 'ready' | 'degraded' | 'not_ready',
//     database: { reachable: boolean, schema: { state: 'compatible' | 'older' | 'newer', applied: number, expected: number } },
//     workers: { state: 'running' | 'stale' | 'stopped', heartbeats: [{ kind, version, beatAt, ageSeconds, state: 'fresh' | 'stale' }] },
//     queues: [{ type, waiting, oldestAgeSeconds }], jobs: { failed: number, uncertain: number },
//     providers: [{ role, modelConfigId, provider, model, state: 'ok' | 'degraded' | 'not_configured',
//                   verification: { status, completedAt } | null, lastError: { at, message } | null }],
//     secrets: { keyState, credentialCount, blockedFunctions: string[], reason: string | null },
//     build: { version, commit, repositoryUrl }, capabilities: Record<string, { available, reason }> };
//   `mentat status` senza `--json` stampa le stesse classi in parole;
// - UI: in /admin la regione «Stato operativo» con il pulsante «Aggiorna lo stato» e una voce per area (`role="listitem"`, nome accessibile
//   «Database», «Worker», «Code», «Provider», «Chiave master», «Build», «Capacità») il cui testo dice lo stato in parole;
// - un worker avviato con database irraggiungibile ritenta con attese crescenti e lo scrive nel log («nuovo tentativo tra N s»);
//   configurazione invalida e build mancante: uscita ≠ 0 con un messaggio che nomina il file;
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, connect as tcpConnect, type Server } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDER_ROLE_NAMES, type ProviderRole } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; cookie: string; client: MentatClient; accountId: string };
type Status = {
  overall: string;
  database: { reachable: boolean; schema: { state: string; applied: number; expected: number } };
  workers: { state: string; heartbeats: { kind: string; version: string; beatAt: string; ageSeconds: number; state: string }[] };
  queues: { type: string; waiting: number; oldestAgeSeconds: number }[];
  jobs: { failed: number; uncertain: number };
  providers: { role: string; modelConfigId: string; provider: string; model: string; state: string; verification: { status: string } | null; lastError: { at: string; message: string } | null }[];
  secrets: { keyState: string; credentialCount: number; blockedFunctions: string[]; reason: string | null };
  build: { version: string; commit: string; repositoryUrl: string };
  capabilities: Record<string, { available: boolean; reason: string | null }>;
};

const PASSWORD = 'a-long-f25-password';
const API_KEY = 'sk-f25-secret-provider-key-7781';
const TOPIC_MARKER = 'F25-ARGOMENTO-PRIVATO';
const DAY0 = Date.parse('2026-06-01T08:00:00.000Z');

let nowMs = DAY0;
let environment: TestEnvironment;
let browser: Browser;
let providerUrl = '';
let providerFails = false;
const admin: Account = { email: 'f25-admin@example.test', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const ada: Account = { email: 'f25-ada@example.test', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const learnerFacts: string[] = [];

const provider = createHttpServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    if (providerFails) { response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"upstream exploded"}}'); return; }
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    const name = input.tools?.[0]?.function.name ?? 'explain';
    const args = name === 'propose_roadmap'
      ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Usare una join', requiredLevel: 2 }], performances: [] }
      : { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Ecco.' } };
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'f25', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"f25","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function connect(account: Account): void {
  account.client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (account.cookie) headers.set('cookie', account.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}
async function login(account: Account): Promise<void> {
  account.cookie = '';
  connect(account);
  await account.client.login({ identifier: account.email, password: PASSWORD });
}
async function restart(options?: Parameters<TestEnvironment['restart']>[0]): Promise<void> {
  await environment.restart(options);
  for (const account of [admin, ada]) await login(account);
}
const call = (account: Account | null, path: string) => fetch(`${environment.baseUrl}${path}`, { headers: account ? { cookie: account.cookie } : {} });
async function apiStatus(): Promise<Status> {
  const response = await call(admin, '/api/admin/status');
  expect(response.status).toBe(200);
  return await response.json() as Status;
}
const cliStatus = async () => JSON.parse(await environment.runCli(['status', '--json'])) as Status;
async function cliOutcome(args: string[]): Promise<{ ok: boolean; output: string }> {
  try { return { ok: true, output: await environment.runCli(args) }; } catch (error) { return { ok: false, output: String(error) }; }
}
async function sql(statement: string, params: unknown[] = []): Promise<void> {
  const database = createDatabase(environment.databaseUrl, 1);
  try { await database.pool.query(statement, params); } finally { await database.pool.end(); }
}
async function sqlCount(statement: string, params: unknown[] = []): Promise<number> {
  const database = createDatabase(environment.databaseUrl, 1);
  try { return (await database.pool.query<{ count: number }>(statement, params)).rows[0]?.count ?? 0; } finally { await database.pool.end(); }
}

/** A worker process outside the harness, with the harness environment changed as asked. */
function workerProcess(overrides: Record<string, string>): { child: ChildProcess; output: () => string } {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: environment.databaseUrl, MENTAT_MASTER_KEY_FILE: environment.masterKeyFile, MENTAT_EXPORT_DIR: environment.exportDirectory,
    MENTAT_TEST_MODE: '1', MENTAT_TEST_NOW: new Date(nowMs).toISOString(), MENTAT_DEPLOYMENT_MODE: 'self-hosted', ...overrides };
  if (!('MENTAT_BUILD_INFO_FILE' in overrides)) {
    const buildFile = join(mkdtempSync(join(tmpdir(), 'f25-build-')), 'build-info.json');
    writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'https://example.test/mentat', commit: '', version: '0.0.0-test' }));
    env.MENTAT_BUILD_INFO_FILE = buildFile;
  }
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('apps/worker/src/main.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  return { child, output: () => output };
}
async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
}

/** Nothing individual: no learner identity, content, export or credential in what the status shows. */
function expectAggregate(text: string): void {
  for (const secret of [...learnerFacts, API_KEY, PASSWORD]) expect(text, secret).not.toContain(secret);
  // IPOTESI: nessuna chiave di risposta, prompt o progresso individuale nel JSON di stato.
  // F25 (adattamento, revisione L3): `capabilities.email` è il nome della capacità SMTP (le chiavi devono coincidere con
  // `mentat capabilities --json`), con valore `{ available, reason }`: è l'unica eccezione, nessun altro valore di quelle chiavi passa.
  expect(text).not.toMatch(/"(accountId|projectId|exportId|answer|prompt|evidenceId)":|"email":(?!\{"available")/);
}
/** ROLES: the lines `  - <role>: …` of the «Provider» entry of `mentat status`. */
function providerDetails(words: string): string[] {
  const lines = words.split('\n');
  const start = lines.findIndex((line) => line.startsWith('Provider: '));
  const end = lines.findIndex((line, index) => index > start && !line.startsWith('  - '));
  return lines.slice(start + 1, end).map((line) => line.slice('  - '.length));
}
/** ROLES: the role name each provider line starts with, checked against the contract's map. */
function roleNamesOf(details: readonly string[]): string[] {
  const names = new Set(Object.values(PROVIDER_ROLE_NAMES));
  return details.map((detail) => {
    const name = detail.slice(0, detail.indexOf(': '));
    expect(names, `«${name}» is not a role name of the contract`).toContain(name);
    return name;
  });
}

describe('F25 acceptance: salute e stato operativo aggregati, classi di stato, guasti chiari e recupero', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: PASSWORD, birthYear: 1980 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_api_key', '--provider', 'openai-compatible', '--secret-stdin'], `${API_KEY}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    const apiKeyCredentialId = credentials.find(({ kind }) => kind === 'provider_api_key')!.credentialId;
    await admin.client.configureModel({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'roadmap', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'api_key', model: 'tutor', endpointCredentialId, apiKeyCredentialId, parameters: {} });
    // A learner with individual facts: a project, its topic, an export.
    ada.accountId = (await admin.client.createAccount({ email: ada.email, password: PASSWORD, birthYear: 1995 })).accountId;
    await login(ada);
    browser = await chromium.launch();
  }, 300_000);

  // A learner with individual facts: a project, its topic, an export. Prepared by the first test that runs (expect.poll is not allowed
  // in a hook).
  let learnerPrepared: Promise<void> | undefined;
  const prepareLearner = (): Promise<void> => learnerPrepared ??= (async () => {
    const { projectId } = await ada.client.createProject({ commandId: newCommandId(), topic: TOPIC_MARKER, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await ada.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
    const exportReceipt = await ada.client.requestDataExport({ commandId: newCommandId() });
    learnerFacts.push(ada.email, ada.accountId, projectId, TOPIC_MARKER, JSON.stringify(exportReceipt).match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0] ?? ada.accountId);
  })();

  afterAll(async () => {
    await browser?.close();
    await environment?.close();
    provider.close();
  });

  it('health, readiness e stato: database, schema, heartbeat, code, falliti, provider per ruolo, verifica, ultimo errore, chiave, build, capacità; nulla di individuale', async () => {
    await prepareLearner();
    const health = await call(null, '/health');
    expect(health.status).toBe(200);
    expect((await call(null, '/ready')).status).toBe(200);
    // Learners do not read the operational status.
    expect([403, 404]).toContain((await call(ada, '/api/admin/status')).status);
    // Nor does anyone without a session.
    expect((await call(null, '/api/admin/status')).status).toBe(401);

    const status = await apiStatus();
    expect(status.overall).toBe('ready');
    // Review L7: `mentat status --check` exits 0 only while the instance is ready.
    expect((await cliOutcome(['status', '--check'])).ok).toBe(true);
    expect(status.database).toMatchObject({ reachable: true, schema: { state: 'compatible' } });
    expect(status.database.schema.applied).toBe(status.database.schema.expected);
    // The worker publishes a persisted heartbeat, every 10 s (F24): fresh.
    expect(status.workers.state).toBe('running');
    expect(status.workers.heartbeats.filter(({ kind, state }) => kind === 'worker' && state === 'fresh').length).toBeGreaterThan(0);
    for (const heartbeat of status.workers.heartbeats) expect(heartbeat.version).toBe('0.0.0-test');
    // Build and capabilities, as the existing commands state them.
    const buildInfo = JSON.parse(await environment.runCli(['build-info'])) as { version: string; commit: string; repositoryUrl: string };
    expect(status.build).toMatchObject({ version: buildInfo.version, repositoryUrl: buildInfo.repositoryUrl });
    expect(Object.keys(status.capabilities).sort()).toEqual(Object.keys(JSON.parse(await environment.runCli(['capabilities', '--json'])) as object).sort());
    expect(status.secrets).toMatchObject({ keyState: 'ready', blockedFunctions: [], reason: null });
    expect(status.secrets.credentialCount).toBe(2);

    // Queues by type and age: with the worker stopped, a learner's export waits.
    await environment.stopWorkersGracefully();
    await ada.client.requestDataExport({ commandId: newCommandId() }).catch(() => undefined);
    const waiting = await apiStatus();
    expect(waiting.workers.state).toBe('stopped');
    expect(waiting.overall).not.toBe('ready');
    const queued = waiting.queues.filter(({ waiting: count }) => count > 0);
    expect(queued.length).toBeGreaterThan(0);
    for (const queue of queued) {
      expect(queue.type).toMatch(/^[a-z_]+$/);
      expect(queue.oldestAgeSeconds).toBeGreaterThanOrEqual(0);
    }
    await environment.startWorker();
    await expect.poll(async () => (await apiStatus()).workers.state, { timeout: 60_000 }).toBe('running');

    // Provider for role: a failing provider degrades the role, with the verification and the last error, redacted.
    providerFails = true;
    const tutor = (await admin.client.listModelConfigurations()).find(({ role }) => role === 'tutor')!;
    const { verificationId } = await admin.client.verifyModel({ role: 'tutor', modelConfigId: tutor.modelConfigId, approved: true });
    await expect.poll(async () => (await admin.client.getModelVerification(verificationId)).status, { timeout: 120_000 }).not.toMatch(/^(queued|running)$/);
    const degraded = await apiStatus();
    const tutorStatus = degraded.providers.find(({ role }) => role === 'tutor')!;
    // IPOTESI: una verifica fallita per errore del provider rende il ruolo `degraded` e ne registra l'ultimo errore.
    expect(tutorStatus).toMatchObject({ modelConfigId: tutor.modelConfigId, provider: 'openai-compatible', model: 'tutor', state: 'degraded' });
    expect(tutorStatus.verification?.status).toBe((await admin.client.getModelVerification(verificationId)).status);
    expect(tutorStatus.lastError?.message).toEqual(expect.any(String));
    // The roadmap role is a separate function: not degraded by the Tutor's failure.
    expect(degraded.providers.find(({ role }) => role === 'roadmap_generator')?.state).toBe('ok');
    // IPOTESI: i ruoli senza configurazione compaiono come `not_configured`.
    expect(degraded.providers.find(({ role }) => role === 'reviewer')?.state).toBe('not_configured');
    expect(degraded.overall).toBe('degraded');
    expect((await call(null, '/ready')).status).toBe(200);
    providerFails = false;

    // CLI and API show the same classes; the CLI also says them in words.
    const cli = await cliStatus();
    expect(cli.overall).toBe(degraded.overall);
    expect(cli.database).toEqual(degraded.database);
    expect(cli.workers.state).toBe(degraded.workers.state);
    expect(cli.providers.map(({ role, state }) => [role, state])).toEqual(degraded.providers.map(({ role, state }) => [role, state]));
    expect(cli.secrets).toEqual(degraded.secrets);
    const words = await environment.runCli(['status']);
    // IPOTESI: parole dello stato nella CLI.
    expect(words).toMatch(/degradat/i);
    expect(words).toMatch(/database/i);
    // ROLES: each provider line names its role with the contract's map (the evaluator «Reviewer»), never another word.
    expect(roleNamesOf(providerDetails(words))).toEqual(cli.providers.map(({ role }) => PROVIDER_ROLE_NAMES[role as ProviderRole]));
    expect(words).toContain('  - Reviewer: non configurato');
    expect((await cliOutcome(['status', '--check'])).ok).toBe(false);

    // Nothing individual, credentials redacted: API, CLI JSON and words.
    for (const text of [JSON.stringify(degraded), JSON.stringify(cli), words]) expectAggregate(text);

    // Review M1/L2: a role in `subscription` mode invokes with the personal ChatGPT access of each learner. A learner's refused access
    // (401, reconnection), personal quota (429) or an invocation Mentat cancelled itself is not an instance state: the role is not
    // degraded, and no instant or sentence about those events appears.
    const solver = await admin.client.configureModel({ role: 'solver', provider: 'openai', api: 'openai-responses', accessMode: 'subscription', model: 'gpt-6.1-sol', endpointCredentialId: null, apiKeyCredentialId: null, parameters: {} });
    const beforePersonal = await apiStatus();
    expect(beforePersonal.providers.find(({ role }) => role === 'solver')).toMatchObject({ state: 'ok', lastError: null });
    const personalAt = [61_000, 62_000, 63_000].map((offset) => new Date(nowMs + offset).toISOString());
    // Subscription endpoints cannot be redirected to the test provider: the persisted outcome stands in for the learner's invocation (as in
    // tests/tutor-conversation.test.ts), attached to the owner of an existing attempt.
    const personalFailures = [
      ['configuration_error', 'provider_fault', 'reconnect_required', 401, null],
      ['rejected', 'provider_fault', 'quota_exhausted', 429, null],
      ['failed', 'stopped', null, null, 'cancelled'],
    ] as const;
    for (const [index, [attemptStatus, cause, unavailability, providerStatus, stopReason]] of personalFailures.entries()) {
      await sql(`INSERT INTO provider_attempts (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, cause,
          unavailability, provider_status, stop_reason, started_at, completed_at)
        SELECT gen_random_uuid(), verification_id, work_id, cycle_id, $1::text, 'solver', attempt_number + 1000 + $2::int, $3::text, $3::text, $4::text,
          $5::text, $6::int, $7::text, $8::timestamptz, $8::timestamptz
        FROM provider_attempts WHERE verification_id = $9::uuid ORDER BY attempt_number LIMIT 1`,
      [solver.modelConfigId, index, attemptStatus, cause, unavailability, providerStatus, stopReason, personalAt[index], verificationId]);
    }
    expect(await sqlCount('SELECT count(*)::int AS count FROM provider_attempts WHERE model_config_id = $1', [solver.modelConfigId])).toBe(personalFailures.length);
    const afterPersonal = await apiStatus();
    expect(afterPersonal.providers.find(({ role }) => role === 'solver')).toMatchObject({ state: 'ok', lastError: null });
    expect(afterPersonal.overall).toBe(beforePersonal.overall);
    for (const text of [JSON.stringify(afterPersonal), JSON.stringify(await cliStatus()), await environment.runCli(['status'])]) {
      for (const at of personalAt) expect(text).not.toContain(at);
      expect(text).not.toMatch(/ricollegare|quota|HTTP 401|HTTP 429|interrotta/i);
    }
  }, 600_000);

  it('heartbeat scaduto, worker fermo e recupero; schema incompatibile; chiave assente con motivo e ripristino dalla CLI', async () => {
    await prepareLearner();
    // Heartbeat expired: a crashed worker leaves its row; 31 s later on the instance clock it is stale.
    await environment.killWorkers();
    nowMs += 31_000;
    await restart();
    await environment.stopWorkersGracefully();
    const stale = await cliStatus();
    expect(stale.workers.state).toBe('stale');
    expect(stale.workers.heartbeats.some(({ kind, state }) => kind === 'worker' && state === 'stale')).toBe(true);
    expect(stale.workers.heartbeats.find(({ kind, state }) => kind === 'worker' && state === 'stale')!.ageSeconds).toBeGreaterThanOrEqual(30);
    expect((await apiStatus()).workers.state).toBe('stale');
    // Recovery: a new worker beats again.
    await environment.startWorker();
    await expect.poll(async () => (await apiStatus()).workers.state, { timeout: 60_000 }).toBe('running');

    // Incompatible schema: not ready, with the reason, in API and CLI.
    await sql("INSERT INTO mentat_schema_migrations (name, applied_at) VALUES ('9999_F25_future.sql', now())");
    try {
      await expect.poll(async () => (await call(null, '/ready')).status, { timeout: 60_000 }).toBe(503);
      expect((await call(null, '/health')).status).toBe(200);
      const newer = await cliStatus();
      expect(newer.database.schema.state).toBe('newer');
      expect(newer.overall).toBe('not_ready');
    } finally {
      await sql("DELETE FROM mentat_schema_migrations WHERE name = '9999_F25_future.sql'");
    }
    await expect.poll(async () => (await call(null, '/ready')).status, { timeout: 60_000 }).toBe(200);

    // Master key absent: the app starts; status says which functions are blocked and why; the CLI restores the key or discards only the credentials.
    const keyCopy = join(mkdtempSync(join(tmpdir(), 'f25-key-')), 'key.json');
    copyFileSync(environment.masterKeyFile, keyCopy);
    rmSync(environment.masterKeyFile);
    await restart();
    expect((await call(null, '/health')).status).toBe(200);
    expect((await call(null, '/ready')).status).toBe(200);
    const missing = await apiStatus();
    expect(missing.secrets.keyState).toBe('missing');
    expect(missing.secrets.credentialCount).toBe(2);
    expect(missing.secrets.blockedFunctions.length).toBeGreaterThan(0);
    // IPOTESI: il motivo nomina la chiave master e i comandi di ripristino.
    expect(missing.secrets.reason).toMatch(/chiave/i);
    expect(missing.secrets.reason).toMatch(/secrets recover/);
    expect((await cliStatus()).secrets).toEqual(missing.secrets);
    expectAggregate(JSON.stringify(missing));
    copyFileSync(keyCopy, environment.masterKeyFile);
    await environment.runCli(['secrets', 'recover', '--reload']);
    expect((await apiStatus()).secrets).toMatchObject({ keyState: 'ready', blockedFunctions: [], reason: null });
    rmSync(environment.masterKeyFile);
    await restart();
    expect((await apiStatus()).secrets.keyState).toBe('missing');
    const refused = await cliOutcome(['secrets', 'recover', '--discard']);
    expect(refused.ok).toBe(false);
    await environment.runCli(['secrets', 'recover', '--discard', '--confirm=DISCARD_CREDENTIALS']);
    expect((await apiStatus()).secrets).toMatchObject({ keyState: 'ready', credentialCount: 0, blockedFunctions: [] });
    // Only the credentials: the learner's project is still there.
    expect((await ada.client.listProjects()).length).toBe(1);

    // A missing capability disables only its function.
    await restart({ artifactChecker: 'unavailable' });
    const capabilities = await apiStatus();
    expect(capabilities.capabilities.staticArtifacts).toMatchObject({ available: false });
    expect(capabilities.capabilities.staticArtifacts!.reason).toEqual(expect.any(String));
    expect((await call(null, '/ready')).status).toBe(200);
    expect(capabilities.database.reachable).toBe(true);
    await restart();
  }, 900_000);

  it('errori fatali chiari, attesa con backoff sul database, recupero del worker dopo un crash', async () => {
    await prepareLearner();
    // Invalid configuration: a clear fatal error, never ready.
    const badLimits = join(mkdtempSync(join(tmpdir(), 'f25-limits-')), 'limits.json');
    writeFileSync(badLimits, '{ "poolSignals": ');
    const invalid = workerProcess({ MENTAT_LIMITS_FILE: badLimits });
    const [invalidCode] = await once(invalid.child, 'exit');
    expect(invalidCode).not.toBe(0);
    expect(invalid.output()).not.toMatch(/WORKER_READY/);
    // IPOTESI: il messaggio nomina il file di configurazione.
    expect(invalid.output()).toContain(badLimits);

    // Missing build information: a clear fatal error.
    const missingBuild = workerProcess({ MENTAT_BUILD_INFO_FILE: join(tmpdir(), 'f25-no-build', 'build-info.json') });
    const [buildCode] = await once(missingBuild.child, 'exit');
    expect(buildCode).not.toBe(0);
    expect(missingBuild.output()).toMatch(/build/i);
    expect(missingBuild.output()).not.toMatch(/WORKER_READY/);

    // Database unreachable at start: the worker waits with growing back-off, then serves once the database answers. The gate keeps its
    // port for the whole test (no other process can take it): it drops every connection until it is opened, then forwards to Postgres.
    const target = new URL(environment.databaseUrl);
    let open = false;
    const gate: Server = createServer((socket) => {
      if (!open) { socket.destroy(); return; }
      const upstream = tcpConnect(Number(target.port || 5432), target.hostname);
      socket.pipe(upstream).pipe(socket);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
    });
    gate.listen(0, '127.0.0.1');
    await once(gate, 'listening');
    const proxied = new URL(environment.databaseUrl);
    proxied.hostname = '127.0.0.1';
    proxied.port = String((gate.address() as AddressInfo).port);
    const waiting = workerProcess({ DATABASE_URL: proxied.toString() });
    try {
      // IPOTESI: il log dice il nuovo tentativo e l'attesa, che cresce.
      await expect.poll(() => (waiting.output().match(/nuovo tentativo tra (\d+(?:[.,]\d+)?) ?s/gi) ?? []).length, { timeout: 90_000 }).toBeGreaterThanOrEqual(3);
      const delays = [...waiting.output().matchAll(/nuovo tentativo tra (\d+(?:[.,]\d+)?) ?s/gi)].map((match) => Number(match[1]!.replace(',', '.')));
      expect(delays.at(-1)!).toBeGreaterThan(delays[0]!);
      expect(waiting.child.exitCode).toBeNull();
      expect(waiting.output()).not.toMatch(/WORKER_READY/);
      open = true;
      await expect.poll(() => waiting.output(), { timeout: 120_000 }).toMatch(/WORKER_READY/);
    } finally {
      await stopProcess(waiting.child);
      gate.close();
    }

    // A crash of the worker and its recovery, as Compose would restart it.
    await environment.killWorkers();
    await environment.startWorker();
    await expect.poll(async () => (await apiStatus()).workers.state, { timeout: 60_000 }).toBe('running');
  }, 600_000);

  it('flusso Playwright: nomi accessibili, tastiera e stati in parole senza dipendere dal colore', async () => {
    await prepareLearner();
    // F25 (adattamento): i worker uccisi nel test precedente hanno heartbeat all'istante fisso dell'istanza, freschi finché l'orologio
    // non avanza; 31 s dopo sono scaduti e, fermato il worker vivo, nessun worker è attivo.
    nowMs += 31_000;
    await restart();
    await environment.stopWorkersGracefully();
    const context = await browser.newContext({ baseURL: environment.baseUrl! });
    const [name, ...rest] = admin.cookie.split('=');
    await context.addCookies([{ name: name!, value: rest.join('='), url: environment.baseUrl! }]);
    const page = await context.newPage();
    try {
      await page.goto('/admin');
      const region = page.getByRole('region', { name: 'Stato operativo' });
      await expect.poll(() => region.count(), { timeout: 60_000 }).toBe(1);
      // Keyboard only: the refresh button is reachable with Tab and works with Enter.
      let reached = false;
      for (let presses = 0; presses < 300 && !reached; presses += 1) {
        await page.keyboard.press('Tab');
        reached = await page.evaluate(() => document.activeElement?.textContent?.trim() === 'Aggiorna lo stato');
      }
      expect(reached).toBe(true);
      await page.keyboard.press('Enter');
      const item = (label: string) => region.getByRole('listitem', { name: label });
      for (const label of ['Database', 'Worker', 'Code', 'Provider', 'Chiave master', 'Build', 'Capacità']) await expect.poll(() => item(label).count(), { timeout: 60_000 }).toBe(1);
      // States in words: the stopped worker is said, not only coloured.
      await expect.poll(async () => (await item('Worker').innerText()), { timeout: 60_000 }).toMatch(/fermo/i);
      expect(await item('Database').innerText()).toMatch(/raggiungibile/i);
      expect(await item('Chiave master').innerText()).toMatch(/pronta|presente/i);
      // Without colour: the same words with every colour removed.
      await page.emulateMedia({ forcedColors: 'active' });
      await page.addStyleTag({ content: '* { color: #000 !important; background: #fff !important; border-color: #000 !important; }' });
      expect(await item('Worker').innerText()).toMatch(/fermo/i);
      // Restart the worker: after a refresh the page says it is running.
      await environment.startWorker();
      await expect.poll(async () => { await region.getByRole('button', { name: 'Aggiorna lo stato' }).press('Enter'); return item('Worker').innerText(); }, { timeout: 60_000 }).toMatch(/attivo|in esecuzione/i);
      expectAggregate(await region.innerText());
      // ROLES: the page names the roles with the contract's map, in the status and in the model settings of the same page.
      const status = await apiStatus();
      expect(roleNamesOf((await item('Provider').locator('details li').allTextContents()).map((text) => text.trim())))
        .toEqual(status.providers.map(({ role }) => PROVIDER_ROLE_NAMES[role as ProviderRole]));
      await page.getByTestId('admin-tab-modelli').click();
      for (const [role, name] of Object.entries(PROVIDER_ROLE_NAMES)) {
        await expect.poll(() => page.getByTestId(`model-role-row-${role}`).locator('.row-title').textContent(), { timeout: 60_000 }).toBe(name);
      }
    } finally {
      await context.close();
    }
  }, 600_000);
});
