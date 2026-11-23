// T22: acceptance via API pubbliche con Postgres e worker reali, origini HTTPS e DNS locali.
// API ipotizzate (non esistono ancora; adattare senza indebolire i comportamenti verificati):
// - `submit_artifact` accetta `dataSource: { url, format: 'csv' | 'json' }`; la specifica non ha `data` e il worker vi incorpora i `values` scaricati;
// - `StaticArtifact.dataSource: { url, retrievedAt, label }` (label «Dati del … · Fonte") e
//   `StaticArtifact.refresh: { workId, status: 'running' | 'updated' | 'up_to_date' | 'failed', message }`;
// - «Aggiorna dati»: `POST /api/projects/:id/commands/refresh_artifact_data { commandId, artifactId }` → 202 AcceptedReceipt;
//   un secondo comando distinto mentre uno è attivo → 409 `{ conflictType: 'artifact_refresh_in_progress' }`;
// - `GET /api/projects/:id/artifacts/:artifactId/versions/:version` restituisce una versione immutabile;
// - la nuova `semanticSummary` la chiede il worker al modello generatore con il tool `submit_semantic_summary { semanticSummary }`;
// - solo con MENTAT_TEST_MODE=1 il worker risolve i nomi con `MENTAT_TEST_DNS_SERVER` (UDP host:porta) e apre la connessione
//   all'IP già verificato tramite `MENTAT_TEST_EGRESS_ROUTES` (JSON «ip:443» → «127.0.0.1:porta»): controlli di indirizzo,
//   porta 443, TLS, redirect e limiti restano quelli di produzione (stessa sostituzione al confine di repository-intranet-privacy.test.ts).
// La policy dell'istanza (disattivazione e siti ammessi) richiede un ambiente dedicato e non è coperta qui.
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectSnapshot, StaticArtifact } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type ProviderInput = { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: string | { text?: string }[] }[] };
type DataArtifact = StaticArtifact & {
  dataSource?: { url: string; retrievedAt: string; label: string };
  refresh?: { workId: string; status: 'running' | 'updated' | 'up_to_date' | 'failed'; message: string | null };
};
type Receipt = { status: string; workId: string };
type OriginRequest = { host: string; path: string; method: string; headers: IncomingHttpHeaders };

const TUTOR_MODEL = 't22-tutor-model';
const ARTIFACT_MODEL = 't22-artifact-model';
const ROADMAP_MODEL = 't22-roadmap-model';
const PERFORMANCE_ID = crypto.randomUUID();
/** A public address: the address checks accept it; only the test dialer carries it to the local origin. */
const PUBLIC_ADDRESS = '93.184.216.34';
const DATA_URL = 'https://data.example.test/serie.csv';
const ORIGIN_HOSTS = new Set(['data.example.test', 'redirect-http.example.test', 'hops.example.test', 'bomb.example.test', 'slow.example.test', 'rebind.example.test']);
const CHART_SPEC = JSON.stringify({
  mark: 'bar',
  encoding: {
    x: { field: 'anno', type: 'ordinal' },
    y: { field: 'valore', type: 'quantitative', scale: { domain: [0, 10_000] } },
  },
});
const FIRST_CSV = 'anno,valore\n2024,4242\n2025,4343\n';
const SECOND_CSV = 'anno,valore\n2024,5151\n2025,5252\n';
const UNUSABLE_CSV = 'anno,altro\n2024,x\n';
const REBIND_CSV = 'anno,valore\n2024,6161\n';
const FIRST_SUMMARY = 'Le barre mostrano 4242 nel 2024 e 4343 nel 2025.';
const SECOND_SUMMARY = 'Con i dati nuovi le barre salgono a 5151 e 5252.';
const REBIND_SUMMARY = 'Una sola barra a 6161.';
const GOAL_MAIN = 'Mostra l’andamento dei valori pubblicati dalla fonte';
const GOAL_ADDRESSES = 'Prova indirizzi interni scritti in forme alternative';
const GOAL_RESOLUTION = 'Prova DNS misto, redirect verso http e credenziali';
const GOAL_TRANSFER = 'Prova redirect eccessivi, decompressione e lentezza';
const GOAL_REBIND = 'Prova un DNS che cambia risposta dopo il controllo';
const EGRESS_MESSAGE = 'Ecco i dati delle quattro fonti.';

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let fixtureDirectory = '';
let origin: HttpsServer | undefined;
let providerCallId = 0;
const previousEnvironment = {
  MENTAT_TEST_DNS_SERVER: process.env.MENTAT_TEST_DNS_SERVER,
  MENTAT_TEST_EGRESS_ROUTES: process.env.MENTAT_TEST_EGRESS_ROUTES,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
};

