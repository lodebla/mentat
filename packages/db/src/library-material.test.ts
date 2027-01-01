// LIBRARY: the material of a saved artifact carries only its content, and its reuse is a fresh local copy without the generator.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestEnvironment, type TestEnvironment } from '../../testing/src/index';
import { copyLibraryMaterial, loadLibraryMaterial } from './library-material';

let environment: TestEnvironment;
let pool: Pool;
const at = new Date('2026-12-01T10:00:00.000Z');
const fingerprint = 'a'.repeat(64);

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  pool = new Pool({ connectionString: environment.databaseUrl });
});

afterAll(async () => {
  await pool?.end();
  await environment?.close();
});

async function project(accountId: string) {
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const entryId = randomUUID();
  await pool.query(`INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, 'x', $3) ON CONFLICT DO NOTHING`, [accountId, `${accountId}@example.test`, at]);
  await pool.query(`INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Statistica', 'ready', $3, $3)`, [projectId, accountId, at]);
  await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'n1', 'active', 1, $4, $4)`, [sessionId, accountId, projectId, at]);
  const turn = randomUUID();
  await pool.query(`INSERT INTO tutor_turns(id,session_id,project_id,account_id,activation_version,status,started_at,completed_at)
    VALUES($1,$2,$3,$4,1,'completed',$5,$5)`, [turn,sessionId,projectId,accountId,at]);
  await pool.query(`INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1, $2, $3, $4, 1, 'tutor', 'Ecco')`, [entryId, sessionId, projectId, turn]);
  return { accountId, projectId, sessionId, entryId };
}

async function visual(scope: { projectId: string; sessionId: string; entryId: string }, extra: { blockId?: string; stepIndex?: number; revealIndex?: number; citations?: unknown[]; status?: string } = {}) {
  const id = randomUUID();
  await pool.query(`INSERT INTO work_items(id,account_id,command_id,project_id,work_type,status,accepted_seq,accepted_at,completed_at)
    SELECT $1,account_id,$1,id,'generate_artifact','completed',1,$3,$3 FROM projects WHERE id=$2`, [id,scope.projectId,at]);
  await pool.query(
    `INSERT INTO static_artifacts (id, work_id, entry_id, session_id, project_id, type, goal, status, source, svg, semantic_summary, citations, block_id, step_index, reveal_index)
     VALUES ($1, $1, $2, $3, $4, 'diagram', 'Richiesta privata', $5, 'graph TD; A-->B', '<svg/>', $6, $7::jsonb, $8, $9, $10)`,
    [id, scope.entryId, scope.sessionId, scope.projectId, extra.status ?? 'ready', `Diagramma ${extra.revealIndex ?? 0}`, JSON.stringify(extra.citations ?? []),
      extra.blockId ?? null, extra.stepIndex ?? null, extra.revealIndex ?? 0]);
  return id;
}

async function block(scope: { projectId: string; sessionId: string; entryId: string }, type: string, content: unknown) {
  const id = randomUUID();
  await pool.query('INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
    [id, scope.entryId, scope.sessionId, scope.projectId, type, JSON.stringify(content), `Blocco ${type}`]);
  return id;
}

async function event(scope: { projectId: string; sessionId: string }, owner: { artifactId?: string; chartId?: string }, kind: string, value: unknown) {
  await pool.query(
    `INSERT INTO artifact_events (id, artifact_id, chart_id, project_id, version, kind, value, created_at, presentation_session_id) VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,$7,$8)`,
    [randomUUID(), owner.artifactId ?? null, owner.chartId ?? null, scope.projectId, kind, JSON.stringify(value), at, scope.sessionId]);
}

async function copy(target: Awaited<ReturnType<typeof project>>, material: NonNullable<Awaited<ReturnType<typeof loadLibraryMaterial>>>) {
  const client = await pool.connect();
  try {
    return await copyLibraryMaterial(client, { ...target, seq: 2, now: at, material, fingerprint });
  } finally {
    client.release();
  }
}

it('copies steps with their visuals in order as a pristine local artifact, and the copy never re-enters the library', async () => {
  const accountId = randomUUID();
  const source = await project(accountId);
  const blockId = await block(source, 'steps', { steps: [{ text: 'Primo' }, { text: 'Secondo' }] });
  await visual(source, { blockId, stepIndex: 1, revealIndex: 1 });
  await visual(source, { blockId, stepIndex: 1, revealIndex: 0 });
  await event(source, { artifactId: blockId }, 'step_reached', { step: 1 });

  const material = await loadLibraryMaterial(pool, { ...source, artifactId: blockId, artifactVersion: 1 });
  expect(material).toEqual({ type: 'steps', summary: 'Blocco steps', steps: [
    { text: 'Primo', visuals: [] },
    { text: 'Secondo', visuals: [0, 1].map((index) => ({ type: 'diagram', summary: `Diagramma ${index}`, source: 'graph TD; A-->B', svg: '<svg/>', controls: null, sampledStates: null })) },
  ] });
  expect(JSON.stringify(material)).not.toMatch(new RegExp(`${source.projectId}|${source.sessionId}|${blockId}|Richiesta privata`));

  const target = await project(accountId);
  const copiedId = await copy(target, material!);
  expect(copiedId).not.toBe(blockId);
  const copied = await pool.query('SELECT step_index, reveal_index, work_id, status, goal, copied_from_hash FROM static_artifacts WHERE block_id = $1 ORDER BY reveal_index', [copiedId]);
  expect(copied.rows).toEqual([0, 1].map((index) => ({ step_index: 1, reveal_index: index, work_id: null, status: 'ready', goal: `Diagramma ${index}`, copied_from_hash: fingerprint })));
  expect((await pool.query('SELECT count(*)::int AS n FROM artifact_events WHERE artifact_id = $1', [copiedId])).rows[0].n).toBe(0);
  expect(await loadLibraryMaterial(pool, { ...target, artifactId: copiedId, artifactVersion: 1 })).toBeNull();
});

it('refuses material that is not portable', async () => {
  const accountId = randomUUID();
  const source = await project(accountId);
  const cited = await visual(source, { citations: [{ source: { attachmentId: randomUUID() } }] });
  const pending = await visual(source, { status: 'pending' });
  const reported = await visual(source);
  await event(source, { chartId: reported }, 'report', {});
  const failed = await visual(source);
  await event(source, { chartId: failed }, 'browser_failure', {});
  const hidden = await block(source, 'predict', { question: 'Che succede?', options: ['A', 'B'], reveal: { text: 'B' } });
  const citedStep = await block(source, 'steps', { steps: [{ text: 'Uno', citations: [{ path: 'src/a.ts' }] }] });
  const plain = await visual(source);

  for (const artifactId of [cited, pending, reported, failed, hidden, citedStep]) {
    expect(await loadLibraryMaterial(pool, { ...source, artifactId, artifactVersion: 1 })).toBeNull();
  }
  expect(await loadLibraryMaterial(pool, { ...source, artifactId: plain, artifactVersion: 2 })).toBeNull();
  expect(await loadLibraryMaterial(pool, { ...source, accountId: randomUUID(), artifactId: plain, artifactVersion: 1 })).toBeNull();

  await event(source, { artifactId: hidden }, 'prediction_chosen', { choice: 2 });
  expect(await loadLibraryMaterial(pool, { ...source, artifactId: hidden, artifactVersion: 1 }))
    .toEqual({ type: 'predict', summary: 'Blocco predict', question: 'Che succede?', options: ['A', 'B'], reveal: { text: 'B', visuals: [] } });
});

it('accepts a published coding plan but rejects private nested fields and incomplete plans', async () => {
  const source = await project(randomUUID());
  const file = { path: 'start.js', content: 'export const x = 1;' };
  const check = { name: 'Valore', source: 'return x === 1;' };
  const stage = { task: 'Definisci x', hint: 'Usa una costante', tests: [check] };
  const plan = { type: 'coding', objective: 'Dichiarare una costante', entry: file.path, files: [file], stages: [stage] };
  const read = async (content: unknown) => loadLibraryMaterial(pool, {
    ...source, artifactId: await block(source, 'coding', content), artifactVersion: 1,
  });
  expect(await read(plan)).toMatchObject({ type: 'coding', plan });
  expect(await read({ ...plan, files: [{ ...file, draft: 'privato' }] })).toBeNull();
  expect(await read({ ...plan, stages: [{ ...stage, answer: 'mia risposta' }] })).toBeNull();
  expect(await read({ ...plan, stages: [{ ...stage, tests: [{ ...check, attachmentId: randomUUID() }] }] })).toBeNull();
  expect(await read({ type: 'coding', objective: 'Nessun file' })).toBeNull();
});

it('rejects external data and unknown chart control fields, including inside a step', async () => {
  const source = await project(randomUUID());
  const artifactId = await block(source, 'steps', { steps: [{ text: 'Sposta il cursore' }] });
  const chart = await visual(source, { blockId: artifactId, stepIndex: 0 });
  const slider = { kind: 'slider', name: 'x', min: 0, max: 10, step: 1, initial: 5 };
  const read = () => loadLibraryMaterial(pool, { ...source, artifactId, artifactVersion: 1 });
  await pool.query(`UPDATE static_artifacts SET type='interactive_chart',controls=$2::jsonb,sampled_states=3 WHERE id=$1`,
    [chart, JSON.stringify([slider])]);
  expect(await read()).toMatchObject({ steps: [{ visuals: [{ controls: [slider] }] }] });
  await pool.query('UPDATE static_artifacts SET controls=$2::jsonb WHERE id=$1', [chart, JSON.stringify([{ ...slider, answer: 9 }])]);
  expect(await read()).toBeNull();
  await pool.query(`UPDATE static_artifacts SET controls=$2::jsonb,data_source=$3::jsonb,data_retrieved_at=now(),data_sha256=repeat('a',64) WHERE id=$1`,
    [chart, JSON.stringify([slider]), JSON.stringify({ url: 'https://example.test/data' })]);
  expect(await read()).toBeNull();
});
