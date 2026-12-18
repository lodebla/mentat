// I13: acceptance via API pubbliche con Postgres e worker reali, provider controllato e collettore HTTP controllato.
// API in prova:
// - il lavoro periodico Contenuti gira ogni `contentTelemetryIntervalSeconds` (limite d'istanza) e invia alla destinazione dichiarata
//   un `POST` JSON `{ level: 'content', records: [{ category, collectedAt, expiresAt, ... }] }`;
// - categorie ammesse: 'answer_verdict', 'contestation', 'transcript', 'exercise', 'artifact';
// - `environment.restart({ telemetryInformationVersion })` riavvia web e worker con un nuovo testo informativo
//   (estensione dell'harness: oggi la versione è la costante `TelemetryInformationVersion`);
// - `repositoryImport.isPrivate` è fissato dal produttore all'accettazione dell'importazione; `repositorySource.contentNotice`
//   è l'avviso previsto per una fonte privata, identico per cartella locale, host interno e repository con token.
// Il collettore locale verifica soltanto il payload in prova: nessun invio reale viene dichiarato.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId?: string };
type Study = { projectId: string; sessionId: string };
type ContentRecord = { category: string; collectedAt: string; expiresAt: string } & Record<string, unknown>;

const DAY = 86_400_000;
const TUTOR_MODEL = 'i13-tutor-model';
const TUTOR_TEXT = 'Raccontami come procedi.';
const NEW_INFORMATION_VERSION = 'telemetry-i13-v2';
const ALLOWED_CATEGORIES = ['answer_verdict', 'contestation', 'transcript', 'exercise', 'artifact'];
const PERSONAL = { name: 'Giulia Bianchi', email: 'giulia.bianchi@example.org', phone: '333 123 4567' };
const ADULT_MARKER_1 = 'contenutoAdulto_1a7f';
const ADULT_SUSPENDED_MARKER = 'contenutoSospeso_2b8e';
const ADULT_MARKER_2 = 'contenutoAdulto_3c9d';
const ADMIN_MARKER_1 = 'contenutoAdmin_4d0c';
const ADMIN_MARKER_2 = 'contenutoAdmin_5e1b';
const ADMIN_REVOKED_MARKER = 'contenutoRevocato_6f2a';
const MINOR_MARKER = 'contenutoMinore_7a3f';
const TEST_ACCOUNT_MARKER = 'contenutoProva_8b4e';
const LOCAL_FILE_MARKER = 'fileLocale_9c5d';
const LOCAL_TEXT_MARKER = 'testoLocale_0d6c';
const INTERNAL_FILE_MARKER = 'fileInterno_1e7b';
const INTERNAL_TEXT_MARKER = 'testoInterno_2f8a';
const ATTACHMENT_MARKER = 'allegato_3a9f';
const BARRIER_MARKER = 'barriera_4b0e';
const NAMES_MARKER = 'contenutoNomi_5c1e';
const CONCEPT_TITLE = 'Ricorsione';

let environment: TestEnvironment;
let providerUrl = '';
let fixtureDirectory = '';
let bareRepository = '';
let gitServer: HttpsServer | undefined;
let gitPort = 0;
const gitRequests: { path: string; authorization: string | undefined }[] = [];
const collected: string[] = [];
const previousEnvironment = {
  MENTAT_REPOSITORY_ROOT: process.env.MENTAT_REPOSITORY_ROOT,
  MENTAT_GIT_INTERNAL_HOSTS: process.env.MENTAT_GIT_INTERNAL_HOSTS,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
};

const admin: Account = { email: 'i13-admin@example.test', password: 'a-long-i13-admin-password', cookie: '', client: undefined as unknown as MentatClient };
const adult: Account = { email: 'i13-adult@example.test', password: 'a-long-i13-adult-password', cookie: '', client: undefined as unknown as MentatClient };
const minor: Account = { email: 'i13-minor@example.test', password: 'a-long-i13-minor-password', cookie: '', client: undefined as unknown as MentatClient };
const tester: Account = { email: 'i13-tester@example.test', password: 'a-long-i13-tester-password', cookie: '', client: undefined as unknown as MentatClient };
const accounts = [admin, adult, minor, tester];

