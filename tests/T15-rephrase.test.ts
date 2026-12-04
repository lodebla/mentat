// T15 «Riformula» at the public API: links, window of recent choices with an injected clock, explain limit, real diagram path,
// refusal during an exercise.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
const WINDOW_DAYS = 2;
const ORIGINAL = 'La replica riceve le scritture dal primario.';
const validDiagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
type Choice = 'shorter' | 'example' | 'diagram' | 'detailed';
interface Call { name: string; args: object }
const explain = (message: string, artifacts?: object[]): Call => ({ name: 'explain', args: { conceptId: 'node-a', intent: 'Spiegare', presentation: { message, ...(artifacts ? { artifacts } : {}) } } });

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let now = new Date('2026-06-01T12:00:00.000Z');
const performanceId = crypto.randomUUID();
const poolItem = {
  itemId: 't15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
/** Roadmap and exercise pool of the project that studies «joins» (only the exercise test builds one). */
function exercisePipeline(input: ProviderInput): Call {
  const name = input.tools[0]!.function.name;
  if (name === 'propose_roadmap') return { name, args: {
    version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
    targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
    performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
  } };
  if (name === 'submit_solver_feedback') return { name, args: { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
  const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
  const preparation = JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object };
  if (name === 'submit_exercise_draft') return { name, args: { item: { ...poolItem, itemId: preparation.itemId } } };
  return { name, args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft } };
}
const tutorBodies: string[] = [];
const generatorBodies: string[] = [];
const tutorScript: Call[] = [];
/** While set, the Tutor provider holds its answer: the turn stays active and the learner can queue a choice behind it. */
let tutorGate: Promise<void> | null = null;
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as ProviderInput;
    let call: Call;
    if (input.model === 'tutor') { tutorBodies.push(body); call = tutorScript.shift() ?? explain('Spiegazione di riserva.'); await tutorGate; }
    else if (input.model === 'generator') { generatorBodies.push(body); call = { name: 'submit_artifact', args: validDiagram }; }
    else call = exercisePipeline(input);
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    response.end('data: [DONE]\n\n');
  });
});

function connect() {
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
}

/** What the Tutor received in a request: the context object the code builds, as the model sees it. */
function contextOf(body: string): Record<string, unknown> {
  const messages = (JSON.parse(body) as { messages: { role: string; content: string | { text?: string }[] }[] }).messages;
  const user = messages.find((message) => message.role === 'user')!;
  const text = typeof user.content === 'string' ? user.content : user.content.map((part) => part.text ?? '').join('');
  return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n'))) as Record<string, unknown>;
}

async function conversation(projectId: string) {
  return (await client.getProject(projectId)).conversation!;
}

async function studying(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica', expectedCapabilities: 'Ragionare sul ritardo' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 120_000 }).toBe('ready');
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function say(projectId: string, sessionId: string, text: string, call: Call): Promise<void> {
  tutorScript.push(call);
  const before = (await conversation(projectId)).entries.length;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => (await conversation(projectId)).entries.length, { timeout: 120_000 }).toBeGreaterThanOrEqual(before + 2);
  await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).not.toBe('responding');
}

async function rephrase(projectId: string, sessionId: string, entryId: string, choice: Choice, call: Call): Promise<void> {
  tutorScript.push(call);
  const before = (await conversation(projectId)).entries.length;
  await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId, choice });
  await expect.poll(async () => (await conversation(projectId)).entries.length, { timeout: 120_000 }).toBeGreaterThanOrEqual(before + 2);
  await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).not.toBe('responding');
}

