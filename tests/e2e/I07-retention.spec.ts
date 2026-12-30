import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// I07: both presentations of the personal reading show each retention window with successes, failures, sample size, denominator and real
// delays, and a window without recalls as «non valutabile», never zero. The browser environment runs on a fixed clock, so the fixture moves
// the first answer on each target back in time: the recalls answered now fall at 7, 30 and 90 days. FIXI07: the table names the definition of
// each window too, and a delay just past a bound never reads as the bound itself.
let generated = 0;
const itemFor = (targetId: string, level: number, itemId: string) => level === 1
  ? { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };

test('words and table show each retention window with its counts and real delays, and a window without recalls as not assessable', async ({ page }) => {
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
        { id: 't3', conceptId: 'joins', revision: '1', statement: 'Leggere una join', requiredLevel: 2 },
        { id: 't4', conceptId: 'joins', revision: '1', statement: 'Scrivere una join', requiredLevel: 2 },
        { id: 't5', conceptId: 'joins', revision: '1', statement: 'Controllare una join', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1', preparation.level ?? 2, preparation.itemId ?? `i07-${++generated}`) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'i07', object: 'chat.completion.chunk', created: 1, model: 'i07', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"i07","object":"chat.completion.chunk","created":1,"model":"i07","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('i07-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i07-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL ritenzione', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Two recall items per target: a first answer and a recall on each.
    const targets = ['t1', 't2', 't3', 't4', 't5'];
    for (const targetId of targets) {
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    }
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return targets.every((targetId) => preparations.filter((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted').length >= 2);
    }, { timeout: 30_000 }).toBe(true);
    await page.reload();
    await openProject(page, 'SQL ritenzione', 'Progressi');

    // Without any recall all windows are «non valutabile», never a 0% retention and never passed.
    const reading = page.getByRole('region', { name: 'Lettura personale per SQL ritenzione' });
    const windows = reading.getByRole('list', { name: 'Ritenzione' });
    for (const days of [7, 30, 90]) await expect(windows.getByTestId(`retention-${days}`)).toContainText('non valutabile, né zero né superata');
    await expect(reading).toContainText('Obiettivi senza una prima misura: 5');
    await reading.getByLabel('In tabella').check();
    const table = reading.getByRole('table', { name: 'Ritenzione' });
    for (const days of [7, 30, 90]) {
      await expect(table.getByRole('row', { name: `Circa ${days} giorni` })).toContainText('non valutabile');
    }

    /** Answers a recall exercise on the target now and waits for its evaluation; returns its evidence. */
    const answer = async (targetId: string, value: string) => {
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')).toBe(true);
      const exerciseId = (await client.getProject(projectId)).exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
      const evaluated = await client.getExercise(projectId, exerciseId);
      if (evaluated.phase !== 'evaluated') throw new Error('The answer was not evaluated.');
      return evaluated.evidence.evidenceId;
    };
    /** Moves answers back in time. Evidence is immutable for the product: the fixture lifts the guard only inside its own transaction. */
    const moveBack = async (answers: readonly (readonly [string, string])[], projectBy?: string) => {
      const { pool } = createDatabase(process.env.DATABASE_URL);
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('ALTER TABLE exercise_evidences DISABLE TRIGGER exercise_evidences_immutable');
        for (const [evidenceId, interval] of answers) await connection.query('UPDATE exercise_evidences SET answered_at = answered_at - $2::interval WHERE id = $1', [evidenceId, interval]);
        await connection.query('ALTER TABLE exercise_evidences ENABLE TRIGGER exercise_evidences_immutable');
        if (projectBy) await connection.query('UPDATE projects SET created_at = created_at - $2::interval WHERE id = $1', [projectId, projectBy]);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
        await pool.end();
      }
    };
    // The study exercise is one level above the highest pass: a level-1 pass on each target brings its recall item. The passes come
    // before the first recalls once these move back (the server's fixed clock is 2026-01-02T03:04:05Z), so no window counts them.
    const serverNow = Date.parse('2026-01-02T03:04:05.000Z');
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', at: new Date(serverNow - 169 * 3_600_000) });
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't2', at: new Date(serverNow - 721 * 3_600_000) });
    const firstOnT1 = await answer('t1', 'LEFT JOIN');
    const firstOnT2 = await answer('t2', 'LEFT JOIN');
    // The first answers move back to 7 and 30 days ago, and the project with them.
    await moveBack([[firstOnT1, '168 hours'], [firstOnT2, '720 hours']], '744 hours');
    await answer('t1', 'LEFT JOIN'); // 7 days later: remembered
    await answer('t2', 'INNER JOIN'); // 30 days later: not remembered
    await page.reload();

    await expect(windows.getByTestId('retention-7')).toContainText('riusciti 1 e non riusciti 0 su 1');
    const week = windows.getByTestId('retention-7');
    await expect(week).toContainText('Ritardi effettivi: 7 giorni.');
    await expect(week).toContainText('Troppo presto: 2');
    await expect(week).toContainText('0 su una revisione diversa, 0 non idonee');
    await expect(week).toContainText('0 contestate o invalidate');
    await expect(week).toContainText('Numerosità: 1. Definizione retention-7d-v1');
    await expect(windows.getByTestId('retention-30')).toContainText('riusciti 0 e non riusciti 1 su 1');
    await expect(windows.getByTestId('retention-30')).toContainText('Ritardi effettivi: 30 giorni.');
    await expect(windows.getByTestId('retention-30')).toContainText('Troppo presto: 2');
    await expect(reading.getByTestId('retention-outside')).toContainText('0 (ritardi: nessuno)');

    await reading.getByLabel('In tabella').check();
    for (const header of ['Riusciti', 'Non riusciti', 'Numerosità', 'Denominatore', 'Ritardi effettivi']) await expect(table.getByRole('columnheader', { name: header, exact: true })).toBeVisible();
    await expect(table.getByRole('row', { name: 'Circa 7 giorni (5–9) valutabile 1 0 100% 1 1 7 giorni' })).toBeVisible();
    await expect(table.getByRole('row', { name: 'Circa 30 giorni (25–35) valutabile 0 1 0% 1 1 30 giorni' })).toBeVisible();

    // FIXI07: a recall exactly 9 days after its anchor is inside the 7-day window, one 9 days and 5 minutes after is outside all windows,
    // and their labels say on which side of the bound each one falls.
    for (const targetId of ['t3', 't4']) await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date(serverNow - 217 * 3_600_000) });
    const firstOnT3 = await answer('t3', 'LEFT JOIN');
    const firstOnT4 = await answer('t4', 'LEFT JOIN');
    await moveBack([[firstOnT3, '216 hours'], [firstOnT4, '216 hours 5 minutes']]);
    await answer('t3', 'LEFT JOIN');
    await answer('t4', 'LEFT JOIN');
    await page.reload();
    await expect(reading.getByTestId('retention-outside')).toContainText('1 (ritardi: 9 giorni e 5 minuti)');
    await expect(windows.getByTestId('retention-7')).toContainText('Ritardi effettivi: 7 giorni; 9 giorni.');
    await reading.getByLabel('In tabella').check();
    await expect(table.getByRole('row', { name: 'Circa 7 giorni (5–9) valutabile 2 0 100% 2 2 7 giorni; 9 giorni' })).toBeVisible();

    // FIXI07: the table names the definition of each window, as the words do.
    await expect(table.getByRole('columnheader', { name: 'Definizione', exact: true })).toBeVisible();
    for (const [days, bounds] of [[7, 'fra 5 e 9 giorni'], [30, 'fra 25 e 35 giorni']] as const) {
      await expect(table.getByRole('row', { name: `Circa ${days} giorni` }).getByRole('cell', { name: `Quota di richiami idonei a FSRS riusciti ${bounds} reali, bordi inclusi` })).toBeVisible();
    }

    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't5', at: new Date(serverNow - 2161 * 3_600_000) });
    const firstOnT5 = await answer('t5', 'LEFT JOIN');
    await moveBack([[firstOnT5, '2160 hours']], '1440 hours');
    await page.reload();
    const long = windows.getByTestId('retention-90');
    await expect(long).toContainText('Finestra aperta: 1');
    await expect(long).toContainText('non valutabile');
    await answer('t5', 'INNER JOIN');
    await page.reload();
    await expect(long).toContainText('riusciti 0 e non riusciti 1 su 1');
    await expect(long).toContainText('Obiettivi distinti: 1');
    await expect(long).toContainText('Finestra aperta: 0');
    await reading.getByLabel('In tabella').check();
    const longRow = table.getByRole('row', { name: 'Circa 90 giorni (80–100) valutabile 0 1 0% 1 1 90 giorni' });
    await expect(longRow).toContainText('Obiettivi distinti: 1');
    await expect(longRow).toContainText('Finestra chiusa: 0');
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});
