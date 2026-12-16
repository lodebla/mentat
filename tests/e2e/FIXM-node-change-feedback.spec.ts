import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';
import { createDatabase } from '../../packages/db/src/index';

test('the expanded node shows why a node change was not applied', async ({ page }) => {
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
    await page.getByLabel('Email').fill('admin-fixm-feedback@example.test');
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
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-fixm-feedback@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-fixm-feedback@example.test', password: 'a-learner-r06-password' }) });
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
    const detail = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    // R13: «Studia questo nodo» opened the study view of the confirmed node. The focus panel lives in «Sessioni», behind the study view.
    await expect(detail.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    const focus = await page.evaluate(async () => {
      const projects = await (await fetch('/api/projects')).json();
      const snapshot = await (await fetch(`/api/projects/${projects[0].projectId}`)).json();
      return { projectId: snapshot.projectId as string, sessionId: snapshot.focus.activeSessionId as string };
    });
    await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect(detail).toHaveCount(0);
    await openTab(page, 'Sessioni');
    await expect(page.getByTestId(/^active-session-/)).toContainText('Sessione attiva sul nodo «Alfa».');
    await openTab(page, 'Roadmap');

    // A network failure while switching is explained inside the modal, which stays usable.
    await page.route('**/commands/activate_session', (route) => route.abort('failed'));
    await page.getByRole('button', { name: 'Beta: più avanti' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' }).click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('status')).toHaveText('Il cambio non è stato confermato. Riprova lo stesso comando.');
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' })).toBeEnabled();
    await page.unroute('**/commands/activate_session');

    // An unanswered exercise in the active session blocks the change: the reason is readable in the modal.
    const { pool } = createDatabase(process.env.DATABASE_URL);
    try {
      const item = {
        itemId: 'a1-choice', knowledgeTarget: 'a1', targetRevision: 1, memoryMeasurement: 'none',
        difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale risposta è corretta?',
        options: [{ id: 'right', text: 'Corretta', correct: true }, { id: 'wrong', text: 'Errata', correct: false }],
        estimatedDurationSeconds: 20, version: 1, status: 'validated',
      };
      await pool.query(
        `INSERT INTO exercise_administrations (id, account_id, project_id, session_id, item, target_id, target_revision, shown_at)
         SELECT gen_random_uuid(), account_id, id, $1, $2::jsonb, 'a1', 1, now() FROM projects WHERE id = $3`,
        [focus.sessionId, JSON.stringify(item), focus.projectId],
      );
    } finally {
      await pool.end();
    }
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' }).click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('status')).toHaveText('Rispondi all’esercizio aperto o scegli «Non lo so» prima di cambiare nodo.');
    expect(await page.evaluate(async (projectId) => (await (await fetch(`/api/projects/${projectId}`)).json()).focus.activeSessionId, focus.projectId)).toBe(focus.sessionId);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
