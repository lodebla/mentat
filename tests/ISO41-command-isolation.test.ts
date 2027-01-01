// ISO41: isolation of every project command. Account B sends each command route, with a body that passes schema validation, to the
// real project of account A: the answer is the 404 the route gives for a project that does not exist, and nothing of A's project
// changes. The list of commands is read from the route directories, so a new command without a body here fails the test.
// Real web, worker and database; the only stand-in is the model provider (a local endpoint).
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const COMMANDS_DIRECTORY = 'apps/web/app/api/projects/[projectId]/commands';
const TITLE = 'ogni comando di progetto risponde 404 alla sessione di un altro account con un corpo valido, come per un progetto inesistente, e non cambia nulla del progetto';
/** Commands whose body names an object that this setup does not build (an artifact, an attachment, a review, a Tutor turn): random IDs, so the owner's own call answers 404 too. */
const OBJECT_NOT_BUILT = ['archive_attachment', 'continue_review', 'next_review', 'record_artifact_interaction', 'refresh_artifact_data', 'restore_attachment', 'retry_contestation_reply', 'reveal_example', 'save_code_workspace', 'stop_turn', 'waiting_practice'];
/** Commands the owner sends last in the owner's pass, because they close the session or the whole project. */
const OWNER_LAST = ['end_session', 'archive'];

const TARGET_ID = 'iso41-target';
const ITEM_ID = 'iso41-item';
const performanceId = crypto.randomUUID();
const poolItem = {
  itemId: ITEM_ID, knowledgeTarget: TARGET_ID, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quali join conservano righe senza corrispondenza?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'FULL OUTER JOIN', correct: true }, { id: 'o3', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

/** The command routes in the code: every directory of `commands/` with a `route.ts`. */
function commandRoutes(): string[] {
  return readdirSync(COMMANDS_DIRECTORY, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(COMMANDS_DIRECTORY, entry.name, 'route.ts')))
    .map(({ name }) => name)
    .sort();
}

let environment: TestEnvironment;
let provider: Server;
let ownerCookie = '';
let otherCookie = '';
let projectId = '';
const bodies: Record<string, Record<string, unknown>> = {};

const ownerFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (ownerCookie) headers.set('cookie', ownerCookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) ownerCookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(200);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

/** A 409 may be a valid command in the wrong project state. The two maintenance commands need additional rights. */
function matchesOwnerControl(name: string, status: number, body: unknown): boolean {
  if (OBJECT_NOT_BUILT.includes(name)) return status === 404;
  if (name === 'retire_exercise_item' || name === 'retry_item_replacement') {
    return status === 403 && typeof body === 'object' && body !== null && 'error' in body && body.error === 'forbidden';
  }
  return status === 200 || status === 202 || status === 409;
}

/** POST of a project command with a session cookie, as a browser of this instance would send it. */
async function command(cookie: string, project: string, name: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${environment.baseUrl}/api/projects/${project}/commands/${name}`, {
    method: 'POST', redirect: 'manual', headers: { origin: environment.baseUrl!, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) as unknown }; } catch { return { status: response.status, body: text }; }
}

/** Rows and content digest of every table that holds rows of the project (and of the project row itself). */
async function projectState(): Promise<Record<string, string>> {
  const { pool } = createDatabase(environment.databaseUrl);
  try {
    const tables = await pool.query<{ table_name: string }>(
      `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'project_id' ORDER BY c.table_name`,
    );
    const state: Record<string, string> = {};
    const digest = async (label: string, from: string) => {
      const { rows } = await pool.query<{ count: number; digest: string }>(
        `SELECT count(*)::int AS count, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS digest FROM ${from}`, [projectId],
      );
      state[label] = `${rows[0]!.count} ${rows[0]!.digest}`;
    };
    await digest('projects', 'projects t WHERE t.id = $1');
    for (const { table_name: table } of tables.rows) await digest(table, `"${table}" t WHERE t.project_id::text = $1`);
    const active = await pool.query<{ count: number }>(
      `SELECT (SELECT count(*) FROM work_items WHERE project_id = $1 AND status IN ('accepted', 'running'))
            + (SELECT count(*) FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running')) AS count`, [projectId],
    );
    state['(lavori in corso)'] = String(active.rows[0]!.count);
    return state;
  } finally {
    await pool.end();
  }
}

