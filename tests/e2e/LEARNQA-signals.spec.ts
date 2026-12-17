import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject } from '../../packages/testing/src/browser';

// LEARNQA: the four learning-depth measures of the personal reading, each with its label, figure, one sentence and breakdown in words.

let generated = 0;
const itemFor = (targetId: string, level: number, itemId: string) => level === 1
  ? { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };

test('the personal reading shows depth, frontier, first-attempt success and repeated recalls with a sentence each', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; level?: number; draft?: object } : {} as { itemId?: string; targetId?: string; level?: number; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
        { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1', preparation.level ?? 2, preparation.itemId ?? `learnqa-${++generated}`) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fixi03', object: 'chat.completion.chunk', created: 1, model: 'fixi03', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"fixi03","object":"chat.completion.chunk","created":1,"model":"fixi03","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('learnqa-signals@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-learnqa-signals-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses: number[] = [];
      for (const role of ['roadmap_generator', 'exercise_generator', 'solver']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toEqual([201, 201, 201]);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL profondità', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.targetId === 't2' && entry.level === 2 && entry.status === 'admitted');
    }).toBe(true);

    /** Answers the target's open exercise correctly (a level-1 multiple choice or a level-2 completion) and waits for its evaluation. */
    const pass = async (targetId: string) => {
      await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')).toBe(true);
      const exerciseId = (await client.getProject(projectId)).exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
      const response = (await client.getExercise(projectId, exerciseId)).item?.type === 'multiple_choice'
        ? { type: 'multiple_choice', selectedOptionIds: ['left'] }
        : { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] };
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    };
    const measureOf = async (id: string) => (await client.getProgressReading(projectId)).measures.find((entry) => entry.id === id);
    const reading = page.getByRole('region', { name: 'Lettura personale per SQL profondità' });
    const measures = reading.getByRole('list', { name: 'Misure' });

    // Before any answer there is no first attempt: the share is «non valutabile».
    await expect.poll(async () => (await measureOf('first_attempt_success'))?.denominator.value).toBe(0);
    await page.reload();
    await openProject(page, 'SQL profondità', 'Progressi');
    await expect(measures.getByTestId('measure-first_attempt_success')).toContainText('Riuscita al primo tentativo: non valutabile, senza primi tentativi: 0 su 0 (primi tentativi nel periodo). Risposte giuste al primo tentativo, senza chiarimenti e senza «Non lo so».');

    // t2 along the path: level 1, then the level 2 the code serves next, each passed at the first try. t1 stays unseen, so the node is not learned.
    for (let step = 0; step < 2; step += 1) {
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2' });
      await pass('t2');
    }
    await expect.poll(async () => (await measureOf('repeated_recalls'))?.denominator.value).toBe(1);
    await page.reload();
    await openProject(page, 'SQL profondità', 'Progressi');

    await expect(measures.getByTestId('measure-level_progress')).toContainText('Profondità: 1 su 2 (obiettivi della roadmap in vigore alla fine del periodo). Obiettivi in cui sei salito di livello: dal riconoscere, al ricordare e spiegare, all’applicare. Livello più alto alla fine del periodo: nessuno 1, livello 1 0, livello 2 1, livello 3 0. Arrivati nel periodo almeno al livello 2: 1; al livello 3: 0.');
    await expect(measures.getByTestId('measure-frontier_depth')).toContainText('Frontiera: 1 su 1 (profondità più alta nella roadmap in vigore alla fine del periodo). Quanto sei avanti nella mappa: il nodo più lontano dall’inizio in cui hai appreso almeno un obiettivo. All’inizio del periodo: 0. Nodi iniziati: 1; nodi appresi: 0.');
    await expect(measures.getByTestId('measure-first_attempt_success')).toContainText('Riuscita al primo tentativo: 2 su 2 (primi tentativi nel periodo). Risposte giuste al primo tentativo, senza chiarimenti e senza «Non lo so». Livello 1: 1 su 1; livello 2: 1 su 1; livello 3: 0 su 0. Con aiuto (dopo un chiarimento o «Non lo so»): 0.');
    await expect(measures.getByTestId('measure-repeated_recalls')).toContainText('Richiami ripetuti: 0 su 1 (obiettivi appresi entro la fine del periodo). Obiettivi che hai richiamato con successo in almeno tre giorni diversi: più richiami riusciti a distanza di giorni, più il ricordo dura. Obiettivi per richiami riusciti: nessuno 1, uno 0, due 0, tre o più 0.');
    // The method and definition follow in the same row, as for the other measures.
    await expect(measures.getByTestId('measure-repeated_recalls')).toContainText('Definizione repeated-recalls-v1, introdotta il');

    await reading.getByLabel('In tabella').check();
    const table = reading.getByRole('table', { name: 'Misure' });
    await expect(table.getByRole('row', { name: /^Riuscita al primo tentativo 2 2 0 2 first-attempt-success-v1/ })).toBeVisible();
    await expect(table.getByRole('row', { name: /^Frontiera 1 1 0 1 frontier-depth-v1/ })).toBeVisible();
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});
