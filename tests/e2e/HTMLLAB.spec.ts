import type { ProjectSnapshot, StaticArtifact } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { acceleration, oscillation, replacementCounter } from '../fixtures/lab';
import { test, expect } from './support/audited-test';
import { studyEvidence } from './support/study-evidence';
import { artifactAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ hasTouch: true });

test('la simulazione resta isolata, ricorda la scelta, la spiega al Tutor e salva solo l’anteprima', async ({ page }, info) => {
  test.setTimeout(155_000);
  const shot = studyEvidence(page, info);
  let first = true;
  let animation = false;
  let tutorInput = '';
  const provider = await startProvider((kind, body) => {
    if (kind === 'generator') return { name: 'submit_artifact', args: animation
      ? { type: 'animation', source: oscillation + replacementCounter + `<script>document.addEventListener('keydown', e => { if (e.key === 'z') throw Error('guasto') })</script>`, semanticSummary: 'Il verso si inverte agli estremi.' }
      : { type: 'interactive', source: acceleration, semanticSummary: 'La forza cresce con la massa.' } };
    if (first) {
      first = false;
      return artifactAnswer('Prevedi la forza prima di cambiare la massa.', { type: 'interactive', goal: 'Mostra il legame tra massa e forza.' });
    }
    tutorInput = body;
    animation = true;
    return artifactAnswer('Osserva il cambio di direzione.', { type: 'animation', goal: 'Mostra una oscillazione.' });
  });
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const chat = await openStudy(page, provider, { email: 'simulazioni@example.test', topic: 'Dinamica', generator: true });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const url = `/api/projects/${projectId}`;
    const read = async () => ((await (await page.request.get(url)).json() as ProjectSnapshot).conversation?.entries.flatMap((entry) => entry.artifacts ?? []) ?? [])
      .find((artifact): artifact is StaticArtifact => artifact.type === 'interactive');
    const frame = chat.locator('iframe[title="Simulazione interattiva"]');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts', { timeout: 45_000 });
    expect(new URL((await frame.getAttribute('src'))!).hostname).not.toBe(new URL(page.url()).hostname);
    const lab = frame.contentFrame();
    const slider = lab.getByRole('slider', { name: 'Massa (kg)' });
    await expect(slider).toBeVisible({ timeout: 15_000 });
    const artifact = (await read())!;
    expect(artifact.values).toBeUndefined();
    expect(artifact.source).toBeUndefined();
    expect(artifact.svg).toBeUndefined();
    const versionUrl = `${url}/artifacts/${artifact.artifactId}/versions/${artifact.artifactVersion}`;
    expect(await (await page.request.get(versionUrl)).json()).toMatchObject({ source: acceleration, svg: expect.stringContaining('data:image/png') });
    await page.evaluate(() => window.postMessage({ type: 'interaction', value: { name: 'fake', value: 7 } }, '*'));
    await expect(lab.getByText('2 kg → 6 N')).toBeVisible();
    await slider.press('ArrowRight');
    await expect(lab.getByText('3 kg → 9 N')).toBeVisible();
    await expect.poll(async () => (await read())?.values).toEqual({ massa: 3 });
    expect((await read())?.source).toBeUndefined();
    const localFailure = await page.request.post(`${url}/commands/record_artifact_interaction`, { data: { commandId: newCommandId(), artifactId: artifact.artifactId, version: 1, kind: 'browser_failure' } });
    expect(localFailure.status()).toBe(400);
    const unscoped = await page.request.post(`${url}/commands/record_artifact_interaction`, { data: { commandId: newCommandId(), artifactId: artifact.artifactId, values: { massa: 7 } } });
    expect(unscoped.status()).toBe(400);
    const stale = await page.request.post(`${url}/commands/record_artifact_interaction`, { data: { commandId: newCommandId(), artifactId: artifact.artifactId, sessionId: newCommandId(), values: { massa: 7 } } });
    expect(stale.status()).toBe(404);
    expect((await read())?.values).toEqual({ massa: 3 });
    const sessionId = ((await (await page.request.get(url)).json()) as ProjectSnapshot).focus.activeSessionId;
    const invalid = await page.request.post(`${url}/commands/record_artifact_interaction`, { data: { commandId: newCommandId(), artifactId: artifact.artifactId, sessionId, values: { constructor: true } } });
    expect(invalid.status()).toBe(400);
    await shot('simulazione');
    await page.reload();
    await expect(lab.getByText('3 kg → 9 N')).toBeVisible({ timeout: 15_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await slider.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot('simulazione-telefono');
    const bounds = (await slider.boundingBox())!;
    await slider.tap({ position: { x: Math.floor(bounds.width * 0.72), y: Math.floor(bounds.height / 2) } });
    const chosen = Number(await slider.inputValue());
    expect(chosen).toBeGreaterThan(3);
    await expect.poll(async () => (await read())?.values).toEqual({ massa: chosen });
    await page.reload();
    await expect(slider).toHaveValue(String(chosen), { timeout: 15_000 });
    await chat.getByTestId('tutor-save-lab').click();
    await expect(chat.getByTestId('tutor-save-lab-saved')).toBeVisible();
    await page.setViewportSize({ width: 1360, height: 900 });
    await chat.getByLabel('Messaggio al Tutor').fill('Puoi animare il movimento?');
    await chat.getByTestId('tutor-send').click();
    const play = chat.getByRole('button', { name: 'Avvia l’animazione' });
    const movieFrame = chat.locator('iframe[title="Animazione"]');
    const movie = movieFrame.contentFrame();
    const explanation = chat.getByText('Il verso si inverte agli estremi.', { exact: true });
    await expect(play).toBeVisible({ timeout: 40_000 });
    await expect(movieFrame).toHaveCount(0);
    await expect(explanation).toBeHidden();
    await chat.locator('.lab-display summary').press('Enter');
    await expect(explanation).toBeVisible();
    await expect(movieFrame).toHaveCount(0);
    await play.press('Enter');
    await movie.getByRole('button', { name: 'Pausa' }).click({ timeout: 40_000 });
    await expect(movie.getByRole('button', { name: 'Continua' })).toBeVisible();
    expect(tutorInput).toContain('La forza cresce con la massa.');
    expect(tutorInput).toContain(`massa\\":${chosen}`);
    expect(tutorInput).not.toMatch(/getElementById|data:image\/png|spoof/);
    await shot('animazione-in-pausa');
    await movie.getByRole('button', { name: 'Continua' }).focus();
    for (let batch = 0; batch < 110; batch++) await page.keyboard.press('u');
    await expect(movie.locator('#total')).toHaveText('11000');
    await movie.getByRole('button', { name: 'Continua' }).press('z');
    await chat.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(movie.getByRole('button', { name: 'Pausa' })).toBeVisible();
    await chat.getByRole('button', { name: 'Ferma l’animazione' }).press('Enter');
    await expect(play).toBeFocused();
    await expect(movieFrame).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 500 });
    await play.tap();
    await expect(movie.getByRole('button', { name: 'Pausa' })).toBeVisible();
    await explanation.scrollIntoViewIfNeeded();
    await expect(frame).toHaveCount(0);
    await chat.getByRole('button', { name: 'Riavvia l’animazione' }).click();
    await expect(movie.getByRole('button', { name: 'Pausa' })).toBeVisible();
  } finally { await provider.close(); }
});
