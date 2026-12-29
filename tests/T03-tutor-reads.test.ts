import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, saveNotebookReads } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = { name: 'ask', args: { conceptId: 'node-a', intent: 'Check', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'free_text' } } };
const read: ScriptedCall = { name: 'read_node', args: { conceptId: 'node-a' } };
const scripts: (ScriptedCall[] | 'rate-limited')[] = [];
const requests: string[] = [];
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    const script = scripts.shift() ?? [ask];
    if (script === 'rate-limited') {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      response.end('{"error":{"message":"Rate limited"}}');
      return;
    }
    const calls = script.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const delta = calls.length ? { tool_calls: calls } : { content: 'Rispondo senza strumenti.' };
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } }));
    response.end('data: [DONE]\n\n');
  });
});

let environment: TestEnvironment;
let root = '';
let cookie = '';
let client: MentatClient;
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

function clientWith(jar: { cookie: string }): MentatClient {
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (jar.cookie) headers.set('cookie', jar.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function waitForEvent(projectId: string, after: number, name: string): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function createReadyProject(topic: string): Promise<string> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replicas', expectedCapabilities: 'Reason about lag' } });
  await expect.poll(async () => (await client.getProject(creation.projectId)).status, { timeout: 120_000 }).toBe('ready');
  return creation.projectId;
}

async function activate(projectId: string): Promise<string> {
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return activation.refs.sessionId!;
}

describe('T03: read budget, technical timings, isolation', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-t03-repos-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(source, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), 'replicas\n');
    git('add', '.');
    git('commit', '-m', 'fixture');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    const jar = { cookie: '' };
    client = clientWith(jar);
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't03-reads@example.test', username: 'learner', password: 'a-t03-reads-password', birthYear: 1990 });
    cookie = jar.cookie;
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor');
    if (!disclosure) throw new Error('Missing tutor disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('allows fifteen reads in a project with an imported repository and rejects the sixteenth', async () => {
    const projectId = await createReadyProject('Repository reads');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 120_000 }).toBe('completed');
    const sessionId = await activate(projectId);
    const firstRequest = requests.length;
    for (let i = 0; i < 16; i++) scripts.push([read]);
    scripts.push([ask]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi pure' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    const conversation = (await client.getProject(projectId)).conversation;
    expect(conversation?.entries.at(-1)).toEqual(expect.objectContaining({ author: 'tutor', action: 'ask' }));
    expect(conversation?.reads).toEqual([expect.objectContaining({ sources: Array.from({ length: 15 }, () => 'node-a') })]);
    expect(requests.slice(firstRequest)).toHaveLength(17);
    expect(requests[firstRequest + 15]).not.toContain('letture in questo turno');
    expect(requests[firstRequest + 16]).toContain('15 letture');
  }, 120_000);

  it('keeps the ordinary limit of five reads when the repository import did not produce a snapshot', async () => {
    const projectId = await createReadyProject('Failed repository');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:missing' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 120_000 }).toBe('failed');
    const sessionId = await activate(projectId);
    const firstRequest = requests.length;
    for (let i = 0; i < 6; i++) scripts.push([read]);
    scripts.push([ask]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi ancora' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    expect((await client.getProject(projectId)).conversation?.reads).toEqual([expect.objectContaining({ sources: Array.from({ length: 5 }, () => 'node-a') })]);
    expect(requests.slice(firstRequest)).toHaveLength(7);
    expect(requests[firstRequest + 6]).toContain('5 letture');
    // The sixth read is refused but the correction that follows is still accepted.
    expect((await client.getProject(projectId)).conversation?.entries.at(-1)).toEqual(expect.objectContaining({ author: 'tutor', action: 'ask' }));
  }, 120_000);

  it('logs first-token and end-of-turn timings without learner text', async () => {
    const projectId = await createReadyProject('Timings');
    const sessionId = await activate(projectId);
    const secret = 'Frase-riservata-del-learner-7c1f';
    scripts.push([ask]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: secret });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    const finished = async () => environment.logs.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{') && line.includes(receipt.refs.turnId!))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    await expect.poll(finished, { timeout: 60_000 }).toEqual([expect.objectContaining({ event: 'tutor_turn_finished', outcome: 'completed', modelConfigId: expect.any(String), firstTokenMs: expect.any(Number), turnMs: expect.any(Number) })]);
    const [entry] = await finished();
    expect(entry!.turnMs as number).toBeGreaterThanOrEqual(entry!.firstTokenMs as number);
    expect(environment.logs).not.toContain(secret);
    expect(environment.logs).not.toContain('Che cosa proveresti per primo?');
  }, 120_000);

  it('lega solo il passaggio inviato e le letture effettive del Tutor ai rispettivi messaggi, nello stesso progetto', async () => {
    const projectId = await createReadyProject('Forze');
    const otherId = await createReadyProject('Biologia');
    const paragraph = 'Moto circolare e forza centripeta.';
    const text = `Introduzione alla dinamica.\n\n${paragraph}\n\nDomanda successiva.`;
    const { refs } = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'import', input: { kind: 'text', title: 'Prima lezione', text } } });
    const doc = await client.getNotebookDocument(projectId, refs.sourceId!);
    const start = text.indexOf('forza');
    const passage = { sourceId: doc.sourceId, version: doc.version, start, end: start + 'forza centripeta'.length };
    const quote = text.slice(passage.start, passage.end);
    const { refs: notes } = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: 'Centripeta: ricordare la direzione radiale.' } });
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', kind: 'note', passage, note: 'Centripeta: esempio della fionda.' } });
    await client.updateNotebook(otherId, { commandId: newCommandId(), change: { action: 'append', markdown: 'Centripeta: privato-altro-progetto' } });
    const sessionId = await activate(projectId);
    const question = { sessionId, expectedActivationVersion: 1, passage, text: `Spiegami questo passaggio:\n\n${quote}` };
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), ...question, text: 'Una frase non selezionata' })).rejects.toMatchObject({ status: 400 });
    const offset = requests.length;
    scripts.push([{ name: 'search_notebook', args: { query: 'centripeta' } }], [ask]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), ...question });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    const sent = requests.slice(offset).join('\\n');
    expect(sent).toContain('direzione radiale');
    expect(sent).toContain('esempio della fionda');
    expect(sent).not.toContain('Domanda successiva.');
    expect(sent).not.toContain('privato-altro-progetto');
    const entries = (await client.getProject(projectId)).conversation!.entries;
    const learner = entries.find((entry) => entry.author === 'learner')!;
    const tutor = entries.find((entry) => entry.author === 'tutor')!;
    const clip = { action: 'append', tutorEntryId: tutor.entryId, markdown: '> Una citazione\n\n— Tutor' } as const;
    await expect(client.updateNotebook(otherId, { commandId: newCommandId(), change: clip })).rejects.toMatchObject({ status: 404 });
    await expect(client.updateNotebook(projectId, { commandId: newCommandId(), change: { ...clip, tutorEntryId: learner.entryId } })).rejects.toMatchObject({ status: 404 });
    const { links } = await client.getNotebook(projectId);
    expect(links.filter((link) => link.author === 'learner')).toMatchObject([{ ...passage, quote, sessionId, entryId: learner.entryId }]);
    expect(links).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: doc.sourceId, quote: paragraph, start: text.indexOf(paragraph), end: text.indexOf(paragraph) + paragraph.length, entryId: tutor.entryId }),
      expect.objectContaining({ sourceId: doc.sourceId, sessionId, entryId: tutor.entryId, author: 'tutor', markId: expect.any(String) }),
      expect.objectContaining({ sourceId: notes.sourceId, sessionId, entryId: tutor.entryId, author: 'tutor' }),
    ]));
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'remove', sourceId: doc.sourceId, version: doc.version } });
    expect((await client.getNotebook(projectId)).links.map((link) => link.sourceId)).toEqual([notes.sourceId]);
    await environment.runCli(['erase', '--session', sessionId]);
    expect(await client.getNotebook(projectId)).toMatchObject({ links: [], sources: [{ sourceId: notes.sourceId }] });
  }, 120_000);

  it('N06: due note sullo stesso brano non si coprono e due ricerche non duplicano i rinvii', async () => {
    const projectId = await createReadyProject('Attribuzione');
    const first = '𝞴: isola la pompa.';
    const last = 'Controlla la pompa a freddo.';
    const text = `${first}\n\nPromemoria privato\n\n${last}`;
    const saved = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: text } });
    const { sourceId, version } = await client.getNotebookDocument(projectId, saved.refs.sourceId!);
    const passage = { sourceId, version, start: 0, end: first.length };
    const a = 'Pompa: prima misura.';
    const b = 'Pompa: prima isola.';
    for (const note of [a, b]) {
      await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', kind: 'note', note, passage } });
    }
    const sessionId = await activate(projectId);
    const search = { name: 'search_notebook', args: { query: 'pompa' } };
    scripts.push([search], [search], [ask]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Controlla le due note.' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    const sent = requests.at(-1)!;
    expect(sent).not.toContain('Promemoria privato');
    expect(sent).toContain(a);
    expect(sent).toContain(b);
    expect(sent).toContain(last);
    const { links, marks } = await client.getNotebook(projectId);
    expect(links).toHaveLength(3);
    for (const { markId, note } of marks) {
      expect(links).toContainEqual(expect.objectContaining({ ...passage, markId, note, quote: first }));
      await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'unmark', markId } });
    }
    expect(links).toContainEqual(expect.objectContaining({ quote: last, start: text.indexOf(last), end: text.length }));
    const after = await client.getNotebook(projectId);
    expect(after.links.filter((link) => link.quote === first)).toMatchObject([{ via: 'note' }, { via: 'note' }]);
    expect(JSON.stringify(after)).not.toContain(a);
    expect(JSON.stringify(after)).not.toContain(b);
  }, 120_000);

  it('N06: non registra un brano diverso nello stesso punto, un turno altrui o una vecchia versione', async () => {
    const projectId = await createReadyProject('Controllo dei rinvii');
    const otherId = await createReadyProject('Un altro progetto');
    const text = '𝞴\n\nRisultato 47';
    const save = async (id: string) => {
      const { refs } = await client.updateNotebook(id, { commandId: newCommandId(), change: { action: 'append', markdown: text } });
      const { sourceId, version, title } = await client.getNotebookDocument(id, refs.sourceId!);
      return { sourceId, version, title, start: text.indexOf('Risultato'), end: text.length, text: 'Risultato 47' };
    };
    const hit = await save(projectId);
    const other = await save(otherId);
    const sessionId = await activate(projectId);
    scripts.push([ask]);
    const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un primo caso.' });
    await waitForEvent(projectId, sent.seq, 'conversation_updated');
    const database = createDatabase(environment.databaseUrl);
    const tx = await database.pool.connect();
    try {
      // Exercise the same lock as the accepted reply, in a rolled-back transaction. No synthetic link survives the test.
      await tx.query('BEGIN');
      await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
      const turnId = sent.refs.turnId!;
      await tx.query("UPDATE tutor_turns SET status='running' WHERE id=$1", [turnId]);
      await saveNotebookReads(tx, otherId, turnId, [other]);
      await saveNotebookReads(tx, projectId, turnId, [other, { ...hit, version: hit.version + 1 }, { ...hit, text: 'Risultato 48' },
        { ...hit, start: hit.start - 1, end: hit.end - 1 }, { ...hit, markId: newCommandId(), note: 'Inesistente' }, hit]);
      const links = await tx.query('SELECT source_id, version, from_offset, quote FROM notebook_links WHERE turn_id=$1', [turnId]);
      expect(links.rows).toEqual([{ source_id: hit.sourceId, version: hit.version, from_offset: hit.start, quote: hit.text }]);
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
      await database.pool.end();
    }
  }, 120_000);

  it('N02: una nota sospesa è esclusa dalla ricerca; ricollegarla non cambia il messaggio che la citava', async () => {
    const projectId = await createReadyProject('Pompe');
    const first = 'Chiudi la valvola — A.';
    const quote = 'Chiudi la valvola';
    const note = 'Usare il cricchetto zincato.';
    const { refs } = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: first } });
    const { sourceId, version } = await client.getNotebookDocument(projectId, refs.sourceId!);
    const passage = { sourceId, version, start: 0, end: quote.length };
    const saved = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', kind: 'note', note, passage } });
    const markId = saved.refs.markId!;
    const sessionId = await activate(projectId);
    const search = async () => {
      scripts.push([{ name: 'search_notebook', args: { query: 'cricchetto' } }], [{
        name: 'explain', args: { conceptId: 'node-a', intent: 'Rilettura', presentation: { message: 'Controlla la targhetta.' } },
      }]);
      const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Controlla nelle note.' });
      await waitForEvent(projectId, sent.seq, 'conversation_updated');
      const request: unknown = JSON.parse(requests.at(-1)!);
      if (!request || typeof request !== 'object' || !('messages' in request) || !Array.isArray(request.messages)) throw new Error('Messaggi mancanti');
      const result = request.messages.at(-1);
      expect(result).toMatchObject({ role: 'tool' });
      return JSON.stringify(result);
    };
    expect(await search()).toContain(note);
    const [original] = (await client.getNotebook(projectId)).links;
    expect(original).toMatchObject({ ...passage, markId, quote });
    const markdown = `Chiudi la valvola — B.\n\n${first}`;
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: version, markdown } });
    expect(await search()).not.toContain(note);
    expect((await client.getNotebook(projectId)).links).toEqual([original]);
    const current = await client.getNotebookDocument(projectId, sourceId);
    const target = { sourceId, version: current.version, start: markdown.indexOf(first), end: markdown.length };
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'reattach', markId, expectedVersion: version, passage: target } });
    expect(await search()).toContain(note);
    const { links } = await client.getNotebook(projectId);
    expect(links).toEqual([expect.objectContaining({ ...target, markId, quote: first }), original]);
  }, 120_000);

  it('non attribuisce alla risposta le ricerche di un tentativo scartato', async () => {
    const projectId = await createReadyProject('Tentativi del Tutor');
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: 'Sferico: solo nel tentativo precedente.' } });
    const sessionId = await activate(projectId);
    const offset = requests.length;
    scripts.push([{ name: 'search_notebook', args: { query: 'sferico' } }], 'rate-limited', [ask]);
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Da dove comincio?' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.at(-1)?.action, { timeout: 90_000 }).toBe('ask');
    expect(requests[offset + 1]).toContain('solo nel tentativo precedente');
    expect(requests.at(-1)).not.toContain('solo nel tentativo precedente');
    expect((await client.getNotebook(projectId)).links).toEqual([]);
  }, 120_000);

  it('quando trova una nota lunga, cita solo il brano consegnato, senza spezzare un carattere UTF-16', async () => {
    const projectId = await createReadyProject('Citazione da una nota');
    const shown = 'riga '.repeat(219) + 'fine';
    const text = `${shown}𝞴 e coda non inviata`;
    const { refs } = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: text } });
    const doc = await client.getNotebookDocument(projectId, refs.sourceId!);
    const passage = { sourceId: doc.sourceId, version: doc.version, start: 0, end: text.length };
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', kind: 'note', passage, note: 'Fionda elastica' } });
    const sessionId = await activate(projectId);
    scripts.push([{ name: 'search_notebook', args: { query: 'fionda' } }], [ask]);
    const result = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cerca nelle note.' });
    await waitForEvent(projectId, result.seq, 'conversation_updated');
    expect(requests.at(-1)).toContain('Fionda elastica');
    expect(requests.at(-1)).not.toContain('coda non inviata');
    expect((await client.getNotebook(projectId)).links).toMatchObject([{ ...passage, end: shown.length, quote: shown }]);
  }, 120_000);

  it('rejected turns leave no effects and another account cannot see or drive the conversation', async () => {
    const projectId = await createReadyProject('Rejections and isolation');
    const sessionId = await activate(projectId);
    const before = await client.getProject(projectId);
    const beforeHistory = await client.getProjectEventHistory(projectId, undefined, 100);
    scripts.push([], [ask, { name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Non deve comparire.' } } }], [{ name: 'exercise', args: { conceptId: 'node-a' } }]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Prova' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    const after = await client.getProject(projectId);
    expect(after.conversation?.entries.map((entry) => [entry.author, entry.text])).toEqual([['learner', 'Prova']]);
    expect(JSON.stringify(after)).not.toContain('Non deve comparire.');
    expect(JSON.stringify(after.conversation)).toContain('Il Tutor non è riuscito a rispondere');
    // Apart from the conversation and the snapshot cursor, the project is unchanged.
    expect(after).toEqual({ ...before, conversation: after.conversation, asOfSeq: after.asOfSeq });
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const added = history.events.filter((event) => !beforeHistory.events.some((previous) => previous.seq === event.seq));
    expect(added.length).toBeGreaterThan(0);
    // The rejected turns add only conversation updates; the learner's message itself records its one study activity (V06).
    expect(added.filter((event) => event.type === 'study_activity_recorded').map((event) => event.causedBy)).toEqual([receipt.commandId]);
    expect(added.every((event) => event.type === 'conversation_updated' || event.type === 'study_activity_recorded')).toBe(true);
    const database = createDatabase(environment.databaseUrl);
    try {
      const attempts = await database.pool.query<{ rejection_reason: string | null; model_config_id: string }>('SELECT rejection_reason, model_config_id FROM provider_attempts WHERE tutor_turn_id=$1 ORDER BY attempt_number', [receipt.refs.turnId]);
      expect(attempts.rows.map((row) => row.rejection_reason)).toEqual(['no_action', 'multiple_calls', 'invalid_arguments']);
      expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE project_id=$1', [projectId])).rowCount).toBe(0);
      expect((await database.pool.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    } finally { await database.pool.end(); }

    await client.createAccount({ email: 't03-other@example.test', password: 'another-t03-password', birthYear: 1990 });
    const otherJar = { cookie: '' };
    const other = clientWith(otherJar);
    await other.login({ identifier: 't03-other@example.test', password: 'another-t03-password' });
    const requestsBefore = requests.length;
    await expect(other.getProject(projectId)).rejects.toMatchObject({ status: 404 });
    await expect(other.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(other.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Intruso' })).rejects.toMatchObject({ status: 404 });
    const stream = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=0&protocol=1`, { headers: { cookie: otherJar.cookie } });
    expect(stream.status).toBe(404);
    await stream.body?.cancel();
    expect(requests.length).toBe(requestsBefore);
    const own = await client.getProject(projectId);
    expect(own.conversation?.status).toBe('failed');
    expect(JSON.stringify(own.conversation)).not.toContain('Intruso');
  }, 120_000);
});
