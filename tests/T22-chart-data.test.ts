// T22, beyond the orchestrator's acceptance: the instance list of chart data sites on the first download and on «Aggiorna dati»,
// fields added by 0049 readable on data persisted before it, and versions and downloaded copies erased with their session and account.
// Same boundary substitutes as the acceptance: scripted provider, local DNS for *.example.test and a dialer to a local TLS origin.
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot, StaticArtifact } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type ProviderInput = { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: string | { text?: string }[] }[] };

const TUTOR_MODEL = 't22b-tutor';
const ARTIFACT_MODEL = 't22b-artifact';
const ROADMAP_MODEL = 't22b-roadmap';
const PERFORMANCE_ID = crypto.randomUUID();
const PUBLIC_ADDRESS = '93.184.216.34';
const SPEC = JSON.stringify({ mark: 'bar', encoding: { x: { field: 'anno', type: 'ordinal' }, y: { field: 'valore', type: 'quantitative' } } });
const FIRST_CSV = 'anno,valore\n2024,7171\n';
const SECOND_CSV = 'anno,valore\n2024,7272\n';
const DIAGRAM = { type: 'diagram', source: 'flowchart LR\n  a[Fonte] --> b[Grafico]', semanticSummary: 'La fonte alimenta il grafico.' };

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let fixtureDirectory = '';
let origin: HttpsServer | undefined;
let callId = 0;
const previous = { MENTAT_TEST_DNS_SERVER: process.env.MENTAT_TEST_DNS_SERVER, MENTAT_TEST_EGRESS_ROUTES: process.env.MENTAT_TEST_EGRESS_ROUTES,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, MENTAT_CHART_DATA_HOSTS: process.env.MENTAT_CHART_DATA_HOSTS };

const tutorScripts: ScriptedCall[] = [];
let tutorRequests = 0;
const artifactOutputs = new Map<string, object[]>();
const generatorCalls: { goal: string; previousFailure: unknown }[] = [];
const summaries: string[] = [];
const originHosts: string[] = [];
const dnsNames: string[] = [];
let seriesCsv = FIRST_CSV;
let redirectToOtherSite = false;
let holdSeries: Promise<void> | undefined;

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

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tools = (input.tools ?? []).map((tool) => tool.function.name);
    let call: ScriptedCall | undefined;
    if (input.model === ARTIFACT_MODEL && tools.includes('submit_artifact')) {
      const text = userText(input);
      const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { goal: string; previousFailure?: unknown };
      generatorCalls.push({ goal: data.goal, previousFailure: data.previousFailure ?? null });
      const output = artifactOutputs.get(data.goal)?.shift();
      if (output) call = { name: 'submit_artifact', args: output };
    } else if (input.model === ARTIFACT_MODEL && tools.includes('submit_semantic_summary')) {
      const semanticSummary = summaries.shift();
      if (semanticSummary) call = { name: 'submit_semantic_summary', args: { semanticSummary } };
    } else if (input.model === ROADMAP_MODEL && tools.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [{ id: 'node-a', title: 'Serie', estimatedMinutes: 25, prerequisiteIds: [] }],
        targets: [{ id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Leggere una serie', requiredLevel: 2 }],
        performances: [{ id: PERFORMANCE_ID, description: 'Leggere i dati', conceptIds: ['node-a'] }],
      } };
    } else if (input.model === TUTOR_MODEL && tools.includes('explain')) {
      tutorRequests += 1;
      const next = tutorScripts.shift();
      if (next && tools.includes(next.name)) call = next;
    }
    if (!call) { response.writeHead(500).end('No scripted output.'); return; }
    const chunk = (delta: object, finishReason: string | null) => `data: ${JSON.stringify({ id: 't22b', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }], ...(finishReason ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: `t22b-${++callId}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

// Every *.example.test name resolves to the same public address; unknown names get NXDOMAIN.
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
  dnsNames.push(name);
  const known = name.endsWith('.example.test');
  const answers = known && type === 1 ? [Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...PUBLIC_ADDRESS.split('.').map(Number)])] : [];
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(known ? 0x8180 : 0x8183, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  dns.send(Buffer.concat([header, query.subarray(12, offset + 5), ...answers]), remote.port, remote.address);
});

