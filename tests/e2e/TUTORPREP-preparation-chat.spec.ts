import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

// TUTORPREP: on the preparation screen the learner writes to the Tutor and sees the message and the answer without a reload; the cards
// keep their commands, and after the approval the preparation messages stay readable at the top of the study conversation.
test('writes to the Tutor while the project is in preparation and reads the conversation after the approval', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorTools: string[][] = [];
  const answer = 'Join viene prima perché Subquery la usa. Guarda la mappa e, se ti torna, approva la roadmap.';
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools?: { function: { name: string } }[] };
      const names = (input.tools ?? []).map((tool) => tool.function.name);
      let name: string;
      let args: unknown;
      if (names.includes('explain')) {
        tutorTools.push(names);
        name = 'explain';
        args = { conceptId: 'preparazione', intent: 'Indicare il passo', presentation: { message: answer } };
      } else if (names[0] === 'propose_roadmap') {
        name = 'propose_roadmap';
        args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Riconoscere le subquery', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }] };
      } else { response.writeHead(500, { 'content-type': 'application/json' }); response.end('{"error":"unavailable"}'); return; }
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'tutorprep', object: 'chat.completion.chunk', created: 1, model: 'tutorprep', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
      response.write(chunk({}, 'tool_calls'));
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
    await page.getByLabel('Email').fill('tutorprep-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-tutorprep-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses: number[] = [];
      for (const role of ['roadmap_generator', 'tutor']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toEqual([201, 201]);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL preparazione', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');

    await openOnlyProject(page);
    const preparation = page.getByRole('region', { name: 'Conversazione della preparazione' });
    await expect(preparation).toBeVisible();
    const sent: string[] = [];
    page.context().on('request', (r) => {
      if (r.url().endsWith('/commands/send_preparation_message')) sent.push(r.postDataJSON().text);
    });
    const composer = preparation.getByLabel('Messaggio al Tutor');
    await composer.fill('/verify tema privato');
    await composer.press('Enter');
    await expect(composer).toHaveValue('/verify tema privato');
    await expect(preparation.getByRole('alert')).toContainText('studio');
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByTestId('workspace-tab-notebook').click();
    const notebook = other.getByTestId('notebook-page');
    await notebook.getByTestId('notebook-tutor').click();
    const draft = notebook.getByLabel('Messaggio al Tutor');
    await draft.fill('/verify tema\nseconda riga');
    await expect(notebook.getByTestId('preparation-send')).toBeDisabled();
    await expect(notebook.getByRole('alert')).toContainText('studio');
    await draft.fill('/verify/appunti');
    await expect(notebook.getByTestId('preparation-send')).toBeEnabled();
    await other.close();
    expect(sent).toEqual([]);
    const question = 'Perché Join viene prima?';
    await composer.fill(question);
    await page.reload();
    await expect(composer).toHaveValue(question);

    // A second question typed during the failed request must not replace the first or be submitted with its retry.
    const next = 'Cosa devo sapere sulle sottoquery?';
    const held = Promise.withResolvers<void>();
    const attempts: string[] = [];
    await page.route('**/commands/send_preparation_message', async (route) => {
      attempts.push((route.request().postDataJSON() as { commandId: string }).commandId);
      if (attempts.length > 1) return route.continue();
      await held.promise;
      await route.abort('failed');
    });
    await preparation.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(composer).toHaveValue('');
    await composer.fill(next);
    held.resolve();
    await expect(preparation.getByRole('alert')).toContainText('non è stato inviato');
    await expect(composer).toHaveValue(next);
    await preparation.getByRole('button', { name: `Reinvia il messaggio: ${question}` }).click();
    // The message and the answer arrive through the live stream: no reload.
    await expect(preparation.getByText('Perché Join viene prima?', { exact: true })).toBeVisible();
    await expect(preparation.getByText(answer, { exact: true })).toBeVisible();
    await expect(composer).toHaveValue(next);
    await expect(preparation.getByRole('list', { name: 'Messaggi non inviati' })).toHaveCount(0);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    expect(tutorTools).toEqual([['explain']]);
    // Nothing happened from the text: the roadmap still waits for the learner's approval.
    expect((await client.getProject(projectId)).roadmap?.status).toBe('proposed');

    // «Oggi» points at :studio even during preparation. This tab never reloads: it must open the conversation
    // when the approval makes the study view available, not mount a hidden chat under «Studia ora».
    const fromHome = await page.context().newPage();
    await fromHome.goto('/');
    await fromHome.getByTestId(`home-project-${projectId}`).click();
    await expect(fromHome.getByLabel('Messaggio al Tutor')).toBeEditable();
    await expect(fromHome).toHaveURL(/:studio$/);

    // The cards keep their commands: the approval is the card's button.
    await page.getByTestId(`roadmap-approve-${projectId}`).click();
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('approved');
    await expect(preparation).toHaveCount(0);
    const opened = fromHome.getByRole('region', { name: 'Conversazione di studio' });
    await expect(opened.getByText(answer, { exact: true })).toBeVisible();
    await expect(opened.getByTestId('study-start-node-joins')).toBeVisible();
    await fromHome.close();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const study = page.getByRole('region', { name: 'Conversazione di studio' });
    const history = study.getByRole('region', { name: 'Conversazione della preparazione' });
    await expect(history.getByText('Perché Join viene prima?', { exact: true })).toBeVisible();
    await expect(history.getByText(answer, { exact: true })).toBeVisible();
    await expect(history.getByText('Fine della preparazione · roadmap approvata')).toBeVisible();
    await expect(history.getByLabel('Messaggio al Tutor')).toHaveCount(0);
    await expect(history.getByText(next)).toHaveCount(0);
    expect(await page.evaluate((value) => Object.values(sessionStorage).includes(value), next)).toBe(false);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