const tutorScripts: ScriptedCall[] = [];
const tutorRequests: string[] = [];
const chartOutputs = new Map<string, object[]>();
const generatorCalls: { goal: string; previousFailure: unknown }[] = [];
const refreshSummaries: string[] = [];
const summaryRequests: string[] = [];

let seriesCsv = FIRST_CSV;
let dataMode: 'serve' | 'hold' | 'unavailable' = 'serve';
const heldData: ServerResponse[] = [];
const stalled: { response: ServerResponse; arrivedAt: number; closedAt: number | null }[] = [];
const originRequests: OriginRequest[] = [];
const dnsQueries: { name: string; type: number }[] = [];
let rebindAnswers = 0;
/** About 2 MB once decompressed, a few KB on the wire. */
const bomb = gzipSync(Buffer.alloc(2_000_000, 0x31));

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function userText(input: ProviderInput): string {
  const content = input.messages?.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

/** The generator input is the JSON between the untrusted-data delimiters (goal, previousFailure, …). */
function generatorInput(input: ProviderInput): { goal?: string; previousFailure?: unknown } {
  const text = userText(input);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start < 0 || end < start ? {} : JSON.parse(text.slice(start, end + 1)) as { goal?: string; previousFailure?: unknown };
}

function respondWithToolCall(response: ServerResponse, model: string, call: ScriptedCall): void {
  const chunk = (delta: object, finishReason: string | null) => `data: ${JSON.stringify({
    id: 't22-controlled',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}),
  })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: `t22-call-${++providerCallId}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

// Outputs are chosen by the configured model and the offered tool, never by guessing from the prompt.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tools = (input.tools ?? []).map((tool) => tool.function.name);
    let call: ScriptedCall | undefined;
    if (input.model === ARTIFACT_MODEL && tools.includes('submit_artifact')) {
      const { goal = '', previousFailure = null } = generatorInput(input);
      generatorCalls.push({ goal, previousFailure });
      const output = chartOutputs.get(goal)?.shift();
      if (output) call = { name: 'submit_artifact', args: output };
    } else if (input.model === ARTIFACT_MODEL && tools.includes('submit_semantic_summary')) {
      summaryRequests.push(body);
      const semanticSummary = refreshSummaries.shift();
      if (semanticSummary) call = { name: 'submit_semantic_summary', args: { semanticSummary } };
    } else if (input.model === ROADMAP_MODEL && tools.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [{ id: 'node-a', title: 'Serie', estimatedMinutes: 25, prerequisiteIds: [] }],
        targets: [{ id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Leggere una serie', requiredLevel: 2 }],
        performances: [{ id: PERFORMANCE_ID, description: 'Leggere i dati', conceptIds: ['node-a'] }],
      } };
    } else if (input.model === TUTOR_MODEL && tools.includes('explain')) {
      tutorRequests.push(body);
      const next = tutorScripts.shift();
      if (next && tools.includes(next.name)) call = next;
    }
    if (!call) {
      response.writeHead(500).end('No scripted output for this model and tool set.');
      return;
    }
    respondWithToolCall(response, input.model, call);
  });
});

function ipv4Answers(name: string): string[] {
  if (name === 'mixed.example.test') return [PUBLIC_ADDRESS, '10.0.0.7'];
  if (name === 'rebind.example.test') return rebindAnswers++ === 0 ? [PUBLIC_ADDRESS] : ['127.0.0.1'];
  return [PUBLIC_ADDRESS];
}

