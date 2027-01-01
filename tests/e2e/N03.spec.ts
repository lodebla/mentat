import type { Notebook, NotebookChange } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test('la coppia scelta resta visibile dopo ricarica, scambio, ritaglio e ritorno dallo storico', async ({ page }) => {
  const line = 'Chiudi la valvola.';
  let turns = 0;
  const provider = await startProvider(() => explainAnswer(++turns === 1 ? `Linea A: ${line} Linea B: ${line}` : 'Nuova sessione.'));
  try {
    const chat = await openStudy(page, provider, { email: 'ritorno@example.test', topic: 'Taratura' });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const root = `/api/projects/${projectId}`;
    const command = async (change: NotebookChange) => {
      const response = await page.request.post(`${root}/commands/update_notebook`, { data: { commandId: newCommandId(), change } });
      expect(response.status()).toBe(200);
    };
    const control = (key: string) => page.getByTestId(`notebook-${key}`);
    const entry = chat.locator('[data-entry-id][data-author="tutor"]').filter({ hasText: 'Linea B' });
    const tutorEntryId = (await entry.getAttribute('data-entry-id'))!;
    const clip = { action: 'append', tutorEntryId, markdown: `> ${line}\n\n— Tutor` } as const;
    const filler = 'A pressione nulla si può smontare il manometro. Verifica prima il rubinetto di scarico.\n\n'.repeat(22);
    await command(clip);
    await command({ action: 'append', markdown: filler });
    await command(clip);
    await command({ action: 'append', markdown: filler });
    const { links } = await (await page.request.get(`${root}/notebook`)).json() as Notebook;
    const [a, b] = links;
    expect(a!.start).toBeLessThan(b!.start);
    const reader = control('reader-text');
    const current = page.locator('.nb-chat .notebook-citation[aria-current="location"]');
    const highlight = control('page').locator('[data-kind="focus"]').first();
    const samePlace = async (index: number) => {
      await expect(highlight).toBeInViewport();
      // Checking just the quote or a painted rectangle would also pass on the other occurrence.
      const block = reader.locator('.nr-block').filter({ hasText: line }).nth(index);
      await expect.poll(() => block.evaluate((paragraph) => {
        const range = document.createRange();
        range.selectNodeContents(paragraph.querySelector('[data-o]')!);
        const line = range.getClientRects()[0]!;
        const box = paragraph.closest('.notebook-reader')!.querySelector('[data-kind="focus"]')?.getBoundingClientRect();
        return box ? Math.max(Math.abs(line.y - box.y), Math.abs(line.x - box.x)) : Infinity;
      })).toBeLessThan(2);
    };
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await control(`passage-${tutorEntryId}-${b!.start}`).click();
    await samePlace(1);
    await command({ action: 'append', markdown: 'Operazione conclusa.' });
    await expect(reader).toContainText('Operazione conclusa.');
    await page.reload();
    await expect(reader).toContainText('Operazione conclusa.');
    await expect(control('page')).not.toContainText('versione precedente');
    await samePlace(1);
    await control('tutor').press('Enter');
    await expect(current).toHaveAttribute('href', `#project-${projectId}-notebook/r/${b!.linkId}`);
    await expect(current).toBeInViewport();
    await page.reload();
    await expect(current).toBeInViewport();
    await control('swap').press('Enter');
    await expect(control('swap')).toBeFocused();
    await samePlace(1);
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(control('resize')).toHaveAttribute('aria-orientation', 'horizontal');
    await samePlace(1);
    await control(`citation-${tutorEntryId}-clip-0`).click();
    await expect(current).toHaveAttribute('href', `#project-${projectId}-notebook/r/${a!.linkId}`);
    await samePlace(0);
    await page.goBack();
    await expect(current).toHaveAttribute('href', `#project-${projectId}-notebook/r/${b!.linkId}`);
    await samePlace(1);
    const address = page.url();
    await page.goto(`/#project-${projectId}-sessioni`);
    await page.getByTestId(`new-chat-${projectId}`).click();
    await expect.poll(async () => (await (await page.request.get(root)).json()).conversation?.entries.at(-1)?.text).toBe('Nuova sessione.');
    const blocked = '**/conversation?sessionId=*';
    await page.route(blocked, (route) => route.abort('failed'));
    await page.goto(address);
    const history = page.getByRole('region', { name: 'Messaggio nella conversazione originale' });
    await expect(history.getByRole('alert')).toBeVisible();
    await page.unroute(blocked);
    await history.getByRole('button', { name: 'Riprova' }).click();
    await expect(history.locator('[data-notebook-target]')).toHaveAttribute('data-entry-id', tutorEntryId);
    await control('tutor').click();
    await control('tutor').click();
    await expect(history.locator('[data-notebook-target]')).toBeInViewport();
    await control('return-chat').click();
    await expect(chat).toContainText('Nuova sessione.');
    // Let the reader measure the second occurrence during a slow opening, then finish the dialog motion.
    await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '.notebook-page[open] { animation-play-state: paused !important; animation-delay: -28ms !important; }';
      document.head.append(style);
    }));
    await page.reload();
    await expect(chat).toContainText('Nuova sessione.');
    await expect(current).toHaveCount(0);
    await expect(highlight).toBeInViewport();
    await control('page').evaluate((dialog) => dialog.getAnimations().forEach((animation) => animation.finish()));
    await samePlace(1);
    expect(turns).toBe(2);
  } finally { await provider.close(); }
});
