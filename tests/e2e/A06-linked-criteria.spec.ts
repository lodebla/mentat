import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { admit, teach } from '../fixtures/adaptive';
import { createDatabase, reviewTargetLinks } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../../packages/testing/src/index';

test('una risposta parziale distingue i criteri e la contestazione li ritira anche dalla scheda aperta', async ({ page, context }) => {
  const formula = 'Ricordare la formula per l’area';
  const application = 'Disporre le piastrelle in due quadrati';
  const provider = await startProvider(() => teach('Contiamo le piastrelle.'), {
    targetStatements: ['Suddividere la superficie', formula, application],
    reviewer: () => ({ name: 'submit_verdict', args: {
      criteria: [{ id: 'tile', met: false, quote: null }, { id: 'area', met: true, quote: 'lato per lato' }], misconceptions: [], flags: [],
    } }),
  });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const email = 'criteri@example.test';
    const chat = await openStudy(page, provider, { email, topic: 'Misure quotidiane' });
    await expect(chat.getByText('Contiamo le piastrelle.')).toBeVisible();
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
    const { projectId, accountId } = (await pool.query(`SELECT p.id AS "projectId", p.account_id AS "accountId"
      FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email=$1`, [email])).rows[0];
    await pool.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal,'{targets,0,requiredLevel}','3'::jsonb)
      WHERE project_id=$1 AND status='approved'`, [projectId]);
    // A suggested prediction counts only once the learner makes one: this result follows another strategy.
    await tutorTurnDone(client, projectId, 20_000);
    await pool.query("UPDATE study_guidance SET technique='retrieval' WHERE project_id=$1", [projectId]);
    const workId = await admit(pool, projectId, 'a1', 'open');
    const scope = { projectId, accountId, now: new Date('2026-01-02T03:04:05.000Z') };
    const direct = { workId, targetRevision: '1', verified: true as const };
    await reviewTargetLinks(pool, { ...scope, check: { ...direct, targetId: 'a2', criterionId: 'area', level: 2 } });
    await reviewTargetLinks(pool, { ...scope, check: { ...direct, targetId: 'a3', criterionId: 'tile', level: 3 } });
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 'a1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
    await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 15_000);
    const panel = page.getByTestId('exercise-panel').last();
    await panel.getByLabel('Risposta', { exact: true }).fill('Calcolo l’area con lato per lato. Non so come proseguire.');
    await panel.getByTestId('exercise-submit').click();
    await panel.getByTestId('exercise-difficulty-effortful').click();
    await expect(panel.getByTestId('exercise-result')).toBeVisible();
    await tutorTurnDone(client, projectId, 20_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    const dialog = page.getByRole('dialog', { name: 'Metodo di studio' });
    const minutes = dialog.getByLabel('Tempo per sessione');
    await minutes.selectOption('30');
    await dialog.getByText('Risultati e sicurezza', { exact: true }).click();
    const transfer = dialog.getByRole('region', { name: 'Problemi nuovi su questo argomento' });
    await expect(transfer).toContainText('Risolti al primo incontro: 0 su 1.');
    await expect(transfer).toContainText('Risposte parziali: 1.');
    await expect(dialog.getByText(/nessun richiamo a distanza/)).toBeVisible();
    expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const summary = dialog.getByText('Memoria e collegamenti', { exact: true });
    await summary.click();
    await expect(dialog.getByRole('heading', { name: /Suddividere la superficie.*Parziale/ })).toBeVisible();
    const rows = dialog.getByRole('listitem');
    await expect(rows.filter({ hasText: formula })).toContainText('Dimostrato · Richiamo');
    await expect(rows.filter({ hasText: application })).toContainText('Da riprovare · Applicazione');
    const other = await context.newPage();
    await other.goto(page.url());
    const original = other.getByTestId('exercise-panel').last();
    await original.getByRole('button', { name: 'Contesta il voto' }).click();
    await original.getByRole('button', { name: 'Invia contestazione' }).click();
    await expect(original.getByText(/Contestato: non conta nelle stime/)).toBeVisible();
    await other.close();
    await expect(dialog.getByText(/Nessun collegamento attivo/)).toBeVisible();
    await expect(transfer).toContainText('Non ci sono ancora risultati su problemi nuovi.');
    await expect(transfer).not.toContainText('Risposte parziali');
    await expect(dialog).not.toContainText(formula);
    await expect(dialog).not.toContainText(application);
    await expect(minutes).toHaveValue('30');
    await expect(summary).toBeFocused();
  } finally { await provider.close(); await pool.end(); }
});
