import type { ProjectSnapshot } from '../../packages/contract/src/index';
import { acceleration } from '../fixtures/lab';
import { expect, test } from './support/audited-test';
import { artifactAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la simulazione riparte dal valore salvato e non dalla prova in sola lettura', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'generator'
    ? { name: 'submit_artifact', args: { type: 'interactive', source: acceleration, semanticSummary: 'La forza cresce con la massa.' } }
    : artifactAnswer('Quanto vale la forza?', { type: 'interactive', goal: 'Mostra il legame tra massa e forza.' }));
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const chat = await openStudy(page, provider, { email: 'h09-massa@example.test', topic: 'Dinamica', generator: true });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const saved = async () => {
      const project = await (await page.request.get(`/api/projects/${projectId}`)).json() as ProjectSnapshot;
      return project.conversation?.entries.flatMap((entry) => entry.artifacts ?? []).find((a) => a.type === 'interactive');
    };
    const lab = chat.locator('iframe[title="Simulazione interattiva"]').contentFrame();
    const slider = lab.getByRole('slider', { name: 'Massa (kg)' });
    await expect(slider).toBeVisible({ timeout: 45_000 });
    await slider.press('ArrowRight');
    await expect.poll(saved).toMatchObject({ values: { massa: 3 } });
    const before = await saved();
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/recall');
    await editor.press('Enter');
    await page.getByRole('button', { name: 'Non ricordo', exact: true }).click();
    await page.getByRole('button', { name: 'Rileggi la chat' }).click();
    await expect(chat.getByText('Le scelte fatte qui non vengono salvate.')).toBeVisible();
    await slider.press('ArrowRight');
    await expect(lab.getByText('4 kg → 12 N')).toBeVisible();
    await chat.getByRole('button', { name: 'Chiudi il richiamo' }).click();
    await expect(lab.getByText('3 kg → 9 N')).toBeVisible();
    expect(await saved()).toEqual(before);
    await slider.press('ArrowLeft');
    await expect.poll(saved).toMatchObject({ values: { massa: 2 } });
  } finally { await provider.close(); }
});
