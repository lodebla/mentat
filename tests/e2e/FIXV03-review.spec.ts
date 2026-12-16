import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/index';

// FIXV03, the browser's findings of the V03 review: the plan offer follows a fact that makes a review possible (12), today's summary
// stays after going back to studying (11), and the map never tries to resume a review session as a study session (10).
test.describe.configure({ mode: 'serial' });

let provider: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
let studySessionId = '';
let generated = 0;
// While set, the generator refuses every draft: no item is admitted, so the pool stays as the setup left it.
let refuseDrafts = false;
const performanceId = crypto.randomUUID();

test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      if (refuseDrafts && name === 'submit_exercise_draft') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Drafts refused by the test.' } }));
        return;
      }
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; draft?: object } : {} as { targetId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Leggere una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] }
        : name === 'submit_exercise_draft' ? { item: {
          itemId: `fixv03-e2e-${++generated}`, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
          type: 'completion', prompt: `Quale join conserva tutte le righe a sinistra? (${generated})`, ordered: true,
          spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
        } }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fixv03', object: 'chat.completion.chunk', created: 1, model: 'fixv03', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"fixv03","object":"chat.completion.chunk","created":1,"model":"fixv03","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  client = new MentatClient({ baseUrl: baseURL!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';', 1)[0]!;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'fixv03-browser@example.test', password: 'a-fixv03-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver'] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
});

test.afterAll(async () => {
  if (provider) { const closed = once(provider, 'close'); provider.close(); await closed; }
});

async function open(page: Page, baseURL: string | undefined): Promise<void> {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  // The panel reads the plan once the page is there: the fact that follows comes after this first reading.
  const planRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/review-plan');
  await openOnlyProject(page);
  await planRead;
}

/** Answers the exercise right and closes it, waiting for each confirmed phase. */
async function answer(exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
}

// The learner studied both targets, t2 last; then t2 falls due with only its last exercise ready, which Exercises does not repeat.
test.beforeAll(async () => {
  projectId = (await client.createProject({ commandId: newCommandId(), topic: 'SQL ripasso', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } })).projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  studySessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  // One recall check per target, t2 last: its only ready item is the project's last exercise, which Exercises does not repeat.
  // The code serves the level-2 recall check only after a level-1 pass on the target, seeded before the server's fixed clock.
  for (const targetId of ['t1', 't2']) await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date('2026-01-02T03:00:00.000Z') });
  let last = '';
  for (const targetId of ['t1', 't2']) {
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.find((exercise) => exercise.targetId === targetId && exercise.phase === 'awaiting_answer')?.exerciseId).toBeTruthy();
    const exerciseId = (await client.getProject(projectId)).exercises!.find((exercise) => exercise.targetId === targetId && exercise.phase === 'awaiting_answer')!.exerciseId;
    last = (await client.getExercise(projectId, exerciseId)).item!.itemId;
    await answer(exerciseId);
  }
  // t2 falls due: its schedule moves back by one interval, so the due date is the moment of the recall.
  const { pool } = createDatabase(process.env.DATABASE_URL);
  try {
    const moved = await pool.query(
      `UPDATE target_memory_states
       SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
         to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       WHERE project_id = $1 AND target_id = 't2' AND memory->>'status' = 'scheduled'`, [projectId]);
    expect(moved.rowCount).toBe(1);
    // Exercises refills the pool after the checks. Once it settles no new item is generated, and every other ready item of t2 is retired:
    // its only ready item is the last exercise.
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).every(({ status }) => status !== 'pending'), { timeout: 60_000 }).toBe(true);
    refuseDrafts = true;
    const self = (await client.listAccounts()).find((account) => account.email === 'fixv03-browser@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const others = ((await client.getProject(projectId)).exercisePreparations ?? [])
      .filter((entry) => entry.targetId === 't2' && entry.status === 'admitted' && entry.itemId && entry.itemId !== last && !entry.retirement);
    for (const entry of others) await client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: entry.itemId!, note: 'Ritirato: resta solo l’ultimo esercizio' });
    await client.setTesterView({ active: false });
  } finally {
    await pool.end();
  }
  expect((await client.getReviewPlan()).projects).toEqual([]);
});