// A minimal authoritative DNS for *.example.test: A records only, NXDOMAIN for unknown names.
const dns = createSocket('udp4');
dns.on('message', (query, remote) => {
  const labels: string[] = [];
  let offset = 12;
  while (query[offset] !== 0) {
    const length = query[offset]!;
    labels.push(query.subarray(offset + 1, offset + 1 + length).toString('ascii'));
    offset += length + 1;
  }
  const name = labels.join('.').toLowerCase();
  const type = query.readUInt16BE(offset + 1);
  dnsQueries.push({ name, type });
  const known = ORIGIN_HOSTS.has(name) || name === 'mixed.example.test';
  const answers = (known && type === 1 ? ipv4Answers(name) : []).map((address) => {
    const record = Buffer.alloc(16);
    record.writeUInt16BE(0xc00c, 0);
    record.writeUInt16BE(1, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt32BE(0, 6);
    record.writeUInt16BE(4, 10);
    address.split('.').forEach((part, index) => { record[12 + index] = Number(part); });
    return record;
  });
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(known ? 0x8180 : 0x8183, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  dns.send(Buffer.concat([header, query.subarray(12, offset + 5), ...answers]), remote.port, remote.address);
});

function serveOrigin(request: IncomingMessage, response: ServerResponse): void {
  const host = (request.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  const path = request.url ?? '/';
  originRequests.push({ host, path, method: request.method ?? '', headers: request.headers });
  request.resume();
  // The declared format decides how the body is read, never the Content-Type.
  const csv = (text: string) => { response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(text); };
  const hop = /^\/hop\/(\d+)$/.exec(path);
  if (host === 'data.example.test' && path === '/serie.csv') {
    if (dataMode === 'unavailable') response.writeHead(503).end();
    else if (dataMode === 'hold') heldData.push(response);
    else csv(seriesCsv);
  } else if (host === 'rebind.example.test') {
    csv(REBIND_CSV);
  } else if (host === 'redirect-http.example.test') {
    response.writeHead(302, { location: 'http://data.example.test/serie.csv' }).end();
  } else if (host === 'hops.example.test' && hop) {
    const step = Number(hop[1]);
    if (step < 4) response.writeHead(302, { location: `/hop/${step + 1}` }).end();
    else csv(FIRST_CSV);
  } else if (host === 'bomb.example.test') {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' }).end(bomb);
  } else if (host === 'slow.example.test') {
    const entry = { response, arrivedAt: Date.now(), closedAt: null as number | null };
    response.on('close', () => { entry.closedAt = Date.now(); });
    stalled.push(entry);
  } else {
    response.writeHead(404).end();
  }
}

function releaseHeldData(): void {
  for (const response of heldData.splice(0)) response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(seriesCsv);
}

async function listen(server: NetServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function restoreEnvironment(): void {
  for (const [name, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const chartOutput = (url: string, semanticSummary: string) => ({ type: 'chart', source: CHART_SPEC, semanticSummary, dataSource: { url, format: 'csv' } });
const explainWith = (message: string, goals: readonly string[]): ScriptedCall => ({
  name: 'explain',
  args: { conceptId: 'node-a', intent: 'Mostrare dati reali', presentation: { message, artifacts: goals.map((goal) => ({ type: 'chart', goal })) } },
});

function staticArtifacts(snapshot: ProjectSnapshot): DataArtifact[] {
  return (snapshot.conversation?.entries ?? [])
    .flatMap((entry) => entry.artifacts ?? [])
    .filter((artifact): artifact is StaticArtifact => 'note' in artifact) as DataArtifact[];
}
const chartWithSummary = (snapshot: ProjectSnapshot, summary: string) => staticArtifacts(snapshot).find((artifact) => artifact.semanticSummary === summary);
const artifactIn = (snapshot: ProjectSnapshot, artifactId: string) => staticArtifacts(snapshot).find((artifact) => artifact.artifactId === artifactId);
const entryArtifacts = (snapshot: ProjectSnapshot, message: string) =>
  (snapshot.conversation?.entries.find((entry) => entry.text === message)?.artifacts ?? []) as DataArtifact[];

function specWithoutData(source: string): unknown {
  const spec = JSON.parse(source) as Record<string, unknown>;
  delete spec.data;
  return spec;
}

function expectAnonymousGets(): void {
  for (const { method, headers } of originRequests) {
    expect(method).toBe('GET');
    expect(headers['user-agent']).toBe('Mentat');
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
  }
}

async function postProjectCommand(projectId: string, name: string, body: object): Promise<Response> {
  return authenticatedFetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

const refreshData = (projectId: string, artifactId: string, commandId = newCommandId()) =>
  postProjectCommand(projectId, 'refresh_artifact_data', { commandId, artifactId });

/** Reads the project stream in the background, as an open tab does. */
async function captureStream(projectId: string, after: number): Promise<{ text(): string; close(): void }> {
  const controller = new AbortController();
  const response = await authenticatedFetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}`, { signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        transcript += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted when the tab closes.
    }
  })();
  return { text: () => transcript, close: () => controller.abort() };
}

function hasWorkProgress(transcript: string, workId: string): boolean {
  return transcript.split('\n').filter((line) => line.startsWith('data: ')).some((line) => {
    try {
      const data = JSON.parse(line.slice(6)) as { kind?: string; workId?: string };
      return data.kind === 'work_progress' && data.workId === workId;
    } catch {
      return false;
    }
  });
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Leggere dati reali', expectedCapabilities: 'Interpretare un grafico' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: PERFORMANCE_ID, statement: 'Leggere i dati' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function sendTurn(projectId: string, sessionId: string, text: string, calls: readonly ScriptedCall[]): Promise<void> {
  const first = tutorRequests.length;
  tutorScripts.push(...calls);
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(() => tutorRequests.length - first, { timeout: 30_000 }).toBe(calls.length);
}

describe('T22 acceptance: dati internet scaricati dal worker e «Aggiorna dati» tutto o niente', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-t22-'));
    const keyPath = join(fixtureDirectory, 'origin.key');
    const certificatePath = join(fixtureDirectory, 'origin.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=data.example.test',
      '-addext', 'subjectAltName=DNS:*.example.test', '-keyout', keyPath, '-out', certificatePath,
    ], { stdio: 'ignore' });
    origin = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, serveOrigin);
    const originPort = await listen(origin);
    dns.bind(0, '127.0.0.1');
    await once(dns, 'listening');
    const providerPort = await listen(provider);

    process.env.MENTAT_TEST_DNS_SERVER = `127.0.0.1:${dns.address().port}`;
    process.env.MENTAT_TEST_EGRESS_ROUTES = JSON.stringify({ [`${PUBLIC_ADDRESS}:443`]: `127.0.0.1:${originPort}` });
    process.env.NODE_EXTRA_CA_CERTS = certificatePath;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl!;
    client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't22@example.test', password: 'a-long-t22-password', birthYear: 1990 });

    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${providerPort}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', TUTOR_MODEL], ['artifact_generator', ARTIFACT_MODEL], ['roadmap_generator', ROADMAP_MODEL]] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  beforeEach(() => {
    tutorScripts.length = 0;
    tutorRequests.length = 0;
    chartOutputs.clear();
    generatorCalls.length = 0;
    refreshSummaries.length = 0;
    summaryRequests.length = 0;
    originRequests.length = 0;
    dnsQueries.length = 0;
    seriesCsv = FIRST_CSV;
    dataMode = 'serve';
    rebindAnswers = 0;
  });

  afterAll(async () => {
    await environment?.close();
    restoreEnvironment();
    for (const response of heldData.splice(0)) response.destroy();
    for (const { response } of stalled.splice(0)) response.destroy();
    for (const server of [provider, origin]) {
      if (!server?.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
    dns.close();
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('incorpora la copia scaricata dal worker e «Aggiorna dati» pubblica una nuova versione solo se tutte le fasi riescono', async () => {
    const { projectId, sessionId } = await startStudy('Dati internet nel grafico');
    chartOutputs.set(GOAL_MAIN, [chartOutput(DATA_URL, FIRST_SUMMARY)]);
    await sendTurn(projectId, sessionId, 'Mostrami i valori pubblicati.', [explainWith('Ecco i valori pubblicati.', [GOAL_MAIN])]);
    await expect.poll(async () => chartWithSummary(await client.getProject(projectId), FIRST_SUMMARY)?.status, { timeout: 30_000 }).toBe('ready');
    const first = chartWithSummary(await client.getProject(projectId), FIRST_SUMMARY)!;
    const { artifactId } = first;
    const firstVersion = first.artifactVersion!;

    // One anonymous GET from the worker; the browser receives only the embedded copy, with source and date.
    expect(originRequests.filter(({ host }) => host === 'data.example.test')).toHaveLength(1);
    expectAnonymousGets();
    expect(first.source).toContain('4242');
    expect(first.source).not.toMatch(/https?:/);
    expect(first.dataSource).toMatchObject({ url: DATA_URL, retrievedAt: expect.any(String) });
    expect(first.dataSource?.label).toMatch(/^Dati del .+ · Fonte$/);

    // Byte-identical data: «Già aggiornato», no version and no new summary.
    const same = await refreshData(projectId, artifactId);
    expect(same.status).toBe(202);
    const sameReceipt = await same.json() as Receipt;
    expect(sameReceipt.status).toBe('accepted');
    await expect.poll(async () => artifactIn(await client.getProject(projectId), artifactId)?.refresh, { timeout: 30_000 })
      .toMatchObject({ workId: sameReceipt.workId, status: 'up_to_date', message: 'Già aggiornato' });
    expect(artifactIn(await client.getProject(projectId), artifactId)?.artifactVersion).toBe(firstVersion);
    expect(summaryRequests).toHaveLength(0);

    // New data, held at the source: the refresh stays in progress and is the only one for the artifact.
    seriesCsv = SECOND_CSV;
    dataMode = 'hold';
    refreshSummaries.push(SECOND_SUMMARY);
    const stream = await captureStream(projectId, (await client.getProject(projectId)).asOfSeq);
    const commandId = newCommandId();
    const started = await refreshData(projectId, artifactId, commandId);
    expect(started.status).toBe(202);
    const receipt = await started.json() as Receipt;
    await expect.poll(() => heldData.length, { timeout: 30_000 }).toBe(1);
    const replay = await refreshData(projectId, artifactId, commandId);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(receipt);
    const concurrent = await refreshData(projectId, artifactId);
    expect(concurrent.status).toBe(409);
    expect(await concurrent.json()).toMatchObject({ conflictType: 'artifact_refresh_in_progress' });
    await expect.poll(() => hasWorkProgress(stream.text(), receipt.workId), { timeout: 30_000 }).toBe(true);
    expect(artifactIn(await client.getProject(projectId), artifactId)).toMatchObject({
      artifactVersion: firstVersion,
      semanticSummary: FIRST_SUMMARY,
      refresh: { workId: receipt.workId, status: 'running' },
    });

    releaseHeldData();
    await expect.poll(async () => artifactIn(await client.getProject(projectId), artifactId)?.refresh?.status, { timeout: 30_000 }).toBe('updated');
    stream.close();
    const updated = artifactIn(await client.getProject(projectId), artifactId)!;
    expect(updated).toMatchObject({ status: 'ready', artifactVersion: firstVersion + 1, semanticSummary: SECOND_SUMMARY });
    expect(updated.source).toContain('5151');
    expect(updated.source).not.toContain('4242');
    expect(specWithoutData(updated.source!)).toEqual(specWithoutData(first.source!));
    expect(updated.dataSource?.label).toMatch(/^Dati del .+ · Fonte$/);
    expect(summaryRequests).toHaveLength(1);
    expect(summaryRequests[0]).toContain('5151');
    const previous = await authenticatedFetch(`${baseUrl}/api/projects/${projectId}/artifacts/${artifactId}/versions/${firstVersion}`);
    expect(previous.status).toBe(200);
    expect(await previous.json()).toMatchObject({ artifactVersion: firstVersion, semanticSummary: FIRST_SUMMARY, source: expect.stringContaining('4242') });

    // Any failed phase keeps the current version and explains why.
    dataMode = 'unavailable';
    const unreachable = await refreshData(projectId, artifactId);
    const unreachableReceipt = await unreachable.json() as Receipt;
    await expect.poll(async () => artifactIn(await client.getProject(projectId), artifactId)?.refresh, { timeout: 30_000 })
      .toMatchObject({ workId: unreachableReceipt.workId, status: 'failed', message: 'Il sito non risponde' });
    dataMode = 'serve';
    seriesCsv = UNUSABLE_CSV;
    const unusable = await refreshData(projectId, artifactId);
    const unusableReceipt = await unusable.json() as Receipt;
    await expect.poll(async () => artifactIn(await client.getProject(projectId), artifactId)?.refresh, { timeout: 30_000 })
      .toMatchObject({ workId: unusableReceipt.workId, status: 'failed', message: 'I nuovi dati non superano i controlli' });
    expect(artifactIn(await client.getProject(projectId), artifactId)).toMatchObject({
      status: 'ready', artifactVersion: firstVersion + 1, semanticSummary: SECOND_SUMMARY, source: expect.stringContaining('5151'),
    });
    expect(summaryRequests).toHaveLength(1);

    // The next Tutor turn refers to the version actually shown.
    const turnStart = tutorRequests.length;
    await sendTurn(projectId, sessionId, 'Cosa è cambiato nel grafico?', [{
      name: 'explain', args: { conceptId: 'node-a', intent: 'Commentare i dati', presentation: { message: 'I valori sono saliti.' } },
    }]);
    expect(tutorRequests[turnStart]).toContain('dati aggiornati il');
    expect(tutorRequests[turnStart]).toContain(SECOND_SUMMARY);
  }, 180_000);

  it('rifiuta indirizzi interni, DNS misto, redirect non ammessi, risposte enormi o lente, e regge il rebinding', async () => {
    const { projectId, sessionId } = await startStudy('Uscita verso internet');
    chartOutputs.set(GOAL_ADDRESSES, ['https://2130706433/serie.csv', 'https://0x7f000001/serie.csv', 'https://[::ffff:7f00:1]/serie.csv']
      .map((url) => chartOutput(url, 'Indirizzo interno')));
    chartOutputs.set(GOAL_RESOLUTION, ['https://mixed.example.test/serie.csv', 'https://redirect-http.example.test/serie.csv', 'https://utente:segreto@data.example.test/serie.csv']
      .map((url) => chartOutput(url, 'Risoluzione non ammessa')));
    chartOutputs.set(GOAL_TRANSFER, ['https://hops.example.test/hop/0', 'https://bomb.example.test/bomb.csv', 'https://slow.example.test/slow.csv']
      .map((url) => chartOutput(url, 'Trasferimento non ammesso')));
    chartOutputs.set(GOAL_REBIND, [chartOutput('https://rebind.example.test/serie.csv', REBIND_SUMMARY)]);
    await sendTurn(projectId, sessionId, 'Mostrami i dati delle quattro fonti.', [explainWith(EGRESS_MESSAGE, [GOAL_ADDRESSES, GOAL_RESOLUTION, GOAL_TRANSFER, GOAL_REBIND])]);
    await expect.poll(async () => entryArtifacts(await client.getProject(projectId), EGRESS_MESSAGE).map(({ status }) => status), { timeout: 60_000 })
      .toEqual(['fallback', 'fallback', 'fallback', 'ready']);

    // Every refusal went back to the generator within the existing three attempts.
    for (const goal of [GOAL_ADDRESSES, GOAL_RESOLUTION, GOAL_TRANSFER]) {
      const calls = generatorCalls.filter((call) => call.goal === goal);
      expect(calls).toHaveLength(3);
      expect(calls[0]!.previousFailure ?? null).toBeNull();
      for (const retry of calls.slice(1)) expect(retry.previousFailure).toEqual(expect.anything());
    }

    // Internal addresses, mixed DNS and URLs with credentials never reach a server; redirects are checked again at each hop.
    expect([...new Set(originRequests.map(({ host }) => host))].sort())
      .toEqual(['bomb.example.test', 'hops.example.test', 'rebind.example.test', 'redirect-http.example.test', 'slow.example.test']);
    expect(dnsQueries.some(({ name }) => name === 'mixed.example.test')).toBe(true);
    expect(originRequests.filter(({ host }) => host === 'redirect-http.example.test')).toHaveLength(1);
    expect(originRequests.filter(({ host }) => host === 'hops.example.test').map(({ path }) => path)).toEqual(['/hop/0', '/hop/1', '/hop/2', '/hop/3']);
    expectAnonymousGets();

    // The slow source is abandoned within the ten seconds that include DNS and redirects.
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.closedAt).not.toBeNull();
    expect(stalled[0]!.closedAt! - stalled[0]!.arrivedAt).toBeLessThan(11_000);

    // Rebinding: one resolution, the connection goes to the verified address.
    expect(dnsQueries.filter(({ name, type }) => name === 'rebind.example.test' && type === 1)).toHaveLength(1);
    expect(chartWithSummary(await client.getProject(projectId), REBIND_SUMMARY)?.source).toContain('6161');
  }, 180_000);
});
