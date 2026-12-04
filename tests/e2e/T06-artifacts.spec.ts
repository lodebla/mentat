import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';

test('keeps chat active while checking and mounts the artifact in its original message under real CSP', async ({ page }, testInfo) => {
  let performanceId = '';
  let tutorCalls = 0;
  const release = Promise.withResolvers<void>();
  const generationStarted = Promise.withResolvers<void>();
  const chartStarted = Promise.withResolvers<void>();
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => { browserErrors.push(error.message); });
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const generator = payload.tools.some((tool) => tool.function.name === 'submit_artifact');
      if (generator) generationStarted.resolve();
      if (generator && body.includes('Confrontare A e B')) chartStarted.resolve();
      const tutor = payload.tools.some((tool) => tool.function.name === 'explain');
      const name = generator ? 'submit_artifact' : tutor ? 'explain' : 'propose_roadmap';
      const args = generator
        ? body.includes('Confrontare A e B')
          ? { type: 'chart', source: JSON.stringify({ data: { values: [{ x: 'A', y: 2 }, { x: 'B', y: 4 }] }, mark: 'bar', encoding: { x: { field: 'x', type: 'nominal' }, y: { field: 'y', type: 'quantitative' } } }), semanticSummary: 'B ha il doppio del valore di A.' }
          : { type: 'diagram', source: 'flowchart TD\n A[Primario] --> B[Replica]:::highlight', semanticSummary: 'Il primario invia le scritture alla replica.' }
        : tutor
          ? { conceptId: 'a', intent: 'Spiegare', presentation: { message: tutorCalls++ === 0 ? 'Il percorso delle scritture.' : 'Possiamo continuare a parlare.', ...(tutorCalls === 1 ? { artifacts: [{ type: 'diagram', goal: 'Mostrare la replica' }] } : tutorCalls === 3 ? { artifacts: [{ type: 'chart', goal: 'Confrontare A e B' }] } : {}) } }
          : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] };
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      void (generator ? release.promise : Promise.resolve()).then(() => {
        response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
        response.write(chunk({}, 'tool_calls'));
        response.end('data: [DONE]\n\n');
      });
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('t06-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t06-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const statuses = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses = [];
      for (const role of ['roadmap_generator', 'tutor', 'artifact_generator']) statuses.push((await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) })).status);
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const role of ['tutor', 'artifact_generator']) {
        const disclosure = disclosures.find((entry) => entry.role === role)!;
        statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, disclosureId: disclosure.disclosureId }) })).status);
      }
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(statuses).toEqual([201, 201, 201, 200, 200]);
    await page.getByLabel('Argomento').fill('Artefatti');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Prestazioni target per Artefatti' });
    await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
    const input = editor.getByLabel('Prestazione 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Artefatti' });
    await review.getByRole('button', { name: 'Genera roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista del percorso' });
    const activation = page.waitForResponse((response) => response.url().endsWith('/commands/activate_session'));
    await dialog.getByRole('button', { name: 'Studia questo nodo' }).click();
    expect((await activation).status()).toBe(200);
    // R13: «Studia questo nodo» opens the study view at once.
    await expect(dialog.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    await expect(dialog.getByText(/Sessione/)).toHaveCount(0);
    const response = await page.reload();
    expect(response?.headers()['content-security-policy']).not.toContain("'unsafe-eval'");
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self' 'nonce-");
    expect(response?.headers()['content-security-policy']).not.toMatch(/script-src[^;]*unsafe-inline/);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Sto preparando il diagramma…', { exact: true })).toBeVisible();
    await chat.getByLabel('Messaggio al Tutor').fill('Continuiamo mentre aspetto');
    await expect(chat.getByRole('button', { name: 'Invia', exact: true })).toBeEnabled();
    await chat.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(chat.getByText('Possiamo continuare a parlare.', { exact: true })).toBeVisible();
    await generationStarted.promise;
    release.resolve();
    // A generator job (cold child process included) is a server fact with job-sized duration: wait for it through the snapshot, then measure delivery to the DOM.
    const artifactStates = () => page.evaluate(async () => {
      const projects = await (await fetch('/api/projects')).json() as { projectId: string }[];
      const snapshot = await (await fetch(`/api/projects/${projects[0]!.projectId}`)).json() as { conversation?: { entries: { artifacts?: { type: string; status: string }[] }[] } };
      return snapshot.conversation?.entries.flatMap((entry) => entry.artifacts ?? []).map((artifact) => `${artifact.type}:${artifact.status}`) ?? [];
    });
    await expect.poll(artifactStates, { timeout: 30_000 }).toContain('diagram:ready');
    const image = chat.getByRole('img', { name: 'Il primario invia le scritture alla replica.' });
    await expect(image.locator('svg')).toBeVisible();
    await expect(image.locator('a, image, script, foreignObject')).toHaveCount(0);
    // The highlighted node takes the soft accent of the page (the stylesheet reaches the diagram under the real CSP), whatever its value.
    const softAccent = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent-soft)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    expect(softAccent).toMatch(/^rgb\(/);
    await expect(image.locator('.highlight rect')).toHaveCSS('fill', softAccent);
    await page.screenshot({ path: testInfo.outputPath('T06-desktop.png'), fullPage: true });
    await expect(chat.getByText('Controllato che funzioni, non che sia corretto', { exact: true })).toBeVisible();
    expect(await image.locator('..').locator('..').textContent()).toContain('Il percorso delle scritture.');
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(image).toBeVisible();
    const box = await image.boundingBox();
    expect(box!.width).toBeLessThanOrEqual(360);
    expect(await image.locator('svg').evaluate((element) => element.getBoundingClientRect().width)).toBeLessThanOrEqual(720);
    await chat.getByLabel('Messaggio al Tutor').fill('Mostra il confronto');
    await chat.getByRole('button', { name: 'Invia', exact: true }).click();
    await chartStarted.promise;
    await expect.poll(artifactStates, { timeout: 30_000 }).toContain('chart:ready');
    const chart = chat.getByRole('img', { name: 'B ha il doppio del valore di A.' });
    await expect(chart.locator('svg')).toBeVisible();
    await expect(chart.locator('a, image, script, foreignObject')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('T06-mobile.png'), fullPage: true });
    expect(browserErrors).toEqual([]);
  } finally {
    release.resolve();
    provider.closeAllConnections();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }
});
