// FIXTB: browser regressions of the interactive chart review (T08 findings 5 and 6): a change not yet saved when the chart
// goes away is saved anyway, and two tabs end on the same values when one tab's save is still in flight while the other saves.
import type { Cookie, Locator, Page, Route } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { artifactAnswer, countStreamFacts, factCount, openStudy, startProvider, type StudyProvider } from './support/fixtb-study';

const chart = {
  type: 'interactive_chart',
  source: JSON.stringify({
    params: [{ name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } }],
    data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
    transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
    mark: 'line',
    encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 25] } } },
  }),
  semanticSummary: 'Il ritardo cresce con il carico.',
};

test.describe.configure({ mode: 'serial' });

let provider: StudyProvider;
let signedIn: Cookie[] | undefined;

test.beforeAll(async () => {
  provider = await startProvider((kind) => kind === 'generator'
    ? { name: 'submit_artifact', args: chart }
    : artifactAnswer('Muovi il carico e guarda il ritardo.', { type: 'interactive_chart', goal: 'Mostrare come il ritardo dipende dal carico' }));
});
test.afterAll(async () => { await provider.close(); });

const sliderOf = (page: Page): Locator => page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('figure', { name: chart.semanticSummary }).getByRole('slider', { name: /^carico/ });

async function openChart(page: Page): Promise<Locator> {
  await openOnlyProject(page);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const slider = sliderOf(page);
  await expect(slider).toBeVisible();
  return slider;
}

const savedValue = (page: Page) => page.evaluate(async () => {
  const projects = await (await fetch('/api/projects')).json() as { projectId: string }[];
  const snapshot = await (await fetch(`/api/projects/${projects[0]!.projectId}`)).json() as { conversation?: { entries: { artifacts?: { type: string; values?: { carico?: number } }[] }[] } };
  return snapshot.conversation?.entries.flatMap((entry) => entry.artifacts ?? []).find((artifact) => artifact.type === 'interactive_chart')?.values?.carico ?? null;
});

test('shows the chart and ends two tabs on the same values when one save is still in flight while the other tab saves', async ({ page, browser }) => {
  await countStreamFacts(page);
  await openStudy(page, provider, { email: 'fixtb-chart@example.test', topic: 'Grafici', generator: true });
  signedIn = await page.context().cookies();
  const first = sliderOf(page);
  await expect(first).toBeVisible({ timeout: 30_000 });
  await expect(first).toHaveValue('2');

  const other = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await other.addCookies(signedIn);
    const second = await openChart(await other.newPage());
    const secondPage = second.page();
    // Tab 1's save reaches the server but its HTTP answer is held: tab 1 still has a save in flight.
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    await page.route('**/commands/record_artifact_interaction', async (route: Route) => {
      const response = await route.fetch();
      reached.resolve();
      await gate.promise;
      await route.fulfill({ response });
    });
    const before = await factCount(page, 'conversation_updated');
    await first.focus();
    await page.keyboard.press('ArrowRight');
    await expect(first).toHaveValue('3');
    await reached.promise;
    // Tab 2 then saves a different value, which the server holds as the latest.
    await second.focus();
    await secondPage.keyboard.press('End');
    await expect(second).toHaveValue('5');
    await expect.poll(() => savedValue(secondPage)).toBe(5);
    // Tab 1 has received both saved states (its own and tab 2's) while its own save is still in flight; nothing else will tell it later.
    await expect.poll(() => factCount(page, 'conversation_updated')).toBeGreaterThanOrEqual(before + 2);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    // While its save is held, tab 1 keeps what the learner chose there.
    await expect(first).toHaveValue('3');
    gate.resolve();
    // Both tabs converge on what the server holds.
    await expect(first).toHaveValue('5');
    await expect(second).toHaveValue('5');
    await page.unroute('**/commands/record_artifact_interaction');
  } finally {
    await other.close();
  }
});

test('saves a change that is still waiting for its delay when the learner leaves the conversation', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    const slider = await openChart(page);
    await expect(slider).toHaveValue('5');
    // The clock stops: the delay of the save can no longer elapse, so only leaving the chart can save the change.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 5_000));
    const saves: string[] = [];
    // The same command also records that the chart was displayed, and that record can arrive late: only the slider's changes count here.
    page.on('request', (request) => {
      const body = request.postData() ?? '';
      if (request.url().endsWith('/commands/record_artifact_interaction') && !body.includes('"kind":"displayed"')) saves.push(body);
    });
    await slider.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(slider).toHaveValue('4');
    expect(saves).toEqual([]);
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toContain('"carico":4');
    await expect.poll(() => savedValue(page)).toBe(4);
  } finally {
    await context.close();
  }
});
