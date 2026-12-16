import { expect, test, type Locator } from '@playwright/test';
import { explainAnswer, openStudy, startProvider, type StudyProvider } from './support/fixtb-study';

let provider: StudyProvider;
const pending = Promise.withResolvers<void>();
const started = Promise.withResolvers<void>();

test.beforeAll(async () => {
  let first = true;
  provider = await startProvider(() => {
    if (first) {
      first = false;
      return { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Quale parte?' },
        response: { kind: 'choice', options: ['Solo il titolo (`h3`)', 'Tutto'] } } };
    }
    started.resolve();
    return { ...explainAnswer('Va bene.'), hold: pending.promise };
  });
});

test.afterAll(async () => {
  pending.resolve();
  await provider.close();
});

async function checkComposer(field: Locator) {
  const row = field.locator('..');
  for (const text of ['', 'Una riga']) {
    await field.fill(text);
    const offsets = await row.evaluate((element) => {
      const area = element.querySelector('textarea')!;
      const style = getComputedStyle(area);
      const line = area.getBoundingClientRect().top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
      return [...element.querySelectorAll('button, .tutor-attach-button')].map((control) => {
        const rect = control.getBoundingClientRect();
        return Math.abs(rect.top + rect.height / 2 - line);
      });
    });
    expect.soft(Math.max(...offsets)).toBeLessThanOrEqual(3);
  }
  const height = () => field.evaluate((area) => area.clientHeight);
  const single = await height();
  await field.fill('Uno\nDue\nTre');
  expect.soft(await height()).toBeGreaterThan(single);
  await field.fill('Riga\n'.repeat(20));
  expect.soft(await field.evaluate((area) => area.scrollHeight)).toBeGreaterThan(await height());
  await field.fill('');
  expect.soft(await height()).toBe(single);
}

async function checkLevels(names: Locator) {
  await expect(names.first()).toBeVisible();
  for (const name of await names.all()) {
    expect.soft(await name.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    })).toBe(1);
  }
}

test.use({ hasTouch: true });

async function checkTargets(controls: Locator) {
  await expect(controls.first()).toBeVisible();
  for (const control of await controls.all()) {
    // Use layout sizes: a translated drawer can turn 44 into 43.99998 in viewport coordinates.
    const size = await control.evaluate((element: HTMLElement) => Math.min(element.offsetWidth, element.offsetHeight));
    expect.soft(size).toBeGreaterThanOrEqual(44);
  }
}

test('study controls stay legible through a question and a pending reply', async ({ page }) => {
  const chat = await openStudy(page, provider, { email: 'layout@example.test', topic: 'HTML',
    onPreparation: () => checkComposer(page.getByTestId('preparation-message')),
    onTelemetry: () => checkLevels(page.locator('.telemetry-level-name')),
    onMap: async () => {
      await page.getByRole('button', { name: 'Apri mappa', exact: true }).click();
      await checkTargets(page.locator('.roadmap-zoom button:visible'));
      await page.keyboard.press('Escape');
    },
  });
  await expect.poll(async () => page.evaluate(async () => {
    const [project] = await (await fetch('/api/projects')).json() as { projectId: string }[];
    const snapshot = await (await fetch('/api/projects/' + project!.projectId)).json() as { conversation?: { entries: { text: string }[] } };
    return snapshot.conversation?.entries.some((entry) => entry.text === 'Quale parte?');
  })).toBe(true);
  const rephrase = chat.locator('.tutor-rephrase > button').first();
  await expect(rephrase).toBeVisible();
  // Compare intrinsic widths: a second line can fit inside the minimum hit area.
  const widths = await rephrase.evaluate((button) => {
    const probe = button.cloneNode(true) as HTMLElement;
    button.after(probe);
    probe.style.position = 'absolute';
    probe.style.width = 'min-content';
    const min = probe.getBoundingClientRect().width;
    probe.style.width = 'max-content';
    const max = probe.getBoundingClientRect().width;
    probe.remove();
    return { min, max };
  });
  expect.soft(widths.min).toBeCloseTo(widths.max, 0);
  await checkComposer(chat.getByTestId('tutor-message'));
  const option = chat.locator('.tutor-options button').first();
  expect.soft(await option.locator('code').allTextContents()).toEqual(['h3']);
  await option.click();
  await started.promise;
  await expect(chat.getByTestId('tutor-stop')).toBeVisible();
  const echo = chat.locator('[data-author=learner] .tutor-text');
  await expect(echo).toContainText('Solo il titolo');
  expect.soft(await echo.locator('code').allTextContents()).toEqual(['h3']);
  for (const [width, height] of [[360, 740], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    const field = chat.getByTestId('tutor-message');
    expect.soft(await field.evaluate((area) => area.clientWidth)).toBeGreaterThanOrEqual(160);
  }
  await checkTargets(chat.locator('.tutor-attach-button, .tutor-exercise-button'));
  pending.resolve();
  await page.goto('/');
  await page.getByTestId('nav-toggle').click();
  await checkTargets(page.getByTestId('nav-close'));
  expect(await page.getByTestId('sidebar-home').evaluate((link) => {
    const range = document.createRange();
    range.selectNodeContents(link.lastChild!);
    return range.getClientRects().length;
  })).toBe(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/telemetry');
  await checkLevels(page.locator('.telemetry-level-name'));
});
