import { expect, it } from 'vitest';
import type { NotebookPassage } from '../packages/contract/src/index';
import { createDatabase, recoverLessonAttempts } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const one = 'La replica sincrona propaga anche le cancellazioni. Non basta per tornare indietro.';
const two = 'Le copie isolate restano indipendenti dai dati attivi.';
const step = {
  passage: 1, support: 'propaga anche le cancellazioni', explanation: 'La replica riproduce gli errori oltre alle modifiche utili.',
  question: 'Un collega svuota una cartella. Passare al server gemello la farà riapparire? Perché?', check: 'Distingui un guasto da una cancellazione già replicata.',
};
const second = {
  passage: 2, support: 'restano indipendenti', explanation: 'Una copia separata non segue automaticamente le modifiche successive.',
  question: 'Un errore ha azzerato un registro. Un nastro in archivio può ancora essere utile? Perché?', check: 'Verifica se il nastro era separato dal registro.',
};
const answer = { name: 'submit_lesson', args: { steps: [step, second] } };

async function waitForWrite(db: ReturnType<typeof createDatabase>['pool'], holder: number, table: 'provider_attempts' | 'projects') {
  await expect.poll(async () => (await db.query(
    `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
       AND query ILIKE $2`, [holder, `%${table}%`])).rowCount, { timeout: 15_000 }).toBeGreaterThan(0);
}

it('una sola invocazione sui brani confermati, senza chat, credito o copie nei costi, anche con due invii', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId, send } = await project('Segreto del progetto');
    const foreign = await project('Deposito');
    await send('Segreto di chat', teach('Segreto del Tutor'));
    const save = async (id: string, text: string) => {
      const { refs } = await client.updateNotebook(id, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown: text } });
      return client.getNotebookDocument(id, refs.sourceId!);
    };
    const doc = await save(projectId, `${one}\n\n𝞴 ${one}\n\n${two}\n\nSegreto del documento`);
    const elsewhere = await save(foreign.projectId, one);
    const range = (quote: string) => ({ sourceId: doc.sourceId, version: doc.version, start: doc.text.lastIndexOf(quote), end: doc.text.lastIndexOf(quote) + quote.length });
    const a = range(one);
    const b = range(two);
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', passage: a, kind: 'note', note: 'Segreto della nota' } });
    const { disclosureId } = (await client.getProviderDisclosures()).find(d => d.role === 'tutor')!;
    const input = { requestId: newCommandId(), disclosureId, passages: [a, b], expectedActivationVersion: 1 };
    const generate = (patch: Partial<typeof input> = {}) => client.generateNotebookLesson(projectId, { ...input, ...patch });
    // Wait for the worker's own events before comparing the history and costs, without ignoring any change during the call.
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every(p => p.status !== 'pending');
    }, { timeout: 60_000 }).toBe(true);
    const before = await client.getProject(projectId);
    const n = requests.length;
    const costs = (await client.getProjectCosts(projectId)).outsideSessions.calls;
    for (const bad of [
      { ...a, version: a.version + 1 }, { ...a, start: a.end }, { ...a, end: doc.text.length + 1 },
      { ...a, start: doc.text.indexOf('𝞴') + 1 }, { ...a, end: a.start + 4 }, { ...a, version: 2 ** 32 },
      { sourceId: elsewhere.sourceId, version: elsewhere.version, start: 0, end: one.length }, b,
    ]) await expect(generate({ passages: [bad, b] })).rejects.toMatchObject({ status: 409, code: 'lesson_source' });
    await expect(generate({ disclosureId: '0'.repeat(64) })).rejects.toMatchObject({ status: 409, code: 'lesson_provider' });
    await expect(generate({ expectedActivationVersion: 0 })).rejects.toMatchObject({ status: 409, code: 'lesson_context' });
    await expect(generate({ passages: [] })).rejects.toBeInstanceOf(TypeError);
    await expect(generate({ passages: [a, b, a, b] })).rejects.toBeInstanceOf(TypeError);
    await expect(generate({ passages: [{ ...a, quote: 'testo alterato' } as NotebookPassage] })).rejects.toBeInstanceOf(TypeError);
    expect(requests).toHaveLength(n);
    enqueue({ ...answer, hold: gate.promise });
    const pending = generate();
    await expect.poll(() => requests.length).toBe(n + 1);
    await expect(generate()).rejects.toMatchObject({ status: 409 });
    await expect(generate({ requestId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    gate.resolve();
    await expect(pending).resolves.toEqual(answer.args);
    await expect(generate()).rejects.toMatchObject({ status: 409, code: 'lesson_sent' });
    expect(requests).toHaveLength(n + 1);
    const body = JSON.parse(requests[n]!);
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['submit_lesson']);
    expect(body.messages.at(-1)).toMatchObject({
      role: 'user', content: [{ type: 'text', text: `<brani>\n${JSON.stringify([one, two])}\n</brani>` }],
    });
    expect(requests[n]).not.toMatch(/Segreto|𝞴/);
    expect(requests[n]).not.toContain(doc.sourceId);
    const after = await client.getProject(projectId);
    for (const key of ['conversation', 'focus', 'learning', 'memory', 'exercises', 'coveredTargets', 'studyLevels', 'asOfSeq'] as const) {
      expect(after[key], key).toEqual(before[key]);
    }
    const attempts = () => db.query('SELECT status, validation, cause, raw_output, partial_text, trace, error_message FROM provider_attempts WHERE notebook_project_id=$1 ORDER BY status', [projectId]);
    expect((await attempts()).rows).toEqual([{ status: 'received', validation: 'accepted', cause: null, raw_output: null, partial_text: null, trace: null, error_message: null }]);
    enqueue({ name: 'submit_lesson', args: { steps: [step, { ...second, question: `${one} Perché?` }] } }, { ...answer, rateLimited: true });
    await expect(generate({ requestId: newCommandId() })).rejects.toMatchObject({ status: 422, code: 'lesson_invalid' });
    await expect(generate({ requestId: newCommandId() })).rejects.toMatchObject({ status: 503, code: 'lesson_failed' });
    expect(requests).toHaveLength(n + 3);
    expect((await attempts()).rows).toMatchObject([
      { status: 'failed', cause: 'invalid_output', validation: 'refused', raw_output: null },
      { status: 'received', validation: 'accepted', raw_output: null },
      { status: 'rejected', raw_output: null },
    ]);
    const total = (await client.getProjectCosts(projectId)).outsideSessions;
    expect(total.calls).toBe(costs + 3);
    // The test clock is fixed, so the costs page breaks ties using the random call ID.
    const byStatus = total.callList.filter(c => c.role === 'tutor').map(c => [c.status, c.provenance]).sort();
    expect(byStatus).toEqual([['failed', 'unknown'], ['received', 'unknown'], ['rejected', 'not_executed']]);
    expect((await client.getNotebook(projectId)).links).toEqual([]);
  } finally { gate.resolve(); await db.end(); await close(); }
}, 95_000);

