import { expect, test } from './support/audited-test';
import { countStreamFacts, explainAnswer, factCount, openStudy, startProvider } from './support/fixtb-study';
import { studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('la pausa da un’altra scheda chiude il richiamo nel Notebook anche senza GET del progetto', async ({ page }) => {
  const first = 'La primaria riceve la scrittura.';
  const provider = await startProvider((kind) => kind === 'tutor' ? explainAnswer(first) : undefined);
  try {
    await countStreamFacts(page);
    const chat = await openStudy(page, provider, { email: 'h09-pausa@example.test', topic: 'Repliche' });
    await expect(chat.getByRole('paragraph').filter({ hasText: first })).toBeVisible();
    const { projectId, url } = await studyProject(page);
    const other = await page.context().newPage();
    await other.goto(url);
    await expect(other.getByRole('paragraph').filter({ hasText: first })).toBeVisible();
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await page.getByTestId('notebook-tutor').click();
    const notebook = page.getByTestId('notebook-page');
    const input = notebook.getByLabel('Messaggio al Tutor');
    await expect(notebook.getByRole('paragraph').filter({ hasText: first })).toBeVisible();
    await input.fill('/recall');
    await input.press('Enter');
    const recall = page.getByRole('dialog', { name: 'Richiamo a memoria' });
    await recall.getByLabel('Cosa ricordi?', { exact: true }).fill('Scrivo prima sulla primaria.');
    await page.route(`**/api/projects/${projectId}`, (route) => route.request().method() === 'GET' ? route.abort() : route.continue());
    await other.getByRole('button', { name: 'Altre azioni della sessione' }).click();
    await other.getByRole('button', { name: 'Metti in pausa' }).click();
    await expect(other.getByTestId('session-closure')).toBeVisible();
    await expect.poll(() => factCount(page, 'session_ended')).toBeGreaterThan(0);
    await expect(recall).toHaveCount(0);
    await expect(input).toHaveCount(0);
    await expect(notebook.getByTestId('notebook-study-a')).toBeVisible();
  } finally { await provider.close(); }
});
