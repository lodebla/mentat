import type { Page } from '@playwright/test';
import { doublePlan } from '../fixtures/coding';
import { test, expect } from './support/audited-test';
import { artifactAnswer, openStudy, startProvider } from './support/fixtb-study';

const saveRoute = '**/commands/save_code_workspace';
const original = doublePlan.files[0]!.content;
const mine = 'module.exports = n => n * 2;';
const theirs = 'module.exports = n => n + n;';

async function openEditor(page: Page) {
  await page.getByTestId('open-code').click();
  const dialog = page.getByRole('dialog', { name: 'Esercizio di codice' });
  const control = (name: string) => dialog.getByTestId(`code-${name}`);
  const source = control('editor-source');
  await expect(source).toBeVisible();
  const save = async (value: string) => {
    await source.fill(value);
    await control('save').click();
    await expect(control('status')).toHaveText('Salvato');
  };
  const reset = async () => {
    await control('reset').click();
    await control('accept').click();
  };
  return { dialog, control, source, save, reset };
}

test('protegge il tentativo quando manca una conferma o un’altra scheda salva nel frattempo', async ({ page, context }) => {
  const provider = await startProvider(() => artifactAnswer('Prova.', doublePlan));
  try {
    await openStudy(page, provider, { email: 'ripristino@example.test', topic: 'Ripristino' });
    const { control, save, reset, source, dialog } = await openEditor(page);

    // Editing again revokes an earlier destructive choice, even before the first save.
    await source.fill(theirs);
    await control('editor-restore').click();
    await source.fill(mine);
    await expect(control('editor-confirm')).toHaveCount(0);
    await control('save').click();
    await expect(control('status')).toHaveText('Salvato');

    // Reset committed, but its acknowledgement was lost. Retrying must use the same receipt.
    const requests: string[] = [];
    await page.route(saveRoute, async (route) => {
      requests.push(route.request().postDataJSON().commandId);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      if (requests.length === 1) return route.abort();
      await route.fulfill({ response });
    }, { times: 2 });
    await reset();
    await expect(dialog.getByRole('alert')).toContainText('ripristino');
    await expect(control('status')).not.toHaveText('Salvato');
    await expect(source).toHaveValue(mine);
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('alertdialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await control('reload').click();
    await dialog.getByRole('button', { name: 'Annulla' }).click();
    await expect(source).toHaveValue(mine);
    await reset();
    await expect(source).toHaveValue(original);
    expect(requests).toEqual([requests[0], requests[0]]);
    await expect(control('status')).toHaveText('Salvato');

    // Reset never reached the server. Saving a later edit must not execute that reset first.
    await save(mine);
    const revised = `${mine}\n// nuova prova`;
    const writes: (string | null)[] = [];
    await page.route(saveRoute, async (route) => {
      writes.push(route.request().postDataJSON().draft?.files[0].content ?? null);
      if (writes.length === 1) return route.abort();
      await route.continue();
    }, { times: 2 });
    await reset();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await save(revised);
    expect(writes).toEqual([null, revised]);
    await page.reload();
    await openEditor(page);
    await expect(source).toHaveValue(revised);

    // The other tab writes twice: confirm only the version that was actually reviewed.
    const tab = await context.newPage();
    await tab.goto(page.url());
    const other = await openEditor(tab);
    await source.fill(mine);
    await other.save(theirs);
    await control('save').click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    const latest = `${mine}\n// controllare lo zero`;
    await source.fill(latest);
    await expect(dialog.getByRole('alert')).toBeVisible();
    await control('compare').click();
    const comparison = control('differences');
    await expect(comparison).toContainText(latest);
    await expect(comparison).toContainText(theirs);
    await control('use-saved').click();
    await page.keyboard.press('Escape');
    await expect(comparison).toBeVisible();
    const third = 'module.exports = n => 3 * n;';
    await other.save(third);
    await control('use-saved').click();
    await control('accept').click();
    await expect(comparison).toContainText(third);
    await expect(comparison).toContainText(latest);
    await control('use-saved').click();
    await control('accept').click();
    await expect(source).toHaveValue(third);
    await save(mine);
    await other.control('reload').click();
    await expect(other.source).toHaveValue(mine);
  } finally { await provider.close(); }
});
