// QA F-01: on a desktop window «Adatta» left the first node of a four-level roadmap partly above the edge of the map.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';

test('«Adatta» brings every node of the roadmap whole inside the map area', async ({ page }) => {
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
    await page.getByLabel('Email').fill('admin-qaf01@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-qaf01-password');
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
    await expect(review.getByRole('strong').filter({ hasText: 'Delta' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    await page.getByRole('button', { name: 'Mappa', exact: true }).click();
    const map = page.getByRole('region', { name: 'Mappa della roadmap' });
    const area = map.getByTestId('roadmap-map-viewport');
    const fit = map.getByTestId('roadmap-zoom-fit');

    const outside = () => area.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const top = box.top + element.clientTop;
      const left = box.left + element.clientLeft;
      return [...element.querySelectorAll<HTMLElement>('[data-node]')].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.top < top - 0.5 || rect.left < left - 0.5 ||
          rect.bottom > top + element.clientHeight + 0.5 || rect.right > left + element.clientWidth + 0.5;
      }).map((node) => node.dataset.node);
    });
    for (const concept of concepts) await expect(map.getByTestId(`roadmap-map-node-${concept.id}`)).toBeVisible();

    // As in the report: a node low in the chain selected and left, then «Adatta»; and again after zooming in.
    await map.getByTestId('roadmap-map-node-d').click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / })).toBeVisible();
    await expect(area).toBeVisible();
    await fit.click();
    await expect(fit).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(outside).toEqual([]);
    const preference = page.getByRole('checkbox', { name: 'Escludi dalla ricerca dagli altri progetti' });
    const save = Promise.withResolvers<void>();
    await page.route('**/commands/set_search_exclusion', async (route) => {
      await save.promise;
      await route.continue();
    }, { times: 1 });
    const position = () => area.evaluate((element) => ({ x: element.scrollLeft, y: element.scrollTop }));
    let panned;
    try {
      await preference.click();
      await expect(preference).toBeDisabled();
      await fit.click();
      await expect.poll(outside).toEqual([]);
      await area.press('ArrowDown');
      expect((await outside()).length).toBeGreaterThan(0);
      panned = await position();
    } finally {
      save.resolve();
    }
    await expect(preference).toBeChecked();
    await expect(page.getByText('Preferenza salvata.', { exact: true })).toBeVisible();
    expect.soft(await position()).toEqual(panned);
    await expect.soft(fit).toHaveAttribute('aria-pressed', 'false');
    await fit.click();
    await expect.poll(outside).toEqual([]);
    await map.getByTestId('roadmap-zoom-in').click();
    await expect(fit).toHaveAttribute('aria-pressed', 'false');
    await fit.click();
    await expect(fit).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(outside).toEqual([]);

    // Every arrow leaves from its card, whatever the card's height: the start of each line lies on the box of a node.
    await expect(map.getByTestId('edge')).toHaveCount(3);
    const detached = await map.evaluate((element) => {
      const nodes = [...element.querySelectorAll('.roadmap-node')].map((node) => node.getBoundingClientRect());
      return [...element.querySelectorAll('[data-testid="edge"]')].map((line) => line.getBoundingClientRect())
        .filter((line) => !nodes.some((node) => line.left >= node.left - 0.5 && line.left <= node.right + 0.5 && line.top >= node.top - 0.5 && line.top <= node.bottom + 0.5))
        .map((line) => `${line.left},${line.top}`);
    });
    expect(detached).toEqual([]);

    await page.setViewportSize({ width: 1360, height: 690 });
    await fit.click();
    await expect.poll(outside).toEqual([]);
    const scale = map.getByLabel('Scala della mappa');
    await expect.poll(async () => parseInt(await scale.innerText(), 10)).toBeLessThan(40);
    const overview = await scale.innerText();
    await expect(map.getByTestId('roadmap-zoom-out')).toBeDisabled();
    await area.press('-');
    await expect(scale).toHaveText(overview);
    await expect(fit).toHaveAttribute('aria-pressed', 'true');
    expect(await outside()).toEqual([]);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
