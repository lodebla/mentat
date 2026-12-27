import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('dopo la ricarica il rimando recupera la fonte della semplificazione nella pagina precedente', async ({ page }) => {
  const source = 'L’ingresso è gratuito salvo i giorni festivi.';
  const simple = 'Puoi entrare gratis salvo i giorni festivi.';
  let messages = 0;
  const provider = await startProvider((kind, request) => {
    if (kind !== 'tutor') return;
    if (tutorRequestContext(request).source === source) return { name: 'explain', args: { conceptId: 'a', message: simple } };
    messages += 1;
    return explainAnswer(messages === 1 ? source : `Altra informazione ${messages}.`);
  });
  try {
    const chat = await openStudy(page, provider, { email: 'pagine-h11@example.test', topic: 'Regole di ingresso' });
    await page.setViewportSize({ width: 390, height: 844 });
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const original = entries.filter({ has: page.getByText(source, { exact: true }) });
    await expect(original).toBeVisible();
    const entryId = await original.getAttribute('data-entry-id');
    expect(entryId).toBeTruthy();
    const editor = chat.getByLabel('Messaggio al Tutor');
    for (let n = 2; n <= 26; n += 1) {
      await editor.fill(`Domanda ${n}.`);
      await editor.press('Enter');
      await expect(entries.last()).toContainText(`Altra informazione ${n}.`);
    }
    await original.getByRole('button', { name: 'Riformula', exact: true }).focus();
    await page.keyboard.press('Enter');
    await original.getByRole('button', { name: 'più semplice', exact: true }).click();
    await expect(entries.last()).toContainText(simple);
    await reloadConversation(page);
    const link = chat.getByRole('button', { name: 'Vai all’originale' });
    await expect(link).toBeVisible();
    await expect(original).toHaveCount(0);
    await link.click();
    await expect(original).toBeFocused();
    await expect(original).toHaveAttribute('data-entry-id', entryId!);
    await expect(original).toBeInViewport();
  } finally { await provider.close(); }
});
