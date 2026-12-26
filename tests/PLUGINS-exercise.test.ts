import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { studyEnvironment } from './fixtures/study';

it('ammette il nuovo formato solo dopo la soluzione indipendente e conserva solo il contenuto canonico', () => prepare(false), 125_000);

it('non ricompila una bozza già risolta quando il worker riparte con un plugin aggiornato', () => prepare(true), 125_000);

async function prepare(restart: boolean) {
  const pluginDirectory = mkdtempSync(resolve(tmpdir(), 'mentat-exercise-'));
  onTestFinished(() => rmSync(pluginDirectory, { recursive: true, force: true }));
  const file = resolve(pluginDirectory, 'school.json');
  const plugin = JSON.parse(readFileSync('tests/fixtures/plugin-api/school.json', 'utf8'));
  writeFileSync(file, JSON.stringify(plugin));
  const allowFeedback = Promise.withResolvers<void>();
  const requests: { tools: string[]; body: string }[] = [];
  const allowDraft = Promise.withResolvers<string>();
  const study = await studyEnvironment(undefined, {
    pluginDirectory,
    async exercise(tools, body) {
      const id = await allowDraft.promise;
      // Automatic pool preparations share the provider. Only the blind request omits the item ID.
      const solver = tools.includes('submit_solver_feedback');
      const ours = solver ? body.includes('base 7 cm e altezza 4 cm') : body.includes(id);
      if (ours) requests.push({ tools, body });
      if (tools.includes('submit_exercise_draft')) return { name: 'exercise_school__area', args: { base: ours ? 7 : 5, altezza: 4 } };
      if (solver) {
        if (restart && ours) await allowFeedback.promise;
        return { name: 'submit_solver_feedback', args: {
          answer: ours ? '28 cm²' : '20 cm²', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false,
        } };
      }
      const messages = JSON.parse(body).messages as { role: string; content: string | { text: string }[] }[];
      const content = messages.findLast(({ role }) => role === 'user')!.content;
      const { draft } = JSON.parse(typeof content === 'string' ? content : content.map(({ text }) => text).join(''));
      return { name: 'submit_exercise_decision', args: { decision: 'keep', item: draft, rationale: 'Calcolo confermato dal Solver.', unresolvedSubstantialIssue: false } };
    },
  });
  const { client, environment } = study;
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const visitor = new MentatClient({ baseUrl: environment.baseUrl! });
    await expect(visitor.getPluginProviders()).rejects.toMatchObject({ status: 401 });
    const providers = await client.getPluginProviders();
    expect(providers).toMatchObject([
      { pluginId: 'school', id: 'campus', version: '1.0.0', models: [{ id: 'lab-1' }, { id: 'lab-2' }] },
      { pluginId: 'school', id: 'external', accessMode: 'api_key' },
    ]);
    expect(JSON.stringify(providers)).not.toMatch(/\.altezza|"run"|"exercises"|"artifacts"|"credentialId"|http:/);
    const { projectId } = await study.project('Area dei rettangoli');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'pending') ?? false,
      { timeout: 45_000 }).toBe(false);
    const items = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = items.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const role of ['exercise_generator','solver'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', model: `plugin-${role}`, api: 'openai-completions', accessMode: 'local',
        endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    const { workId } = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 'a1', level: 1 });
    if (!workId) throw new Error('Manca il lavoro di preparazione dell’esercizio');
    // A resumed job can already contain the blind input of an older draft, including a different type.
    await db.query(`UPDATE exercise_preparations SET solver_input='{"prompt":"CONSEGNA-PRECEDENTE"}' WHERE work_id=$1`, [workId]);
    allowDraft.resolve(workId);
    if (restart) {
      await expect.poll(() => requests.some(request => request.tools.includes('submit_solver_feedback')), { timeout: 30_000 }).toBe(true);
      const lock = await db.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT 1 FROM exercise_preparations WHERE work_id=$1 FOR NO KEY UPDATE', [workId]);
        allowFeedback.resolve();
        await expect.poll(async () => (await db.query(`SELECT status FROM provider_attempts
          WHERE exercise_preparation_work_id=$1 AND role='solver'`, [workId])).rows[0]?.status).toBe('received');
        await environment.killWorkers();
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      plugin.version = '1.1.0';
      plugin.exercises[0].run = plugin.exercises[0].run.replaceAll('input.base', '(input.base + 1)');
      writeFileSync(file, JSON.stringify(plugin));
      await environment.startWorker();
    }
    const preparation = async () => (await client.getProject(projectId)).exercisePreparations?.find((row) => row.workId === workId);
    await expect.poll(async () => (await preparation())?.status, { timeout: 45_000 }).toBe('admitted');
    expect(await preparation()).toMatchObject({ itemId: workId, targetRevision: '1' });
    const solved = await db.query(`SELECT 1 FROM provider_attempts WHERE exercise_preparation_work_id=$1 AND role='solver'`, [workId]);
    expect(solved.rowCount).toBe(1);
    expect(requests.find(({ tools }) => tools.includes('submit_exercise_decision'))?.body).toContain('base 7 cm e altezza 4 cm');
    expect(requests.map(({ tools }) => tools[0])).toEqual(['submit_exercise_draft','submit_solver_feedback','submit_exercise_decision']);
    expect(requests[0]!.tools).toContain('exercise_school__area');
    expect(requests[1]!.body).toContain('base 7 cm e altezza 4 cm');
    expect(requests[1]!.body).not.toContain('correct');
    expect(requests[1]!.body).not.toContain('distractorRationale');
    expect(requests[1]!.body).not.toContain('CONSEGNA-PRECEDENTE');
    for (const request of requests.slice(1)) expect(request.tools).not.toContain('exercise_school__area');
    const prepared = (await db.query('SELECT initial_checks, final_item FROM exercise_preparations WHERE work_id=$1', [workId])).rows[0];
    expect(prepared.initial_checks.extension).toMatchObject({ plugin: { id: 'school', version: '1.0.0' }, tool: 'exercise_school__area' });
    expect(prepared.final_item).toMatchObject({ itemId: workId, type: 'multiple_choice', knowledgeTarget: 'a1', targetRevision: '1', level: 1,
      options: expect.arrayContaining([expect.objectContaining({ text: '28 cm²', correct: true })]) });
    expect(JSON.stringify(prepared.final_item)).not.toContain('input.base');
  } finally { allowDraft.resolve(''); allowFeedback.resolve(); await db.end(); await study.close(); }
}
