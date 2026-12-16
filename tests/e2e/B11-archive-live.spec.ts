import { expect, test } from './support/audited-test';
import { newCommandId } from '../../packages/sdk/src/index';

test('an already open dashboard removes an archived project', async ({ page }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Missing bootstrap token.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('archive-live@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-archive-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('Archivio in diretta');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Come archiviare un progetto.');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Riconoscere un progetto archiviato.');
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === '/api/projects' && item.request().method() === 'POST');
  await page.getByTestId('create-project').click();
  const receipt = await (await response).json() as { projectId: string };
  const project = page.getByTestId(`project-workspace-${receipt.projectId}`);
  await expect(project).toContainText('In preparazione');
  const archive = await page.request.post(`/api/projects/${receipt.projectId}/commands/archive`, {
    data: { commandId: newCommandId() },
  });
  expect(archive.status()).toBe(200);
  await expect(project).toHaveCount(0);
});
