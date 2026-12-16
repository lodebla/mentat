// Moved out of E12-acceptance.spec.ts unchanged: each spec file gets its own server and the instance can be bootstrapped only once.
import { expect, test } from './support/audited-test';
import { administered } from './support/e12-administered';

test('phone: at 390×844 there is no horizontal scroll and the difficulty buttons are stacked at full width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { close } = await administered(page, 'e12-phone@example.test');
  try {
    const panel = page.getByTestId('exercise-panel');
    await panel.getByLabel('LEFT JOIN', { exact: true }).check();
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const group = panel.getByRole('group', { name: /difficile/i });
    const groupBox = (await group.boundingBox())!;
    const boxes = await Promise.all((await group.getByRole('button').all()).map(async (button) => (await button.boundingBox())!));
    expect(boxes.length).toBeGreaterThanOrEqual(3);
    for (const [index, box] of boxes.entries()) {
      expect(box.width).toBeGreaterThan(groupBox.width * 0.9);
      if (index > 0) expect(box.y).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height - 1);
    }
  } finally { await close(); }
});
