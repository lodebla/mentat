// T11: the isolated Tutor round of «La domanda non è chiara». Public API, real Postgres, web and worker, controlled HTTP provider.
// The round sees the learner's text of the item and the question; it admits one `explain`, refuses everything else with
// the reason, repeats without cap, and gives the same administration back with the draft intact.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// What only the code may know about an item: none of it may reach the Tutor during a clarification.
const RESERVED = {
  reference: 'Perché conserva le righe di sinistra anche senza corrispondenza',
  criterion: 'Collega i NULL alla mancata corrispondenza',
  rationale: 'RATIONALE_RISERVATA_71',
  hint: 'INDIZIO_RISERVATO_72',
};
let withReserved = false;
const base = { knowledgeTarget: 't1', targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft' } as const;
function itemFor(level: number, itemId: string): object {
  const hints = withReserved ? { hints: [RESERVED.hint] } : {};
  if (level === 1) return { ...base, ...hints, itemId, memoryMeasurement: 'none', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
    options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false, ...(withReserved ? { distractorRationale: RESERVED.rationale } : {}) }, { id: 'o3', text: 'CROSS JOIN', correct: false }] };
  const recall = level === 2;
  return { ...base, ...hints, itemId, memoryMeasurement: recall ? 'recall' : 'none', level, type: 'open_short',
    prompt: `Perché una LEFT JOIN può restituire valori NULL nelle colonne di destra? (livello ${level})`,
    artifacts: [{ type: 'text', goal: 'Materiale testuale: clienti {id: 1}; tabella ordini vuota.' }],
    referenceAnswer: `${RESERVED.reference} e riempie con NULL le colonne di destra.`,
    evaluation: { criteria: [{ id: 'c1', text: 'Dice che le righe di sinistra sono conservate', ...(recall ? { measurement: 'recall' } : {}) }, { id: 'c2', text: RESERVED.criterion, ...(recall ? { measurement: 'recall' } : {}) }] } };
}
const answerText = 'Le righe di sinistra restano e i NULL riempiono la destra.';
const verdict = { criteria: [{ id: 'c1', met: true, quote: 'Le righe di sinistra restano' }, { id: 'c2', met: true, quote: 'i NULL riempiono la destra' }], misconceptions: [], flags: [] };

type Call = { name: string; args: object };
const explain = (message: string): Call => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message } } });
const exerciseAction = (message: string): Call => ({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message } } });
const forbidden: Record<'ask' | 'artifact' | 'exercise' | 'next', Call> = {
  ask: { name: 'ask', args: { conceptId: 'joins', intent: 'Domandare', presentation: { message: 'Domanda vietata durante il chiarimento.' }, response: { kind: 'free_text' } } },
  artifact: { name: 'artifact', args: { conceptId: 'joins', intent: 'Mostrare', presentation: { message: 'Artefatto vietato durante il chiarimento.' } } },
  exercise: exerciseAction('Esercizio vietato durante il chiarimento.'),
  next: { name: 'next', args: { conceptId: 'joins', reason: 'stuck' } },
};

// Ordinary Tutor turns (several tools offered) and clarification rounds (only `explain` offered) are told apart by the tools.
const tutorScript: Call[] = [];
const tutorRequests: string[] = [];
const clarificationScript: Call[][] = [];
const clarificationRequests: string[] = [];
const clarificationTools: string[][] = [];
let defaultExplains = 0;

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

// What the Tutor was told besides its fixed system prompt.
function userPart(body: string): string {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
  return messages.filter((message) => message.role !== 'system').map((message) => JSON.stringify(message.content)).join('\n');
}

