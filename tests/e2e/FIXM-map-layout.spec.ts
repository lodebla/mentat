import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('the study view gives the sheet to the conversation, opens the reduced map beside it, centres the active node and expands the selected row on the phone', async ({ page }) => {
  let performanceId = '';
  const provider = createServer((_request, response) => {
    const concepts = [
      { id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] },
      { id: 'b', title: 'Beta', estimatedMinutes: 30, prerequisiteIds: ['a'] },
      { id: 'c', title: 'Gamma', estimatedMinutes: 30, prerequisiteIds: ['a', 'b'] },
    ];
    const proposal = { version: '1', concepts, targets: concepts.flatMap((concept) => [1, 2, 3].map((n) => ({ id: `${concept.id}${n}`, conceptId: concept.id, revision: '1', statement: `${concept.title} ${n}`, requiredLevel: 2 }))), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['c'] }] };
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
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('admin-fixm-layout@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r06-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-fixm-layout@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-fixm-layout@example.test', password: 'a-learner-r06-password' }) });
      if (!response.ok) throw new Error(`Login failed: ${response.status}`);
    });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Argomento').fill('Mappe');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Mappe' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Mappe' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Gamma' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: 'Beta: più avanti' }).click();
    const screen = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' }).click();
    // R13: «Prosegui comunque» opens the study view at once.
    await expect(screen.getByTestId('study-active-node')).toHaveText('Nodo attivo: Beta');
    // The conversation has the sheet: more than half of the window, with the menu still beside it.
    const conversation = screen.getByRole('region', { name: 'Conversazione di studio' });
    const chat = await conversation.boundingBox();
    expect(chat!.width * chat!.height / (1280 * 720)).toBeGreaterThan(0.55);
    await expect(page.getByRole('navigation', { name: 'Navigazione principale' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('b1-studio-1280.png') });
    // The reduced map and the exercises are a panel the learner opens: on this window it lies over the conversation, which keeps its width.
    const mini = screen.getByRole('region', { name: 'Mappa ridotta' });
    await expect(mini).toHaveCount(0);
    const toggle = screen.getByRole('button', { name: 'Esercizi', exact: true });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(mini).toBeVisible();
    const aside = await screen.getByRole('complementary', { name: 'Mappa ed esercizi' }).boundingBox();
    expect(aside!.x).toBeGreaterThan(chat!.x);
    expect((await conversation.boundingBox())!.width).toBe(chat!.width);
    await page.screenshot({ path: test.info().outputPath('b2-studio-pannello-1280.png') });
    const viewport = mini.getByLabel('Area navigabile della mappa');
    const centred = await viewport.evaluate((element) => element.scrollTop);
    expect(centred).toBeGreaterThan(0);
    const box = await viewport.boundingBox();
    const beta = await mini.getByRole('button', { name: /^Beta\./ }).boundingBox();
    expect(beta!.y).toBeGreaterThanOrEqual(box!.y);
    expect(beta!.y + beta!.height).toBeLessThanOrEqual(box!.y + box!.height);
    await page.mouse.move(box!.x + 5, box!.y + box!.height - 5);
    await page.mouse.down();
    await page.mouse.move(box!.x + 5, box!.y + box!.height - 105, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(centred);

    // Escape closes the panel first; the conversation stays.
    await page.keyboard.press('Escape');
    await expect(mini).toHaveCount(0);
    await expect(conversation).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: test.info().outputPath('b3-studio-390.png') });
    // On the phone the sections of the project are a list under «Sezioni».
    await screen.getByRole('button', { name: 'Sezioni' }).click();
    await page.screenshot({ path: test.info().outputPath('b4-studio-sezioni-390.png') });
    await screen.getByRole('button', { name: 'Mappa', exact: true }).click();
    const map = page.getByRole('region', { name: 'Mappa della roadmap' });
    // Take both rectangles in the same frame while the selected row scrolls into view.
    await expect.poll(() => map.getByRole('button', { name: /^Beta\./ }).evaluate((node) => {
      const area = node.closest('[data-testid="roadmap-map-viewport"]')!.getBoundingClientRect();
      const card = node.getBoundingClientRect();
      return area.top >= 0 && card.top >= area.top && card.bottom <= area.bottom && area.bottom <= window.innerHeight;
    })).toBe(true);
    await map.getByRole('button', { name: /^Gamma\./ }).click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Gamma:/ })).toHaveAttribute('aria-expanded', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await expect(map).toBeVisible();
    // The focus panel lives in the «Sessioni» tab, which the study view covers: it is read once the page is back.
    await page.setViewportSize({ width: 1280, height: 720 });
    // A reload opens the same view; the browser's Back then goes one level at a time: the study, the project page.
    await page.reload();
    await expect(map).toBeVisible();
    await expect(page.getByRole('button', { name: /^Gamma:/ })).toHaveAttribute('aria-expanded', 'true');
    await page.goBack();
    await expect(screen.getByTestId('study-active-node')).toHaveText('Nodo attivo: Beta');
    await page.goBack();
    await expect(screen).toHaveCount(0);
    await openTab(page, 'Sessioni');
    await expect(page.getByTestId(/^active-session-/)).toContainText('Sessione attiva sul nodo «Beta».');
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
