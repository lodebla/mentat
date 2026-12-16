import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';

test('moves a slider and a menu with the keyboard, recomputes the chart in the browser without calling the model, and restores the values after a reload', async ({ page }, testInfo) => {
  let performanceId = '';
  const calls = { tutor: 0, generator: 0, roadmap: 0 };
  const release = Promise.withResolvers<void>();
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => { browserErrors.push(error.message); });
  const chart = {
    type: 'interactive_chart',
    source: JSON.stringify({
      params: [
        { name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } },
        { name: 'modo', value: 'lineare', bind: { input: 'select', options: ['lineare', 'doppia'] } },
      ],
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
      transform: [{ calculate: 'datum.x * carico * (modo == "lineare" ? 1 : 2)', as: 'ritardo' }],
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 40] } } },
    }),
    semanticSummary: 'Il ritardo cresce con il carico e raddoppia nella modo doppia.',
  };
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const generator = payload.tools.some((tool) => tool.function.name === 'submit_artifact');
      const tutor = payload.tools.some((tool) => tool.function.name === 'explain');
      if (generator) calls.generator++; else if (tutor) calls.tutor++; else calls.roadmap++;
      const name = generator ? 'submit_artifact' : tutor ? 'artifact' : 'propose_roadmap';
      const args = generator ? chart
        : tutor ? { conceptId: 'a', intent: 'Esplorare', presentation: { message: 'Muovi i controlli e guarda il ritardo.' }, artifact: { type: 'interactive_chart', goal: 'Mostrare come il ritardo dipende dal carico' } }
          : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] };
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      // The generator answers only when the page shows the placeholder, so the wait is observable and not a sleep.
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
    await page.getByLabel('Email').fill('t08-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t08-browser-password');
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
    await page.getByLabel('Argomento').fill('Grafici');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Grafici' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Grafici' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
    const activation = page.waitForResponse((response) => response.url().endsWith('/commands/activate_session'));
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    expect((await activation).status()).toBe(200);
    // R13: «Studia questo nodo» opens the study view at once.
    await expect(dialog.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    await expect(dialog.getByText(/Sessione/)).toHaveCount(0);
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });

    await expect(chat.getByText('Muovi i controlli e guarda il ritardo.', { exact: true })).toBeVisible();
    await expect(chat.getByText('Sto preparando il grafico interattivo…', { exact: true })).toBeVisible();
    release.resolve();
    // The generator job (cold child process included) is a server fact with job-sized duration: wait for it through the snapshot, then measure delivery to the DOM.
    await expect.poll(() => page.evaluate(async () => {
      const projects = await (await fetch('/api/projects')).json() as { projectId: string }[];
      const snapshot = await (await fetch(`/api/projects/${projects[0]!.projectId}`)).json() as { conversation?: { entries: { artifacts?: { type: string; status: string }[] }[] } };
      return snapshot.conversation?.entries.flatMap((entry) => entry.artifacts ?? []).map((artifact) => `${artifact.type}:${artifact.status}`) ?? [];
    }), { timeout: 30_000 }).toContain('interactive_chart:ready');
    const figure = chat.getByRole('figure', { name: chart.semanticSummary });
    const drawing = figure.getByRole('img', { name: /Il ritardo cresce con il carico/ });
    const slider = figure.getByRole('slider', { name: /^carico/ });
    const select = figure.getByRole('combobox', { name: 'modo' });
    const line = drawing.locator('.mark-line path');
    await expect(drawing.locator('svg')).toBeVisible();
    await expect(slider).toHaveValue('2');
    await expect(select).toHaveValue('0');
    // The sample was run before publishing; only that claim is shown.
    await expect(figure.getByText('Supera il campione deterministico di 7 stati: controllato che funzioni, non che sia corretto', { exact: true })).toBeVisible();
    await expect(drawing).toHaveAccessibleName(/carico: 2, modo: lineare/);
    const initialLine = await line.getAttribute('d');

    // Local recomputation: no request to the model is made while the controls move.
    const callsBefore = { ...calls };
    const saved5 = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"carico":5') === true);
    await slider.focus();
    await page.keyboard.press('End');
    await expect(slider).toHaveValue('5');
    await expect(figure.getByText('carico: 5', { exact: true })).toBeVisible();
    await expect.poll(async () => line.getAttribute('d')).not.toBe(initialLine);
    await expect(drawing).toHaveAccessibleName(/carico: 5/);
    const lineAtFive = (await line.getAttribute('d'))!;
    expect((await saved5).status()).toBe(200);

    const savedDouble = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"modo":"doppia"') === true);
    await select.focus();
    await page.keyboard.press('ArrowDown');
    await expect(select).toHaveValue('1');
    await expect.poll(async () => line.getAttribute('d')).not.toBe(lineAtFive);
    expect((await savedDouble).status()).toBe(200);
    const doubled = (await line.getAttribute('d'))!;
    expect(calls).toEqual(callsBefore);
    await page.screenshot({ path: testInfo.outputPath('T08-desktop.png'), fullPage: true });

    // The values come back from the latest ArtifactEvent after a reload, without new calls to the generator.
    await reloadConversation(page);
    const reloaded = page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('figure', { name: chart.semanticSummary });
    await expect(reloaded.getByRole('slider', { name: /^carico/ })).toHaveValue('5');
    await expect(reloaded.getByRole('combobox', { name: 'modo' })).toHaveValue('1');
    await expect.poll(async () => reloaded.locator('.mark-line path').getAttribute('d')).toBe(doubled);
    expect(calls.generator).toBe(1);
    expect(calls.tutor).toBe(1);

    await page.setViewportSize({ width: 360, height: 800 });
    expect((await reloaded.boundingBox())!.width).toBeLessThanOrEqual(360);
    await expect(reloaded.getByRole('slider', { name: /^carico/ })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('T08-mobile.png'), fullPage: true });
    expect(browserErrors).toEqual([]);
  } finally {
    release.resolve();
    provider.closeAllConnections();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }
});
