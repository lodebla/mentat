import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import type { RepositoryUpdateState } from '../../packages/contract/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../../packages/testing/src/index';
import { openProject, openTab } from '../../packages/testing/src/browser';

// G17 in the browser: «Aggiorna» on the repository view of a project imported from a local Git folder. Setup through the API; every
// outcome is awaited on the server (the update is a worker job) before the view is checked.
test.describe('G17: «Aggiorna» from the repository view', () => {
  let root = '';
  let repository = '';
  let environment: TestEnvironment;
  let client: MentatClient;
  let cookie = '';
  let provider: Server | undefined;
  const performanceId = crypto.randomUUID();
  let fixtureProjects: string[] = [];
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repository, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const commit = (content: string, message: string): string => {
    writeFileSync(join(repository, 'replica.ts'), content);
    git('add', '.');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g17-browser-'));
    repository = join(root, 'learner', 'repo');
    mkdirSync(repository, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Learner');
    git('config', 'user.email', 'learner@example.test');
    commit('export const lag = 1;\n', 'first');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const next = response.headers.get('set-cookie');
      if (next) cookie = next.split(';', 1)[0]!;
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g17-browser@example.test', username: 'learner', password: 'a-g17-browser-password', birthYear: 1990 });
    await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  });


  test.afterEach(async () => {
    // Keeping old projects on the dashboard leaves their SSE connections open and can starve later requests.
    for (const id of fixtureProjects) await client.archiveProject(id, { commandId: newCommandId() });
    fixtureProjects = [];
  });
  test.afterAll(async () => {
    if (provider) { const closed = once(provider, 'close'); provider.close(); await closed; }
    await environment?.close();
    delete process.env.MENTAT_REPOSITORY_ROOT;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function imported(topic: string, reference?: string): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Il ritardo della replica', expectedCapabilities: 'Leggere il codice' } });
    fixtureProjects.push(projectId);
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo', ...(reference === undefined ? {} : { reference }) });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    return projectId;
  }

  /** The server fact first: the latest update of the project, once the worker has recorded its outcome. */
  async function settled(projectId: string, status: RepositoryUpdateState['status']): Promise<void> {
    await expect.poll(async () => (await client.getProject(projectId)).repositoryUpdate?.status, { timeout: 60_000 }).toBe(status);
  }

  /** Opens the page of a project: «/» alone is «Oggi», a project has its own address. */
  async function open(page: Page, projectId: string): Promise<void> {
    const separator = cookie.indexOf('=');
    await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
    await page.goto(`${environment.baseUrl!}/#project-${projectId}`);
  }

  async function importedWithRoadmap(topic: string): Promise<string> {
    if (!provider) {
      provider = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast(({ role }) => role === 'user')?.content ?? '';
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map(({ text }) => text ?? '').join('')) as { itemId: string; targetId: string; targetRevision: string; level: number; difficultyBand?: string; draft?: object } : undefined;
        const item = preparation && { itemId: preparation.itemId, knowledgeTarget: preparation.targetId, targetRevision: preparation.targetRevision,
          level: preparation.level, difficultyBand: preparation.difficultyBand ?? 'intermediate', estimatedDurationSeconds: 45, version: 1, status: 'draft' };
        const output = input.model === 'roadmap_generator' && name === 'propose_roadmap' ? {
          version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [], codeRefs: [{ path: 'replica.ts', startLine: 1, endLine: 1 }] }],
          targets: [{ id: 'lag', conceptId: 'replica', revision: '1', statement: 'Leggere il ritardo', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Leggere il codice', conceptIds: ['replica'] }],
        } : input.model === 'roadmap_generator' && name === 'refresh_repository_references' ? {
          references: [{ conceptId: 'replica', codeRefs: [{ path: 'replica.ts', startLine: 1, endLine: 1 }] }],
        } : input.model === 'exercise_generator' && name === 'submit_exercise_draft' && preparation ? {
          item: { ...item, memoryMeasurement: 'recall', type: 'completion', prompt: `Prova ${preparation.itemId}: quale variabile misura il ritardo?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['lag'], measurement: 'recall' }] },
        } : input.model === 'solver' ? { answer: 'lag', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
          : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation?.draft };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ id: 'g17', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.end('data: {"id":"g17","object":"chat.completion.chunk","created":1,"model":"g17","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
      });
      provider.listen(0, '127.0.0.1');
      await once(provider, 'listening');
      const address = provider.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture provider.');
      await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
      const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
      const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
      for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'reviewer'] as const) {
        await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
      }
      for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    const id = await imported(topic);
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere il codice' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
    return id;
  }

  test('FIXG17 #8: offers review when the replacement exercise is admitted after an update', async ({ page }) => {
    const topic = 'Review dopo Aggiorna';
    const id = await importedWithRoadmap(topic);
    await client.prepareExercise(id, { commandId: newCommandId(), targetId: 'lag', level: 2 });
    await expect.poll(async () => (await client.getProject(id)).exercisePreparations?.some(({ level, status }) => level === 2 && status === 'admitted')).toBe(true);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    // The code serves the level-2 recall check only after a level-1 pass on the target, seeded before the server's fixed clock.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'lag', at: new Date('2026-01-02T03:00:00.000Z') });
    const exercise = await client.administerExercise(id, { commandId: newCommandId(), targetId: 'lag' });
    const exerciseId = exercise.refs.exerciseId!;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'lag' }] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase).toBe('evaluated');
    expect((await client.getProject(id)).focus.availability.find(({ conceptId }) => conceptId === 'replica')?.progress).toBe('learned');
    expect((await client.getReviewPlan()).projects.some(({ projectId }) => projectId === id)).toBe(false);
    await open(page, id);
    await openTab(page, 'Ripasso');
    const review = page.getByRole('region', { name: `Ripasso di ${topic}` });
    await expect(review.getByRole('button', { name: /Inizia il ripasso/ })).toHaveCount(0);
    // A new commit renews the target even though its cited passage is identical.
    writeFileSync(join(repository, 'review-note.md'), 'Follow-up\n');
    git('add', 'review-note.md');
    git('commit', '-m', 'review refresh');
    await openTab(page, 'Repository');
    await page.getByTestId(`repository-update-${id}`).getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(id, 'updated');
    const renewed = await client.getProject(id);
    expect(renewed.focus.availability.find(({ conceptId }) => conceptId === 'replica')?.reconfirmTargetIds).toEqual(['lag']);
    const revision = renewed.roadmap!.proposal!.targets[0]!.revision;
    await expect.poll(async () => (await client.getProject(id)).exercisePreparations
      ?.some(({ status, targetRevision, level, replacesItemId }) => status === 'admitted' && targetRevision === revision && level === 2 && replacesItemId),
    { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await client.getReviewPlan()).projects.some(({ projectId }) => projectId === id)).toBe(true);
    await openTab(page, 'Ripasso');
    await expect(review.getByRole('button', { name: /Inizia il ripasso/ })).toBeVisible();
  });

  test('«Aggiorna» answers «Già aggiornato» on the same commit, then shows the passage to the new one', async ({ page }) => {
    const first = git('rev-parse', 'HEAD');
    const projectId = await imported('Aggiorna dal browser');
    await open(page, projectId);
    await openTab(page, 'Repository');
    const view = page.getByTestId(`repository-update-${projectId}`);
    await expect(view.getByRole('button', { name: 'Scegli un altro riferimento' })).toHaveCount(0);

    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'up_to_date');
    await expect(view.getByRole('status')).toHaveText('Già aggiornato.');

    const second = commit('export const lag = 2;\n', 'second');
    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'updated');
    await expect(view.getByRole('status')).toHaveText(`main: da ${first.slice(0, 7)} a ${second.slice(0, 7)}`);
    await expect(page.getByText(second, { exact: true })).toBeVisible();
  });

  test('a branch that disappeared keeps the copy and offers the published references; a fixed commit offers «Scegli un altro riferimento»', async ({ page }) => {
    git('checkout', '-q', '-b', 'topic');
    const topic = commit('export const lag = 3;\n', 'topic');
    git('checkout', '-q', 'main');
    const main = git('rev-parse', 'main');
    const projectId = await imported('Branch sparito dal browser', 'topic');
    git('branch', '-q', '-D', 'topic');
    await open(page, projectId);
    await openTab(page, 'Repository');
    const view = page.getByTestId(`repository-update-${projectId}`);

    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'reference_missing');
    await expect(view.getByRole('status')).toHaveText('Il branch topic non esiste più su local:repo.');
    await expect(view.getByText(`La copia corrente resta quella del commit ${topic.slice(0, 7)}.`)).toBeVisible();
    await expect(view.getByRole('button', { name: 'Aggiorna', exact: true })).toHaveCount(0);
    await view.getByRole('list', { name: 'Riferimenti disponibili' }).getByRole('button', { name: `main — ${main.slice(0, 7)}` }).click();
    await settled(projectId, 'updated');
    await expect(view.getByRole('status')).toHaveText(`main: da ${topic.slice(0, 7)} a ${main.slice(0, 7)}`);

    const older = git('rev-parse', 'main~1');
    const fixedId = await imported('Commit fisso dal browser', older);
    await page.reload();
    await openProject(page, 'Commit fisso dal browser', 'Repository');
    const fixed = page.getByTestId(`repository-update-${fixedId}`);
    await expect(fixed.getByRole('button', { name: 'Scegli un altro riferimento' })).toBeVisible();
    await expect(fixed.getByRole('button', { name: 'Aggiorna', exact: true })).toHaveCount(0);
    await fixed.getByRole('button', { name: 'Scegli un altro riferimento' }).click();
    await fixed.getByLabel('Branch, tag o commit').fill('main');
    await fixed.getByRole('button', { name: 'Aggiorna a questo riferimento' }).click();
    await settled(fixedId, 'updated');
    await expect(fixed.getByRole('status')).toHaveText(`main: da ${older.slice(0, 7)} a ${main.slice(0, 7)}`);
  });

  test('FIXG17 #5: cancels an accepted update without replacing the copy', async ({ page }) => {
    const projectId = await imported('Annulla aggiornamento');
    const snapshot = (await client.getProject(projectId)).repositorySource!.snapshot;
    commit('export const lag = 5;\n', 'will not be applied');
    await open(page, projectId);
    await openTab(page, 'Repository');
    const view = page.getByTestId(`repository-update-${projectId}`);
    await environment.stopWorkersGracefully();
    try {
      await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
      await settled(projectId, 'updating');
      const cancel = view.getByRole('button', { name: 'Annulla', exact: true });
      await expect(cancel).toBeVisible();
      await cancel.click();
      await settled(projectId, 'cancelled');
    } finally {
      await environment.startWorker();
    }
    expect((await client.getProject(projectId)).repositorySource?.snapshot).toEqual(snapshot);
  });

  test('FIXG17 #6: shows exclusions from the current copy even after loading a filtered previous report', async ({ page }) => {
    mkdirSync(join(repository, 'node_modules'), { recursive: true });
    const oldPath = 'node_modules/old.js';
    writeFileSync(join(repository, oldPath), 'generated');
    git('add', '-f', oldPath);
    git('commit', '-m', 'old exclusion');
    const id = await imported('Resoconto della copia corrente');
    await open(page, id);
    await openTab(page, 'Repository');
    const section = page.getByRole('region', { name: 'Repository Git per Resoconto della copia corrente' });
    await section.getByLabel('Motivo di esclusione').selectOption('excluded-directory');
    await section.getByRole('button', { name: 'Carica resoconto filtrato' }).click();
    const exclusions = section.getByRole('list', { name: 'Esclusioni del repository', exact: true });
    await expect(exclusions).toContainText('node_modules');
    git('rm', '-f', oldPath);
    mkdirSync(join(repository, 'vendor'), { recursive: true });
    writeFileSync(join(repository, 'vendor', 'new.js'), 'generated');
    git('add', '-f', 'vendor/new.js');
    git('commit', '-m', 'new exclusion');
    await section.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(id, 'updated');
    await expect(exclusions).toContainText('vendor');
    await expect(exclusions).not.toContainText('node_modules');
  });

  test('FIXG17 #7: keeps both successful and unsuccessful updates in the import history', async ({ page }) => {
    git('checkout', '-q', '-b', 'history-topic');
    const id = await imported('Cronologia aggiornamenti', 'history-topic');
    const next = commit('export const lag = 7;\n', 'history update');
    const completed = await client.updateRepository(id, { commandId: newCommandId() });
    await settled(id, 'updated');
    expect((await client.getProject(id)).repositoryUpdate).toMatchObject({ updateId: completed.refs.repositoryImportId, newCommit: next });
    git('checkout', '-q', 'main');
    git('branch', '-D', 'history-topic');
    await client.updateRepository(id, { commandId: newCommandId() });
    await settled(id, 'reference_missing');
    await open(page, id);
    await openTab(page, 'Repository');
    const section = page.getByRole('region', { name: 'Repository Git per Cronologia aggiornamenti' });
    await section.getByRole('button', { name: 'Cronologia importazioni' }).click();
    const history = section.getByRole('region', { name: 'Cronologia importazioni' });
    await expect(history).toContainText('Importazione completata');
    await expect(history).toContainText('Aggiornamento completato');
    await expect(history).toContainText('Aggiornamento non riuscito');
  });

  test('FIXG17 #9: shows the new revision prior in the already mounted Elo panel', async ({ page }) => {
    const id = await importedWithRoadmap('Elo dopo Aggiorna');
    const self = (await client.listAccounts()).find(({ email }) => email === 'g17-browser@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    await open(page, id);
    await openTab(page, 'Repository');
    const elo = page.getByTestId(`tester-elo-${id}`);
    await expect(elo.getByText('lag (rev. 1)', { exact: true }).first()).toBeVisible();
    commit('export const lag = 9;\n', 'Elo refresh');
    await page.getByTestId(`repository-update-${id}`).getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(id, 'updated');
    const { revision } = (await client.getProject(id)).roadmap!.proposal!.targets[0]!;
    expect(revision).not.toBe('1');
    expect((await client.getTesterElo(id)).targets.some(({ targetRevision, observations }) => targetRevision === revision && observations === 0)).toBe(true);
    await expect(elo.getByText(`lag (rev. ${revision})`, { exact: true }).first()).toBeVisible();
  });
});