test('a ready item admitted after the page loaded brings «Inizia il ripasso» without a reload or a change of focus (finding 12)', async ({ page, baseURL }) => {
  await open(page, baseURL);
  await openTab(page, 'Sessioni');
  await expect(page.getByTestId(`project-focus-${projectId}`)).toBeVisible();
  await openTab(page, 'Ripasso');
  const review = page.getByRole('region', { name: 'Ripasso di SQL ripasso' });
  await expect(review).toHaveCount(0);
  const { activationVersion } = (await client.getProject(projectId)).focus;
  refuseDrafts = false;
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 });
  await expect.poll(async () => (await client.getReviewPlan()).projects.map(({ status, items }) => [status, items.map(({ targetId }) => targetId)]))
    .toEqual([['proposed', ['t2']]]);
  await expect(review.getByRole('button', { name: 'Inizia il ripasso · circa 1 min' })).toBeVisible();
  expect((await client.getProject(projectId)).focus.activationVersion).toBe(activationVersion);
});

test('today’s summary keeps its outcomes after «Riprendi la sessione su Join» (finding 11)', async ({ page, baseURL }) => {
  await open(page, baseURL);
  await openTab(page, 'Ripasso');
  const review = page.getByRole('region', { name: 'Ripasso di SQL ripasso' });
  await review.getByRole('button', { name: 'Inizia il ripasso · circa 1 min' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('started');
  await answer((await client.getProject(projectId)).review!.currentExerciseId!);
  await expect.poll(async () => (await client.getProject(projectId)).review?.items[0]?.state).toBe('verified');
  await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
  const done = review.getByRole('region', { name: 'Ripasso di oggi fatto' });
  await expect(done.getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveText(['Leggere una sottoquery']);

  await review.getByRole('button', { name: 'Riprendi la sessione su Join' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId).toBe(studySessionId);
  await expect(review.getByRole('button', { name: 'Riprendi la sessione su Join' })).toHaveCount(0);
  await expect(done.getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveText(['Leggere una sottoquery']);
  await expect(review.getByTestId(`review-status-${projectId}`)).toHaveText('Ripasso di oggi fatto.');
});

test('«Studia questo nodo» opens a study session past a suspended review, and resumes the study session suspended there (finding 10)', async ({ page, baseURL }) => {
  // The completed review's session stays suspended on «Sottoquery», the concept of its last item.
  const { sessionId: reviewSessionId } = (await client.getProject(projectId)).review!;
  expect((await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === reviewSessionId))
    .toMatchObject({ kind: 'review', status: 'suspended', nodeId: 'subqueries' });
  const active = async () => {
    const { focus } = await client.getProject(projectId);
    return focus.sessions.find((session) => session.sessionId === focus.activeSessionId) ?? null;
  };
  await open(page, baseURL);
  const detail = page.getByRole('dialog', { name: 'Vista della roadmap' });
  const study = async (node: RegExp) => {
    await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: node }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  };

  await study(/^Sottoquery: /);
  await expect.poll(async () => (await active())?.nodeId).toBe('subqueries');
  const subqueryStudy = (await active())!;
  expect(subqueryStudy).toMatchObject({ kind: 'study' });
  expect(subqueryStudy.sessionId).not.toBe(reviewSessionId);

  // A confirmed change opens the study view; the project's node list is behind «Roadmap».
  await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await study(/^Join: /);
  await expect.poll(async () => (await active())?.sessionId).toBe(studySessionId);
  await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await study(/^Sottoquery: /);
  await expect.poll(async () => (await active())?.sessionId).toBe(subqueryStudy.sessionId);
  expect((await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === reviewSessionId)).toMatchObject({ status: 'suspended' });
});
