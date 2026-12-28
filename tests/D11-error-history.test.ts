import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfirmedComparison, readNodeEvidence, type Comparison } from '../apps/web/src/lib/node-evidence';
import { tutorNode } from '../apps/web/src/lib/tutor-context';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
const at = new Date('2026-03-01T10:00:00Z');
const concept = { id: 'stats', title: 'Dispersione', estimatedMinutes: 30, prerequisiteIds: [] };
const targets = ['t1', 't2'].map((id) => ({ id, conceptId: concept.id, revision: '2', statement: 'Confronta serie', requiredLevel: 3 as const }));
const roadmap = { version: '1' as const, concepts: [concept], targets, performances: [] };

async function project() {
  const accountId = randomUUID();
  const projectId = randomUUID();
  const { pool } = database;
  await pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1,$2,$3,$4)', [accountId, `${accountId}@example.test`, 'not-a-hash', at]);
  await pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1,$2,'Statistiche','ready',$3,$3)", [projectId, accountId, at]);
  await pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version)
    VALUES ($1,1,'approved',$2,1)`, [projectId, roadmap]);

  async function answer(seq: number, kind: 'miss' | 'met' | 'pass' | 'flag' | 'help' | 'pretest' | 'declined' | 'legacy' | 'closed', target = 't1', revision = '2') {
    const exercise = randomUUID();
    const work = randomUUID();
    const run = randomUUID();
    const id = randomUUID();
    const event = randomUUID();
    const point = `point-${seq}`;
    const met = kind === 'met' || kind === 'pass';
    const text = `${met ? 'Scarti diversi' : 'Stessa dispersione'} nel caso ${seq}.`;
    const item = { itemId: exercise, knowledgeTarget: target, targetRevision: revision, level: 3, type: kind === 'closed' ? 'completion' : 'open_short',
      prompt: `Esempio riservato ${seq}`, evaluation: { criteria: [{ id: point, text: 'Distingue media e dispersione' }, { id: 'unit', text: 'Specifica le unità' }] } };
    const answer = kind === 'declined' ? { kind: 'dont_know' } : { kind: 'answer', response: { type: item.type, text } };
    const assessment = kind === 'pretest' ? randomUUID() : null;
    if (assessment) await pool.query(`INSERT INTO assessment_runs (id, project_id, kind, status, started_at, concluded_at, conclusion_reason, question_limit)
      VALUES ($1,$2,'pretest','concluded',$3,$3,'exhausted',15)`, [assessment, projectId, at]);
    await pool.query(`INSERT INTO project_events (project_id, seq, event_id, event_type, occurred_at, caused_by, refs, data)
      VALUES ($1,$2,$3,'exercise_answer_submitted',$4,$5,$6,'{}')`, [projectId, seq, event, at, randomUUID(), { projectId, exerciseId: exercise }]);
    await pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement,
      evaluation_status, answer, answered_at, answer_event_id, assessment_run_id) VALUES ($1,$2,$3,$4,$5,$6,$7,'Obiettivo','evaluated',$8,$7,$9,$10)`,
    [exercise, accountId, projectId, item, target, revision, at, answer, event, assessment]);
    await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, completed_seq, accepted_at, completed_at)
      VALUES ($1,$2,$1,$3,'evaluate_exercise','completed',1,$4,$5,$5)`, [work, accountId, projectId, 100 - seq, at]);
    await pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at)
      VALUES ($1,$2,$3,1,'evaluated',$4,$4)`, [run, exercise, work, at]);
    const criteria = [{ id: point, met }, { id: 'unit', met: kind === 'pass' }];
    const detail = { flags: kind === 'flag' ? ['instruction_attempt'] : [], misconceptions: met ? [] : [
      { text: 'Equal means imply equal variance', quote: text, ...(kind === 'legacy' ? {} : { criterionId: point }) },
    ] };
    await pool.query(`INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision,
      outcome, criteria, detail, answered_at, engine_version, policy_version, created_at, after_clarification)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'engine','policy',$11,$12)`,
    [id, exercise, run, accountId, projectId, target, revision, kind === 'pass' ? 'pass' : met ? 'partial' : 'fail', JSON.stringify(criteria), detail, at, kind === 'help']);
    return id;
  }
  async function node() {
    const evidence = await readNodeEvidence(pool, projectId, accountId, targets);
    return tutorNode({ roadmap, concept, evidence, learning: null, inactive: new Map() });
  }
  async function contest(id: string) {
    await pool.query(`INSERT INTO evidence_contestations (event_id, project_id, evidence_id, exercise_id, seq, case_record, contested_at)
      SELECT $1, project_id, id, exercise_id, 100, '{}', $2 FROM exercise_evidences WHERE id=$3`, [randomUUID(), at, id]);
  }
  async function confirm(comparison: Comparison) {
    const client = await pool.connect();
    try { return await readConfirmedComparison(client, projectId, accountId, '2', comparison); } finally { client.release(); }
  }
  return { accountId, projectId, answer, node, contest, confirm };
}