async function serveOrigin(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const host = (request.headers.host ?? '').toLowerCase();
  originHosts.push(host);
  request.resume();
  if (host === 'data.example.test' && request.url === '/serie.csv') {
    await holdSeries;
    if (redirectToOtherSite) response.writeHead(302, { location: 'https://other.example.test/serie.csv' }).end();
    else response.writeHead(200, { 'content-type': 'text/csv' }).end(seriesCsv);
  } else {
    response.writeHead(200, { 'content-type': 'text/csv' }).end(FIRST_CSV);
  }
}

async function listen(server: NetServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const chartOutput = (url: string, semanticSummary: string) => ({ type: 'chart', source: SPEC, semanticSummary, dataSource: { url, format: 'csv' } });
const staticArtifacts = (snapshot: ProjectSnapshot) => (snapshot.conversation?.entries ?? []).flatMap((entry) => entry.artifacts ?? [])
  .filter((artifact): artifact is StaticArtifact => 'note' in artifact);
const byMessage = (snapshot: ProjectSnapshot, message: string) =>
  (snapshot.conversation?.entries.find((entry) => entry.text === message)?.artifacts ?? []).filter((artifact): artifact is StaticArtifact => 'note' in artifact);

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Leggere dati', expectedCapabilities: 'Interpretare un grafico' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: PERFORMANCE_ID, statement: 'Leggere i dati' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function showArtifacts(projectId: string, sessionId: string, message: string, goals: readonly { type: string; goal: string }[]): Promise<StaticArtifact[]> {
  const first = tutorRequests;
  tutorScripts.push({ name: 'explain', args: { conceptId: 'node-a', intent: 'Mostrare dati', presentation: { message, artifacts: goals } } });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: `Mostrami: ${message}` });
  await expect.poll(() => tutorRequests - first, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => {
    const artifacts = byMessage(await client.getProject(projectId), message);
    return artifacts.length === goals.length && artifacts.every(({ status }) => status !== 'pending');
  }, { timeout: 60_000 }).toBe(true);
  return byMessage(await client.getProject(projectId), message);
}

async function refreshAndWait(projectId: string, artifactId: string): Promise<NonNullable<StaticArtifact['refresh']>> {
  const receipt = await client.refreshArtifactData(projectId, { commandId: newCommandId(), artifactId });
  await expect.poll(async () => {
    const refresh = staticArtifacts(await client.getProject(projectId)).find((artifact) => artifact.artifactId === artifactId)?.refresh;
    return refresh !== undefined && refresh.workId === receipt.workId && refresh.status !== 'running';
  }, { timeout: 30_000 }).toBe(true);
  return staticArtifacts(await client.getProject(projectId)).find((artifact) => artifact.artifactId === artifactId)!.refresh!;
}