describe('T15 «Riformula»', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, rephraseWindowDays: WINDOW_DAYS });
    const bootstrap = await fetch(`${environment.baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: await createBootstrapCode(environment), email: 't15@example.test', password: 'a-t15-rephrase-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    connect();
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find((credential) => credential.kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', 'tutor'], ['artifact_generator', 'generator'], ['roadmap_generator', 'roadmap'], ['exercise_generator', 'exercise'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    provider.closeAllConnections();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('counts the choices of the recent window, from the injected clock, and passes them to the next calls', async () => {
    const { projectId, sessionId } = await studying('Finestra');
    await say(projectId, sessionId, 'Spiegami', explain(ORIGINAL));
    // No choice in the window yet (the first test of a fresh account): nothing is passed.
    expect(contextOf(tutorBodies.at(-1)!)).not.toHaveProperty('riformulazioni_recenti');
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    await rephrase(projectId, sessionId, original.entryId, 'shorter', explain('Breve uno.'));
    await rephrase(projectId, sessionId, original.entryId, 'shorter', explain('Breve due.'));
    // The choice being answered is already counted: the Tutor sees what the learner has been choosing, this one included.
    expect(contextOf(tutorBodies.at(-1)!)).toMatchObject({ riformulazioni_recenti: { giorni: WINDOW_DAYS, scelte: { 'più breve': 2 } } });

    now = new Date(now.getTime() + DAY);
    await environment.restart();
    connect();
    await rephrase(projectId, sessionId, original.entryId, 'example', explain('Esempio uno.'));
    await say(projectId, sessionId, 'Continua', explain('Seguito ordinario.'));
    expect(contextOf(tutorBodies.at(-1)!)).toMatchObject({ riformulazioni_recenti: { giorni: WINDOW_DAYS, scelte: { 'più breve': 2, 'con un esempio': 1 } } });

    // Two and a half days after the first two choices they leave the window; the one of a day and a half ago stays.
    now = new Date(now.getTime() + 1.5 * DAY);
    await environment.restart();
    connect();
    await say(projectId, sessionId, 'Ancora', { name: 'ask', args: { conceptId: 'node-a', intent: 'Verificare', presentation: { message: 'Proviamo?' }, response: { kind: 'free_text' } } });
    const recent = contextOf(tutorBodies.at(-1)!).riformulazioni_recenti as { scelte: Record<string, number> };
    expect(recent.scelte).toEqual({ 'con un esempio': 1 });
    // The log still holds every choice with its link.
    expect((await conversation(projectId)).entries.filter((entry) => entry.choice !== undefined && entry.rephraseOf === original.entryId)).toHaveLength(3);
  }, 240_000);

  it('links the choice and the new explanation to the original, refuses what is not a Tutor message of the session', async () => {
    const { projectId, sessionId } = await studying('Collegamenti');
    await say(projectId, sessionId, 'Spiegami la replica', explain(ORIGINAL));
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    await rephrase(projectId, sessionId, original.entryId, 'example', explain('Un esempio: due server, uno scrive, l’altro copia.'));

    const entries = (await conversation(projectId)).entries;
    expect(entries.find((entry) => entry.entryId === original.entryId)).toEqual(original);
    expect(entries.at(-2)).toMatchObject({ author: 'learner', text: '↻ con un esempio', rephraseOf: original.entryId, choice: 'example', delivery: 'delivered' });
    expect(entries.at(-1)).toMatchObject({ author: 'tutor', action: 'explain', rephraseOf: original.entryId });
    expect(entries.at(-1)).not.toHaveProperty('choice');
    // The answer of the Tutor named the choice and the text it was asked to redo.
    const request = contextOf(tutorBodies.at(-1)!);
    expect(request).toMatchObject({ richiesta_riformulazione: { scelta: 'con un esempio', messaggioOriginale: ORIGINAL } });

    const learnerEntry = entries.find((entry) => entry.author === 'learner' && entry.text === 'Spiegami la replica')!;
    const rejected = (entryId: string, expected: number, expectedVersion = 1) => client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: expectedVersion, entryId, choice: 'shorter' })
      .then(() => 0, (error: unknown) => (error as MentatApiError).status).then((status) => expect(status).toBe(expected));
    await rejected(learnerEntry.entryId, 404);
    await rejected(crypto.randomUUID(), 404);
    await rejected(original.entryId, 409, 2);
    const raw = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/rephrase_tutor_entry`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'mostrami il codice' }) });
    expect(raw.status).toBe(400);
    expect((await conversation(projectId)).entries).toHaveLength(entries.length);
  }, 120_000);

  it('does not consume the ordinary explain limit and is not counted by it', async () => {
    const { projectId, sessionId } = await studying('Limite');
    await say(projectId, sessionId, 'Uno', explain(ORIGINAL));
    await say(projectId, sessionId, 'Due', explain('Seconda spiegazione ordinaria.'));
    await say(projectId, sessionId, 'Tre', explain('Terza spiegazione ordinaria.'));
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    // Three ordinary explains in a row: every further rephrase is still answered by an explain.
    for (const [index, choice] of (['shorter', 'detailed'] as const).entries()) await rephrase(projectId, sessionId, original.entryId, choice, explain(`Riformulazione ${index + 1}.`));
    expect((await conversation(projectId)).entries.filter((entry) => entry.rephraseOf === original.entryId && entry.author === 'tutor')).toHaveLength(2);
    // They did not reset the count either: the next ordinary explain is the fourth and is refused until the turn fails.
    tutorScript.push(explain('Quarta ordinaria.'), explain('Quarta ordinaria.'), explain('Quarta ordinaria.'));
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Quattro' });
    await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).toBe('failed');
    expect(JSON.stringify(await conversation(projectId))).not.toContain('Quarta ordinaria.');
  }, 180_000);

  it('keeps the intent, the link and the exemption of a choice queued during an active turn once that turn has answered', async () => {
    const { projectId, sessionId } = await studying('Coda');
    await say(projectId, sessionId, 'Uno', explain(ORIGINAL));
    await say(projectId, sessionId, 'Due', explain('Seconda spiegazione ordinaria.'));
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    // The third ordinary explain is held: the choice is queued behind it and the answer of that turn is written after the choice.
    const release = Promise.withResolvers<void>();
    tutorGate = release.promise;
    const heldBefore = tutorBodies.length;
    tutorScript.push(explain('Terza spiegazione ordinaria.'), explain('Riformulata più breve.'));
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Tre' });
    await expect.poll(() => tutorBodies.length, { timeout: 120_000 }).toBe(heldBefore + 1);
    await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'shorter' });
    expect((await conversation(projectId)).entries.at(-1)).toMatchObject({ choice: 'shorter', delivery: 'queued' });
    tutorGate = null;
    release.resolve();
    await expect.poll(async () => (await conversation(projectId)).entries.filter((entry) => entry.author === 'tutor').length, { timeout: 120_000 }).toBe(4);
    await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).not.toBe('responding');
    // The turn that took the choice over was asked to redo the original in the chosen form, and its answer is the linked rephrasing.
    expect(contextOf(tutorBodies.at(-1)!)).toMatchObject({ richiesta_riformulazione: { scelta: 'più breve', messaggioOriginale: ORIGINAL } });
    const entries = (await conversation(projectId)).entries;
    expect(entries.at(-1)).toMatchObject({ author: 'tutor', text: 'Riformulata più breve.', rephraseOf: original.entryId });
    expect(entries.find((entry) => entry.text === 'Terza spiegazione ordinaria.')).not.toHaveProperty('rephraseOf');
    expect((await conversation(projectId)).status).not.toBe('failed');
  }, 180_000);

  it('«con un diagramma» goes through the real path of the artifacts and the Tutor is told the choice', async () => {
    const { projectId, sessionId } = await studying('Diagramma');
    await say(projectId, sessionId, 'Spiegami', explain(ORIGINAL));
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    const generatorBefore = generatorBodies.length;
    await rephrase(projectId, sessionId, original.entryId, 'diagram', explain('Ecco lo schema.', [{ type: 'diagram', goal: 'Mostrare il flusso delle scritture verso la replica' }]));
    expect(contextOf(tutorBodies.at(-1)!)).toMatchObject({ richiesta_riformulazione: { scelta: 'con un diagramma' } });
    await expect.poll(async () => JSON.stringify((await conversation(projectId)).entries.at(-1)), { timeout: 120_000 }).toContain(validDiagram.semanticSummary);
    const last = (await conversation(projectId)).entries.at(-1)!;
    expect(last).toMatchObject({ rephraseOf: original.entryId, artifacts: [{ type: 'diagram', status: 'ready' }] });
    expect(generatorBodies.length - generatorBefore).toBe(1);
  }, 120_000);

  it('during an exercise ↻ is not a help path: the command is refused and nothing is appended', async () => {
    // A project with a roadmap and a ready pool on «joins», so that the Tutor can administer an exercise.
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Riformula durante la prova', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 120_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
    }, { timeout: 120_000 }).toBe(true);
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    await say(projectId, sessionId, 'Spiegami la join', { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: ORIGINAL } } });
    const original = (await conversation(projectId)).entries.find((entry) => entry.text === ORIGINAL)!;
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mettimi alla prova' });
    await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).some((exercise) => exercise.phase === 'awaiting_answer'), { timeout: 120_000 }).toBe(true);
    await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).not.toBe('responding');
    const count = (await conversation(projectId)).entries.length;
    const tutorBefore = tutorBodies.length;
    await expect(client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'example' })).rejects.toMatchObject({ status: 409 });
    expect((await conversation(projectId)).entries).toHaveLength(count);
    expect(tutorBodies.length).toBe(tutorBefore);
  }, 240_000);
});
