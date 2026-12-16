// T22 in the browser: the source and date of a chart's data under it, «Aggiorna dati» with its outcome only once the worker has finished.
// The browser never contacts the data site: only the worker downloads, through the same DNS and TLS substitutes as the acceptance.
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import type { StaticArtifact } from '../../packages/contract/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

const performanceId = 'b6f4a0c2-6e0a-4d55-9d0e-2a3f1b7c9e11';
const PUBLIC_ADDRESS = '93.184.216.34';
const DATA_URL = 'https://data.example.test/serie.csv';
const FIRST_SUMMARY = 'Una sola barra alta 6161.';
const SECOND_SUMMARY = 'La barra è salita a 6262.';
const chart = { type: 'chart', semanticSummary: FIRST_SUMMARY, dataSource: { url: DATA_URL, format: 'csv' },
  source: JSON.stringify({ mark: 'bar', encoding: { x: { field: 'anno', type: 'ordinal' }, y: { field: 'valore', type: 'quantitative' } } }) };
let csv = 'anno,valore\n2024,6161\n';
let holdDownload: Promise<void> | undefined;
const summaries: string[] = [];
let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let projectId = '';
let fixtureDirectory = '';
const previous = { MENTAT_TEST_DNS_SERVER: process.env.MENTAT_TEST_DNS_SERVER, MENTAT_TEST_EGRESS_ROUTES: process.env.MENTAT_TEST_EGRESS_ROUTES, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS };

const provider = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
  const tools = payload.tools.map((tool) => tool.function.name);
  const name = payload.model === 'roadmap_generator' ? 'propose_roadmap'
    : payload.model === 'artifact_generator' ? (tools.includes('submit_semantic_summary') ? 'submit_semantic_summary' : 'submit_artifact') : 'explain';
  if (!tools.includes(name)) { response.writeHead(400).end(); return; }
  const args = name === 'propose_roadmap' ? {
    version: '1', concepts: [{ id: 'serie', title: 'Serie', estimatedMinutes: 25, prerequisiteIds: [] }],
    targets: [{ id: 'leggere', conceptId: 'serie', revision: '1', statement: 'Leggere la serie', requiredLevel: 2 }],
    performances: [{ id: performanceId, description: 'Leggere i dati', conceptIds: ['serie'] }],
  } : name === 'submit_artifact' ? chart
    : name === 'submit_semantic_summary' ? { semanticSummary: summaries.shift() ?? SECOND_SUMMARY }
      : { conceptId: 'serie', intent: 'Mostrare dati', presentation: { message: 'Ecco i dati pubblicati.', artifacts: [{ type: 'chart', goal: 'Mostrare la serie pubblicata' }] } };
  const send = (delta: object, finish_reason: string | null) => response.write(`data: ${JSON.stringify({ id: 't22', object: 'chat.completion.chunk', created: 1,
    model: payload.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null);
  send({}, 'tool_calls');
  response.end('data: [DONE]\n\n');
});

const dns = createSocket('udp4');
dns.on('message', (query, remote) => {
  let offset = 12;
  const labels: string[] = [];
  while (query[offset] !== 0) { labels.push(query.subarray(offset + 1, offset + 1 + query[offset]!).toString('ascii')); offset += query[offset]! + 1; }
  const known = labels.join('.').toLowerCase() === 'data.example.test';
  const answers = known && query.readUInt16BE(offset + 1) === 1 ? [Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...PUBLIC_ADDRESS.split('.').map(Number)])] : [];
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(known ? 0x8180 : 0x8183, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt32BE(0, 8);
  dns.send(Buffer.concat([header, query.subarray(12, offset + 5), ...answers]), remote.port, remote.address);
});
let origin: HttpsServer | undefined;

async function getChart(): Promise<StaticArtifact | undefined> {
  return (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? [])
    .find((item): item is StaticArtifact => 'note' in item && item.type === 'chart');
}

test.beforeAll(async () => {
  fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-t22-e2e-'));
  const keyPath = join(fixtureDirectory, 'origin.key');
  const certificatePath = join(fixtureDirectory, 'origin.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=data.example.test',
    '-addext', 'subjectAltName=DNS:data.example.test', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
  origin = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, async (request, response) => {
    request.resume();
    await holdDownload;
    response.writeHead(200, { 'content-type': 'text/csv' }).end(csv);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  dns.bind(0, '127.0.0.1');
  await once(dns, 'listening');
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  process.env.MENTAT_TEST_DNS_SERVER = `127.0.0.1:${dns.address().port}`;
  process.env.MENTAT_TEST_EGRESS_ROUTES = JSON.stringify({ [`${PUBLIC_ADDRESS}:443`]: `127.0.0.1:${(origin.address() as AddressInfo).port}` });
  process.env.NODE_EXTRA_CA_CERTS = certificatePath;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';', 1)[0]!;
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 't22-browser@example.test', username: 'learner', password: 'a-t22-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const endpoint = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1` });
  for (const role of ['roadmap_generator', 'artifact_generator', 'tutor'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Dati pubblicati', goal: { expectedKnowledge: 'Leggere dati', expectedCapabilities: 'Leggere un grafico' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 15_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere i dati' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 15_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'serie' });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Mostrami i dati.' });
  await expect.poll(async () => (await getChart())?.status, { timeout: 30_000 }).toBe('ready');
});

test.afterAll(async () => {
  await environment?.close();
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const server of [provider, origin]) {
    if (!server?.listening) continue;
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
  }
  dns.close();
  if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
});

test('Mostra fonte e data dei dati e aggiorna il grafico solo a lavoro concluso', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  const contacted = new Set<string>();
  page.on('request', (request) => contacted.add(new URL(request.url()).host));
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await expect(chat.getByRole('img', { name: FIRST_SUMMARY }).first()).toBeVisible();
  await expect(chat.getByText(/^Dati del .+ · Fonte:/)).toBeVisible();
  await expect(chat.getByText(DATA_URL, { exact: true })).toBeVisible();
  await expect(chat.getByRole('link', { name: DATA_URL })).toHaveCount(0);

  // The same data: the outcome is shown once the worker has compared the copy.
  await chat.getByRole('button', { name: 'Aggiorna dati' }).click();
  await expect.poll(async () => (await getChart())?.refresh?.status, { timeout: 15_000 }).toBe('up_to_date');
  await expect(chat.getByRole('status').filter({ hasText: 'Già aggiornato' })).toBeVisible();

  // New data held at the source: no success while the worker is still downloading.
  let release!: () => void;
  holdDownload = new Promise((resolve) => { release = resolve; });
  csv = 'anno,valore\n2024,6262\n';
  summaries.push(SECOND_SUMMARY);
  await chat.getByRole('button', { name: 'Aggiorna dati' }).click();
  await expect.poll(async () => (await getChart())?.refresh?.status, { timeout: 15_000 }).toBe('running');
  await expect(chat.getByRole('status').filter({ hasText: 'Aggiornamento dei dati in corso…' })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Aggiorna dati' })).toBeDisabled();
  await expect(chat.getByText('Dati aggiornati', { exact: true })).toHaveCount(0);
  await expect(chat.getByRole('img', { name: FIRST_SUMMARY }).first()).toBeVisible();
  release();
  holdDownload = undefined;
  await expect.poll(async () => (await getChart())?.refresh?.status, { timeout: 15_000 }).toBe('updated');
  await expect(chat.getByRole('status').filter({ hasText: 'Dati aggiornati' })).toBeVisible();
  await expect(chat.getByRole('img', { name: SECOND_SUMMARY }).first()).toBeVisible();
  expect([...contacted]).toEqual([new URL(environment.baseUrl!).host]);
});
