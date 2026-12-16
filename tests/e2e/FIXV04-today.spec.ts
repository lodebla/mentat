import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { BrowserContext, Page, Request, Route } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';

// FIXV04: «Oggi» and the project panel after the V04 review. A completed quick session leaves the project's ordinary review startable
// (finding 9); the second tab keeps the latest plan it read even when an older reading arrives late, and names «Riprendi» as it shows it
// (findings 10 and 11); a continuation left for a study session is resumed from «Oggi», the same session with no new choice (finding 8).
// Fixture of V04-today: the recalls fall due by moving their schedule back; the answers go through the API, every check of the page waits
// for the confirmed fact first. One minute a day: the plan proposes one 60-second review, the quick session takes the two at the head.
test.describe.configure({ mode: 'serial' });

// Markers the second tab keeps for the late readings of finding 10: how many it has parsed, and whether the older plan ever showed.
declare global {
  interface Window {
    heldPlanReadings: number;
    staleShown: boolean;
  }
}

const TARGETS = [
  { id: 't1', conceptId: 'joins', statement: 'Riconoscere una LEFT JOIN' },
  { id: 't2', conceptId: 'joins', statement: 'Riconoscere una INNER JOIN' },
  { id: 't3', conceptId: 'subqueries', statement: 'Leggere una sottoquery' },
  { id: 't4', conceptId: 'subqueries', statement: 'Annidare una sottoquery' },
];
const performanceId = crypto.randomUUID();
let generated = 0;
let provider: Server;
let context: BrowserContext;
let page: Page;
let client: MentatClient;
let projectId = '';
let studySessionId = '';

