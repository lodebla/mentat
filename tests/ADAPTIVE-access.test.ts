import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createDatabase, reviewTargetLinks } from '../packages/db/src/index';
import { readStudyCoach, setStudyCoach } from '../packages/db/src/study-mentoring';
import { readWaitingPractice } from '../packages/db/src/waiting-practice';
import { createTestEnvironment } from '../packages/testing/src/index';

it('separa le letture del metodo, degli allenamenti e delle relazioni e non riusa il consenso per un comando diverso', async () => {
  const environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  const db = createDatabase(environment.databaseUrl).pool;
  const now = environment.clock.now();
  const accountId = randomUUID();
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const owner = { accountId, projectId, sessionId, now };
  const other = { ...owner, accountId: randomUUID() };
  try {
    for (const id of [accountId, other.accountId]) {
      await db.query(`INSERT INTO accounts (id,email,password_hash,created_at) VALUES ($1,$2,'test',$3)`, [id, `${id}@example.test`, now]);
    }
    await db.query(`INSERT INTO projects (id,account_id,topic,status,created_at,updated_at) VALUES ($1,$2,'Area','ready',$3,$3)`, [projectId, accountId, now]);
    await db.query(`INSERT INTO project_roadmaps (project_id,version,status,proposal,performance_version) VALUES ($1,1,'approved',$2,1)`,
      [projectId, { version: '1', concepts: [{ id: 'a', title: 'Area', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't', conceptId: 'a', requiredLevel: 2, revision: '1', statement: 'Area' }], performances: [] }]);
    await db.query(`INSERT INTO learning_sessions (id,account_id,project_id,node_id,status,activation_version,started_at,activated_at)
      VALUES ($1,$2,$3,'a','active',1,$4,$4)`, [sessionId, accountId, projectId, now]);
    const preferences = { minutes: 5 as const, experiment: true, technique: null, waitingEnabled: false };
    const command = { ...owner, commandId: randomUUID(), change: { type: 'preferences' as const, expectedVersion: 0, preferences } };
    expect(await setStudyCoach(db, command)).toMatchObject({ kind: 'completed' });
    const revoke = { ...command.change, preferences: { ...preferences, experiment: false }, expectedVersion: 1 };
    expect(await setStudyCoach(db, { ...command, change: revoke })).toMatchObject({ kind: 'command_id_reused' });
    expect(await setStudyCoach(db, { ...command, commandId: randomUUID() })).toMatchObject({ kind: 'stale' });
    expect(await readStudyCoach(db, owner)).toMatchObject({ preferences, version: 1 });
    expect(await readStudyCoach(db, other)).toBeUndefined();
    expect(await readWaitingPractice(db, owner)).toEqual({ state: 'idle', available: false });
    expect(await readWaitingPractice(db, other)).toBeUndefined();
    expect(await reviewTargetLinks(db, owner)).toEqual([]);
    await expect(reviewTargetLinks(db, other)).rejects.toThrow(/Progetto personale non disponibile/);
  } finally { await db.end(); await environment.close(); }
});