describe('T11: an isolated explain round per press, blind to reserved data, repeatable, back to the same administration', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const names = input.tools.map((tool) => tool.function.name);
        const lastUser = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof lastUser === 'string' ? lastUser : lastUser.map((part) => part.text ?? '').join('');
        let calls: Call[];
        if (names[0] === 'propose_roadmap') calls = [{ name: 'propose_roadmap', args: {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        } }];
        else if (input.model === 'tutor' && names.length === 1 && names[0] === 'explain') {
          clarificationRequests.push(body);
          clarificationTools.push(names);
          calls = clarificationScript.shift() ?? [explain(`Chiarimento numero ${++defaultExplains}: le colonne di destra sono quelle della tabella ordini.`)];
        } else if (input.model === 'tutor') {
          tutorRequests.push(body);
          calls = [tutorScript.shift() ?? explain('Commento del Tutor.')];
        } else if (names[0] === 'submit_exercise_draft') {
          const requested = JSON.parse(text) as { itemId: string; level: number };
          calls = [{ name: 'submit_exercise_draft', args: { item: itemFor(requested.level, requested.itemId) } }];
        } else if (names[0] === 'submit_solver_feedback') calls = [{ name: 'submit_solver_feedback', args: { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } }];
        else if (names[0] === 'submit_verdict') calls = [{ name: 'submit_verdict', args: verdict }];
        else calls = [{ name: names[0]!, args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft: object }).draft } }];
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't11-round@example.test', password: 'a-long-t11-round-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  /** A study session on the only concept; `passedLevelOne`: a level-1 pass already recorded, so the next study exercise is open (level 2). */
  async function study(topic: string, passedLevelOne = false): Promise<{ id: string; sessionId: string; activationVersion: number; seeded: string[] }> {
    tutorScript.length = 0;
    clarificationScript.length = 0;
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.', 90_000);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    const seeded = passedLevelOne ? [(await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!] : [];
    return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion, seeded };
  }

  const exerciseEvaluations = async (id: string, exerciseId: string) =>
    (await client.getProjectEventHistory(id, undefined, 100)).events.filter((event) => event.type === 'exercise_evaluation_completed' && JSON.stringify(event).includes(exerciseId));

  it('refuses every other action with the reason, accepts one explain per round, and lets a failed round be asked again', async () => {
    withReserved = false;
    const { id } = await study('Giri isolati', true);
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    const draft = 'Una bozza che non deve cambiare';
    const ordinaryBefore = tutorRequests.length;
    const reason = 'Durante un chiarimento è ammesso soltanto un `explain`';
    const rounds: { question: string; script: Call[][]; refusals: string | null; status: 'explained' | 'failed' }[] = [
      { question: 'Che cosa sono le colonne di destra?', script: [[forbidden.ask], [forbidden.artifact]], refusals: reason, status: 'explained' },
      { question: 'Cosa significa senza corrispondenza?', script: [[forbidden.exercise], [forbidden.next]], refusals: reason, status: 'explained' },
      // Two explain in the same response: none runs, the round is closed only by a response with one call.
      { question: 'Quale tabella è a sinistra?', script: [[explain('Primo explain.'), explain('Secondo explain.')]], refusals: 'Una sola chiamata per risposta', status: 'explained' },
      // The correction budget of the round is spent: only this round fails, nothing is saved but its question.
      { question: 'Che cosa vuol dire conservare?', script: [[forbidden.ask], [forbidden.artifact], [forbidden.exercise]], refusals: reason, status: 'failed' },
      { question: 'Posso ripetere la domanda?', script: [], refusals: null, status: 'explained' },
    ];
    for (const [index, round] of rounds.entries()) {
      const before = clarificationRequests.length;
      clarificationScript.push(...round.script);
      await client.askExerciseClarification(id, { commandId: newCommandId(), exerciseId, question: round.question, draft });
      const view = await eventually(() => client.getExercise(id, exerciseId), (current) => current.clarifications?.[index]?.status === round.status, `Round ${index + 1} did not end as ${round.status}.`);
      expect(view).toMatchObject({ exerciseId, phase: 'awaiting_answer', draft });
      expect(view.clarifications?.[index]).toMatchObject({ round: index + 1, question: round.question });
      const requests = clarificationRequests.slice(before);
      expect(requests).toHaveLength(round.status === 'failed' ? round.script.length : round.script.length + 1);
      for (const request of requests) {
        expect(request).toContain(round.question);
        for (const secret of Object.values(RESERVED)) expect(request).not.toContain(secret);
      }
      if (round.refusals) expect(requests.at(-1)).toContain(round.refusals);
    }
    // The model was only ever offered `explain`; the refused texts and the double explain never became content.
    expect(clarificationTools.every((names) => names.length === 1 && names[0] === 'explain')).toBe(true);
    const final = await client.getExercise(id, exerciseId);
    expect(final.clarifications?.map((entry) => entry.status)).toEqual(['explained', 'explained', 'explained', 'failed', 'explained']);
    expect(final.clarifications?.[3]?.explanation).toBeFalsy();
    expect(JSON.stringify(final)).not.toMatch(/vietat|Primo explain|Secondo explain/);
    // Five presses, no cap, and the same single administration without evidence or Tutor turn.
    expect(final).toMatchObject({ exerciseId, phase: 'awaiting_answer', draft });
    expect((await client.getProject(id)).exercises?.filter((exercise) => exercise.exerciseId === exerciseId)).toHaveLength(1);
    expect(await exerciseEvaluations(id, exerciseId)).toHaveLength(0);
    expect(tutorRequests.length).toBe(ordinaryBefore);
  }, 240_000);

  it('gives the Tutor only the text of a closed item and the question, never what marks the right option', async () => {
    withReserved = true;
    try {
      const { id } = await study('Item chiuso');
      const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      const question = 'Che differenza c’è fra LEFT e INNER?';
      clarificationScript.length = 0;
      await client.askExerciseClarification(id, { commandId: newCommandId(), exerciseId, question, draft: JSON.stringify({ selected: ['o2'] }) });
      const view = await eventually(() => client.getExercise(id, exerciseId), (current) => current.clarifications?.[0]?.status === 'explained', 'Round was not explained.');
      expect(view).toMatchObject({ phase: 'awaiting_answer', draft: JSON.stringify({ selected: ['o2'] }) });
      const request = userPart(clarificationRequests.at(-1)!);
      expect(request).toContain(question);
      for (const option of ['LEFT JOIN', 'INNER JOIN', 'CROSS JOIN', 'Quale join conserva le righe senza corrispondenza a sinistra?']) expect(request).toContain(option);
      for (const secret of [RESERVED.rationale, RESERVED.hint]) expect(request).not.toContain(secret);
      expect(request).not.toMatch(/correct|distractor|hints|referenceAnswer|evaluation/);
      // The draft is the learner's own work in progress: it is kept, not shown to the Tutor, and not judged.
      expect(request).not.toContain('selected');
    } finally {
      withReserved = false;
    }
  }, 240_000);

  it('keeps the exercise chosen by the Tutor untouched by the rounds and links the later answer to «dopo chiarimento» without retiring the item', async () => {
    const { id, sessionId, activationVersion, seeded } = await study('Prova scelta dal Tutor', true);
    const own = <T extends { exerciseId: string }>(exercises: readonly T[] | undefined) => (exercises ?? []).filter(({ exerciseId }) => !seeded.includes(exerciseId));
    tutorScript.push(exerciseAction('Proviamo con una domanda aperta.'), explain('Hai ragionato bene sulle righe di sinistra.'));
    const before = tutorRequests.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const administered = await eventually(() => client.getProject(id), (view) => own(view.exercises).length > 0, 'Open exercise missing.');
    const exercise = own(administered.exercises)[0]!;
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    const entries = JSON.stringify((await client.getProject(id)).conversation?.entries);

    const draft = 'Le righe di sinistra...';
    const questions = ['Cosa intendi per colonne di destra?', 'E se la tabella di destra è vuota?', 'Che cosa significa conservare?', 'Il testo parla di una sola tabella?'];
    for (const [index, question] of questions.entries()) {
      await client.askExerciseClarification(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, question, draft });
      await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.clarifications?.[index]?.status === 'explained', `Round ${index + 1} was not explained.`);
      // The free bar stays off: the server still refuses help during the exercise, between and after the rounds.
      await expect(client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Aiuto durante la prova' })).rejects.toMatchObject({ code: 'conflict' });
    }
    // The rounds are not Tutor turns: no new invocation of the conversation, no entry, the same administration.
    await delay(1_500);
    expect(tutorRequests.length - before).toBe(1);
    expect(JSON.stringify((await client.getProject(id)).conversation?.entries)).toBe(entries);
    expect(own((await client.getProject(id)).exercises)).toHaveLength(1);
    expect(await exerciseEvaluations(id, exercise.exerciseId)).toHaveLength(0);
    const open = await client.getExercise(id, exercise.exerciseId);
    expect(open).toMatchObject({ exerciseId: exercise.exerciseId, phase: 'awaiting_answer', draft });
    expect(open.clarifications).toHaveLength(4);

    // The answer that follows is real practice marked «dopo chiarimento», and that mark reaches the Tutor's comment.
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: answerText } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Answer after clarification was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    expect(evaluated.evidence).toMatchObject({ outcome: 'pass', afterClarification: true });
    expect(evaluated.clarifications).toHaveLength(4);
    expect(await exerciseEvaluations(id, exercise.exerciseId)).toHaveLength(1);
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(2);
    expect(userPart(tutorRequests.at(-1)!)).toMatch(/dopoChiarimento\W+true/);
    // Same single administration, and the item neither retired nor replaced by the clarifications.
    const project = await client.getProject(id);
    expect(own(project.exercises)).toHaveLength(1);
    expect(project.exercisePreparations?.find((entry) => entry.itemId === evaluated.item?.itemId)).toMatchObject({ status: 'admitted' });
  }, 240_000);
});
