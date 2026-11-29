import type { Locator, Page } from '@playwright/test';

/**
 * Tab only, as a keyboard user: moves the focus to the target (an element with this test id, or a locator) or fails after a whole round
 * of the page's focusable elements, saying where the focus went, which dialog is open and what the page shows. A target before the focused
 * element is reached with Shift+Tab: in headless Chromium Tab from the study view never came back to the panel above it (I20 run 3).
 */
export async function tabTo(page: Page, target: string | Locator): Promise<void> {
  const control = typeof target === 'string' ? page.getByTestId(target) : target;
  const name = typeof target === 'string' ? target : String(target);
  await control.waitFor({ state: 'attached' }).catch(async (error: unknown) => {
    throw new Error(`«${name}» is not on the page: ${(await page.evaluate(() => document.body.innerText)).slice(0, 3000)}`, { cause: error });
  });
  const { key, focusables } = await control.evaluate((element) => {
    const focused = document.activeElement;
    const count = document.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]').length;
    return { key: focused && focused !== document.body && focused.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING ? 'Shift+Tab' : 'Tab', focusables: count };
  });
  const trail: string[] = [];
  for (let presses = 0; presses < focusables + 10; presses += 1) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? 'nessuno');
    if (trail.at(-1) !== focused) trail.push(focused);
  }
  if (await control.evaluate((element) => element === document.activeElement)) return;
  const where = await page.evaluate(() => ({ dialog: document.querySelector('dialog[open]')?.getAttribute('aria-label') ?? 'nessuno', focused: document.activeElement?.outerHTML.slice(0, 300) ?? '', text: document.body.innerText.slice(0, 1500) }));
  throw new Error(`«${name}» is not reachable with ${key} (${focusables} focusable elements): ${trail.slice(-8).join(' → ')}; dialog aperto: ${where.dialog}; fuoco: ${where.focused}; pagina: ${where.text}.`);
}
