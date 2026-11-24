// R14: «Archivia» from the project list, with one informed confirmation; the project leaves the active views and stays readable in the archive area.
import { expect, test } from '@playwright/test';

test('archives a project with one informed confirmation and keeps it readable among the archived projects', async ({ page }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Missing bootstrap token.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('r14-archive@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-r14-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('Progetto da archiviare R14');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Come si archivia un progetto.');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Ritrovarlo fra gli archiviati.');
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === '/api/projects' && item.request().method() === 'POST');
  await page.getByTestId('create-project').click();
  const receipt = await (await response).json() as { projectId: string };
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${receipt.projectId}`)).json() as { status: string }).status, { timeout: 30_000 }).toBe('ready');
  const project = page.getByRole('listitem').filter({ hasText: 'Progetto da archiviare R14' });
  await expect(project).toContainText('Pronto');

  // One action, one confirmation that says what is kept and what stops; «Annulla» changes nothing.
  const archiving = project.getByRole('region', { name: 'Archiviazione di Progetto da archiviare R14' });
  await archiving.getByRole('button', { name: 'Archivia' }).click();
  const confirmation = archiving.getByRole('dialog', { name: 'Conferma l’archiviazione di Progetto da archiviare R14' });
  await expect(confirmation).toContainText('senza cancellare nulla');
  await expect(confirmation).toContainText('risposte');
  await expect(confirmation).toContainText('non riceve più nuove attività');
  await expect(confirmation).toContainText('cancellare definitivamente sono azioni distinte');
  await expect(confirmation).not.toContainText('Elimina definitivamente');
  await confirmation.getByRole('button', { name: 'Annulla' }).click();
  expect((await (await page.request.get('/api/projects')).json() as { projectId: string }[]).map(({ projectId }) => projectId)).toContain(receipt.projectId);

  await archiving.getByRole('button', { name: 'Archivia' }).click();
  await confirmation.getByRole('button', { name: 'Archivia' }).click();
  await expect.poll(async () => (await (await page.request.get('/api/projects')).json() as { projectId: string }[]).map(({ projectId }) => projectId), { timeout: 30_000 })
    .not.toContain(receipt.projectId);
  await expect(project).toHaveCount(0);
  await expect(page.getByText('Il progetto è stato archiviato: lo trovi in «Progetti archiviati».')).toBeVisible();

  // The archive area keeps it readable, without any action to start new activity.
  const archive = page.getByRole('region', { name: 'Progetti in archivio' });
  await archive.getByRole('button', { name: 'Mostra i progetti archiviati' }).click();
  const archived = archive.getByRole('listitem').filter({ hasText: 'Progetto da archiviare R14' });
  await expect(archived).toContainText('archiviato il');
  await archived.getByRole('button', { name: 'Consulta' }).click();
  const view = archive.getByRole('article', { name: 'Archivio di Progetto da archiviare R14' });
  await expect(view).toContainText('non riceve nuove attività');
  await expect(view.getByRole('region', { name: 'Storico archiviato' })).toBeVisible();
  await expect(view.getByRole('button')).toHaveCount(0);

  // After a reload the project is still out of the active list and still in the archive.
  await page.reload();
  await expect(page.getByRole('listitem').filter({ hasText: 'Progetto da archiviare R14' })).toHaveCount(0);
  await page.getByRole('region', { name: 'Progetti in archivio' }).getByRole('button', { name: 'Mostra i progetti archiviati' }).click();
  await expect(page.getByRole('region', { name: 'Progetti in archivio' }).getByRole('listitem').filter({ hasText: 'Progetto da archiviare R14' })).toBeVisible();
});
