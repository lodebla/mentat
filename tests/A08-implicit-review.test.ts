import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { createDatabase, reviewTargetLinks } from '../packages/db/src/index';
import { readMemoryObservations } from '../packages/db/src/learning-progress';
import { readProjectMemoryPolicy } from '../packages/db/src/memory-policies';
import { projectSchedule, studyMemoryReport } from '../packages/db/src/study-memory';
import { buildMemoryPolicyDefinition } from '../packages/engine/src/index';
import { createTestEnvironment } from '../packages/testing/src/index';
import { recordStudyOutcome } from './fixtures/adaptive';

const origin = Date.parse('2026-02-01T09:00:00Z');
const at = (hours: number) => new Date(origin + hours * 3_600_000);

async function example(db: ReturnType<typeof createDatabase>['pool']) {
  const accountId = randomUUID();
  const projectId = randomUUID();
  const targets = ['a1', 'a2', 'a3'].map((id) => ({ id, conceptId: 'a', requiredLevel: 3, revision: '1', statement: id }));
  await db.query(`INSERT INTO accounts (id,email,password_hash,created_at) VALUES ($1,$2,'test',$3)`, [accountId, `${accountId}@example.test`, at(-200)]);
  await db.query(`INSERT INTO projects (id,account_id,topic,status,created_at,updated_at) VALUES ($1,$2,'Area','ready',$3,$3)`, [projectId, accountId, at(-200)]);
  await db.query(`INSERT INTO project_roadmaps (project_id,version,status,proposal,performance_version) VALUES ($1,1,'approved',$2,1)`,
    [projectId, { version: '1', targets, concepts: [{ id: 'a', title: 'Area', estimatedMinutes: 30, prerequisiteIds: [] }], performances: [] }]);
  const policy = await readProjectMemoryPolicy(db, projectId);
  const record = (id: string, hour: number, pass = true) => recordStudyOutcome(db, projectId, accountId, id, at(hour), id === 'a1' ? 'recall' : 'open', pass);
  const observe = () => readMemoryObservations(db, projectId);
  const schedule = async (rows?: Awaited<ReturnType<typeof observe>>) => {
    const plan = await projectSchedule(db, projectId, rows ?? await observe(), policy);
    return (await plan.forTarget('a1', '1')).memory;
  };
  const report = (now: Date) => studyMemoryReport(db, projectId, targets, now);
  await record('a1', -144);
  await record('a1', 0);
  const original = await schedule();
  if (original.status !== 'scheduled') throw new Error('Richiami senza calendario');
  return { accountId, projectId, original, observe, record, schedule, report, policy };
}

const it = test.extend<{ sample: Awaited<ReturnType<typeof example>> & { db: ReturnType<typeof createDatabase>['pool'] } }>({
  sample: async ({}, use) => {
    const environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    const db = createDatabase(environment.databaseUrl).pool;
    try { await use({ db, ...await example(db) }); } finally { await db.end(); await environment.close(); }
  },
});

it('vale l’ordine delle risposte, anche allo stesso millisecondo e con correzioni in ordine inverso', async ({ sample }) => {
  const { record, observe, schedule, original } = sample;
  await record('a2', 0);
  const rows = await observe();
  const use = rows.find((row) => row.targetId === 'a2')!;
  const recall = rows.find((row) => row.targetId === 'a1' && row.answeredAt === at(0).toISOString())!;
  const first = rows.find((row) => row.answeredAt === at(-144).toISOString())!;
  const after = await schedule([first, { ...recall, answerSequence: 4, sequence: 10 }, { ...use, answerSequence: 5, sequence: 8 }]);
  expect(after).toMatchObject({ deferralEvidenceId: use.id, supportEvidenceIds: original.supportEvidenceIds });
  expect(await schedule([first, { ...use, answerSequence: 3 }, { ...recall, answerSequence: 4 }])).toEqual(original);
  expect(await schedule([first, recall, use])).toEqual(original);
});

