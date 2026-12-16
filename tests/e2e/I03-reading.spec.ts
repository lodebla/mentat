import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject } from '../../packages/testing/src/browser';

const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('the personal reading names quantities, denominators and states in words and follows a new evidence without a reload', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {} as { itemId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.itemId!) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e16', object: 'chat.completion.chunk', created: 1, model: 'e16', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e16","object":"chat.completion.chunk","created":1,"model":"e16","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('i03-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i03-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses: number[] = [];
      for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toEqual([201, 201, 201, 201]);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL lettura', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await page.reload();
    await openProject(page, 'SQL lettura', 'Progressi');

    // The reading names every quantity with its denominator and unmeasured cases, in words.
    const reading = page.getByRole('region', { name: 'Lettura personale per SQL lettura' });
    const measures = reading.getByRole('list', { name: 'Misure' });
    await expect(measures.getByText(/Obiettivi appresi per la prima volta: 0 su 1 \(target della roadmap nel periodo\)\. Di cui 0 lungo la roadmap e 0 già dimostrati \(pretest o test-out\); in totale 0 alla fine del periodo\. Casi non misurati: 1/)).toBeVisible();
    await expect(measures.getByText(/Ricordo osservato: 0 su 0 \(target appresi entro la fine del periodo\)\./)).toBeVisible();
    await expect(measures.getByText(/Definizione observed-recall-v1, introdotta il/)).toBeVisible();
    await expect(reading.getByRole('list', { name: 'Padronanza corrente' }).getByText('Obiettivo t1, revisione 1: da iniziare.')).toBeVisible();
    await expect(reading.getByText('È una stima del modello di memoria, non un ricordo osservato.')).toBeVisible();

    for (const selector of ['.reading-presentation label', '.comparison-period']) {
      const pair = reading.locator(selector);
      await expect(pair).toHaveCount(2);
      const first = (await pair.first().boundingBox())!;
      const second = (await pair.last().boundingBox())!;
      // Aligned to the pixel: layout rounding leaves differences of a thousandth of a pixel between engines and runs.
      expect.soft(second.y).toBeCloseTo(first.y, 0);
      expect.soft(second.height).toBeCloseTo(first.height, 0);
    }
    for (const label of await reading.locator('.comparison-period label').all()) {
      expect.soft(await label.evaluate((element) => {
        const range = document.createRange();
        const text = element.lastChild!.lastChild ?? element.lastChild!;
        range.setStart(text, text.textContent!.indexOf('('));
        range.setEnd(text, text.textContent!.length);
        return range.getClientRects().length;
      })).toBe(1);
    }

    // An evidence reaches the open page through the stream: the reading converges without a reload.
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).some((entry) => entry.status === 'admitted')).toBe(true);
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.length).toBe(1);
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['left'] } } });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect(reading.getByRole('list', { name: 'Padronanza corrente' }).getByText('Obiettivo t1, revisione 1: in corso.')).toBeVisible();
    // An L1 pass is no observed recall and no first-time learning on a target that needs L2.
    await expect(measures.getByText(/Obiettivi appresi per la prima volta: 0 su 1/)).toBeVisible();
    await expect(measures.getByText(/Ricordo osservato: 0 su 0/)).toBeVisible();

    // The second presentation shows the same measures as a table.
    await reading.getByLabel('In tabella').check();
    const table = reading.getByRole('table', { name: 'Misure' });
    await expect(table.getByRole('row', { name: /Ricordo osservato 0 0 0 0 observed-recall-v1/ })).toBeVisible();
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});