describe('T22: policy of the instance, persisted data and erasure', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-t22b-'));
    const keyPath = join(fixtureDirectory, 'origin.key');
    const certificatePath = join(fixtureDirectory, 'origin.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=data.example.test',
      '-addext', 'subjectAltName=DNS:*.example.test', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
    origin = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, serveOrigin);
    const originPort = await listen(origin);
    dns.bind(0, '127.0.0.1');
    await once(dns, 'listening');
    const providerPort = await listen(provider);
    process.env.MENTAT_TEST_DNS_SERVER = `127.0.0.1:${dns.address().port}`;
    process.env.MENTAT_TEST_EGRESS_ROUTES = JSON.stringify({ [`${PUBLIC_ADDRESS}:443`]: `127.0.0.1:${originPort}` });
    process.env.NODE_EXTRA_CA_CERTS = certificatePath;
    // The instance allows chart data from one site only.
    process.env.MENTAT_CHART_DATA_HOSTS = 'data.example.test';
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl!;
    client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't22b@example.test', password: 'a-long-t22b-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${providerPort}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', TUTOR_MODEL], ['artifact_generator', ARTIFACT_MODEL], ['roadmap_generator', ROADMAP_MODEL]] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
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
  }, 60_000);

  it('reads artifacts and events persisted before migration 0049 with the fields it added', async () => {
    const { projectId, sessionId } = await startStudy('Dati persistiti prima');
    artifactOutputs.set('Mostrare la fonte', [DIAGRAM]);
    const [before] = await showArtifacts(projectId, sessionId, 'Ecco il flusso.', [{ type: 'diagram', goal: 'Mostrare la fonte' }]);
    expect(before).toMatchObject({ status: 'ready', artifactVersion: 1 });
    const history = await client.getProjectEventHistory(projectId);

    // Back to the schema before 0049, as an instance upgraded from an earlier release holds it, then upgraded again. As in an
    // installation's update step, web and worker are stopped meanwhile: DDL beside their live transactions can deadlock with them.
    await environment.restart({
      beforeStart: async () => {
        const database = createDatabase(environment.databaseUrl);
        try {
          await database.pool.query(`DROP TABLE artifact_data_refreshes; DROP TABLE static_artifact_versions;
            ALTER TABLE static_artifacts DROP COLUMN content_version, DROP COLUMN data_source, DROP COLUMN data_retrieved_at, DROP COLUMN data_sha256;
            DELETE FROM mentat_schema_migrations WHERE name LIKE '%_T22_%'`);
        } finally { await database.pool.end(); }
        execFileSync('pnpm', ['db:migrate'], { env: { ...process.env, DATABASE_URL: environment.databaseUrl }, stdio: 'ignore' });
      },
    });
    baseUrl = environment.baseUrl!;
    client = new MentatClient({ baseUrl, fetch: authenticatedFetch });

    const [after] = byMessage(await client.getProject(projectId), 'Ecco il flusso.');
    expect(after).toEqual(before);
    expect(after).not.toHaveProperty('dataSource');
    expect(after).not.toHaveProperty('refresh');
    // Events written before the upgrade are all still there, in order (asynchronous work may append more meanwhile).
    expect((await client.getProjectEventHistory(projectId)).events.map((event) => event.eventId).slice(0, history.events.length)).toEqual(history.events.map((event) => event.eventId));
    expect(await client.getArtifactVersion(projectId, after!.artifactId, 1)).toMatchObject({ artifactVersion: 1, type: 'diagram', source: DIAGRAM.source, semanticSummary: DIAGRAM.semanticSummary });
    await expect(client.getArtifactVersion(projectId, after!.artifactId, 2)).rejects.toMatchObject({ status: 404 });
    await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: after!.artifactId, version: 1, kind: 'displayed' }))
      .resolves.toMatchObject({ status: 'completed' });
    // A diagram has no data source: there is nothing to refresh.
    await expect(client.refreshArtifactData(projectId, { commandId: newCommandId(), artifactId: after!.artifactId })).rejects.toMatchObject({ status: 404 });
  }, 180_000);

  it('applies the list of allowed sites to the first download and to every refresh, without contacting other sites', async () => {
    const { projectId, sessionId } = await startStudy('Siti ammessi');
    artifactOutputs.set('Dati da un altro sito', [1, 2, 3].map(() => chartOutput('https://other.example.test/serie.csv', 'Mai mostrato')));
    artifactOutputs.set('Dati dal sito ammesso', [chartOutput('https://data.example.test/serie.csv', 'Una barra a 7171.')]);
    const [refused, allowed] = await showArtifacts(projectId, sessionId, 'Ecco le due fonti.', [{ type: 'chart', goal: 'Dati da un altro sito' }, { type: 'chart', goal: 'Dati dal sito ammesso' }]);
    expect(refused).toMatchObject({ status: 'fallback' });
    expect(allowed).toMatchObject({ status: 'ready', semanticSummary: 'Una barra a 7171.', dataSource: { url: 'https://data.example.test/serie.csv' } });
    const refusals = generatorCalls.filter(({ goal }) => goal === 'Dati da un altro sito');
    expect(refusals).toHaveLength(3);
    expect(refusals[0]!.previousFailure).toBeNull();
    for (const retry of refusals.slice(1)) expect(String(retry.previousFailure)).toContain('data_source_site_not_allowed');
    expect(dnsNames).not.toContain('other.example.test');
    expect(originHosts).not.toContain('other.example.test');

    // The allowed site now redirects elsewhere: the list applies at that hop too, and the published version stays.
    redirectToOtherSite = true;
    try {
      expect(await refreshAndWait(projectId, allowed!.artifactId)).toMatchObject({ status: 'failed', message: 'Il sito dei dati non è tra quelli ammessi su questa istanza' });
    } finally { redirectToOtherSite = false; }
    expect(staticArtifacts(await client.getProject(projectId)).find(({ artifactId }) => artifactId === allowed!.artifactId)).toMatchObject({ artifactVersion: 1, semanticSummary: 'Una barra a 7171.' });
    expect(originHosts).not.toContain('other.example.test');
  }, 180_000);

  // FIXT22 F1: a chart born in session A, reused and refreshed from session B. The refresh events carry the conversation they
  // were read from under that session, so erasing B leaves nothing of B's messages anywhere in the project.
  it('keeps the conversation of the session that refreshes a reused chart under that session, and erases it with it', async () => {
    const { projectId, sessionId: first } = await startStudy('Riuso e aggiornamento');
    seriesCsv = FIRST_CSV;
    artifactOutputs.set('Serie da riusare', [chartOutput('https://data.example.test/serie.csv', 'Barra riusata, prima versione.')]);
    const [chart] = await showArtifacts(projectId, first, 'Ecco la serie da riusare.', [{ type: 'chart', goal: 'Serie da riusare' }]);
    expect(chart).toMatchObject({ status: 'ready', artifactVersion: 1 });

    const second = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-a' })).refs.sessionId!;
    expect(second).not.toBe(first);
    const privateText = 'Testo riservato della seconda sessione 5150';
    const start = tutorRequests;
    tutorScripts.push({ name: 'list_artifacts', args: { conceptId: 'node-a' } }, { name: 'artifact', args: {
      conceptId: 'node-a', intent: 'Riusare la serie', presentation: { message: 'Ecco di nuovo la serie.' }, artifact: { artifactId: chart!.artifactId, version: 1 } } });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: second, expectedActivationVersion: 2, text: privateText });
    await expect.poll(() => tutorRequests - start, { timeout: 30_000 }).toBe(2);
    await expect.poll(async () => byMessage(await client.getProject(projectId), 'Ecco di nuovo la serie.').map(({ artifactId }) => artifactId), { timeout: 30_000 })
      .toEqual([chart!.artifactId]);

    seriesCsv = SECOND_CSV;
    summaries.push('Barra riusata, seconda versione.');
    expect(await refreshAndWait(projectId, chart!.artifactId)).toMatchObject({ status: 'updated' });
    // No event filed under session A, where the chart was born, carries what was written in session B.
    const before = createDatabase(environment.databaseUrl);
    try {
      expect((await before.pool.query<{ session_id: string | null; event_type: string }>(
        'SELECT session_id, event_type FROM project_events WHERE project_id=$1 AND session_id=$2 AND data::text LIKE $3',
        [projectId, first, `%${privateText}%`])).rows).toEqual([]);
    } finally { await before.pool.end(); }
    expect(await environment.runCli(['erase', '--session', second])).toBe('Session erased.');

    const database = createDatabase(environment.databaseUrl);
    try {
      const tables = (await database.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows.map(({ table_name }) => table_name);
      const holding: string[] = [];
      for (const table of tables) {
        const found = await database.pool.query(`SELECT 1 FROM "${table}" t WHERE t::text LIKE $1 LIMIT 1`, [`%${privateText}%`]);
        if (found.rowCount) holding.push(table);
      }
      expect(holding).toEqual([]);
    } finally { await database.pool.end(); }
    // The chart stays in its own session, at the version the refresh published.
    expect((await client.getArtifactVersion(projectId, chart!.artifactId, 2)).semanticSummary).toBe('Barra riusata, seconda versione.');
  }, 240_000);

  // FIXT22 F3: a chart reported while its data is being refreshed is not shown or reused any more: no new version is published.
  it('does not publish a refresh on a chart reported while the refresh was running', async () => {
    const { projectId, sessionId } = await startStudy('Segnalato durante l’aggiornamento');
    seriesCsv = FIRST_CSV;
    artifactOutputs.set('Serie da segnalare', [chartOutput('https://data.example.test/serie.csv', 'Barra segnalata, prima versione.')]);
    const [chart] = await showArtifacts(projectId, sessionId, 'Ecco la serie da segnalare.', [{ type: 'chart', goal: 'Serie da segnalare' }]);
    let release!: () => void;
    holdSeries = new Promise((resolve) => { release = resolve; });
    seriesCsv = SECOND_CSV;
    summaries.push('Barra segnalata, seconda versione.');
    try {
      const receipt = await client.refreshArtifactData(projectId, { commandId: newCommandId(), artifactId: chart!.artifactId });
      await expect.poll(async () => staticArtifacts(await client.getProject(projectId)).find(({ artifactId }) => artifactId === chart!.artifactId)?.refresh,
        { timeout: 30_000 }).toMatchObject({ workId: receipt.workId, status: 'running' });
      await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: chart!.artifactId, version: 1, kind: 'report', value: { reason: 'wrong' } });
    } finally { release(); holdSeries = undefined; }
    const database = createDatabase(environment.databaseUrl);
    try {
      await expect.poll(async () => (await database.pool.query<{ status: string }>(
        "SELECT status FROM artifact_data_refreshes WHERE artifact_id=$1 AND status NOT IN ('accepted','running')", [chart!.artifactId])).rows[0]?.status, { timeout: 30_000 }).toBe('failed');
      expect((await database.pool.query('SELECT content_version, semantic_summary FROM static_artifacts WHERE id=$1', [chart!.artifactId])).rows[0])
        .toEqual({ content_version: 1, semantic_summary: 'Barra segnalata, prima versione.' });
      expect((await database.pool.query('SELECT count(*)::int AS n FROM static_artifact_versions WHERE artifact_id=$1', [chart!.artifactId])).rows[0]).toEqual({ n: 0 });
    } finally { await database.pool.end(); }
  }, 240_000);

  it('erases versions and downloaded copies with their session, and with the account', async () => {
    const database = createDatabase(environment.databaseUrl);
    const count = async (sql: string, values: unknown[]) => (await database.pool.query<{ n: number }>(sql, values)).rows[0]!.n;
    try {
      const erased = await startStudy('Copie da cancellare');
      seriesCsv = FIRST_CSV;
      artifactOutputs.set('Serie da cancellare', [chartOutput('https://data.example.test/serie.csv', 'Barra da cancellare, prima versione.')]);
      const [chart] = await showArtifacts(erased.projectId, erased.sessionId, 'Ecco la serie.', [{ type: 'chart', goal: 'Serie da cancellare' }]);
      seriesCsv = SECOND_CSV;
      summaries.push('Barra da cancellare, seconda versione.');
      expect(await refreshAndWait(erased.projectId, chart!.artifactId)).toMatchObject({ status: 'updated' });
      expect(await count('SELECT count(*)::int AS n FROM static_artifact_versions WHERE artifact_id=$1', [chart!.artifactId])).toBe(1);

      expect(await environment.runCli(['erase', '--session', erased.sessionId])).toBe('Session erased.');
      expect(await count('SELECT count(*)::int AS n FROM static_artifact_versions WHERE artifact_id=$1', [chart!.artifactId])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM artifact_data_refreshes WHERE project_id=$1', [erased.projectId])).toBe(0);
      expect(await count("SELECT count(*)::int AS n FROM commands WHERE project_id=$1 AND command_type='refresh_artifact_data'", [erased.projectId])).toBe(0);
      expect(await count("SELECT count(*)::int AS n FROM project_events WHERE project_id=$1 AND (data::text LIKE '%7171%' OR data::text LIKE '%7272%')", [erased.projectId])).toBe(0);
      expect(await count("SELECT count(*)::int AS n FROM provider_attempts WHERE raw_output::text LIKE '%Barra da cancellare%'", [])).toBe(0);

      // A second chart with an earlier version, then the account goes: nothing of the data is left.
      const kept = await startStudy('Copie dell’account');
      seriesCsv = FIRST_CSV;
      artifactOutputs.set('Serie dell’account', [chartOutput('https://data.example.test/serie.csv', 'Una barra a 7171.')]);
      const [other] = await showArtifacts(kept.projectId, kept.sessionId, 'Ecco la serie dell’account.', [{ type: 'chart', goal: 'Serie dell’account' }]);
      seriesCsv = SECOND_CSV;
      summaries.push('Una barra a 7272.');
      expect(await refreshAndWait(kept.projectId, other!.artifactId)).toMatchObject({ status: 'updated' });
      const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1', [kept.projectId])).rows[0]!.account_id;
      await database.pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      expect(await count('SELECT count(*)::int AS n FROM static_artifact_versions', [])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM artifact_data_refreshes', [])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM static_artifacts', [])).toBe(0);
    } finally { await database.pool.end(); }
  }, 240_000);
});
