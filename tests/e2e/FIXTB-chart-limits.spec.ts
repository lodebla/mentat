// FIXTB: browser regression of tutor-B finding 5. The instance allows 600 hand-written rows (`chart.maxWrittenRows`): a chart of 501 rows is
// published by the worker, and the browser must show it instead of re-validating it with limits of its own.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { artifactAnswer, openStudy, startProvider, type StudyProvider } from './support/fixtb-study';

const rows = Array.from({ length: 501 }, (_, index) => ({ x: index + 1 }));
const fixed = {
  type: 'chart',
  source: JSON.stringify({ data: { values: rows.map((row) => ({ ...row, y: row.x * 2 })) }, mark: 'line', encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } }),
  semanticSummary: 'Il valore doppio di ogni punto.',
};
const interactive = {
  type: 'interactive_chart',
  source: JSON.stringify({
    params: [{ name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } }],
    data: { values: rows },
    transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
    mark: 'line',
    encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 502] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 2600] } } },
  }),
  semanticSummary: 'Il ritardo di ogni punto cresce con il carico.',
};

let environment: TestEnvironment;
let provider: StudyProvider;
let code: string;
let directory: string;
let generatorCalls = 0;
let oldLimits: string | undefined;

test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'fixtb-limits-'));
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as { chart: Record<string, number> };
  limits.chart.maxWrittenRows = 600;
  writeFileSync(join(directory, 'limits.json'), JSON.stringify(limits));
  oldLimits = process.env.MENTAT_LIMITS_FILE;
  process.env.MENTAT_LIMITS_FILE = join(directory, 'limits.json');
  provider = await startProvider((kind) => kind === 'generator'
    ? { name: 'submit_artifact', args: generatorCalls++ === 0 ? fixed : interactive }
    : generatorCalls === 0
      ? { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message: 'Ecco il grafico.', artifacts: [{ type: 'chart', goal: 'Mostrare 501 punti' }] } } }
      : artifactAnswer('Ecco il grafico interattivo.', { type: 'interactive_chart', goal: 'Mostrare 501 punti con un controllo' }));
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  // Its own instance: the learner has answered «Non ora» to the V10 box, as in the runner's instances, so the Tutor starts at once.
  await answerReturnPlanForNewAccounts(environment.databaseUrl);
  code = await createBootstrapCode(environment);
});
test.afterAll(async () => {
  await environment?.close();
  await provider?.close();
  if (oldLimits === undefined) delete process.env.MENTAT_LIMITS_FILE; else process.env.MENTAT_LIMITS_FILE = oldLimits;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('shows a fixed and an interactive chart of 501 rows that the worker published with a higher instance limit', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ baseURL: environment.baseUrl ?? undefined });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => { errors.push(error.message); });
    const chat = await openStudy(page, provider, { email: 'fixtb-limits@example.test', topic: 'Limiti', generator: true, bootstrapCode: code });
    const fixedChart = chat.getByRole('img', { name: fixed.semanticSummary });
    await expect(fixedChart.locator('svg')).toBeVisible({ timeout: 60_000 });
    await expect(chat.getByText('Il diagramma non può essere mostrato in questo browser.')).toHaveCount(0);

    await chat.getByLabel('Messaggio al Tutor').fill('Mostra il grafico interattivo');
    await chat.getByRole('button', { name: 'Invia', exact: true }).click();
    const figure = chat.getByRole('figure', { name: interactive.semanticSummary });
    await expect(figure.getByRole('slider', { name: /^carico/ })).toBeVisible({ timeout: 60_000 });
    await expect(figure.getByRole('img').locator('svg')).toBeVisible();
    await figure.getByRole('slider', { name: /^carico/ }).focus();
    await page.keyboard.press('End');
    await expect(figure.getByText('carico: 5', { exact: true })).toBeVisible();
    await expect(figure.getByText('Il grafico non si è potuto mostrare.')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
