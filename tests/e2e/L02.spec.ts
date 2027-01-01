import { readFile } from 'node:fs/promises';
import type { ProjectSnapshot, StaticArtifact } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { acceleration } from '../fixtures/lab';
import { test, expect } from './support/audited-test';
import { artifactAnswer, explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const source = acceleration + `
<div id="regime">
  <label><input id="prima" name="regime" type="radio" value="breve" checked>Breve</label>
  <label><input id="seconda" type="radio" name="regime" value="lungo">Lungo</label>
</div>
<label>Durata <input type="number" id="durata" value="5"></label>`;
const summary = 'La forza cresce con la massa.';
const command = '**/commands/record_artifact_interaction';

test('la scelta al momento dell’invio precede la domanda e resta distinta dalla figura iniziale', async ({ page }) => {
  test.setTimeout(155_000);
  let calls = 0;
  let turn = '';
  const provider = await startProvider((kind, input) => {
    if (kind === 'generator') return { name: 'submit_artifact', args: { type: 'interactive', source, semanticSummary: summary } };
    if (!calls++) return artifactAnswer('Varia la massa.', { type: 'interactive', goal: 'Mostra la forza a parità di accelerazione.' });
    turn = input;
    return explainAnswer('Confronta le due forze.');
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let loseCopy!: () => void;
  const untilChanged = new Promise<void>((resolve) => { loseCopy = resolve; });
  try {
    const chat = await openStudy(page, provider, { email: 'parametri@example.test', topic: 'Dinamica', generator: true });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const api = `/api/projects/${projectId}`;
    const read = async () => {
      const snapshot = await (await page.request.get(api)).json() as ProjectSnapshot;
      const lab = snapshot.conversation?.entries.flatMap((entry) => entry.artifacts ?? [])
        .find((a): a is StaticArtifact => a.type === 'interactive');
      if (!lab) throw new Error('Il progetto non contiene più la simulazione aperta.');
      return lab;
    };
    const figure = chat.locator('figure.lab-display');
    const lab = figure.locator('iframe').contentFrame();
    const slider = lab.locator('#massa');
    const choice = lab.getByRole('radio', { name: 'Lungo' });
    const duration = lab.getByRole('spinbutton');
    await expect(slider).toBeVisible({ timeout: 55_000 });
    await choice.check();
    await duration.fill('12');
    await expect.poll(async () => (await read()).values?.durata).toBe(12);
    await duration.clear();
    await expect.poll(async () => (await read()).values).toEqual({ regime: 'lungo', durata: '' });
    await page.reload();
    await expect(choice).toBeChecked({ timeout: 15_000 });
    await expect(duration).toHaveValue('');

    let held = false;
    await page.route(command, async (route) => {
      if (!held && route.request().postDataJSON().values) { held = true; await pending; }
      await route.continue();
    });
    await slider.press('ArrowRight');
    await expect.poll(() => held).toBe(true);
    await slider.press('End');
    await chat.getByTestId('tutor-message').fill('Quale forza corrisponde al mio caso?');
    await chat.getByTestId('tutor-send').click();
    await expect(chat.getByRole('status').filter({ hasText: 'Attendo' })).toBeVisible();
    expect(calls).toBe(1);
    release();
    await expect(chat.getByText('Confronta le due forze.', { exact: false })).toBeVisible({ timeout: 30_000 });
    expect(turn).toContain(summary);
    expect(turn).toContain('massa\\":10');
    expect(turn).not.toMatch(/getElementById|data:image\/png|spoof/);
    const last = await read();
    expect(last.values).toEqual({ regime: 'lungo', durata: '', massa: 10 });
    const post = async (extra: object) => page.request.post(`${api}/commands/record_artifact_interaction`, {
      data: { commandId: newCommandId(), artifactId: last.artifactId, values: { massa: 1 }, ...extra },
    });
    expect((await post({})).status()).toBe(400);
    expect((await post({ sessionId: newCommandId(), expectedVersion: last.version })).status()).toBe(409);
    expect((await post({ sessionId: last.labSessionId, expectedVersion: 0 })).status()).toBe(409);
    expect((await read()).values).toEqual(last.values);
    const history = await (await page.request.get(`${api}/events/history?limit=100`)).json();
    expect(history.events.some((event: { type: string }) => /evidence|exercise_evaluation_completed/.test(event.type))).toBe(false);

    await figure.scrollIntoViewIfNeeded();
    const save = figure.getByTestId('tutor-save-lab');
    const done = figure.getByTestId('tutor-save-lab-saved');
    await save.click();
    await expect(done).toBeVisible();
    await slider.press('Home');
    await expect(save).toBeVisible();
    await expect(done).toHaveCount(0);
    // The append committed, but its response is lost after the learner has moved the control again.
    await page.route('**/commands/update_notebook', async (route) => {
      await route.fetch();
      await untilChanged;
      await route.abort('failed');
    }, { times: 1 });
    await save.click();
    await expect(save).toBeDisabled();
    await slider.press('ArrowRight');
    await expect.poll(async () => (await read()).values?.massa).toBe(2);
    loseCopy();
    await expect(figure.getByRole('alert')).toContainText(/precedenti.*conferma/);
    await expect(done).toHaveCount(0);
    await slider.press('Home');
    await expect.poll(async () => (await read()).values?.massa).toBe(1);
    await save.click();
    await done.click();
    const event = page.waitForEvent('download');
    await page.getByTestId('notebook-download').click();
    const markdown = await readFile(await (await event).path(), 'utf8');
    const { svg } = await (await page.request.get(`${api}/artifacts/${last.artifactId}/versions/${last.artifactVersion}`)).json();
    const images = markdown.match(/data:image\/png;base64,[A-Za-z0-9+/]+=*/g)!;
    expect(images).toHaveLength(2);
    for (const png of images) expect(svg).toContain(png);
    expect(markdown).toMatch(/iniziale[\s\S]*massa: 10[\s\S]*iniziale[\s\S]*massa: 1\b/);
    expect(markdown).toContain('regime: lungo');
    expect(markdown).not.toMatch(/<script|<iframe|<svg|immagine:|getElementById/);
  } finally { release(); loseCopy(); await provider.close(); }
});
