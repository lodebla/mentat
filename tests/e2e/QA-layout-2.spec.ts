import { expect, test } from '@playwright/test';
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


test('study controls stay legible through a question and a pending reply', async ({ page }) => {
  const chat = await openStudy(page, provider, { email: 'layout@example.test', topic: 'HTML' });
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
});
