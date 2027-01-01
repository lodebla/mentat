import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codingFilesProblem, validCodePath } from '../packages/contract/src/index';
import { canReuseTutorArtifact, createDatabase, listReusableTutorArtifacts } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { artifactAnswer, explainAnswer } from './e2e/support/fixtb-study';
import { doublePlan } from './fixtures/coding';
import { studyEnvironment } from './fixtures/study';

describe('Esercizi di codice', () => {
  let study: Awaited<ReturnType<typeof studyEnvironment>>;
  beforeAll(async () => { study = await studyEnvironment(); }, 120_000);
  afterAll(async () => { await study?.close(); }, 60_000);

  it('limita i percorsi alla cartella virtuale e conta il testo, non il numero di caratteri JSON', () => {
    for (const path of ['.', 'a/../b', 'main.js/', './file', '/etc', 'C:/sys', 'a\\b', 'a//b', 'x\0x', 'a\nb']) expect(validCodePath(path)).toBe(false);
    const full = Array.from({ length: 4 }, (_, n) => ({ path: `lib/${n}.js`, content: 'a'.repeat(100_000) }));
    expect(codingFilesProblem(full, 'lib/0.js')).toBeUndefined();
    expect(codingFilesProblem([...full, { path: 'x', content: 'b' }], 'lib/0.js')).toBeTruthy();
    expect(codingFilesProblem([{ path: 'main.js', content: 'a'.repeat(100_001) }], 'main.js')).toBeTruthy();
    expect(codingFilesProblem([full[0]!, full[0]!], 'lib/0.js')).toBeTruthy();
    expect(codingFilesProblem([{ path: 'index.ts', content: 'console.log(1)' }], 'index.ts')).toBeTruthy();
  });

  it('non pubblica uno starter invalido. La modifica concorrente, la ripresa e il reset non perdono la versione confermata', async () => {
    const { client, environment } = study;
    const { projectId, sessionId, send } = await study.project('Funzioni');
    const entry = await send('Voglio provare in JavaScript.', artifactAnswer('File assente', { ...doublePlan, entry: 'manca.js' }), artifactAnswer('Prova un raddoppio.', doublePlan));
    expect(entry.text).toBe('Prova un raddoppio.');
    expect(JSON.stringify(entry)).not.toContain('module.exports');
    const artifactId = entry.artifacts![0]!.artifactId;
    const id = { artifactId, sessionId };
    const load = async () => (await client.getCodeWorkspace(projectId, id)).workspace;
    const zero = { files: doublePlan.files, entry: 'main.js', stage: 0, version: 0 };
    expect(await load()).toEqual(zero);
    await expect(client.getCodeWorkspace(randomUUID(), id)).rejects.toMatchObject({ status: 404 });
    await expect(client.getCodeWorkspace(projectId, { ...id, sessionId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    const writes = ['PRIVATO-2381', 'PRIVATO-3022'].map((marker) => ({ ...id, commandId: newCommandId(), expectedVersion: 0,
      draft: { entry: 'main.js', stage: 1, files: [{ path: 'main.js', content: `module.exports = n => n * 2; // ${marker}` }] } }));
    const save = (input: typeof writes[number]) => client.saveCodeWorkspace(projectId, input);
    await expect(save({ ...writes[0]!, draft: { ...writes[0]!.draft, stage: 2 } })).rejects.toMatchObject({ status: 400 });
    const results = await Promise.allSettled(writes.map(save));
    const success = results.findIndex((r) => r.status === 'fulfilled');
    expect(success).toBeGreaterThanOrEqual(0);
    const stored = writes[success]!;
    expect(results[1 - success]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    expect(results[success]).toMatchObject({ status: 'fulfilled', value: await save(stored) });
    await expect(save({ ...stored, draft: writes[1 - success]!.draft })).rejects.toMatchObject({ status: 409 });
    expect(await load()).toEqual({ ...stored.draft, version: 1 });
    await send('Dammi un suggerimento.', explainAnswer('Che cosa cambia?'));
    expect(study.requests.join('')).not.toContain('PRIVATO-');
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain('PRIVATO-');
    const { pool } = createDatabase(environment.databaseUrl);
    try {
      const { account_id: accountId } = (await pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0]!;
      const scope = { projectId, accountId, sessionId: id.sessionId, conceptId: 'a', labsEnabled: false };
      expect(await listReusableTutorArtifacts(pool, scope)).toEqual([]);
      expect(await canReuseTutorArtifact(pool, scope, { artifactId, version: 1 })).toBe(false);
      expect(await canReuseTutorArtifact(pool, { ...scope, labsEnabled: true }, { artifactId, version: 1 })).toBe(true);
      const publicCopies = await pool.query(`SELECT payload AS copy FROM commands WHERE project_id=$1 UNION ALL SELECT data FROM project_events WHERE project_id=$1`, [projectId]);
      expect(JSON.stringify(publicCopies.rows)).not.toContain('PRIVATO-');
      await client.saveCodeWorkspace(projectId, { ...id, commandId: newCommandId(), expectedVersion: 1, draft: null });
      expect(await load()).toEqual({ ...zero, version: 2 });
      await expect(save({ ...stored, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
      await save({ ...stored, commandId: newCommandId(), expectedVersion: 2 });
      const next = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'a', newChat: true });
      const reused = { artifactId, sessionId: next.refs.sessionId! };
      await expect(client.getCodeWorkspace(projectId, reused)).rejects.toMatchObject({ status: 404 });
      await send('Riproviamo il raddoppio.', { name: 'list_artifacts', args: { conceptId: 'a' } }, artifactAnswer('Riproviamo.', { artifactId, version: 1 }));
      expect(await client.getCodeWorkspace(projectId, reused)).toEqual({ plan: doublePlan, workspace: zero });
      await expect(save({ ...stored, expectedVersion: 3, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
      await save({ ...stored, ...reused, commandId: newCommandId() });
      await environment.runCli(['erase', '--session', reused.sessionId]);
      expect((await pool.query('SELECT session_id FROM coding_workspaces WHERE project_id=$1', [projectId])).rows).toEqual([{ session_id: sessionId }]);
      await client.archiveProject(projectId, { commandId: newCommandId() });
      await expect(load()).rejects.toMatchObject({ status: 404 });
      await expect(save({ ...stored, expectedVersion: 3, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    } finally { await pool.end(); }
  }, 120_000);

  it('non rende nuovamente eseguibile un blocco segnalato', async () => {
    const { client } = study;
    const { projectId, sessionId, send } = await study.project('Moduli');
    const entry = await send('Proviamo.', artifactAnswer('Calcola il doppio.', doublePlan));
    const artifactId = entry.artifacts![0]!.artifactId;
    await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId, version: 1, kind: 'report', value: { reason: 'wrong' } });
    await expect(client.getCodeWorkspace(projectId, { sessionId, artifactId })).rejects.toMatchObject({ status: 404 });
    await expect(client.saveCodeWorkspace(projectId, { sessionId, artifactId, commandId: newCommandId(), expectedVersion: 0, draft: null })).rejects.toMatchObject({ status: 404 });
  }, 90_000);
});
