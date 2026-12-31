// R10: the learner confirms the whole patch once from the main card; the removed node moves to «Archiviati».
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';

let performanceId = '';
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const isPatch = body.includes('propose_roadmap_patch');
    const concepts = [{ id: 'join', title: 'Join SQL', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'old', title: 'Vecchio nodo', estimatedMinutes: 30, prerequisiteIds: [] }];
    const proposal = { version: '1', concepts, targets: concepts.flatMap((node) => [1, 2, 3].map((n) => ({ id: `${node.id}-${n}`, conceptId: node.id, revision: '1', statement: `${node.title} ${n}`, requiredLevel: 2 }))), performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['join', 'old'] }] };
    const patch = { operations: [{ type: 'add_concept', concept: { id: 'subquery', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [1, 2, 3].map((n) => ({ id: `s${n}`, revision: '1', statement: `Sottoquery ${n}`, requiredLevel: 2 })) }, { type: 'add_prerequisite', conceptId: 'join', prerequisiteId: 'subquery' }, { type: 'remove_concept', conceptId: 'old' },
      { type: 'update_target', targetId: 'join-1', change: { kind: 'same_objective', statement: 'Scegliere una join', requiredLevel: 2 } },
      { type: 'update_target', targetId: 'join-1', change: { kind: 'same_objective', statement: 'Motivare la scelta della join', requiredLevel: 3 } },
    ] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'proposal', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: isPatch ? 'propose_roadmap_patch' : 'propose_roadmap', arguments: JSON.stringify(isPatch ? patch : proposal) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"proposal","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});
test.beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
});
test.afterAll(async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  provider.close(() => resolve());
  await promise;
});

test('confirms the whole patch once from the main card and shows the removed node in «Archiviati»', async ({ page }) => {
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('admin-r10@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r10-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const setup = await page.evaluate(async (endpoint) => {
    const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
    const credential = await credentialResponse.json() as { credentialId: string };
    const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
    const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r10@example.test', password: 'a-learner-r10-password', birthYear: 1990, isTest: true }) });
    return [credentialResponse.status, model.status, account.status];
  }, `http://127.0.0.1:${address.port}/v1`);
  expect(setup).toEqual([200, 201, 201]);
  await page.evaluate(async () => { await fetch('/api/auth/logout', { method: 'POST' }); await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r10@example.test', password: 'a-learner-r10-password' }) }); });
  await page.goto('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('SQL');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
  await page.getByTestId('create-project').click();
  const editor = page.getByRole('region', { name: 'Competenze per SQL' });
  await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
  const input = editor.getByLabel('Competenza 1');
  performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
  await input.fill('Scrivere query');
  await editor.getByRole('button', { name: 'Conferma competenze' }).click();
  const review = page.getByRole('region', { name: 'Roadmap per SQL' });
  await review.getByRole('button', { name: 'Crea la roadmap' }).click();
  await review.getByRole('button', { name: 'Approva roadmap' }).click();
  await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
  const projectId = await page.evaluate(async () => ((await (await fetch('/api/projects')).json()) as { projectId: string }[])[0]!.projectId);
  const roadmap = async () => page.evaluate(async (id) => ((await (await fetch(`/api/projects/${id}`)).json()) as { roadmap: { version: number; proposal: { concepts: { id: string }[] } }; roadmapPatch?: { status: string } }), projectId);
  const approvedVersion = (await roadmap()).roadmap.version;

  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
  await page.getByLabel('Modifica della roadmap').fill('Aggiungi sottoquery e togli il vecchio nodo');
  await page.getByRole('button', { name: 'Richiedi modifica' }).click();
  const card = page.getByRole('region', { name: 'Modifica della roadmap', exact: true });
  await expect.poll(async () => (await roadmap()).roadmapPatch?.status).toBe('proposed');
  await expect(card.getByText('Archivia il nodo Vecchio nodo.', { exact: true })).toBeVisible();
  const changes = card.getByRole('listitem').filter({ hasText: 'Scegliere una join' });
  await expect(changes).toHaveCount(2);
  await expect(changes.nth(0)).toContainText('Join SQL 1');
  await expect(changes.nth(0)).not.toContainText('Motivare la scelta della join');
  await expect(changes.nth(1)).toContainText('Motivare la scelta della join');
  await expect(changes.nth(1)).toContainText('livello 3');
  // Nothing changes before the confirmation.
  expect((await roadmap()).roadmap.version).toBe(approvedVersion);
  // A second tab on the same project, kept open without reloads, follows the confirmed facts over SSE.
  const other = await page.context().newPage();
  await openOnlyProject(other);
  const otherNodes = other.getByRole('list', { name: 'Nodi della roadmap' });
  await expect(otherNodes.getByRole('button', { name: /^Vecchio nodo:/ })).toBeVisible();
  // Only the confirmed fact may realign it: snapshot reads from this tab are refused from now on.
  await other.route(/\/api\/projects\/[0-9a-f-]+(\?.*)?$/, (route) => route.abort());

  await card.getByRole('button', { name: 'Conferma', exact: true }).click();
  await expect.poll(async () => (await roadmap()).roadmap.version).toBe(approvedVersion + 1);
  expect((await roadmap()).roadmap.proposal.concepts.map(({ id }) => id).sort()).toEqual(['join', 'subquery']);
  await expect(card.getByText(`Modifica applicata: roadmap alla versione ${approvedVersion + 1}.`, { exact: false })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Conferma', exact: true })).toHaveCount(0);
  await expect(otherNodes.getByRole('button', { name: /^Sottoquery:/ })).toBeVisible();
  await expect(other.getByRole('button', { name: /Modifica della roadmap in attesa/ })).toHaveCount(0);
  await expect(other.getByText('Repository importato e snapshot disponibile.')).toHaveCount(0);
  await expect(otherNodes.getByRole('button', { name: /^Vecchio nodo:/ })).toHaveCount(0);
  await expect(other.getByRole('region', { name: 'Archiviati' }).getByText('Vecchio nodo', { exact: true })).toBeVisible();
  await other.close();

  await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
  const nodes = page.getByRole('list', { name: 'Nodi della roadmap' });
  await expect(nodes.getByRole('button', { name: /^Sottoquery:/ })).toBeVisible();
  await expect(nodes.getByRole('button', { name: /^Vecchio nodo:/ })).toHaveCount(0);
  const archive = page.getByRole('region', { name: 'Archiviati' });
  await expect(archive.getByText('Vecchio nodo', { exact: true })).toBeVisible();
  await expect(archive.getByText('Vecchio nodo 1: 0 prove valutate')).toBeVisible();
  await expect(review.getByText('Sottoquery (nuovo nodo)')).toBeVisible();

  // The confirmation survives a reload: still one new version, no second confirmation offered.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Archiviati' }).getByText('Vecchio nodo', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Modifica della roadmap in attesa/ })).toHaveCount(0);
  expect((await roadmap()).roadmap.version).toBe(approvedVersion + 1);
});