function connect(account: Account): void {
  account.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (account.cookie) headers.set('cookie', account.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

// The Tutor asks one question; when the learner writes «leggi:<file>» it first reads that file (an attachment or a file of the
// repository) and repeats what it read: the exclusion of private sources is then proved on a text that really holds them.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: unknown }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'ask')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    const messages = input.messages ?? [];
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const learnerText = lastUser < 0 ? '' : JSON.stringify(messages[lastUser]!.content);
    const read = messages.slice(lastUser + 1).find((message) => message.role === 'tool');
    const file = /leggi:([\w./-]+)/.exec(learnerText)?.[1];
    const call = file && !read && (input.tools ?? []).some((tool) => tool.function.name === 'read_file')
      ? { name: 'read_file', arguments: JSON.stringify({ path: file }) }
      : { name: 'ask', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Capire il procedimento', presentation: { message: read ? `Ho letto: ${JSON.stringify(read.content).slice(0, 400)}` : TUTOR_TEXT }, response: { kind: 'free_text' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i13-controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    collected.push(Buffer.concat(parts).toString('utf8'));
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});

const packet = (line: string) => Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}`);

/** Git smart HTTP on an internal host that asks for no credentials. */
function serveGit(request: IncomingMessage, response: ServerResponse): void {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  request.on('end', () => {
    const url = request.url ?? '';
    gitRequests.push({ path: url, authorization: request.headers.authorization });
    const header = request.headers['git-protocol'];
    const protocol = (Array.isArray(header) ? header[0] : header) ?? 'version=0';
    const env = { ...process.env, GIT_PROTOCOL: protocol };
    if (request.method === 'GET' && url === '/team.git/info/refs?service=git-upload-pack') {
      const advertisement = execFileSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', bareRepository], { env });
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement', 'cache-control': 'no-cache' });
      response.end(protocol === 'version=2' ? advertisement : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), advertisement]));
    } else if (request.method === 'POST' && url === '/team.git/git-upload-pack') {
      const result = execFileSync('git', ['upload-pack', '--stateless-rpc', bareRepository], { input: Buffer.concat(chunks), env, maxBuffer: 16 * 1024 * 1024 });
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }).end(result);
    } else {
      response.writeHead(404).end();
    }
  });
}

async function listen(server: NetServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function git(args: readonly string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function committedRepository(directory: string, file: string, text: string): void {
  mkdirSync(directory, { recursive: true });
  git(['init', '-b', 'main'], directory);
  git(['config', 'user.email', 'fixture@example.test'], directory);
  git(['config', 'user.name', 'Fixture'], directory);
  writeFileSync(join(directory, file), text);
  git(['add', '.'], directory);
  git(['commit', '-m', 'fixture'], directory);
}

function contentRecords(): ContentRecord[] {
  return collected.flatMap((body) => {
    try {
      const batch = JSON.parse(body) as { level?: string; records?: ContentRecord[] };
      return batch.level === 'content' ? batch.records ?? [] : [];
    } catch {
      return [];
    }
  });
}
const sentContent = () => JSON.stringify(contentRecords());

async function readyProject(account: Account, topic: string): Promise<string> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere con metodo', expectedCapabilities: 'Spiegare le scelte' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  return projectId;
}

async function activate(account: Account, projectId: string): Promise<Study> {
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

const study = async (account: Account, topic: string): Promise<Study> => activate(account, await readyProject(account, topic));

async function say(account: Account, { projectId, sessionId }: Study, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const tutorEntries = async () => (await account.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0;
  const before = await tutorEntries();
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(tutorEntries, { timeout: 90_000 }).toBeGreaterThan(before);
}

const consentEverywhere = () => admin.client.saveTelemetryPreferences({ account: { quality: false, content: true }, instance: { diagnostics: false, quality: false, content: true } });

describe('I13 acceptance: Contenuti solo con consenso corrente, senza fonti private né dati personali riconoscibili', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-i13-'));
    // Local folder of the learner «learner» under the instance repository root.
    const repositoryRoot = join(fixtureDirectory, 'local');
    committedRepository(join(repositoryRoot, 'learner', 'appunti'), 'appunti.md', `# Appunti\n${LOCAL_FILE_MARKER}\n`);
    // Repository on an internal Git host, reachable without a token.
    const source = join(fixtureDirectory, 'team-source');
    committedRepository(source, 'README.md', `# Team\n${INTERNAL_FILE_MARKER}\n`);
    bareRepository = join(fixtureDirectory, 'team.git');
    git(['clone', '--bare', source, bareRepository], fixtureDirectory);
    const keyPath = join(fixtureDirectory, 'git.key');
    const certificatePath = join(fixtureDirectory, 'git.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
    gitServer = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, serveGit);
    gitPort = await listen(gitServer);

    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    const collectorPort = await listen(collector);
    process.env.MENTAT_REPOSITORY_ROOT = repositoryRoot;
    process.env.MENTAT_GIT_INTERNAL_HOSTS = `127.0.0.1:${gitPort}`;
    process.env.NODE_EXTRA_CA_CERTS = certificatePath;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, allowUsernames: true,
      telemetryDestination: `http://127.0.0.1:${collectorPort}`,
      limits: { contentTelemetryIntervalSeconds: 1 },
    });

    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: 'learner', password: admin.password, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId, apiKeyCredentialId: null, parameters: {} });

    for (const [account, birthYear, isTest] of [[adult, 1992, false], [minor, 2012, false], [tester, 1990, true]] as const) {
      const created = await admin.client.createAccount({ email: account.email, password: account.password, birthYear, ...(isTest ? { isTest } : {}) });
      account.accountId = created.accountId;
      connect(account);
      await account.client.login({ identifier: account.email, password: account.password });
    }
    for (const account of accounts) {
      for (const disclosure of await account.client.getProviderDisclosures()) {
        await account.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      }
    }
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const server of [provider, collector, gitServer]) {
      if (!server?.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('invia solo con decisione e consenso correnti, esclude minorenni e prove, minimizza i dati personali e ricontrolla consenso e revoca', async () => {
    // Self-hosted: the administrator decides for the instance, each learner for the account.
    await consentEverywhere();
    await adult.client.saveTelemetryPreferences({ account: { quality: false, content: true } });
    expect((await adult.client.getTelemetryPreferences()).authorized.content).toBe(true);
    for (const restricted of [minor, tester]) {
      await expect(restricted.client.saveTelemetryPreferences({ account: { quality: false, content: true } })).rejects.toMatchObject({ status: 403 });
      await restricted.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
      expect((await restricted.client.getTelemetryPreferences()).authorized.content).toBe(false);
    }

    // Excluded accounts speak first: when the later consenting messages arrive, theirs were already eligible.
    await say(minor, await study(minor, 'Minore'), `Procedo così ${MINOR_MARKER}`);
    await say(tester, await study(tester, 'Prova'), `Procedo così ${TEST_ACCOUNT_MARKER}`);
    const adminStudy = await study(admin, 'Amministratore');
    const adultStudy = await study(adult, 'Adulto');
    await say(admin, adminStudy, `Procedo per passi ${ADMIN_MARKER_1}`);
    await say(adult, adultStudy, `Sono ${PERSONAL.name}, scrivimi a ${PERSONAL.email} o chiamami al +39 ${PERSONAL.phone}: ${ADULT_MARKER_1}`);
    await expect.poll(sentContent, { timeout: 90_000 }).toContain(ADULT_MARKER_1);
    await expect.poll(sentContent, { timeout: 90_000 }).toContain(ADMIN_MARKER_1);

    const sent = sentContent();
    for (const absent of [MINOR_MARKER, TEST_ACCOUNT_MARKER, PERSONAL.name, PERSONAL.email, PERSONAL.phone, providerUrl,
      ...accounts.map(({ email }) => email), ...accounts.flatMap(({ accountId }) => accountId ? [accountId] : []), ...accounts.map(({ password }) => password)]) {
      expect(sent).not.toContain(absent);
    }
    for (const record of contentRecords()) {
      expect(ALLOWED_CATEGORIES).toContain(record.category);
      // The telemetry copy keeps the original 90-day expiry.
      expect(Date.parse(record.expiresAt) - Date.parse(record.collectedAt)).toBe(90 * DAY);
    }

    // A new information text suspends Content until the consent is valid for it.
    await environment.restart({ telemetryInformationVersion: NEW_INFORMATION_VERSION });
    for (const account of accounts) connect(account);
    expect(await adult.client.getTelemetryPreferences()).toMatchObject({
      informationVersion: NEW_INFORMATION_VERSION, requiresChoice: true, authorized: { content: false },
    });
    await consentEverywhere();
    expect((await admin.client.getTelemetryPreferences()).authorized.content).toBe(true);
    await say(adult, adultStudy, `Riprendo da qui ${ADULT_SUSPENDED_MARKER}`);
    await say(admin, adminStudy, `Riprendo da qui ${ADMIN_MARKER_2}`);
    await expect.poll(sentContent, { timeout: 90_000 }).toContain(ADMIN_MARKER_2);
    expect(sentContent()).not.toContain(ADULT_SUSPENDED_MARKER);

    // A revocation is checked again before any new copy.
    await adult.client.saveTelemetryPreferences({ account: { quality: false, content: true } });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: true } });
    await say(admin, adminStudy, `Ora non voglio inviare ${ADMIN_REVOKED_MARKER}`);
    await say(adult, adultStudy, `Continuo ${ADULT_MARKER_2}`);
    await expect.poll(sentContent, { timeout: 90_000 }).toContain(ADULT_MARKER_2);
    expect(sentContent()).not.toContain(ADMIN_REVOKED_MARKER);
  }, 300_000);

  it('cartelle locali e host interni senza token sono privati con lo stesso avviso, e come gli allegati restano fuori dai Contenuti', async () => {
    await consentEverywhere();

    const localProjectId = await readyProject(admin, 'Cartella locale');
    await admin.client.importRepository(localProjectId, { commandId: newCommandId(), url: 'local:appunti' });
    // Classified by its producer when accepted, before and independently of the later check.
    expect((await admin.client.getProject(localProjectId)).repositoryImport).toMatchObject({ isPrivate: true });
    await expect.poll(async () => (await admin.client.getProject(localProjectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');

    const internalProjectId = await readyProject(admin, 'Host interno');
    await admin.client.importRepository(internalProjectId, { commandId: newCommandId(), url: `https://127.0.0.1:${gitPort}/team.git`, reference: 'refs/heads/main' });
    expect((await admin.client.getProject(internalProjectId)).repositoryImport).toMatchObject({ isPrivate: true });
    await expect.poll(async () => (await admin.client.getProject(internalProjectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');

    const localSource = (await admin.client.getProject(localProjectId)).repositorySource as Record<string, unknown> | null;
    const internalSource = (await admin.client.getProject(internalProjectId)).repositorySource as Record<string, unknown> | null;
    expect(localSource).toMatchObject({ isPrivate: true, contentNotice: expect.any(String) });
    expect(internalSource).toMatchObject({ isPrivate: true, contentNotice: expect.any(String) });
    expect(internalSource?.contentNotice).toBe(localSource?.contentNotice);
    expect(internalSource?.credential ?? null).toBeNull();
    expect(gitRequests.length).toBeGreaterThan(0);
    expect(gitRequests.every(({ authorization }) => authorization === undefined)).toBe(true);

    const attachmentsProjectId = await readyProject(admin, 'Allegati');
    await say(admin, await activate(admin, localProjectId), `Nel mio repository locale ${LOCAL_TEXT_MARKER} leggi:appunti.md`);
    await say(admin, await activate(admin, internalProjectId), `Nel repository del team ${INTERNAL_TEXT_MARKER} leggi:README.md`);
    await say(admin, await activate(admin, attachmentsProjectId), 'Ti allego i miei appunti, leggi:allegati/appunti.md', [{ name: 'appunti.md', contentBase64: Buffer.from(`# Appunti\n${ATTACHMENT_MARKER}\n`).toString('base64') }]);
    // The private files really reached a text the Content level could copy: the Tutor's replies hold them.
    const tutorSaid = async (projectId: string) => JSON.stringify((await admin.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor'));
    expect(await tutorSaid(localProjectId)).toContain(LOCAL_FILE_MARKER);
    expect(await tutorSaid(internalProjectId)).toContain(INTERNAL_FILE_MARKER);
    expect(await tutorSaid(attachmentsProjectId)).toContain(ATTACHMENT_MARKER);
    await say(admin, await study(admin, 'Barriera'), `Ultimo messaggio ${BARRIER_MARKER}`);
    await expect.poll(sentContent, { timeout: 90_000 }).toContain(BARRIER_MARKER);

    const sent = sentContent();
    for (const absent of [LOCAL_FILE_MARKER, LOCAL_TEXT_MARKER, INTERNAL_FILE_MARKER, INTERNAL_TEXT_MARKER, ATTACHMENT_MARKER, `127.0.0.1:${gitPort}`, 'local:appunti']) {
      expect(sent).not.toContain(absent);
    }
  }, 300_000);

  it('un titolo di concetto del progetto o una tecnologia comune, isolati nella frase, restano nel testo e nella risposta; i nomi no', async () => {
    await consentEverywhere();
    const projectId = await readyProject(admin, 'Funzioni ricorsive');
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version) VALUES ($1, 1, 'approved', $2::jsonb, 1)`, [projectId, JSON.stringify({
        version: '1', concepts: [{ id: 'node-a', title: CONCEPT_TITLE, estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'node-a', revision: '1', statement: 'Scrivere il caso base', requiredLevel: 2 }], performances: [],
      })]);
      const projectStudy = await activate(admin, projectId);
      await say(admin, projectStudy, `Oggi ripasso la ${CONCEPT_TITLE} in Python con Marta, mi chiamo ${CONCEPT_TITLE} e Anna Rossi lo sa ${NAMES_MARKER}`);

      // An answered exercise of an admitted item prepared without private context: its answer is a nested value.
      const client = await database.pool.connect();
      try {
        await client.query('BEGIN');
        const { account_id: accountId } = (await client.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!;
        const [preparationWorkId, evaluationWorkId, exerciseId, runId, itemId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), `names-${randomUUID()}`];
        const item = { itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 2, estimatedDurationSeconds: 30,
          version: 1, status: 'validated', type: 'completion', ordered: true, prompt: `Completa il caso base della ${CONCEPT_TITLE} in Python`, spaces: [{ id: 's1', acceptedAnswers: ['n == 0'] }] };
        const response = { type: 'completion', answers: [{ spaceId: 's1', value: `la ${CONCEPT_TITLE} in Git, me l'ha spiegata Marta ${NAMES_MARKER}` }] };
        await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at)
          VALUES ($1, $2, $1, $3, 'prepare_exercise', 'completed', 1, now(), now())`, [preparationWorkId, accountId, projectId]);
        await client.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, item_id, final_item, completed_at, provenance)
          VALUES ($1, $2, 't1', '1', 'Scrivere il caso base', 2, 1, 'admitted', $3, $4::jsonb, now(), '{"private":false}'::jsonb)`, [preparationWorkId, projectId, itemId, JSON.stringify(item)]);
        await client.query(
          `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, session_id, target_statement,
             evaluation_status, answer, answered_at, answer_event_id, difficulty_status, perceived_difficulty, difficulty_reported_at)
           VALUES ($1, $2, $3, $4::jsonb, 't1', '1', now(), $5, 'Scrivere il caso base', 'evaluated', $6::jsonb, now(), $7, 'recorded', 'easy', now())`,
          [exerciseId, accountId, projectId, JSON.stringify(item), projectStudy.sessionId, JSON.stringify({ kind: 'answer', response }), randomUUID()]);
        await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at)
          VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, now(), now())`, [evaluationWorkId, accountId, projectId]);
        await client.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', now(), now())`,
          [runId, exerciseId, evaluationWorkId]);
        await client.query(
          `INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at,
             engine_version, policy_version, created_at, recall_outcome, fsrs_rating, recall_rule_version, scheduler_policy_version)
           SELECT $1, $2, $3, $4, p.id, 't1', '1', 'pass', '[]'::jsonb, '{}'::jsonb, now(), 'seeded', 'seeded', now(), 'not_measured', NULL, m.recall_rule_version, m.version
           FROM projects p JOIN memory_policies m ON m.version = p.memory_policy_version WHERE p.id = $5`,
          [randomUUID(), exerciseId, runId, accountId, projectId]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await database.pool.end();
    }

    const sentWithMarker = (category: string) => contentRecords().find((record) => record.category === category && JSON.stringify(record).includes(NAMES_MARKER));
    await expect.poll(() => sentWithMarker('answer_verdict'), { timeout: 90_000 }).toBeDefined();
    await expect.poll(() => sentWithMarker('transcript'), { timeout: 90_000 }).toBeDefined();
    expect(sentWithMarker('transcript')?.text).toBe(`Oggi ripasso la ${CONCEPT_TITLE} in Python con [nome], mi chiamo [nome] e [nome] lo sa ${NAMES_MARKER}`);
    expect(sentWithMarker('answer_verdict')).toMatchObject({
      exercise: { type: 'completion', prompt: `Completa il caso base della ${CONCEPT_TITLE} in Python` },
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: `la ${CONCEPT_TITLE} in Git, me l'ha spiegata [nome] ${NAMES_MARKER}` }] } },
    });
    expect(sentContent()).not.toContain('Marta');
  }, 300_000);
});