const itemFor = (targetId: string) => ({ itemId: `fixv04-e2e-${++generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${generated}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft' });

/** Answers the exercise right and closes it, waiting for each confirmed phase. */
async function answer(exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
}

const today = () => page.getByRole('region', { name: 'Oggi', exact: true });
const review = () => page.getByRole('region', { name: 'Ripasso di SQL ripasso' });

test.beforeAll(async ({ browser }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; draft?: object } : {} as { targetId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
      ], targets: TARGETS.map((target) => ({ ...target, revision: '1', requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1') }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fixv04', object: 'chat.completion.chunk', created: 1, model: 'fixv04', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"fixv04","object":"chat.completion.chunk","created":1,"model":"fixv04","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');

  context = await browser.newContext();
  page = await context.newPage();
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('fixv04-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-fixv04-browser-password');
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
  const cookie = (await context.cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL ripasso', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  // Two ready recall items per target: one for the study check, one for the review.
  for (const { id } of [...TARGETS, ...TARGETS]) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: id, level: 2 });
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return TARGETS.every(({ id }) => preparations.filter((entry) => entry.targetId === id && entry.status === 'admitted').length >= 2);
  }).toBe(true);
  studySessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  // The code serves the level-2 recall check only after a level-1 pass on the target, seeded before the server's fixed clock.
  for (const { id } of TARGETS) await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: id, at: new Date('2026-01-02T03:00:00.000Z') });
  for (const { id } of TARGETS) {
    const exerciseId = (await client.administerExercise(projectId, { commandId: newCommandId(), targetId: id })).refs.exerciseId!;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await answer(exerciseId);
  }
  const { pool } = createDatabase(process.env.DATABASE_URL);
  try {
    const moved = await pool.query(
      `UPDATE target_memory_states
       SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
         to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       WHERE project_id = $1 AND memory->>'status' = 'scheduled'`, [projectId]);
    expect(moved.rowCount).toBe(4);
  } finally {
    await pool.end();
  }
  await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
  expect((await client.getReviewPlan()).projects.map(({ items }) => items.map(({ targetId }) => targetId))).toEqual([['t1']]);
});

test.afterAll(async () => {
  await context?.close();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

test('after a quick session the project still offers its ordinary review, without moving the focus first (finding 9)', async () => {
  await page.reload();
  await today().getByRole('button', { name: 'Sessione lampo · 2 min' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.mode).toBe('quick');
  for (const position of [1, 2]) {
    await expect.poll(async () => (await client.getProject(projectId)).review?.position).toBe(position);
    await answer((await client.getProject(projectId)).review!.currentExerciseId!);
    await review().getByRole('button', { name: 'Prossimo ripasso' }).click();
  }
  await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
  // The quick session took t1 and t2: the ordinary plan now proposes t3.
  await expect.poll(async () => (await client.getReviewPlan()).projects.map(({ status, items }) => [status, items.map(({ targetId }) => targetId)])).toEqual([['proposed', ['t3']]]);
  const quickSessionId = (await client.getProject(projectId)).review!.sessionId;
  expect((await client.getProject(projectId)).focus.activeSessionId).toBe(quickSessionId);
  await expect(review().getByRole('region', { name: 'Ripasso di oggi fatto' })).toBeVisible();
  await expect(review().getByRole('button', { name: 'Inizia il ripasso · circa 1 min' })).toBeVisible();
});

test('the second tab keeps the latest plan it read and names «Riprendi» as it shows it (findings 10 and 11)', async () => {
  // The second tab's readings of the plan made before the start are answered only after the reading the start causes.
  const other = await context.newPage();
  let holding = true;
  const held: { route: Route; request: Request; body: Buffer; status: number; headers: Record<string, string> }[] = [];
  await other.route('**/api/review-plan', async (route) => {
    if (!holding) return route.continue();
    const response = await route.fetch();
    held.push({ route, request: route.request(), body: await response.body(), status: response.status(), headers: response.headers() });
  });
  // The page counts the held readings it has parsed: once counted, the component has them in hand.
  await other.addInitScript(() => {
    const parse = Response.prototype.json;
    window.heldPlanReadings = 0;
    Response.prototype.json = async function json(this: Response) {
      const value: unknown = await parse.call(this);
      if (this.headers.get('x-fixv04-held') === '1') window.heldPlanReadings += 1;
      return value;
    };
  });
  // The second tab stays on «Oggi»: it has asked for the plan, and the reading is held.
  await other.goto('/');
  const otherToday = other.getByRole('region', { name: 'Oggi', exact: true });
  await expect(otherToday.getByRole('heading', { name: 'Oggi', exact: true })).toBeVisible();
  await expect.poll(() => held.length).toBeGreaterThanOrEqual(1);
  // Only «Oggi» reads the plan again when the page turns visible: one held reading is certainly its own.
  const heldBefore = held.length;
  await other.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => held.length).toBeGreaterThan(heldBefore);

  // From here every reading is answered at once: the one the start causes must not join the held ones.
  holding = false;
  await review().getByRole('button', { name: 'Inizia il ripasso · circa 1 min' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.mode).toBe('ordinary');
  const resume = otherToday.getByRole('button', { name: 'Riprendi il ripasso di SQL ripasso' });
  await expect(resume).toHaveText('Riprendi');

  // The readings from before the start arrive now: the tab keeps the later one, never showing the older one even for a moment.
  await other.evaluate(() => {
    window.staleShown = false;
    new MutationObserver(() => {
      if (document.querySelector('[aria-label="Inizia il ripasso di SQL ripasso"]')) window.staleShown = true;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  for (const { route, body, status, headers } of held) await route.fulfill({ body, status, headers: { ...headers, 'x-fixv04-held': '1' } });
  await expect.poll(() => other.evaluate(() => window.heldPlanReadings)).toBe(held.length);
  await other.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await other.evaluate(() => window.staleShown)).toBe(false);
  await expect(resume).toHaveText('Riprendi');
  await expect(otherToday.getByRole('button', { name: 'Inizia il ripasso di SQL ripasso' })).toHaveCount(0);
  await other.close();

  const ordinary = (await client.getProject(projectId)).review!;
  await answer(ordinary.currentExerciseId!);
  await review().getByRole('button', { name: 'Prossimo ripasso' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
});

test('a continuation left for the study session is resumed from «Oggi»: the same session, no new choice (finding 8)', async () => {
  await review().getByRole('button', { name: 'Ripassa ancora' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).review?.mode).toBe('voluntary');
  const continuation = (await client.getProject(projectId)).review!;
  expect(continuation.items.map(({ targetId }) => targetId)).toEqual(['t4']);
  await answer(continuation.currentExerciseId!);
  // Back to the study session before the continuation ends.
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'joins', sessionId: studySessionId });
  await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId).toBe(studySessionId);
  const choices = async () => (await client.getReviewPlan()).sessions.filter(({ mode }) => mode === 'voluntary');
  expect(await choices()).toHaveLength(1);

  // «Oggi» is its own page: the tab leaves the project for it, and «Riprendi» brings it back to the project's session.
  await page.goto('/');
  const open = today().getByRole('list', { name: 'Sessioni aperte o in pausa' });
  await expect(open).toContainText('SQL ripasso — ripasso in più in pausa');
  await open.getByRole('button', { name: 'Riprendi il ripasso in più di SQL ripasso' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId).toBe(continuation.sessionId);
  expect(await choices()).toEqual([expect.objectContaining({ sessionId: continuation.sessionId, status: 'active' })]);
  await expect(review().getByRole('heading', { name: /^Ripasso in più · 1 di 1/ })).toBeVisible();
});