it('una correzione alla scadenza ordinaria o dopo non toglie il ripasso già dovuto', async ({ sample }) => {
  const { record, observe, schedule, original } = sample;
  await record('a2', 1);
  const due = Date.parse(original.dueAt);
  const rows = await observe();
  const recorded = (ms: number) => schedule(rows.map((row) => row.targetId === 'a2' ? { ...row, recordedAt: new Date(due + ms).toISOString() } : row));
  expect.soft(await recorded(0)).toEqual(original);
  expect.soft(await recorded(1)).toEqual(original);
  expect(await recorded(-1)).toHaveProperty('deferralEvidenceId');
});

it('un errore non smentisce il legame se il primo richiamo successivo era riuscito', async ({ sample }) => {
  const { record, schedule } = sample;
  await record('a2', 1);
  await record('a1', 24);
  await record('a3', 25);
  await record('a1', 48, false);
  await record('a1', 72);
  await record('a1', 144);
  const recovered = await schedule();
  await record('a3', 145);
  expect(await schedule()).toEqual(recovered);
  await record('a2', 146);
  expect(await schedule()).toHaveProperty('deferralEvidenceId');
});

it('la scadenza salvata resta spiegabile oltre le ultime venti risposte, cambia fonte e si esaurisce', async ({ sample }) => {
  const { record, report, schedule, original, db, projectId, accountId, policy } = sample;
  await record('a2', 1);
  for (let i = 0; i < 20; i++) await record('a3', 2 + i / 60);
  const moved = await schedule();
  expect((await report(at(3))).deferrals).toEqual([]);
  await db.query(`INSERT INTO target_memory_states(project_id,target_id,target_revision,last_event_seq,memory,policy)
    VALUES ($1,'a1','1',1,$2,$3)`, [projectId, moved, policy]);
  const current = await report(at(3));
  expect(current.links.map((link) => link.sourceTargetId)).toEqual(Array(20).fill('a3'));
  expect(current.deferrals).toMatchObject([{ sourceTargetId: 'a2', targetId: 'a1', originalDueAt: original.dueAt, dueAt: moved.dueAt }]);
  const ctx = { projectId, accountId, now: at(3) };
  const links = await reviewTargetLinks(db, { ...ctx, confirmed: true });
  if (!Array.isArray(links)) throw new Error('Elenco non disponibile');
  const causes = links.filter((link) => link.deferredUntil === moved.dueAt);
  expect(causes).toHaveLength(1);
  await reviewTargetLinks(db, { ...ctx, revoke: { workId: causes[0].workId, targetId: 'a1' } });
  expect((await report(at(3))).deferrals).toMatchObject([{ sourceTargetId: 'a3', dueAt: moved.dueAt }]);
  const expired = await report(new Date(moved.dueAt!));
  expect(expired.deferrals).toEqual([]);
  expect(expired.links.every((row) => !row.extensionHours)).toBe(true);
});

it('spiega il rinvio usando i parametri salvati con la scheda anche quando sono diversi da quelli correnti', async ({ sample }) => {
  const { db, projectId, record, observe, report, original } = sample;
  await record('a2', 1);
  const policy = { ...await buildMemoryPolicyDefinition({ configuration: { desiredRetention: 0.94 } }), schedulerPolicyVersion: 'saved' };
  const plan = await projectSchedule(db, projectId, await observe(), policy);
  const before = (await plan.originalForTarget('a1', '1')).memory;
  const after = (await plan.forTarget('a1', '1')).memory;
  expect(before.dueAt).not.toBe(original.dueAt);
  expect(after.dueAt).not.toBe(before.dueAt);
  await db.query(`INSERT INTO target_memory_states (project_id,target_id,target_revision,last_event_seq,memory,policy)
    VALUES ($1,'a1','1',1,$2,$3)`, [projectId, after, policy]);

  const result = await report(at(2));
  expect(result.deferrals).toMatchObject([{ originalDueAt: before.dueAt, dueAt: after.dueAt }]);
  expect(result.links[0]!.extensionHours).toBe((Date.parse(after.dueAt!) - Date.parse(before.dueAt!)) / 3_600_000);
});
