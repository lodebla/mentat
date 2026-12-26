// File: tests/G21-acceptance.test.ts
// Reali (integration/mvp): importazione (`importRepository { url, private? }`, `local:<cartella>` sotto `MENTAT_REPOSITORY_ROOT/<username>`,
// host interni da `MENTAT_GIT_INTERNAL_HOSTS`, token con `saveGitCredential { sourceId, origin, token }`), `repositoryImport.isPrivate`
// e `contentNotice`, `repositorySource.credential` { kind, lastFour, linkedAt }, `readRepositoryFile`, `GET …/attachments/:id/content`,
// `archiveAttachment` e cancellazione del contenuto dopo `restoreWindowDays` (30) al riavvio del worker; export F22
// (`requestDataExport`, `getDataExport().downloadUrl`, ZIP con `data/repositories.json`, `data/attachments.json`,
// `attachments/<projectId>/<attachmentId>/<nome>`); cancellazione F23 (`POST /api/commands/request_account_deletion { password, confirm,
// immediate }`); `mentat erase --project`; Contenuti I13 (`POST <origine>/v1/content` con `{ level: 'content', records }`); vista
// operativa I12 (`getTesterOperations`); confine di rete di test dell'harness (`createTestHttpsOrigin`, opzione `egress`).
// Ipotesi (adattare senza indebolire i comportamenti verificati):
// - il bridge Git del worker raggiunge un host pubblico attraverso il confine `egress` dell'harness, come gli altri accessi a internet;
// - un host interno ammesso può essere un nome che il DNS di test risolve a un indirizzo privato instradato all'origine di test;
// - nessuna API nuova: tutto si osserva con API, SSE, export, collettore, log dei processi e CLI esistenti.
import { execFileSync } from 'node:child_process';
import { doublePlan } from './fixtures/coding';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, type TestEnvironment, type TestHttpsOrigin } from '../packages/testing/src/index';

type Account = { email: string; username: string; password: string; cookie: string; client: MentatClient; accountId: string };
type Study = { projectId: string; sessionId: string };

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T09:00:00.000Z');
const TUTOR_MODEL = 'g21-tutor-model';
const PUBLIC_HOST = 'git.pubblico-g21.test';
const INTERNAL_HOST = 'git.interno-g21.test';
const TOKEN = 'token-privato-g21-7c4e';
const PUBLIC_CODE = 'const codicePubblico_g21 = 1;';
const PRIVATE_CODE = 'const codicePrivato_g21 = 2;';
const INTERNAL_CODE = 'const codiceInterno_g21 = 3;';
const LOCAL_CODE = 'const codiceLocale_g21 = 4;';
const ADA_ONLY_CODE = 'const soloDiAda_g21 = 5;';
const SHARED_ATTACHMENT = 'APPUNTI CONDIVISI g21: stessi byte in due account.\n';
// Attachments are UTF-8 text without null bytes (G13): bytes a text normalization would alter (BOM, CRLF, tab, multi-byte, emoji).
const ARCHIVED_ATTACHMENT = Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x0d, 0x0a, 0x09, 0xc3, 0xa8, 0xf0, 0x9f, 0x92, 0xa1, 0x0a]);
const DELETED_ATTACHMENT = 'ALLEGATO DA CANCELLARE g21\n';
const TEXT = {
  plain: 'testoNormale_g21_a1', public: 'testoPubblico_g21_b2', private: 'testoPrivato_g21_c3', internal: 'testoInterno_g21_d4',
  local: 'testoLocale_g21_e5', attached: 'testoAllegato_g21_f6', afterDeletion: 'testoDopoCancellazione_g21_g7',
};

