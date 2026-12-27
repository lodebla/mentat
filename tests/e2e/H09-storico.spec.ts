import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la chat segue il diagramma, poi puoi rileggerla da tastiera senza salvare brani', async ({ page }) => {
  const first = 'La forza dipende dalla massa e dall’accelerazione.';
  const message = [first, ...Array.from({ length: 20 }, (_, i) => `Con una massa di ${i + 1} kg, calcola la forza.`)].join('\n\n');
  const ready = Promise.withResolvers<void>();
  const summary = 'Dalla massa e dall’accelerazione alla forza';
  const provider = await startProvider((kind) => kind === 'generator'
    ? { name: 'submit_artifact', args: { type: 'diagram', source: 'flowchart TD\n  Massa --> Forza\n  Accelerazione --> Forza', semanticSummary: summary }, hold: ready.promise }
    : { name: 'explain', args: { conceptId: 'a', intent: 'Presentare la forza', presentation: { message, artifacts: [{ type: 'diagram', goal: summary }] } } });
  try {
    await page.setViewportSize({ width: 1300, height: 720 });
    const chat = await openStudy(page, provider, { email: 'h09-storico@example.test', topic: 'Forza e massa', generator: true });
    const excerpt = chat.getByText(first, { exact: true });
    await expect(excerpt).toBeVisible();
    const distance = () => chat.locator('.tutor-scroll').evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
    await expect.poll(distance).toBeLessThan(2);
    await expect(excerpt).not.toBeInViewport();
    ready.resolve();
    const diagram = chat.getByRole('img', { name: summary });
    await expect(diagram).toBeVisible();
    await expect.poll(distance).toBeLessThan(2);
    await expect(diagram).toBeInViewport();

    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/recall');
    await editor.press('Enter');
    await page.getByRole('button', { name: 'Non ricordo', exact: true }).click();
    await page.getByRole('button', { name: 'Rileggi la chat' }).click();
    const history = chat.getByRole('region', { name: 'Messaggi da rileggere' });
    await expect(history.getByRole('button', { name: 'Segnala', exact: true })).toHaveCount(0);
    await history.press('Home');
    await expect(excerpt).toBeInViewport();
    const clip = page.getByRole('button', { name: 'Salva in Appunti', exact: true });
    await excerpt.selectText();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(first);
    await expect(clip).toHaveCount(0);
    await chat.getByRole('button', { name: 'Chiudi il richiamo' }).click();
    await expect(editor).toBeFocused();
    await excerpt.selectText();
    await expect(clip).toBeVisible();
  } finally {
    ready.resolve();
    await provider.close();
  }
});