describe('D11: Tutor history in the learner’s project', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);
  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('orders simultaneous answers by submission, not grading, and keeps only pointers beyond ten even across targets', async () => {
    const p = await project();
    const latest = await p.answer(14, 'miss');
    for (let seq = 13; seq >= 3; seq--) await p.answer(seq, 'pass', 't2');
    const met = await p.answer(2, 'met');
    const prior = await p.answer(1, 'miss');
    const summary = await p.node();
    expect(summary.recentEvidence).toHaveLength(10);
    expect(summary.recentEvidence[0]?.evidenceId).toBe(latest);
    expect(JSON.stringify(summary)).not.toMatch(/Esempio riservato [12]"|nel caso [12]\./);
    const comparison = { targetId: 't1', criterionId: 'point-14', misconceptionIndex: 0, evidenceId: latest,
      previousEvidenceId: prior, kind: 'after_success', metEvidenceId: met } as const;
    expect(summary.recentErrors).toEqual([comparison]);
    expect(await p.confirm(comparison)).toEqual({ point: 'Distingue media e dispersione', prompt: 'Esempio riservato 2' });
    await p.contest(met);
    expect(await p.confirm(comparison)).toBe('changed');
    const repeated = (await p.node()).recentErrors[0]!;
    expect(repeated).toMatchObject({ kind: 'repeated', previousEvidenceId: prior });
    await p.contest(prior);
    expect((await p.node()).recentErrors).toEqual([{ targetId: 't1', criterionId: 'point-14', misconceptionIndex: 0, evidenceId: latest, kind: 'observed' }]);
  });

  it('does not count another account, project, revision or target; a later answer or a withdrawn one supersedes a pending comparison', async () => {
    const p = await project();
    const other = await project();
    await other.answer(1, 'miss');
    await p.answer(1, 'miss', 't1', '1');
    await p.answer(2, 'miss', 'hidden');
    const first = await p.answer(3, 'miss');
    expect(await readNodeEvidence(database.pool, p.projectId, other.accountId, targets)).toEqual([]);
    expect((await p.node()).recentErrors).toEqual([expect.objectContaining({ evidenceId: first, kind: 'observed' })]);
    const second = await p.answer(4, 'miss');
    const comparison = { kind: 'repeated', targetId: 't1', criterionId: 'point-4', misconceptionIndex: 0, evidenceId: second, previousEvidenceId: first } as const;
    await p.answer(6, 'miss', 't1', '1');
    expect((await p.node()).recentErrors).toEqual([comparison]);
    expect(await p.confirm(comparison)).toEqual({ point: 'Distingue media e dispersione', prompt: 'Esempio riservato 3' });
    const third = await p.answer(5, 'pass');
    expect(await p.confirm(comparison)).toBe('superseded');
    await p.contest(third);
    const node = await p.node();
    expect(node.recentErrors).toEqual([]);
    expect(node.recentEvidence.map((row) => row.evidenceId)).toEqual([second, first]);
  });

  it('withdraws a saved comparison when the approved target changes before publication', async () => {
    const p = await project();
    const prior = await p.answer(1, 'miss');
    const met = await p.answer(2, 'met');
    const latest = await p.answer(3, 'miss');
    const saved = { kind: 'after_success', targetId: 't1', criterionId: 'point-3', misconceptionIndex: 0,
      evidenceId: latest, previousEvidenceId: prior, metEvidenceId: met } as const;
    expect((await p.node()).recentErrors).toEqual([saved]);
    await database.pool.query(`UPDATE project_roadmaps SET version=version+1,
      proposal=jsonb_set(proposal,'{targets,1,revision}','"3"') WHERE project_id=$1`, [p.projectId]);
    expect(await p.confirm(saved)).toEqual({ point: 'Distingue media e dispersione', prompt: 'Esempio riservato 2' });
    await database.pool.query(`UPDATE project_roadmaps SET version=version+1,
      proposal=jsonb_set(proposal,'{targets,0,revision}','"3"') WHERE project_id=$1`, [p.projectId]);
    expect(await p.confirm(saved)).toBe('superseded');
  });

  it('discards a saved comparison when a late grade changes the nearest pair or the intermediate success', async () => {
    const p = await project();
    const first = await p.answer(1, 'miss');
    const met = await p.answer(2, 'met');
    const latest = await p.answer(8, 'miss');
    const point = { targetId: 't1', criterionId: 'point-8', misconceptionIndex: 0, evidenceId: latest };
    const saved = { ...point, kind: 'after_success', previousEvidenceId: first, metEvidenceId: met } as const;
    expect((await p.node()).recentErrors).toEqual([saved]);
    const nearer = await p.answer(4, 'miss');
    expect(await p.confirm(saved)).toBe('changed');
    const repeated = { ...point, kind: 'repeated', previousEvidenceId: nearer } as const;
    expect(await p.confirm(repeated)).toEqual({ point: 'Distingue media e dispersione', prompt: 'Esempio riservato 4' });
    const closer = await p.answer(5, 'miss');
    expect(await p.confirm(repeated)).toBe('changed');
    const newerMet = await p.answer(6, 'met');
    expect(await p.confirm({ ...repeated, previousEvidenceId: closer })).toBe('changed');
    const revised = { ...saved, previousEvidenceId: closer, metEvidenceId: newerMet };
    expect((await p.node()).recentErrors).toEqual([revised]);
    await p.answer(7, 'met');
    expect(await p.confirm(revised)).toBe('changed');
  });

  it.each(['flag', 'help', 'pretest', 'declined', 'legacy', 'closed'] as const)('does not count %s as present or past support', async (kind) => {
    const p = await project();
    const first = await p.answer(1, 'miss');
    await p.answer(2, kind);
    expect((await p.node()).recentErrors).toEqual([]);
    await p.answer(3, 'miss');
    expect((await p.node()).recentErrors).toEqual([expect.objectContaining({ kind: 'repeated', previousEvidenceId: first })]);
  });
});
