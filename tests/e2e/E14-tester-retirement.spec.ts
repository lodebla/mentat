// E14 browser flow: the tester retires a pool item with a note, sees the effects (the item retired for good, its evidence still active,
// a replacement being prepared and ready), and retries a replacement that could not be made. Setup derived from the E05/E12 flow.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

let reviewerHolds = false;

test('the tester retires an item with a note, sees its replacement and retries a replacement that failed', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const request_ = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; targetRevision?: string; draft?: object } : {};
      const item = { itemId: request_.itemId, knowledgeTarget: 't1', targetRevision: request_.targetRevision, memoryMeasurement: 'none', difficultyBand: 'intermediate', level: request_.level, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : reviewerHolds ? { decision: 'hold', rationale: 'Domanda ambigua.', unresolvedSubstantialIssue: true, item: request_.draft }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: request_.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e14', object: 'chat.completion.chunk', created: 1, model: 'e14', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e14","object":"chat.completion.chunk","created":1,"model":"e14","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  try {
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('e14-tester@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e14-browser-password');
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
    const self = (await client.listAccounts()).find((account) => account.email === 'e14-tester@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL ritiro', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // The background pool fills after approval; wait until it has settled.
    await expect.poll(async () => {
      const entries = (await client.getProject(projectId)).exercisePreparations ?? [];
      return entries.length >= 2 && entries.every((entry) => entry.status !== 'pending');
    }, { timeout: 60_000 }).toBe(true);
    const pool = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.status === 'admitted');
    expect(pool.length).toBeGreaterThanOrEqual(2);
    const [first, second] = pool;

    await page.reload();
    const panel = page.getByTestId('tester-view-panel');
    const pooled = page.getByTestId(`tester-pool-${projectId}`);
    await expect(pooled).toBeVisible();
    // A note is required: the button stays disabled until there is one.
    const retire = page.getByTestId(`tester-retire-${first!.itemId}`);
    await expect(retire).toBeDisabled();
    await page.getByLabel(`Nota del ritiro per ${first!.itemId}`).fill('Distrattore ambiguo');
    await retire.click();
    await expect.poll(async () => replacementsOf(await client.getProject(projectId), first!.itemId!).some((entry) => entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    const snapshot = await client.getProject(projectId);
    const retired = snapshot.exercisePreparations!.find((entry) => entry.itemId === first!.itemId)!;
    expect(retired.retirement).toMatchObject({ reason: 'manual', note: 'Distrattore ambiguo' });
    const replacement = replacementsOf(snapshot, first!.itemId!)[0]!;
    // The tester surface says what happened, in words.
    await expect(page.getByTestId(`tester-item-${first!.itemId}`)).toContainText('Ritirato per sempre (ritiro a mano): Distrattore ambiguo');
    await expect(page.getByTestId(`tester-replacement-${replacement.workId}`)).toContainText('pronta');
    await expect(page.getByTestId(`tester-retire-${first!.itemId}`)).toHaveCount(0);

    // A replacement that cannot be made says why and offers «Riprova generazione» once.
    reviewerHolds = true;
    await page.getByLabel(`Nota del ritiro per ${second!.itemId}`).fill('Errore nel testo');
    await page.getByTestId(`tester-retire-${second!.itemId}`).click();
    await expect.poll(async () => replacementsOf(await client.getProject(projectId), second!.itemId!).some((entry) => entry.status === 'hold'), { timeout: 60_000 }).toBe(true);
    const failed = replacementsOf(await client.getProject(projectId), second!.itemId!)[0]!;
    await expect(page.getByTestId(`tester-replacement-${failed.workId}`)).toContainText('sostituzione non riuscita: Domanda ambigua.');
    reviewerHolds = false;
    await page.getByRole('button', { name: `Riprova generazione della sostituzione di ${second!.itemId}` }).click();
    await expect.poll(async () => replacementsOf(await client.getProject(projectId), second!.itemId!).some((entry) => entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    const retried = replacementsOf(await client.getProject(projectId), second!.itemId!).find((entry) => entry.status === 'admitted')!;
    expect(retried.retryOfWorkId).toBe(failed.workId);
    await expect(page.getByTestId(`tester-replacement-${retried.workId}`)).toContainText('nuovo tentativo');
    await expect(page.getByTestId(`tester-retry-${failed.workId}`)).toHaveCount(0);
    for (const button of await panel.getByRole('button').all()) {
      await expect(button).toHaveAttribute('data-testid', /.+/);
    }
  } finally { const closed = once(provider, 'close'); provider.close(); await closed; }
});

function replacementsOf(snapshot: Awaited<ReturnType<MentatClient['getProject']>>, itemId: string) {
  return (snapshot.exercisePreparations ?? []).filter((entry) => entry.replacesItemId === itemId);
}