it('scarta la lezione se durante la richiesta cambia il brano o inizia una prova valutata', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const blocker = await db.connect();
  try {
    const { projectId, send, begin } = await project('Replica');
    await send('Partiamo', teach('Una prima spiegazione.'));
    const { disclosureId } = (await client.getProviderDisclosures()).find(d => d.role === 'tutor')!;
    const save = (expectedVersion: number) => client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion, markdown: `${one}\n\nVersione ${expectedVersion}` } });
    const { refs } = await save(0);
    const sourceId = refs.sourceId!;
    const version = async () => (await client.getNotebookDocument(projectId, sourceId)).version;
    const make = (v: number) => client.generateNotebookLesson(projectId, { requestId: newCommandId(), expectedActivationVersion: 1, disclosureId, passages: [{ sourceId, version: v, start: 0, end: one.length }] });
    for (const [i, gate] of gates.entries()) {
      const n = requests.length;
      const v = await version();
      enqueue({ name: 'submit_lesson', args: { steps: [step] }, hold: gate.promise });
      const pending = make(v);
      await expect.poll(() => requests.length).toBe(n + 1);
      if (i === 0) await save(v);
      else {
        // The reply is valid. An exercise opens while the server is recording the cost, before delivery.
        await blocker.query('BEGIN');
        const row = await blocker.query(`SELECT pg_backend_pid() AS pid FROM provider_attempts
          WHERE notebook_project_id=$1 AND status='sending' FOR UPDATE`, [projectId]);
        gate.resolve();
        await waitForWrite(db, row.rows[0].pid, 'provider_attempts');
        await admit(db, projectId, 'a1');
        await begin('Vorrei fare un esercizio.', { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
        await expect.poll(async () => (await client.getProject(projectId)).exercises?.some(item => item.phase === 'awaiting_answer')).toBe(true);
        await blocker.query('COMMIT');
      }
      gate.resolve();
      const expected = { status: 409, code: i === 0 ? 'lesson_source' : 'lesson_context' };
      await expect(pending).rejects.toMatchObject(expected);
      const sent = requests.length;
      await expect(make(v)).rejects.toMatchObject(expected);
      expect(requests).toHaveLength(sent);
    }
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
  } finally {
    for (const g of gates) g.resolve();
    await blocker.query('ROLLBACK'); blocker.release(); await db.end(); await close();
  }
}, 110_000);

