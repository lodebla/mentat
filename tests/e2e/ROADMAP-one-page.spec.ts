import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';

test('project navigation keeps the workspace and skips the loading skeleton', async ({ page }) => {
  let performanceId = '';
  const concepts = [
    { id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'b', title: 'Beta', estimatedMinutes: 30, prerequisiteIds: ['a'] },
    { id: 'c', title: 'Gamma', estimatedMinutes: 30, prerequisiteIds: ['b'] },
    { id: 'd', title: 'Delta', estimatedMinutes: 30, prerequisiteIds: ['c'] },
  ];
  const provider = createServer((_request, response) => {
    const proposal = { version: '1', concepts, targets: concepts.map((concept) => ({ id: `${concept.id}1`, conceptId: concept.id, revision: '1', statement: `${concept.title} 1`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['d'] }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'proposal', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: JSON.stringify(proposal) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"proposal","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('Bootstrap token unavailable');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('admin-onepage@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-onepage-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      return [credentialResponse.status, model.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201]);
    await page.getByLabel('Argomento').fill('Catena');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Catena' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Catena' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    const id = await page.evaluate(async () => (await (await fetch('/api/projects')).json())[0].projectId as string);
    await expect.poll(() => page.evaluate(async (id) => (await (await fetch(`/api/projects/${id}`)).json()).roadmap?.status, id)).toBe('proposed');
    await expect(review.getByRole('strong').filter({ hasText: 'Delta' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.addInitScript(() => {
      new MutationObserver((records) => {
        for (const record of records) for (const added of record.addedNodes) {
          if (added instanceof Element && (added.matches('.workspace-loading') || added.querySelector('.workspace-loading'))) {
            document.documentElement.dataset.sawLoading = 'yes';
          }
        }
      }).observe(document, { childList: true, subtree: true });
    });
    for (const path of ['/account', '/telemetry']) {
      await page.goto(path);
      await page.getByTestId(`nav-project-${id}`).click();
      const back = page.getByTestId(`study-back-${id}`);
      await expect(back).toBeVisible();
      const workspace = await page.getByTestId(`project-workspace-${id}`).elementHandle();
      await back.click();
      const list = page.getByRole('list', { name: 'Nodi della roadmap' });
      await expect(list).toBeVisible();
      await page.getByTestId('workspace-tab-sessioni').click();
      await page.getByTestId('workspace-tab-percorso').click();
      await expect(list).toBeVisible();
      expect(await workspace.evaluate((element) => element.isConnected)).toBe(true);
      expect.soft(await page.evaluate(() => document.documentElement.dataset.sawLoading), path).toBeUndefined();
    }
  } finally {
    provider.close();
  }
});
