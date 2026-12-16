import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { tabTo } from '../../packages/testing/src/browser';

test('project navigation keeps the workspace, skips the skeleton and synchronizes the map and list', async ({ page }) => {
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
      const shell = await page.getByRole('navigation', { name: 'Navigazione principale' }).elementHandle();
      await page.getByTestId(`nav-project-${id}`).click();
      const back = page.getByTestId(`study-back-${id}`);
      await expect(back).toBeVisible();
      expect(await shell.evaluate((element) => element.isConnected)).toBe(true);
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
    const row = (key: string) => page.getByTestId(`roadmap-node-detail-${id}-${key}`);
    const node = (key: string) => page.getByTestId(`roadmap-map-node-${key}`);
    const area = page.getByTestId('roadmap-map-viewport');
    const centered = async (key: string) => {
      await expect.poll(async () => {
        const box = (await node(key).boundingBox())!;
        const frame = (await area.boundingBox())!;
        return Math.hypot(box.x + box.width / 2 - frame.x - frame.width / 2, box.y + box.height / 2 - frame.y - frame.height / 2);
      }).toBeLessThan(2);
    };
    const original = await row('a').elementHandle();
    await page.getByTestId(`roadmap-open-conversation-${id}`).click();
    await page.getByTestId(`study-back-${id}`).click();
    await expect(row('a')).toBeVisible();
    expect(await original.evaluate((element) => element.isConnected)).toBe(true);
    await page.getByTestId('roadmap-zoom-in').click();
    const scale = await page.getByLabel('Scala della mappa').textContent();
    await tabTo(page, row('b'));
    await centered('b');
    await row('d').hover();
    await expect(row('b')).toBeFocused();
    await centered('d');
    await expect(row('d')).toHaveAttribute('aria-expanded', 'false');
    await node('d').hover();
    await expect(row('d')).toHaveAttribute('data-highlight', 'true');
    await node('d').click();
    await expect(row('d')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('d')).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => (await row('d').boundingBox())!.y - (await area.boundingBox())!.y - (await area.boundingBox())!.height).toBeGreaterThanOrEqual(0);
    await row('a').click();
    await centered('a');
    await expect(row('d')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByLabel('Scala della mappa')).toHaveText(scale!);
    await page.getByTestId(`roadmap-open-conversation-${id}`).click();
    const mini = page.getByRole('region', { name: 'Mappa ridotta' });
    if (!await mini.isVisible()) await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
    await page.getByTestId('roadmap-mini-node-c').click();
    await expect(row('c')).toHaveAttribute('aria-expanded', 'true');
    await centered('c');
    await page.goto(`/#project-${id}:mappa`);
    await expect(area).toBeVisible();
    await expect(page.getByRole('list', { name: 'Nodi della roadmap' })).toBeVisible();
    await expect(row('c')).toHaveAttribute('aria-expanded', 'false');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/#project-${id}:nodo/b`);
    await page.reload();
    await expect(row('b')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('region', { name: 'Dettaglio del nodo Beta' })).toBeVisible();
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await row('b').evaluate((element) => element.scrollIntoView({ block: 'start' }));
        await centered('b');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
        await page.screenshot({ path: test.info().outputPath(`roadmap-${size.width}-${colorScheme}.png`) });
      }
    }
  } finally {
    provider.close();
  }
});
