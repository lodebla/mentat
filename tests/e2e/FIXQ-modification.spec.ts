import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { newCommandId } from '../../packages/sdk/src/index';

test('roadmap modifications reach the provider with one and two tabs and explain HTTP/1 saturation', async ({ page }) => {
  // Five roadmap generations through the worker and the fake provider, plus a 5 s saturation warning: well beyond the 45 s default.
  test.setTimeout(180_000);
  let performanceId = '';
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    const proposal = {
      version: '1',
      concepts: [{ id: 'join', title: 'Join SQL', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [
        { id: 'a', conceptId: 'join', revision: '1', statement: 'Spiegare join', requiredLevel: 2 },
        { id: 'b', conceptId: 'join', revision: '1', statement: 'Scrivere join', requiredLevel: 3 },
        { id: 'c', conceptId: 'join', revision: '1', statement: 'Scegliere join', requiredLevel: 3 },
      ],
      performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['join'] }],
    };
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
    await page.getByLabel('Email').fill('admin-r05@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r05-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r05@example.test', password: 'a-learner-r05-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r05@example.test', password: 'a-learner-r05-password' }) });
      if (!response.ok) throw new Error(`Login failed: ${response.status}`);
    });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Argomento').fill('SQL');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
    const created = page.waitForResponse((response) => response.url().endsWith('/api/projects') && response.request().method() === 'POST');
    await page.getByTestId('create-project').click();
    const { projectId } = await (await created).json() as { projectId: string };
    const editor = page.getByRole('region', { name: 'Prestazioni target per SQL' });
    await expect(editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true })).toBeVisible();
    await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
    const input = editor.getByLabel('Prestazione 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Scrivere query');
    await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
    await expect(page.getByText('Prestazioni confermate.')).toBeVisible();
    const review = page.getByRole('region', { name: 'Roadmap per SQL' });
    await review.getByRole('button', { name: 'Genera roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: /^Join SQL$/ })).toBeVisible({ timeout: 60_000 });
    await expect(review.getByText('Durata totale: 30 minuti', { exact: false })).toBeVisible();
    await expect(review.getByText('Spiegare join — livello minimo L2')).toBeVisible();
    await expect(review.getByText('Scrivere join — livello minimo L3')).toBeVisible();
    expect(providerCalls).toBe(1);
    await review.getByLabel('Chiedi una modifica').fill('Aggiungi esempi');
    await review.getByRole('button', { name: 'Richiedi modifica' }).click();
    await expect.poll(() => providerCalls, { timeout: 60_000 }).toBe(2);
    await expect(review.getByRole('button', { name: 'Approva roadmap' })).toBeEnabled({ timeout: 30_000 });

    const mirror = await page.context().newPage();
    await openOnlyProject(mirror);
    const mirrorReview = mirror.getByRole('region', { name: 'Roadmap per SQL' });
    await expect(mirrorReview.getByRole('strong').filter({ hasText: /^Join SQL$/ })).toBeVisible();
    await mirrorReview.getByLabel('Chiedi una modifica').fill('Aggiungi esercizi');
    await mirrorReview.getByRole('button', { name: 'Richiedi modifica' }).click();
    await expect.poll(() => providerCalls, { timeout: 60_000 }).toBe(3);
    await expect(mirrorReview.getByRole('button', { name: 'Approva roadmap' })).toBeEnabled({ timeout: 30_000 });

    const snapshotResponse = await page.request.get(`/api/projects/${projectId}`);
    const snapshot = await snapshotResponse.json() as { performances: { version: number }; roadmap: { version: number } };
    const apiResponse = await page.request.post(`/api/projects/${projectId}/commands/generate_roadmap`, { data: {
      commandId: newCommandId(), expectedPerformanceVersion: snapshot.performances.version,
      expectedRoadmapVersion: snapshot.roadmap.version, modification: 'Rivedi i prerequisiti',
    } });
    expect(apiResponse.status()).toBe(202);
    await expect.poll(() => providerCalls, { timeout: 60_000 }).toBe(4);
    await expect(review.getByRole('button', { name: 'Approva roadmap' })).toBeEnabled({ timeout: 30_000 });

    await page.evaluate(async (id) => {
      const streams = Array.from({ length: 4 }, () => new EventSource(`/api/projects/${id}/events?after=0`));
      Object.assign(window, { fixqStreams: streams });
      await Promise.all(streams.map((stream) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        stream.onopen = () => resolve();
        return promise;
      }));
    }, projectId);
    await review.getByLabel('Chiedi una modifica').fill('Modifica finale');
    await review.getByRole('button', { name: 'Richiedi modifica' }).click();
    // Each page holds one multiplexed stream (`subscribeProjects`): page + mirror + 4 = the six HTTP/1.1 connections per origin.
    // The command stays queued and the page shows its warning 5 s after the click; under load that takes longer.
    await expect(review.getByText(/connessioni.*occupate/i)).toBeVisible({ timeout: 30_000 });
    expect(providerCalls).toBe(4);
    await expect(review.getByRole('button', { name: 'Approva roadmap' })).toBeDisabled();
    await page.evaluate(() => {
      const holder = window as unknown as { fixqStreams: EventSource[] };
      const streams = holder.fixqStreams;
      streams.forEach((stream) => stream.close());
    });
    await expect.poll(() => providerCalls, { timeout: 60_000 }).toBe(5);
    await expect(review.getByRole('button', { name: 'Approva roadmap' })).toBeEnabled({ timeout: 30_000 });
    await mirror.close();
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
