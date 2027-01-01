import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const common = { knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft' };
const matching = {
  ...common, itemId: 'e07-1-matching', level: 1, type: 'matching', prompt: 'Associa le join ai loro risultati.',
  leftItems: [{ id: 'l1', text: 'LEFT JOIN', correctOptionId: 'r1' }, { id: 'l2', text: 'INNER JOIN', correctOptionId: 'r2' }, { id: 'l3', text: 'CROSS JOIN', correctOptionId: 'r3' }],
  rightOptions: [{ id: 'r1', text: 'Righe sinistre' }, { id: 'r2', text: 'Solo corrispondenze' }, { id: 'r3', text: 'Prodotto cartesiano' }, { id: 'r4', text: 'Ordine alfabetico', distractorRationale: 'Le join non ordinano.' }],
};
const options = {
  ...common, itemId: 'e07-2-options', level: 1, type: 'completion', prompt: 'Completa con le opzioni: ___ conserva, ___ scarta.', ordered: true,
  spaces: [
    { id: 's1', acceptedAnswers: ['LEFT JOIN'], options: [{ id: 'o1', text: 'LEFT JOIN' }, { id: 'o2', text: 'INNER JOIN' }, { id: 'o3', text: 'CROSS JOIN' }] },
    { id: 's2', acceptedAnswers: ['INNER JOIN'], options: [{ id: 'o4', text: 'INNER JOIN' }, { id: 'o5', text: 'LEFT JOIN' }, { id: 'o6', text: 'CROSS JOIN' }] },
  ],
};
const recall = {
  ...common, itemId: 'e07-recall', level: 2, type: 'completion', memoryMeasurement: 'recall', prompt: 'Ricorda: ___ conserva, ___ scarta.', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }, { id: 's2', acceptedAnswers: ['INNER JOIN'], measurement: 'recall' }],
};
let draft: typeof matching | typeof options | typeof recall = matching;
/** The Tutor's turns: the first opens the conversation, each later one comments an outcome (D6). */
let tutorTurns = 0;
let client: MentatClient;
let projectId = '';
let cookie = '';
let origin = '';
const performanceId = crypto.randomUUID();
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools: { function: { name: string } }[] };
    const name = input.tools.some((tool) => tool.function.name === 'explain') ? 'explain' : input.tools[0]!.function.name;
    const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
      : name === 'explain' ? { conceptId: 'joins', intent: 'Commentare', presentation: { message: tutorTurns++ === 0 ? 'Parliamo delle join.' : `Commento all’esito ${tutorTurns - 1}.` } }
      : name === 'submit_exercise_draft' ? { item: draft }
      : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
      : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'e07', object: 'chat.completion.chunk', created: 1, model: 'e07', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"e07","object":"chat.completion.chunk","created":1,"model":"e07","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ baseURL }) => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string' || !baseURL) throw new Error('Missing browser harness');
  origin = baseURL;
  client = new MentatClient({ baseUrl: baseURL, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'e07-browser@example.test', birthYear: 1990, password: 'an-e07-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic: 'SQL E07', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  for (const [index, item] of [matching, options, recall].entries()) {
    draft = item;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: item.level as 1 | 2 });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.filter((entry) => entry.status === 'admitted').length).toBe(index + 1);
  }
  const focus = (await client.getProject(projectId)).focus;
  await client.startTutor(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
});
test.afterAll(async () => { const closed = once(provider, 'close'); provider.close(); await closed; });

async function openExercise(page: Page) {
  const url = new URL(origin);
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: url.origin }]);
  await page.goto('/');
  const telemetry = page.getByTestId('telemetry-choice-submit');
  if (await telemetry.isVisible()) await telemetry.click();
  // The project's link opens its conversation.
  await page.locator('[data-testid^="home-project-"]').click();
  await expect(page.getByText('Parliamo delle join.')).toBeVisible();
  await outcomesCommented();
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  return receipt.refs.exerciseId!;
}

/** D6 (TAUGHT): the Tutor comments every evaluated outcome before the next exercise; the server fact is one Tutor entry per outcome after the opening one. */
async function outcomesCommented(): Promise<void> {
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    const evaluated = (snapshot.exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length;
    const tutor = snapshot.conversation?.status === 'idle' ? snapshot.conversation.entries.filter((entry) => entry.author === 'tutor').length : -1;
    return tutor - evaluated;
  }).toBe(1);
}