it('non trasmette un brano ritirato mentre prenota l’invio e recupera solo le chiamate interrotte dal riavvio', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const writer = await db.connect();
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId } = await project('Invio');
    const { disclosureId } = (await client.getProviderDisclosures()).find(d => d.role === 'tutor')!;
    const { refs } = await client.updateNotebook(projectId, {
      commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown: one },
    });
    const doc = await client.getNotebookDocument(projectId, refs.sourceId!);
    const generate = (requestId: string, version: number) => client.generateNotebookLesson(projectId, {
      requestId, disclosureId, expectedActivationVersion: 1, passages: [{ sourceId: doc.sourceId, version, start: 0, end: one.length }],
    });
    const cost = async (id: string) => (await db.query(`SELECT status, cost_provenance, cost_usd::float8 AS cost FROM provider_attempts
      WHERE notebook_project_id=$1 AND notebook_request_id=$2`, [projectId, id])).rows;
    const count = requests.length;
    // Same lock as update_notebook. Commit the new version after the reader checked the old one.
    await writer.query('BEGIN');
    const lock = await writer.query('SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
    const revoked = newCommandId();
    const pending = generate(revoked, doc.version);
    await waitForWrite(db, lock.rows[0].pid, 'provider_attempts');
    await writer.query('UPDATE notebook_sources SET version=version+1 WHERE id=$1', [doc.sourceId]);
    await writer.query('COMMIT');
    await expect(pending).rejects.toMatchObject({ status: 409, code: 'lesson_source' });
    expect(await cost(revoked)).toEqual([{ status: 'rejected', cost_provenance: 'not_executed', cost: 0 }]);
    expect(requests).toHaveLength(count);

    const interrupted = newCommandId();
    enqueue({ name: 'submit_lesson', args: { steps: [step] }, hold: hold.promise });
    const lost = generate(interrupted, doc.version + 1).then(() => 'delivered', () => 'disconnected');
    await expect.poll(() => requests.length).toBe(count + 1);
    await recoverLessonAttempts(db, environment.clock.now());
    expect(await cost(interrupted)).toEqual([{ status: 'sending', cost_provenance: 'unknown', cost: null }]);
    await environment.killWeb();
    hold.resolve();
    expect(await lost).toBe('disconnected');
    await environment.restart();
    await expect.poll(() => cost(interrupted)).toEqual([{ status: 'uncertain', cost_provenance: 'unknown', cost: null }]);
    expect(requests).toHaveLength(count + 1);
  } finally {
    hold.resolve(); await writer.query('ROLLBACK'); writer.release(); await db.end(); await close();
  }
}, 95_000);

it.each(['invio', 'consegna'])('rispetta una revoca durante l’attesa del progetto prima di %s, senza trattenere il progetto sui costi', async boundary => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const writer = await db.connect();
  const costs = await db.connect();
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId } = await project('Revoca');
    const { disclosureId } = (await client.getProviderDisclosures()).find(d => d.role === 'tutor')!;
    const { refs } = await client.updateNotebook(projectId, {
      commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown: one },
    });
    const { sourceId, version } = await client.getNotebookDocument(projectId, refs.sourceId!);
    const requestId = newCommandId();
    const count = requests.length;
    enqueue({ name: 'submit_lesson', args: { steps: [step] }, hold: gate.promise });
    // Let the FK check on the durable claim through, but not the final FOR SHARE.
    async function lockProject() {
      await writer.query('BEGIN');
      return (await writer.query('SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR NO KEY UPDATE', [projectId])).rows[0].pid;
    }
    let pid = boundary === 'invio' ? await lockProject() : null;
    const pending = client.generateNotebookLesson(projectId, {
      requestId, disclosureId, expectedActivationVersion: 1, passages: [{ sourceId, version, start: 0, end: one.length }],
    });
    if (boundary === 'consegna') {
      await expect.poll(() => requests.length).toBe(count + 1);
      pid = await lockProject();
    }
    gate.resolve();
    await waitForWrite(db, pid, 'projects');
    await client.revokeAllSessions();
    if (boundary === 'invio') {
      await costs.query('BEGIN');
      const hold = await costs.query(`SELECT pg_backend_pid() AS pid FROM provider_attempts
        WHERE notebook_request_id=$1 AND status='sending' FOR UPDATE`, [requestId]);
      await writer.query('COMMIT');
      await waitForWrite(db, hold.rows[0].pid, 'provider_attempts');
      // Another edit must be able to acquire the project while the refusal waits for the ledger.
      await writer.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE NOWAIT', [projectId]);
      await costs.query('COMMIT');
    } else await writer.query('COMMIT');
    await expect(pending).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(requests).toHaveLength(count + (boundary === 'invio' ? 0 : 1));
    const result = await db.query('SELECT status, cost_provenance FROM provider_attempts WHERE notebook_request_id=$1', [requestId]);
    expect(result.rows).toEqual([boundary === 'invio'
      ? { status: 'rejected', cost_provenance: 'not_executed' }
      : { status: 'received', cost_provenance: 'unknown' }]);
  } finally {
    gate.resolve();
    for (const connection of [costs, writer]) { await connection.query('ROLLBACK'); connection.release(); }
    await db.end(); await close();
  }
}, 95_000);