/** The project's state once the worker has nothing left to do for it and two reads a moment apart agree. */
async function settledProjectState(): Promise<Record<string, string>> {
  const deadline = Date.now() + 90_000;
  let previous = await projectState();
  while (Date.now() < deadline) {
    await delay(1_500);
    const current = await projectState();
    if (current['(lavori in corso)'] === '0' && JSON.stringify(current) === JSON.stringify(previous)) return current;
    previous = current;
  }
  throw new Error(`The project did not settle: ${JSON.stringify(previous)}`);
}

describe('ISO41: isolamento dei comandi di progetto', () => {
  beforeAll(async () => {
    // The model provider: a roadmap with one concept and one target, and an exercise the reviewer keeps.
    provider = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
        const name = input.tools?.[0]?.function.name ?? 'reply';
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: TARGET_ID, conceptId: 'joins', revision: '1', statement: 'Riconoscere i join esterni', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'submit_exercise_draft') output = { item: poolItem };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: poolItem };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    // Account A: the owner of the project (the administrator who installed the instance, a learner like any other on its projects).
    const owner = new MentatClient({ baseUrl: environment.baseUrl!, fetch: ownerFetch });
    await owner.bootstrap({ code: await createBootstrapCode(environment), email: 'iso41-owner@example.test', password: 'a-long-iso41-owner-password', birthYear: 1988 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await owner.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await owner.getProviderDisclosures()) await owner.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });

    // Account B: an ordinary learner who read the provider information too, so nothing but the owner check stands in its way.
    await owner.createAccount({ email: 'iso41-other@example.test', password: 'a-long-iso41-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'iso41-other@example.test', password: 'a-long-iso41-other-password' }),
    });
    if (login.status !== 200) throw new Error(`login of account B: ${login.status}`);
    otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const other = new MentatClient({
      baseUrl: environment.baseUrl!,
      fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', otherCookie); return fetch(input, { ...init, headers }); },
    });
    for (const disclosure of await other.getProviderDisclosures()) await other.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });

    // A's project: confirmed performances, an approved roadmap, an admitted item, an active session with an exercise awaiting the answer.
    projectId = (await owner.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await eventually(() => owner.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await owner.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await owner.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => owner.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    const roadmapVersion = proposed.roadmap!.version;
    await owner.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: roadmapVersion });
    // The approval prepares the pool in background: the item of the target is admitted there.
    const settled = await eventually(() => owner.getProject(projectId), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Initial preparations did not settle.');
    const preparation = settled.exercisePreparations?.find((entry) => entry.status === 'admitted' && entry.itemId === ITEM_ID);
    if (!preparation) throw new Error(`No admitted item: ${JSON.stringify(settled.exercisePreparations)}`);
    await owner.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const exerciseId = await administeredExerciseId(owner, projectId, { commandId: newCommandId(), targetId: TARGET_ID });
    const { focus } = await owner.getProject(projectId);
    const sessionId = focus.activeSessionId!;
    const activation = { sessionId, expectedActivationVersion: focus.activationVersion };

    // One body per command, valid for the owner: real IDs of A's project wherever this setup has the object.
    const absent = () => crypto.randomUUID();
    const today = new Date().toISOString().slice(0, 10);
    const cases: Record<string, Record<string, unknown>> = {
      activate_session: { expectedActivationVersion: focus.activationVersion, nodeId: 'joins', sessionId },
      administer_exercise: { targetId: TARGET_ID },
      approve_roadmap: { expectedVersion: roadmapVersion },
      archive: {},
      archive_attachment: { attachmentId: absent() },
      update_notebook: { change: { action: 'append', markdown: 'Soltanto nel mio progetto' } },
      ask_exercise_clarification: { exerciseId, question: 'Che cosa si intende per corrispondenza?', draft: '' },
      cancel_repository_import: {},
      choose_pretest: { choice: 'skip' },
      close_exercise_difficulty: { exerciseId, choice: 'cannot_say' },
      confirm_performances: { expectedVersion: 1, performances: [{ id: performanceId, statement: 'Scrivere query' }] },
      confirm_roadmap_patch: { workId: absent(), expectedRoadmapVersion: roadmapVersion, expectedPatchVersion: 1 },
      contest_evaluation: { exerciseId, reason: 'Credo che la risposta fosse giusta.' },
      retry_contestation_reply: { exerciseId, replyId: crypto.randomUUID() },
      continue_review: { reviewSessionId: absent() },
      end_session: activation,
      follow_installed_version: {},
      generate_roadmap: { expectedPerformanceVersion: 1 },
      import_repository: { url: 'https://git.example.com/learner/repository.git' },
      next_node: { expectedActivationVersion: focus.activationVersion },
      next_review: { reviewId: absent(), expectedVersion: 1 },
      prepare_exercise: { targetId: TARGET_ID, level: 1 },
      propose_performances: { diagnostic: [] },
      record_artifact_interaction: { sessionId, artifactId: absent(), step: 1 },
      save_code_workspace: { artifactId: absent(), sessionId: absent(), expectedVersion: 0, draft: null },
      set_study_coach: { change: { type: 'preferences', expectedVersion: 0, preferences: { minutes: 5, technique: null, waitingEnabled: false, experiment: false } } },
      waiting_practice: { action: 'open', sessionId: absent(), turnId: absent() },
      change_artifact_library: { change: { type: 'remove', id: absent(), version: 1 } },
      refresh_artifact_data: { artifactId: absent() },
      rephrase_tutor_entry: { ...activation, entryId: absent(), choice: 'shorter' },
      reveal_example: { ...activation, entryId: absent(), part: 'completion' },
      request_roadmap_patch: { expectedRoadmapVersion: roadmapVersion, request: 'Aggiungi un nodo sulle sottoquery.' },
      request_test_out: { conceptId: 'joins' },
      reserve_review_budget: { day: today, seconds: 600 },
      restore_attachment: { attachmentId: absent() },
      retire_exercise_item: { itemId: ITEM_ID, note: 'Ripete un esercizio già visto.' },
      retry_exercise_evaluation: { exerciseId },
      retry_item_replacement: { workId: preparation.workId },
      retry_tutor: activation,
      send_preparation_message: { expectedActivationVersion: focus.activationVersion, text: 'Da dove conviene partire?' },
      send_tutor_message: { ...activation, text: 'Puoi spiegarmi il LEFT JOIN?' },
      set_search_exclusion: { excludeFromOtherProjectsSearch: true },
      set_web_search: { provider: 'https://ricerca.example.test', expectedVersion: 0, enabled: true, publicTerms: 'fisica' },
      start_quick_review: {},
      start_review: { expectedPlanVersion: 1 },
      start_tutor: activation,
      stop_pretest: { runId: absent() },
      stop_turn: { ...activation, turnId: absent() },
      submit_exercise_answer: { exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } },
      update_repository: {},
    };
    for (const [name, body] of Object.entries(cases)) bodies[name] = { commandId: newCommandId(), ...body };
  }, 240_000);

  afterAll(async () => {
    await environment?.close();
    if (provider) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it(TITLE, async () => {
    // Derived from the code: a command route without a body here, or a body for a command that no longer exists, fails.
    const routes = commandRoutes();
    expect(routes.length).toBeGreaterThan(0);
    expect(Object.keys(bodies).sort()).toEqual(routes);

    const before = await settledProjectState();
    const wrong: string[] = [];
    for (const name of routes) {
      const onOwnersProject = await command(otherCookie, projectId, name, bodies[name]);
      const onMissingProject = await command(otherCookie, crypto.randomUUID(), name, bodies[name]);
      if (onOwnersProject.status !== 404 || JSON.stringify(onOwnersProject.body) !== JSON.stringify(onMissingProject.body) || onMissingProject.status !== 404) {
        wrong.push(`${name}: progetto altrui ${onOwnersProject.status} ${JSON.stringify(onOwnersProject.body)}, progetto inesistente ${onMissingProject.status} ${JSON.stringify(onMissingProject.body)}`);
      }
    }
    expect(wrong).toEqual([]);
    // Nothing of A's project changed: same rows, same contents, in every table that holds rows of a project (command log included).
    const after = await projectState();
    const changed = Object.keys(before).filter((table) => before[table] !== after[table]).map((table) => `${table}: ${before[table]} → ${after[table]}`);
    expect(changed).toEqual([]);

    // A redirect, lost session or unrelated denial must not pass for an owner control.
    const ownerOrder = [...routes.filter((name) => !OWNER_LAST.includes(name)), ...OWNER_LAST];
    const refused: string[] = [];
    for (const name of ownerOrder) {
      const answer = await command(ownerCookie, projectId, name, bodies[name]);
      if (!matchesOwnerControl(name, answer.status, answer.body)) refused.push(`${name}: ${answer.status} ${JSON.stringify(answer.body)}`);
    }
    expect(refused).toEqual([]);
  }, 300_000);
});
