import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { admitOpen, teach } from '../fixtures/adaptive';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../../packages/testing/src/index';

test('dopo «In parte» la prova chiede solo il punto che manca e conserva gli altri', async ({ page, context }) => {
  const request = 'di’ per quanto resta occupata';
  const provider = await startProvider(() => teach('La stampante serve un lavoro per volta.'), {
    reviewer: (body) => ({ name: 'submit_verdict', args: { misconceptions: [], flags: [], criteria: body.includes('Fino alla fine')
      ? [{ id: 'durata', met: true, quote: 'Fino alla fine' }]
      : [{ id: 'risorsa', met: true, quote: 'la stampante' }, { id: 'durata', met: false, quote: null, request }, { id: 'attesa', met: false, quote: null, request: null }] } }),
  });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const email = 'mancante@example.test';
    await openStudy(page, provider, { email, topic: 'Risorse contese' });
    const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(url, { ...init, headers });
    } });
    const endpointCredentialId = (await client.getInstanceCredentials()).find((c) => c.kind === 'provider_endpoint')!.credentialId;
    await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local',
      model: 'browser-model', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    for (const { role, disclosureId } of await client.getProviderDisclosures()) {
      if (role === 'reviewer') await client.acknowledgeProviderDisclosure({ role, disclosureId });
    }
    const projectId = (await pool.query(`SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email=$1`, [email])).rows[0].id as string;
    await tutorTurnDone(client, projectId, 20_000);
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 'a1', at: new Date('2026-01-02T03:00:00.000Z') });
    await admitOpen(pool, projectId, 'a1', `Nomina la risorsa contesa e ${request}.`, [
      { id: 'risorsa', text: 'Nomina la stampante' }, { id: 'durata', text: 'Indica la durata dell’occupazione' }, { id: 'attesa', text: 'Dice chi aspetta chi' }]);

    async function reply(text: string) {
      const panel = page.getByTestId('exercise-panel').last();
      await panel.getByLabel('Risposta', { exact: true }).fill(text);
      await panel.getByTestId('exercise-submit').click();
      await panel.getByTestId('exercise-difficulty-effortful').click();
      await expect(panel.getByTestId('exercise-result')).toBeVisible();
      return panel;
    }
    await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 15_000);
    await expect(page.getByTestId('exercise-completes')).toHaveCount(0);
    const first = await reply('La risorsa è la stampante.');
    await expect(first.getByRole('heading', { name: 'In parte', exact: true })).toBeVisible();
    await expect(first.getByTestId('exercise-criterion-attesa')).toContainText('Non richiesto dalla domanda, non conta');
    await tutorTurnDone(client, projectId, 20_000);

    await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 15_000);
    const missing = page.getByTestId('exercise-completes');
    await expect(missing).toContainText('Ti manca solo questo punto:');
    await expect(missing).toContainText(request);
    await expect(missing).toContainText('L’altro punto resta valido: non ripeterlo.');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await missing.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const second = await reply('Fino alla fine della stampa.');
    await expect(second.getByRole('heading', { name: 'Corretta', exact: true })).toBeVisible();
    await expect(second.getByTestId('exercise-criterion-risorsa')).toContainText('Già superato');
    await expect(second.getByTestId('exercise-criterion-durata')).toContainText('Fino alla fine');
  } finally { await pool.end(); await provider.close(); }
});
