import { expect, type Locator, type Page } from '@playwright/test';

/** The page of a project («Percorso»): the address its links name without the conversation they open (`:studio`). */
async function projectPage(page: Page, link: Locator): Promise<void> {
  const href = await link.getAttribute('href');
  if (!href) throw new Error('The project link has no address.');
  await page.goto(new URL(href.replace(/:studio$/, ''), page.url()).toString());
}

/**
 * Shows the page of a project named in the sidebar (only one project is shown at a time) and waits for its heading; with a tab name,
 * also opens that tab of the project workspace («Percorso», «Ripasso», «Progressi», «Obiettivi», «Repository», «Sessioni»). The link
 * itself opens the project's conversation: a spec that wants it clicks the link.
 */
export async function openProject(page: Page, topic: string, tab?: string): Promise<void> {
  await projectPage(page, page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: topic, exact: true }));
  await expect(page.getByRole('heading', { level: 2, name: topic, exact: true })).toBeVisible();
  if (tab !== undefined) await openTab(page, tab);
}

/**
 * Loads the home page and shows the page of the account's only project, the one «I tuoi progetti» lists. The home page is «Oggi» and
 * shows no project: a spec that needs the project page goes through here (or straight to `/#project-<id>`).
 */
export async function openOnlyProject(page: Page, home = '/'): Promise<void> {
  await page.goto(home);
  await projectPage(page, page.locator('[data-testid^="home-project-"]'));
  await expect(page.locator('[data-testid^="project-workspace-"]')).toBeVisible();
}

/**
 * Reloads the page and shows the study conversation of the account's only project. A reload keeps the view of the address: the study
 * view comes back open; from the project page «Apri conversazione» opens it; from «Oggi» the project's link does.
 */
export async function reloadConversation(page: Page): Promise<void> {
  const hash = new URL(page.url()).hash;
  await page.reload();
  if (!hash.endsWith(':studio')) {
    if (hash.startsWith('#project-')) await page.getByRole('button', { name: 'Apri conversazione' }).click();
    else await page.locator('[data-testid^="home-project-"]').click();
  }
  await expect(page.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
}

/**
 * A new project asks for its performance proposals by itself when its page opens. A spec that reads the project's sequence waits here
 * until that work has ended (proposals arrived, or failed), so that its events are not counted as the spec's own.
 */
export async function proposalSettled(page: Page, projectId: string): Promise<void> {
  await expect.poll(() => page.evaluate(async (id) => {
    const project = await (await fetch(`/api/projects/${id}`)).json() as { performances?: { proposalStatus?: string } };
    return project.performances?.proposalStatus === 'completed' || project.performances?.proposalStatus === 'failed';
  }, projectId)).toBe(true);
}

/** Opens a tab of the project already shown and waits until it is selected; the tab lands in the address, so a reload keeps it. */
export async function openTab(page: Page, tab: string): Promise<void> {
  const control = page.getByRole('tab', { name: tab, exact: true });
  await control.click();
  await expect(control).toHaveAttribute('aria-selected', 'true');
}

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