/** The code serves level 2 only after a level-1 pass: the learner answers the next level-1 exercise correctly. */
async function passLevelOne(): Promise<void> {
  await outcomesCommented();
  const exerciseId = (await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' })).refs.exerciseId!;
  const view = await client.getExercise(projectId, exerciseId);
  const response = view.item?.itemId === matching.itemId
    ? { type: 'matching', pairs: matching.leftItems.map(({ id, correctOptionId }) => ({ leftId: id, rightId: correctOptionId })) }
    : { type: 'completion', answers: [{ spaceId: 's1', value: 'o1' }, { spaceId: 's2', value: 'o4' }] };
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  if (view.phase === 'awaiting_answer' && view.selfAssessment === 'difficulty') {
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  }
  await expect.poll(async () => { const evaluated = await client.getExercise(projectId, exerciseId); return evaluated.phase === 'evaluated' ? evaluated.evidence?.outcome : evaluated.phase; }).toBe('pass');
}

test('matching enforces one-to-one selection and shows every solution next to the partial answer', async ({ page }) => {
  await openExercise(page);
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByText(matching.prompt)).toBeVisible();
  await expect(panel.getByTestId('exercise-submit')).toBeDisabled();
  await panel.getByLabel('LEFT JOIN', { exact: true }).selectOption('r1');
  await expect(panel.getByLabel('INNER JOIN', { exact: true }).locator('option[value="r1"]')).toBeDisabled();
  await panel.getByLabel('INNER JOIN', { exact: true }).selectOption('r4');
  await panel.getByTestId('exercise-submit').click();
  await panel.getByTestId('exercise-difficulty-cannot_say').click();
  await expect(panel.getByTestId('exercise-result-l1')).toContainText('Righe sinistre');
  await expect(panel.getByTestId('exercise-result-l2')).toContainText('Ordine alfabetico');
  await expect(panel.getByTestId('exercise-result-l2')).toContainText('Solo corrispondenze');
  await expect(panel.getByTestId('exercise-result-l3')).toContainText('Non risposta');
  await expect(panel.getByTestId('exercise-result-l3')).toContainText('Prodotto cartesiano');
});

test('completion options keep the shown order across reload and accept an omitted space', async ({ page }) => {
  const exerciseId = await openExercise(page);
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByText(options.prompt)).toBeVisible();
  const order = await panel.getByTestId('exercise-space-s1').locator('option').allTextContents();
  await reloadConversation(page);
  await expect(panel.getByTestId('exercise-space-s1').locator('option')).toHaveText(order);
  await expect(panel.getByTestId('exercise-submit')).toBeDisabled();
  await panel.getByLabel('Spazio s1').selectOption('o1');
  await panel.getByTestId('exercise-confidence').selectOption('50');
  await panel.getByTestId('exercise-submit').click();
  await expect(panel.getByText('In parte', { exact: true })).toBeVisible();
  await expect(panel.getByTestId('exercise-result-s1')).toContainText('LEFT JOIN');
  await expect(panel.getByTestId('exercise-result-s2')).toContainText('Non risposta');
  await expect(panel.getByTestId('exercise-result-s2')).toContainText('INNER JOIN');
  await expect(panel.getByTestId('exercise-result-s2').getByRole('rowheader')).toContainText('Da rivedere');
  await expect(panel.getByText('Da rivedere', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('paragraph').filter({ hasText: 'spazio indicato' })).toBeVisible();
  expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'evaluated', confidence: 50, difficulty: { reason: 'not_asked' } });
});

test('option-free recall preserves the original answer and shows solutions for omitted spaces', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await passLevelOne();
  const exerciseId = await openExercise(page);
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByText(recall.prompt)).toBeVisible();
  await panel.getByLabel('Spazio s1').fill('   ');
  await expect(panel.getByTestId('exercise-submit')).toBeDisabled();
  await panel.getByLabel('Spazio s1').fill('  left join ');
  await panel.getByTestId('exercise-submit').click();
  await panel.getByTestId('exercise-difficulty-easy').click();
  await expect(panel.getByText('In parte', { exact: true })).toBeVisible();
  await expect(panel.getByTestId('exercise-result-s1')).toContainText('left join');
  await expect(panel.getByTestId('exercise-result-s1')).toContainText('LEFT JOIN');
  await expect(panel.getByTestId('exercise-result-s2')).toContainText('Non risposta');
  await expect(panel.getByTestId('exercise-result-s2')).toContainText('INNER JOIN');
  await outcomesCommented();
  expect((await client.getProject(projectId)).conversation?.entries.at(-1)?.text).toContain('spazio indicato');
  const view = await client.getExercise(projectId, exerciseId);
  if (view.phase !== 'evaluated') throw new Error('Expected evaluation');
  expect(view.evidence).toMatchObject({ outcome: 'partial', recallOutcome: 'failure', fsrsRating: 1 });
});
