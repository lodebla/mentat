import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';

test('the learner reviews, changes and recovers target performances', async ({ page }) => {
  const provider = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'proposal', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_performances', arguments: JSON.stringify({ performances: ['Spiegare una join', 'Scrivere una query con join'] }) } }] }, finish_reason: null }] })}\n\n`);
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
    await page.getByLabel('Email').fill('browser-r04@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-r04-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      return [credentialResponse.status, model.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201]);
    await page.getByLabel('Argomento').fill('SQL');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join.');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Interrogare i dati.');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per SQL' });
    // The proposals arrive by themselves, already selected: there is nothing to ask for.
    await expect(editor.getByLabel('Competenza 1')).toHaveValue('Spiegare una join', { timeout: 30_000 });
    await expect(editor.getByLabel('Competenza 2')).toHaveValue('Scrivere una query con join');
    // Asked again with the initial experience, the untouched proposals give way to the new ones.
    const firstProposal = (await editor.getByLabel('Competenza 1').getAttribute('data-testid'))!;
    await editor.getByLabel('Esperienza iniziale (facoltativa)').fill('Conosco SELECT.');
    await editor.getByRole('button', { name: 'Chiedi nuove proposte' }).click();
    await expect(editor.getByLabel('Competenza 1')).not.toHaveAttribute('data-testid', firstProposal);
    await expect(editor.getByLabel('Competenza 1')).toHaveValue('Spiegare una join');
    await editor.getByRole('button', { name: 'Rimuovi competenza 2' }).click();
    await editor.getByRole('button', { name: 'Rimuovi competenza 1' }).click();
    const offered = editor.getByRole('button', { name: 'Aggiungi questa competenza' });
    const previous = await offered.first().getAttribute('data-testid');
    await editor.getByRole('button', { name: 'Chiedi nuove proposte' }).click();
    await expect(offered.first()).not.toHaveAttribute('data-testid', previous!);
    await expect(offered).toHaveCount(2);
    await page.reload();
    await expect(editor.getByRole('button', { name: 'Conferma competenze' })).toBeDisabled();
    await expect(editor.getByLabel('Competenza 1')).toHaveCount(0);
    await offered.first().click();
    await offered.first().click();
    await editor.getByLabel('Competenza 1').fill('   ');
    await expect(editor.getByRole('button', { name: 'Conferma competenze' })).toBeDisabled();
    await editor.getByLabel('Competenza 1').fill('Spiegare una join esterna');
    // A proposal taken off the list stays offered under it.
    await editor.getByRole('button', { name: 'Rimuovi competenza 2' }).click();
    await expect(editor.getByRole('button', { name: 'Aggiungi questa competenza' })).toHaveCount(1);
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    await editor.getByLabel('Competenza 2').fill('Leggere un piano SQL');
    await editor.getByRole('button', { name: 'Rimuovi competenza 2' }).click();
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    await expect(page.getByText('Competenze confermate.')).toBeVisible();
    await page.reload();
    // Confirmed, the step is a short list; its editor opens again on request.
    await expect(editor.getByRole('list', { name: 'Competenze confermate' })).toHaveText('Spiegare una join esterna');
    await editor.getByRole('button', { name: 'Modifica competenze' }).click();
    await expect(editor.getByLabel('Competenza 1')).toHaveValue('Spiegare una join esterna');
  } finally { await new Promise<void>((resolve) => provider.close(() => resolve())); }
});