let nowMs = START;
let environment: TestEnvironment;
let origin: TestHttpsOrigin;
let providerUrl = '';
let fixtureDirectory = '';
const bare: Record<string, string> = {};
const collected: string[] = [];
const gitAuthorizations: (string | undefined)[] = [];
const previousEnvironment = { MENTAT_REPOSITORY_ROOT: process.env.MENTAT_REPOSITORY_ROOT, MENTAT_GIT_INTERNAL_HOSTS: process.env.MENTAT_GIT_INTERNAL_HOSTS };
const person = (name: string): Account => ({ email: `g21-${name}@example.test`, username: name, password: `a-long-g21-${name}-password`, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = person('amministratore');
const ada = person('ada');
const bruno = person('bruno');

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

// The Tutor asks; when the learner writes «leggi:<file>» it reads that file of the repository and repeats it (I13): what is excluded
// from Contents is then proved on a text that really holds the code.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: unknown }[] };
    if (input.model !== TUTOR_MODEL) { response.writeHead(400).end(); return; }
    const messages = input.messages ?? [];
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const learnerText = lastUser < 0 ? '' : JSON.stringify(messages[lastUser]!.content);
    const read = messages.slice(lastUser + 1).find((message) => message.role === 'tool');
    const file = /leggi:([\w./-]+)/.exec(learnerText)?.[1];
    const call = learnerText.includes('esercizio-copia')
      ? { name: 'artifact', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare', presentation: { message: 'Prova il doppio.' }, artifact: doublePlan }) }
      : file && !read && (input.tools ?? []).some((tool) => tool.function.name === 'read_file')
      ? { name: 'read_file', arguments: JSON.stringify({ path: file }) }
      : { name: 'ask', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Capire', presentation: { message: read ? `Ho letto: ${JSON.stringify(read.content).slice(0, 300)}` : 'Come procedi?' }, response: { kind: 'free_text' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'g21', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => { collected.push(Buffer.concat(parts).toString('utf8')); response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
});
const sentContent = () => collected.filter((body) => body.includes('"level":"content"')).join('\n');

const packet = (line: string) => Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}`);

/** Git smart HTTP for the public, token and internal repositories; a broken origin (500 with code in the body) and a corrupt pack. */
function serveGit(request: IncomingMessage, response: ServerResponse): void {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  request.on('end', () => {
    const url = request.url ?? '';
    const name = /^\/team\/(\w+)\.git\//.exec(url)?.[1] ?? '';
    if (name === 'privato') {
      gitAuthorizations.push(request.headers.authorization);
      if (request.headers.authorization !== `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}`) { response.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end(); return; }
    }
    if (name === 'rotto') { response.writeHead(500, { 'content-type': 'text/plain' }).end(`errore interno: ${PRIVATE_CODE} ${TOKEN}`); return; }
    if (name === 'corrotto' && request.method === 'POST') { response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }).end(`0008NAK\n${PRIVATE_CODE}`); return; }
    const repository = bare[name === 'corrotto' ? 'privato' : name];
    if (!repository) { response.writeHead(404).end(); return; }
    const header = request.headers['git-protocol'];
    const protocol = (Array.isArray(header) ? header[0] : header) ?? 'version=0';
    const env = { ...process.env, GIT_PROTOCOL: protocol };
    if (request.method === 'GET' && url.endsWith('/info/refs?service=git-upload-pack')) {
      const advertisement = execFileSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', repository], { env });
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement', 'cache-control': 'no-cache' });
      response.end(protocol === 'version=2' ? advertisement : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), advertisement]));
    } else if (request.method === 'POST' && url.endsWith('/git-upload-pack')) {
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }).end(execFileSync('git', ['upload-pack', '--stateless-rpc', repository], { input: Buffer.concat(chunks), env, maxBuffer: 16 * 1024 * 1024 }));
    } else {
      response.writeHead(404).end();
    }
  });
}

function committedRepository(directory: string, files: Record<string, string>): void {
  mkdirSync(directory, { recursive: true });
  for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(directory, file), text);
  execFileSync('git', ['add', '.'], { cwd: directory, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: directory, stdio: 'ignore' });
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function login(account: Account): Promise<void> {
  account.cookie = '';
  connect(account);
  await account.client.login({ identifier: account.email, password: account.password });
}

async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment.restart();
  for (const account of [admin, ada, bruno]) await login(account).catch(() => undefined);
}

async function readyProject(account: Account, topic: string): Promise<string> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  return projectId;
}

/** A project with its source imported (when `url` is given) and the study session active. */
async function project(account: Account, topic: string, url?: string, options: { private?: true; token?: string; expectCompleted?: boolean } = {}): Promise<Study> {
  const projectId = await readyProject(account, topic);
  if (url) {
    if (options.token) await account.client.saveGitCredential({ sourceId: projectId, origin: new URL(url).origin, token: options.token });
    // An HTTPS import without a reference waits for the learner's choice (G03, `awaiting_reference`): the fixtures publish `main`.
    await account.client.importRepository(projectId, { commandId: newCommandId(), url, ...(url.startsWith('https:') ? { reference: 'main' } : {}), ...(options.private ? { private: true } : {}) });
    if (options.expectCompleted !== false) await expect.poll(async () => (await account.client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
  }
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

async function say(account: Account, { projectId, sessionId }: Study, text: string, attachments?: { name: string; bytes: Buffer }[]): Promise<void> {
  const tutorEntries = async () => (await account.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0;
  const before = await tutorEntries();
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text,
    ...(attachments ? { attachments: attachments.map(({ name, bytes }) => ({ name, contentBase64: bytes.toString('base64') })) } : {}) });
  await expect.poll(tutorEntries, { timeout: 60_000 }).toBeGreaterThan(before);
}

const get = (account: Account | null, path: string) => fetch(`${environment.baseUrl}${path}`, { headers: account ? { cookie: account.cookie } : {} });

/** The events of the project stream from `after` through the fact `untilSeq` (or until the stream ends, as a resync ends it). */
async function streamText(account: Account, projectId: string, after: number, untilSeq: number): Promise<string> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 60_000);
  const last = new RegExp(`(^|\\n)id: ${untilSeq}\\n`);
  let text = '';
  try {
    const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie: account.cookie }, signal: controller.signal });
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (last.test(text)) break;
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`The stream never carried fact ${untilSeq}: ${text.slice(-500)}`);
    throw error;
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
  return text;
}

/** A ZIP read with nothing but the format (F22). */
function readZip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, Buffer>();
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const data = archive.subarray(start, start + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function exportOf(account: Account): Promise<Map<string, Buffer>> {
  await account.client.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await account.client.getDataExport())?.status, { timeout: 120_000 }).toBe('completed');
  const response = await get(account, (await account.client.getDataExport())!.downloadUrl!);
  expect(response.status).toBe(200);
  return readZip(Buffer.from(await response.arrayBuffer()));
}

describe('G21 acceptance: fonti dell’account esportate senza dump, cancellate con account ed erase, confini privati per telemetria e log', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-g21-'));
    const repositories: Record<string, Record<string, string>> = {
      pubblico: { 'query.ts': `${PUBLIC_CODE}\n` }, privato: { 'segreto.ts': `${PRIVATE_CODE}\n` }, interno: { 'team.ts': `${INTERNAL_CODE}\n` },
    };
    for (const [name, files] of Object.entries(repositories)) {
      const source = join(fixtureDirectory, `${name}-source`);
      committedRepository(source, files);
      bare[name] = join(fixtureDirectory, `${name}.git`);
      execFileSync('git', ['clone', '--bare', source, bare[name]!], { cwd: fixtureDirectory, stdio: 'ignore' });
    }
    committedRepository(join(fixtureDirectory, 'local', ada.username, 'appunti'), { 'locale.ts': `${LOCAL_CODE}\n`, 'ada.ts': `${ADA_ONLY_CODE}\n` });
    // IPOTESI: un nome risolto a un indirizzo privato e ammesso come host interno è raggiungibile attraverso il confine di test.
    origin = await createTestHttpsOrigin({ [PUBLIC_HOST]: '93.184.216.34', [INTERNAL_HOST]: '10.21.0.7' }, serveGit);
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');
    process.env.MENTAT_GIT_INTERNAL_HOSTS = INTERNAL_HOST;
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    const collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => new Date(nowMs) },
      telemetryDestination: collectorOrigin, egress: origin.egress, limits: { contentTelemetryIntervalSeconds: 1 } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: admin.username, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: true } });
    for (const learner of [ada, bruno]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, username: learner.username, password: learner.password, birthYear: 1994 })).accountId;
      await login(learner);
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: false, content: true } });
    }
  }, 240_000);

  afterAll(async () => {
    await environment?.close();
    await origin?.close();
    for (const [key, value] of Object.entries(previousEnvironment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    for (const server of [provider, collector]) if (server.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('esclude dallo ZIP il contenuto del repository copiato nell’esercizio, ma conserva il codice scritto dal learner', async () => {
    const study = await project(ada, 'Laboratorio', 'local:appunti');
    const { projectId, sessionId } = study;
    await say(ada, study, 'esercizio-copia');
    const artifactId = (await ada.client.getProject(projectId)).conversation!.entries.flatMap((entry) => entry.artifacts ?? [])[0]!.artifactId;
    const { content, path } = await ada.client.readRepositoryFile(projectId, 'locale.ts');
    expect(content).toContain(LOCAL_CODE);
    const files = [{ path: 'main.js', content: '// scritto-dal-learner' }, { path: 'rinominato.ts', content, repositoryPath: path }];
    await ada.client.saveCodeWorkspace(projectId, { artifactId, sessionId, commandId: newCommandId(), expectedVersion: 0, draft: { entry: 'main.js', stage: 0, files } });
    const id = { artifactId, sessionId };
    expect((await ada.client.getCodeWorkspace(projectId, id)).workspace.files).toEqual(files);
    await expect(bruno.client.getCodeWorkspace(projectId, id)).rejects.toMatchObject({ status: 404 });
    await expect(bruno.client.saveCodeWorkspace(projectId, { ...id, commandId: newCommandId(), expectedVersion: 1, draft: null })).rejects.toMatchObject({ status: 404 });
    const entries = await exportOf(ada);
    const exported = entries.get('data/coding_workspaces.json')!.toString('utf8');
    expect(exported).toContain('scritto-dal-learner');
    expect(exported).toContain('rinominato.ts');
    expect(exported).toContain(path);
    expect(exported).not.toContain(LOCAL_CODE);
  }, 180_000);

  it('export con allegati originali attivi e archiviati, senza i cancellati; repository solo come origine e commit; nessun accesso altrui; nessun segreto in API, SSE e QA', async () => {
    const remote = await project(ada, 'Repository con token', `https://${PUBLIC_HOST}/team/privato.git`, { private: true, token: TOKEN });
    const local = await project(ada, 'Cartella locale', 'local:appunti');
    const notes = await project(ada, 'Allegati di Ada');
    await say(ada, notes, 'Tre allegati', [
      { name: 'condiviso.md', bytes: Buffer.from(SHARED_ATTACHMENT) }, { name: 'archiviato.bin', bytes: ARCHIVED_ATTACHMENT }, { name: 'cancellato.md', bytes: Buffer.from(DELETED_ATTACHMENT) },
    ]);
    const attachments = (await ada.client.getProject(notes.projectId)).attachments!;
    const byName = (name: string) => attachments.find((entry) => entry.name === name)!;
    await ada.client.archiveAttachment(notes.projectId, { commandId: newCommandId(), attachmentId: byName('cancellato.md').attachmentId });
    await travelTo(START + 31 * DAY);
    await expect.poll(async () => (await ada.client.getProject(notes.projectId)).attachments!.find(({ name }) => name === 'cancellato.md')?.status, { timeout: 60_000 }).toBe('deleted');
    await ada.client.archiveAttachment(notes.projectId, { commandId: newCommandId(), attachmentId: byName('archiviato.bin').attachmentId });

    const entries = await exportOf(ada);
    const file = (name: string) => entries.get(`attachments/${notes.projectId}/${byName(name).attachmentId}/${name}`);
    expect(file('condiviso.md')?.equals(Buffer.from(SHARED_ATTACHMENT))).toBe(true);
    expect(file('archiviato.bin')?.equals(ARCHIVED_ATTACHMENT)).toBe(true);
    expect(file('cancellato.md')).toBeUndefined();
    expect([...entries.keys()].some((name) => name.includes(byName('cancellato.md').attachmentId) && name.startsWith('attachments/'))).toBe(false);
    const exportedAttachments = JSON.parse(entries.get('data/attachments.json')!.toString('utf8')) as { records: { attachmentId: string; status: string }[] };
    expect(exportedAttachments.records.find(({ attachmentId }) => attachmentId === byName('cancellato.md').attachmentId)?.status).toBe('deleted');
    // Repositories: origin and commit, never the content of the copies or the token.
    const repositories = JSON.parse(entries.get('data/repositories.json')!.toString('utf8')) as { records: { projectId: string; url: string; commits: { commit: string }[] }[] };
    for (const study of [remote, local]) {
      const source = (await ada.client.getProject(study.projectId)).repositorySource!;
      const record = repositories.records.find(({ projectId }) => projectId === study.projectId)!;
      expect(record.url).toBe(source.url);
      expect(record.commits.map(({ commit }) => commit)).toContain(source.snapshot.commit);
    }
    const whole = [...entries.values()].map((buffer) => buffer.toString('latin1')).join('\n');
    for (const absent of [PRIVATE_CODE, LOCAL_CODE, ADA_ONLY_CODE, TOKEN]) expect(whole).not.toContain(absent);
    expect([...entries.keys()].filter((name) => /\.(ts|pack|idx)$/.test(name))).toEqual([]);

    // Another learner and the administrator: 404 on projects, sources, copies and attachments; no credential metadata of Ada.
    for (const other of [bruno, admin]) {
      for (const path of [
        `/api/projects/${remote.projectId}`, `/api/projects/${remote.projectId}/repository/files?path=segreto.ts`, `/api/projects/${local.projectId}/repository/files?path=locale.ts`,
        `/api/projects/${notes.projectId}/attachments/${byName('condiviso.md').attachmentId}/content`,
      ]) expect((await get(other, path)).status, `${other.username} ${path}`).toBe(404);
      const credentials = JSON.stringify(await other.client.getGitCredentials());
      expect(credentials).not.toContain(remote.projectId);
      expect(credentials).not.toContain('7c4e');
    }
    expect(JSON.stringify(await bruno.client.listProjects())).not.toContain(remote.projectId);
    expect(JSON.stringify(await admin.client.listAccounts())).not.toMatch(new RegExp(`${remote.projectId}|${PUBLIC_HOST}|appunti`));

    // The owner's ordinary surfaces: credential as kind, last four and date only; no token, no code outside the file reader.
    const snapshot = await ada.client.getProject(remote.projectId);
    expect(snapshot.repositorySource?.credential).toEqual({ kind: 'git_token', lastFour: '7c4e', linkedAt: expect.any(String) });
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: true });
    await ada.client.setTesterView({ active: true });
    const surfaces = [JSON.stringify(snapshot), await streamText(ada, remote.projectId, 0, (await ada.client.getProject(remote.projectId)).asOfSeq), JSON.stringify(await ada.client.getTesterOperations(remote.projectId)),
      JSON.stringify(await ada.client.listProjects())].join('\n');
    expect(surfaces).not.toContain(TOKEN);
    expect(surfaces).not.toContain(PRIVATE_CODE);
    expect(gitAuthorizations.length).toBeGreaterThan(0);
    // The owner reads the real file through the reader, the only surface meant for it.
    expect((await ada.client.readRepositoryFile(remote.projectId, 'segreto.ts')).content).toContain(PRIVATE_CODE);
  }, 900_000);

  it('fonti locali e intranet private anche senza token: stesso avviso, fuori dal livello Contenuti; allegati mai inviati; pubblico senza codice; log senza codice né token anche dopo errori', async () => {
    const plain = await project(ada, 'Progetto senza fonti');
    await say(ada, plain, `Messaggio ${TEXT.plain}`);
    await expect.poll(sentContent, { timeout: 120_000 }).toContain(TEXT.plain);

    // Classification at acceptance, from the public API: local folder and internal host are private without any token.
    const tokenProject = await project(ada, 'Token', `https://${PUBLIC_HOST}/team/privato.git`, { private: true, token: TOKEN });
    const localProject = await project(ada, 'Locale', 'local:appunti');
    const internalProject = await project(ada, 'Intranet', `https://${INTERNAL_HOST}/team/interno.git`, { expectCompleted: false });
    const publicProject = await project(ada, 'Pubblico', `https://${PUBLIC_HOST}/team/pubblico.git`);
    const importOf = async ({ projectId }: Study) => (await ada.client.getProject(projectId)).repositoryImport!;
    for (const study of [tokenProject, localProject, internalProject]) expect(await importOf(study)).toMatchObject({ isPrivate: true, contentNotice: expect.any(String) });
    const notice = (await importOf(tokenProject)).contentNotice;
    expect((await importOf(localProject)).contentNotice).toBe(notice);
    expect((await importOf(internalProject)).contentNotice).toBe(notice);
    // The API notice of a private source is the Contents one (I13); the provider notice «Il contenuto verrà inviato a: …» is drawn by
    // the interface from the provider disclosures, the same for every private source (G07/G08).
    expect(notice).toMatch(/fuori dalla telemetria Contenuti/);
    expect(await importOf(publicProject)).toMatchObject({ isPrivate: false });
    expect(gitAuthorizations.filter((value) => value !== undefined).length).toBeGreaterThan(0);

    // The Tutor reads each source and repeats it; nothing of the private ones reaches Contents, nor the texts of those projects.
    await say(ada, tokenProject, `${TEXT.private} leggi:segreto.ts`);
    await say(ada, localProject, `${TEXT.local} leggi:locale.ts`);
    if ((await importOf(internalProject)).status === 'completed') await say(ada, internalProject, `${TEXT.internal} leggi:team.ts`);
    else await say(ada, internalProject, TEXT.internal);
    await say(ada, publicProject, `${TEXT.public} leggi:query.ts`);
    // Attachments never leave (neither bytes nor name); the facts about them stay after the attachment is gone. The learner's own words
    // in that project do leave, as I13 and F23 established (a message sent with an attachment is a Content copy, without the attachment).
    const attached = await project(ada, 'Allegato non inviato');
    await say(ada, attached, `${TEXT.attached} con allegato`, [{ name: 'appunti.md', bytes: Buffer.from(SHARED_ATTACHMENT) }]);
    const attachmentId = (await ada.client.getProject(attached.projectId)).attachments![0]!.attachmentId;
    await ada.client.archiveAttachment(attached.projectId, { commandId: newCommandId(), attachmentId });
    await travelTo(nowMs + 31 * DAY);
    await expect.poll(async () => (await ada.client.getProject(attached.projectId)).attachments![0]!.status, { timeout: 60_000 }).toBe('deleted');
    // The permanent fact, observed directly on the public snapshot: it outlives the erased content (G13, G21).
    expect((await ada.client.getProject(attached.projectId)).hadAttachments).toBe(true);
    // The name of the erased attachment is still a known identifier of the project: it is taken out of the texts that leave.
    await say(ada, attached, `Dopo ${TEXT.afterDeletion} rileggo appunti.md`);
    // A barrier: a later message of the plain project is sent, so the earlier batches had their chance; the texts that must leave, said
    // after the private ones, are there too before the absences are checked.
    await say(ada, plain, 'Barriera barriera_g21_z9');
    await expect.poll(sentContent, { timeout: 120_000 }).toContain('barriera_g21_z9');
    for (const present of [TEXT.attached, TEXT.afterDeletion]) await expect.poll(sentContent, { timeout: 120_000 }).toContain(present);
    const sent = sentContent();
    for (const absent of [TEXT.private, TEXT.local, TEXT.internal, PRIVATE_CODE, LOCAL_CODE, INTERNAL_CODE, SHARED_ATTACHMENT.trim(), 'appunti.md', TOKEN, INTERNAL_HOST, 'local:appunti']) {
      expect(sent, absent).not.toContain(absent);
    }
    for (const present of [TEXT.attached, TEXT.afterDeletion]) expect(sent, present).toContain(present);
    // A public repository: the copy may carry origin, commit, file and lines, never the code.
    expect(sent).not.toContain(PUBLIC_CODE);
    expect(sent).not.toContain('codicePubblico_g21');

    // Technical logs: identifiers and outcomes only, also after an origin error and a Git error.
    const broken = await project(ada, 'Origine rotta', `https://${PUBLIC_HOST}/team/rotto.git`, { private: true, token: TOKEN, expectCompleted: false });
    const corrupt = await project(ada, 'Pack corrotto', `https://${PUBLIC_HOST}/team/corrotto.git`, { private: true, token: TOKEN, expectCompleted: false });
    for (const study of [broken, corrupt]) await expect.poll(async () => (await importOf(study)).status, { timeout: 60_000 }).toBe('failed');
    const logs = environment.logs + await environment.runCli(['measurements', 'jobs']);
    for (const absent of [TOKEN, PUBLIC_CODE, PRIVATE_CODE, LOCAL_CODE, INTERNAL_CODE, ADA_ONLY_CODE]) expect(logs, absent).not.toContain(absent);
    for (const study of [broken, corrupt]) expect(JSON.stringify(await importOf(study))).not.toMatch(new RegExp(`${TOKEN}|codicePrivato_g21`));
  }, 900_000);

  it('erase del progetto e cancellazione dell’account rimuovono fonti, copie, allegati e derivati; i contenuti condivisi restano solo all’altro account', async () => {
    const adaPublic = await project(ada, 'Pubblico di Ada', `https://${PUBLIC_HOST}/team/pubblico.git`);
    const adaLocal = await project(ada, 'Locale di Ada', 'local:appunti');
    const adaKept = await project(ada, 'Altro progetto di Ada', `https://${PUBLIC_HOST}/team/pubblico.git`);
    await say(ada, adaLocal, 'Allegato di Ada', [{ name: 'condiviso.md', bytes: Buffer.from(SHARED_ATTACHMENT) }]);
    const adaAttachment = (await ada.client.getProject(adaLocal.projectId)).attachments![0]!;
    const brunoPublic = await project(bruno, 'Pubblico di Bruno', `https://${PUBLIC_HOST}/team/pubblico.git`);
    await say(bruno, brunoPublic, 'Allegato di Bruno', [{ name: 'condiviso.md', bytes: Buffer.from(SHARED_ATTACHMENT) }]);
    const brunoAttachment = (await bruno.client.getProject(brunoPublic.projectId)).attachments![0]!;

    // `mentat erase --project`: the project's source, copy, link, attachments and derived data; other projects untouched.
    expect(await environment.runCli(['erase', '--project', adaLocal.projectId])).toMatch(/erased/);
    expect((await get(ada, `/api/projects/${adaLocal.projectId}`)).status).toBe(404);
    expect((await get(ada, `/api/projects/${adaLocal.projectId}/repository/files?path=ada.ts`)).status).toBe(404);
    expect((await get(ada, `/api/projects/${adaLocal.projectId}/attachments/${adaAttachment.attachmentId}/content`)).status).toBe(404);
    expect((await ada.client.readRepositoryFile(adaKept.projectId, 'query.ts')).content).toContain(PUBLIC_CODE);
    expect((await ada.client.readRepositoryFile(adaPublic.projectId, 'query.ts')).content).toContain(PUBLIC_CODE);
    expect(Buffer.from(await bruno.client.getAttachmentContent(brunoPublic.projectId, brunoAttachment.attachmentId)).toString('utf8')).toBe(SHARED_ATTACHMENT);
    // The export no longer lists the erased source or attachment.
    const afterErase = await exportOf(ada);
    expect(afterErase.get('data/repositories.json')!.toString('utf8')).not.toContain(adaLocal.projectId);
    expect(afterErase.get('data/attachments.json')!.toString('utf8')).not.toContain(adaAttachment.attachmentId);
    expect([...afterErase.keys()].some((name) => name.startsWith(`attachments/${adaLocal.projectId}/`))).toBe(false);

    // Account deletion: every source of Ada goes; Bruno keeps the content he legitimately shares (same repository, same bytes).
    const deletion = await fetch(`${environment.baseUrl}/api/commands/request_account_deletion`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: ada.cookie }, body: JSON.stringify({ commandId: newCommandId(), password: ada.password, confirm: true, immediate: true }),
    });
    expect(deletion.status).toBe(202);
    await expect.poll(async () => (await admin.client.listAccounts()).some(({ email }) => email === ada.email), { timeout: 60_000 }).toBe(false);
    for (const study of [adaPublic, adaKept]) expect((await get(admin, `/api/projects/${study.projectId}/repository/files?path=query.ts`)).status).toBe(404);
    expect((await bruno.client.readRepositoryFile(brunoPublic.projectId, 'query.ts')).content).toContain(PUBLIC_CODE);
    expect(Buffer.from(await bruno.client.getAttachmentContent(brunoPublic.projectId, brunoAttachment.attachmentId)).toString('utf8')).toBe(SHARED_ATTACHMENT);
    // Bruno's export holds his own copy of the shared attachment, unchanged, and his source as origin and commit only.
    const brunoExport = await exportOf(bruno);
    expect(brunoExport.get(`attachments/${brunoPublic.projectId}/${brunoAttachment.attachmentId}/condiviso.md`)?.toString('utf8')).toBe(SHARED_ATTACHMENT);
    const brunoRepositories = brunoExport.get('data/repositories.json')!.toString('utf8');
    expect(brunoRepositories).toContain(brunoPublic.projectId);
    for (const absent of [adaPublic.projectId, adaKept.projectId, ada.accountId, PUBLIC_CODE]) expect(brunoRepositories, absent).not.toContain(absent);
    // A late import job of a deleted account recreates nothing: Ada's local folder is not read again.
    await travelTo(nowMs + DAY);
    expect((await admin.client.listAccounts()).some(({ email }) => email === ada.email)).toBe(false);
    expect(environment.logs).not.toContain(ADA_ONLY_CODE);
  }, 900_000);
});
