// F22, fixes from the review before the merge, at the database and worker boundary (the export built in process, as the worker does):
// an erasure and a new request serialised per account (L1), one archive per account (M2), the lease renewed while waiting for a slot and
// inside a long category (M1), nothing built or emailed for a deactivated account (L4), and the Tutor's contents, pretests and test-outs
// in the archive as the learner saw them, without what the app withholds (M4).
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runDataExports, sweepDataExports } from '../apps/worker/src/data-export';
import {
  claimDataExport, claimDataExportEmail, completeDataExport, createDatabase, listAccountNotifications, readDataExportView, requestDataExport,
  withdrawAccountDataExports, type DataExportCategory, type DatabaseConnection,
} from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const NOW = new Date('2026-03-02T10:00:00.000Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
// The lease of the M1 tests: short enough to outlast it a few times, long enough that a busy machine still renews it (every third).
const LEASE_SECONDS = 2;
const LEASE_MS = LEASE_SECONDS * 1000;

let environment: TestEnvironment | undefined;
let database: DatabaseConnection;
let directory = '';
const previousExportDirectory = process.env.MENTAT_EXPORT_DIR;
// Every connection of the test's pool, until its socket is closed (`pool.end()` resolves before that).
const connectionsClosed: Promise<unknown>[] = [];

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  database = createDatabase(environment.databaseUrl);
  database.pool.on('connect', (client) => { connectionsClosed.push(once(client, 'end')); });
  directory = mkdtempSync(join(tmpdir(), 'mentat-f22-review-'));
  process.env.MENTAT_EXPORT_DIR = directory;
}, 120_000);

// Each test starts from an empty queue: whatever a test left pending or running is closed.
afterEach(async () => {
  await database.pool.query("UPDATE data_exports SET status = 'failed', failed_at = clock_timestamp(), failure_code = 'test', lease_until = NULL WHERE status IN ('pending', 'running')");
});

afterAll(async () => {
  // Without web and worker the test database is dropped right away: a connection still saying goodbye would get the server's
  // termination (57P01) with nobody listening. Wait until every socket is closed.
  await database?.pool.end();
  await Promise.allSettled(connectionsClosed);
  await environment?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  if (previousExportDirectory === undefined) delete process.env.MENTAT_EXPORT_DIR;
  else process.env.MENTAT_EXPORT_DIR = previousExportDirectory;
}, 60_000);

/** A worker whose background slot is free at once. */
const freeSlot = { run: async (_work: unknown, operation: (slot: number) => Promise<void>) => { await operation(1); } };

async function account(): Promise<string> {
  const accountId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', NOW]);
  return accountId;
}

async function request(accountId: string, emailAvailable = false): Promise<string> {
  const result = await requestDataExport(database.pool, { accountId, commandId: newCommandId(), now: NOW, emailAvailable });
  if (result.kind !== 'completed') throw new Error(`Export refused: ${result.kind}`);
  return result.receipt.exportId;
}

async function stateOf(exportId: string): Promise<{ status: string; attempt_count: number }> {
  return (await database.pool.query<{ status: string; attempt_count: number }>('SELECT status, attempt_count FROM data_exports WHERE id = $1', [exportId])).rows[0]!;
}

function zipEntries(archive: Buffer): Map<string, string> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, string>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    entries.set(name, inflateRawSync(archive.subarray(start, start + compressedSize)).toString('utf8'));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return entries;
}

describe('F22 review fixes', () => {
  it('L1: an erasure holds the account export lock until it commits, so a request made meanwhile waits and its export comes after the erasure', async () => {
    const accountId = await account();
    const erasure = await database.pool.connect();
    try {
      await erasure.query('BEGIN');
      await withdrawAccountDataExports(erasure, accountId, NOW);
      const requested = requestDataExport(database.pool, { accountId, commandId: newCommandId(), now: NOW, emailAvailable: false });
      // The request waits for the erasure's lock: it cannot create an export the withdrawal did not see.
      await expect.poll(async () => (await database.pool.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      )).rows[0]!.waiting, { timeout: 30_000 }).toBe(1);
      await erasure.query('COMMIT');
      expect((await requested).kind).toBe('completed');
    } finally {
      // A failed assertion leaves the transaction open: the connection goes back to the pool without it.
      await erasure.query('ROLLBACK').catch(() => undefined);
      erasure.release();
    }
  }, 60_000);

  it('L1: an erasure withdraws the export being built: the worker cannot complete it', async () => {
    const accountId = await account();
    const exportId = await request(accountId);
    const claimed = await claimDataExport(database.pool, NOW);
    expect(claimed?.exportId).toBe(exportId);
    const erasure = await database.pool.connect();
    try {
      await erasure.query('BEGIN');
      await withdrawAccountDataExports(erasure, accountId, NOW);
      await erasure.query('COMMIT');
    } finally {
      erasure.release();
    }
    const file = join(directory, `${exportId}.zip`);
    expect(await completeDataExport(database.pool, { exportId, attempt: claimed!.attempt, byteSize: 1, linkDays: 7, now: NOW }, () => writeFile(file, 'x'))).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect((await readDataExportView(database.pool, accountId, NOW))?.status).toBe('failed');
  }, 60_000);

  it('M2: a new request replaces the ready archive: the previous export expires and its file leaves the disk, one archive per account', async () => {
    const accountId = await account();
    const first = await request(accountId);
    await runDataExports(database, freeSlot, () => NOW, 7);
    expect(await stateOf(first)).toMatchObject({ status: 'completed' });
    const firstFile = join(directory, `${first}.zip`);
    expect(existsSync(firstFile)).toBe(true);

    const second = await request(accountId);
    expect(await stateOf(first)).toMatchObject({ status: 'expired' });
    expect(await listAccountNotifications(database.pool, accountId, NOW)).toEqual([]);
    await sweepDataExports(database, NOW);
    expect(existsSync(firstFile)).toBe(false);
    await runDataExports(database, freeSlot, () => NOW, 7);
    expect(await stateOf(second)).toMatchObject({ status: 'completed' });
    expect([first, second].filter((exportId) => existsSync(join(directory, `${exportId}.zip`)))).toEqual([second]);
    expect((await listAccountNotifications(database.pool, accountId, NOW)).map(({ exportId }) => exportId)).toEqual([second]);
  }, 120_000);

  it('keeps the downloadable ZIP intact when an earlier attempt finishes after a takeover', async () => {
    const accountId = await account();
    const exportId = await request(accountId);
    const first = await claimDataExport(database.pool, NOW);
    await database.pool.query("UPDATE data_exports SET lease_until = clock_timestamp() - interval '1 minute' WHERE id = $1", [exportId]);
    await runDataExports(database, freeSlot, () => NOW, 7);
    const file = join(directory, `${exportId}.zip`);
    const winningArchive = readFileSync(file);
    expect(zipEntries(winningArchive).has('manifest.json')).toBe(true);
    expect(await completeDataExport(database.pool, { exportId, attempt: first!.attempt, byteSize: 5, linkDays: 7, now: NOW }, () => writeFile(file, 'stale'))).toBe(false);
    expect(readFileSync(file).equals(winningArchive)).toBe(true);
    expect((await readDataExportView(database.pool, accountId, NOW))?.status).toBe('completed');
  }, 60_000);

  it('M1: renews the lease while the export waits for a background slot, so no other worker takes it', async () => {
    const accountId = await account();
    const exportId = await request(accountId);
    const slot = Promise.withResolvers<void>();
    const busySlot = { run: async (_work: unknown, operation: (slot: number) => Promise<void>) => { await slot.promise; await operation(1); } };
    const running = runDataExports(database, busySlot, () => NOW, 7, { leaseSeconds: LEASE_SECONDS, categories: [] });
    // Claimed by the build first (two first claims at once would race for it), then over two leases long: nobody else takes it.
    await expect.poll(async () => (await stateOf(exportId)).status, { timeout: 30_000 }).toBe('running');
    for (let check = 0; check < 9; check += 1) {
      await delay(LEASE_MS / 4);
      expect(await claimDataExport(database.pool, NOW)).toBeNull();
    }
    slot.resolve();
    await running;
    expect(await stateOf(exportId)).toEqual({ status: 'completed', attempt_count: 1 });
  }, 60_000);

  it('M1: renews the lease inside a category longer than the lease, so no other worker takes it', async () => {
    const accountId = await account();
    const exportId = await request(accountId);
    const long: DataExportCategory = {
      id: 'long', producer: 'test', file: 'data/long.json', schemaVersion: '1', description: 'A category longer than the lease.', fields: [],
      // Fast records for over two leases, whatever the pace of the machine.
      async *records() {
        const until = Date.now() + 2.25 * LEASE_MS;
        for (let index = 0; Date.now() < until; index += 1) {
          await delay(3);
          yield { index };
        }
      },
    };
    let finished = false;
    const running = runDataExports(database, freeSlot, () => NOW, 7, { leaseSeconds: LEASE_SECONDS, categories: [long] }).finally(() => { finished = true; });
    // The other worker starts trying once the build has claimed the export (two first claims at once would race for it).
    await expect.poll(async () => (await stateOf(exportId)).status, { timeout: 30_000 }).toBe('running');
    const taken: string[] = [];
    while (!finished) {
      const other = await claimDataExport(database.pool, NOW);
      if (other) taken.push(other.exportId);
      await delay(200);
    }
    await running;
    expect(taken).toEqual([]);
    expect(await stateOf(exportId)).toEqual({ status: 'completed', attempt_count: 1 });
  }, 60_000);

  // SUITE: the renewal inside a category came every 100 records; records slower than a hundredth of the lease (a busy machine, a slow
  // disk) let it lapse and another worker took the export. The lease is kept by time, whatever the pace of the records.
  it('M1: keeps the lease while a category yields records slower than the lease allows per hundred, so no other worker takes it', async () => {
    const accountId = await account();
    const exportId = await request(accountId);
    const slow: DataExportCategory = {
      id: 'slow', producer: 'test', file: 'data/slow.json', schemaVersion: '1', description: 'Records slower than the lease per hundred.', fields: [],
      // Far fewer than a hundred records per lease, for over two leases.
      async *records() {
        const until = Date.now() + 2.25 * LEASE_MS;
        for (let index = 0; Date.now() < until; index += 1) {
          await delay(LEASE_MS / 40);
          yield { index };
        }
      },
    };
    let finished = false;
    const running = runDataExports(database, freeSlot, () => NOW, 7, { leaseSeconds: LEASE_SECONDS, categories: [slow] }).finally(() => { finished = true; });
    await expect.poll(async () => (await stateOf(exportId)).status, { timeout: 30_000 }).toBe('running');
    const taken: string[] = [];
    while (!finished) {
      const other = await claimDataExport(database.pool, NOW);
      if (other) taken.push(other.exportId);
      await delay(200);
    }
    await running;
    expect(taken).toEqual([]);
    expect(await stateOf(exportId)).toEqual({ status: 'completed', attempt_count: 1 });
  }, 60_000);

  it('L4: builds nothing and sends no email for a deactivated account (V12)', async () => {
    const accountId = await account();
    const exportId = await request(accountId, true);
    const deactivate = (when: Date | null) => database.pool.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [accountId, when]);
    await deactivate(NOW);
    expect(await claimDataExport(database.pool, NOW)).toBeNull();
    await deactivate(null);
    const claimed = await claimDataExport(database.pool, NOW);
    expect(claimed?.exportId).toBe(exportId);
    expect(await completeDataExport(database.pool, { exportId, attempt: claimed!.attempt, byteSize: 1, linkDays: 7, now: NOW },
      () => writeFile(join(directory, `${exportId}.zip`), 'x'))).toBe(true);
    // Completed just before the deactivation: the email waits for the reactivation.
    await deactivate(NOW);
    expect(await claimDataExportEmail(database.pool)).toBeNull();
    await deactivate(null);
    expect((await claimDataExportEmail(database.pool))?.exportId).toBe(exportId);
  }, 60_000);

  it('M4: the archive holds the Tutor contents as the learner saw them, earlier chart versions, pretests and test-outs, never a result still withheld', async () => {
    const accountId = await account();
    const projectId = randomUUID();
    const sessionId = randomUUID();
    const turnId = randomUUID();
    const pool = database.pool;
    await pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Join f22-review', 'ready', $3, $3)", [projectId, accountId, NOW]);
    await pool.query('INSERT INTO learn_mentat_projects (project_id, account_id, follows_installed_version, created_at) VALUES ($1, $2, false, $3)', [projectId, accountId, NOW]);
    await pool.query("INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4)", [sessionId, accountId, projectId, NOW]);
    await pool.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at) VALUES ($1, $2, $3, $4, 1, 'completed', $5, $5)", [turnId, sessionId, projectId, accountId, at(1)]);
    let seq = 0;
    const entry = async (text: string) => {
      const id = randomUUID();
      seq += 1;
      await pool.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action) VALUES ($1, $2, $3, $4, $5, 'tutor', $6, 'artifact')", [id, sessionId, projectId, turnId, seq, text]);
      return id;
    };
    const block = async (type: string, content: object, summary: string) => {
      const id = randomUUID();
      await pool.query('INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)',
        [id, await entry(`Guarda il blocco ${type}.`), sessionId, projectId, type, JSON.stringify(content), summary]);
      return id;
    };
    let workSeq = 0;
    const diagram = async (input: { entryId: string; svg: string; summary: string; blockId?: string; revealIndex?: number; contentVersion?: number }) => {
      const id = randomUUID();
      workSeq += 1;
      await pool.query("INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'generate_artifact', 'completed', $4, $5, $5)",
        [id, accountId, projectId, workSeq, NOW]);
      await pool.query(
        `INSERT INTO static_artifacts (id, work_id, entry_id, session_id, project_id, type, goal, status, source, svg, semantic_summary, block_id, reveal_index, content_version)
         VALUES ($1, $1, $2, $3, $4, 'diagram', 'Mostrare una join', 'ready', 'graph LR', $5, $6, $7, $8, $9)`,
        [id, input.entryId, sessionId, projectId, input.svg, input.summary, input.blockId ?? null, input.revealIndex ?? null, input.contentVersion ?? 1]);
      return id;
    };

    const diagramEntry = await entry('Ecco il diagramma.');
    // A code citation shown with the entry: the file and the lines reach the archive, the quoted code does not (a repository copy).
    await pool.query('UPDATE tutor_entries SET citations = $2::jsonb WHERE id = $1',
      [diagramEntry, JSON.stringify([{ path: 'src/join-f22.ts', kind: 'file', startLine: 1, endLine: 2, content: 'CODICE-CITATO-F22' }])]);
    const diagramId = await diagram({ entryId: diagramEntry, svg: '<svg><text>SVG-DIAGRAMMA-F22</text></svg>', summary: 'Il flusso di una join f22', contentVersion: 2 });
    await pool.query("INSERT INTO static_artifact_versions (artifact_id, version, source, svg, semantic_summary, replaced_at) VALUES ($1, 1, 'graph LR', '<svg><text>SVG-VERSIONE-UNO-F22</text></svg>', 'Prima versione f22', $2)", [diagramId, at(2)]);
    const stepsId = await block('steps', { steps: [{ text: 'PASSO-UNO-F22' }, { text: 'PASSO-DUE-F22' }] }, 'I passi di una join.');
    await block('compare', { alternatives: ['Hash join', 'Merge join'], criteria: ['Memoria'], cells: [['CELLA-HASH-F22', 'CELLA-MERGE-F22']] }, 'Confronto fra join.');
    const answeredId = await block('predict', { question: 'DOMANDA-RISPOSTA-F22', options: ['Cresce', 'Cala'], reveal: { text: 'RISULTATO-RIVELATO-F22' } }, 'Una previsione.');
    const withheldId = await block('predict', { question: 'DOMANDA-APERTA-F22', options: ['Sì', 'No'], reveal: { text: 'RISULTATO-RISERVATO-F22' } }, 'Un\'altra previsione.');
    const answeredEntry = (await pool.query<{ entry_id: string }>('SELECT entry_id FROM tutor_blocks WHERE id = $1', [answeredId])).rows[0]!.entry_id;
    const withheldEntry = (await pool.query<{ entry_id: string }>('SELECT entry_id FROM tutor_blocks WHERE id = $1', [withheldId])).rows[0]!.entry_id;
    await diagram({ entryId: answeredEntry, blockId: answeredId, revealIndex: 0, svg: '<svg><text>SVG-RIVELATO-F22</text></svg>', summary: 'Diagramma del risultato f22' });
    const withheldDiagram = await diagram({ entryId: withheldEntry, blockId: withheldId, revealIndex: 0, svg: '<svg><text>SVG-RISERVATO-F22</text></svg>', summary: 'Diagramma riservato f22' });
    await pool.query("INSERT INTO static_artifact_versions (artifact_id, version, source, svg, semantic_summary, replaced_at) VALUES ($1, 1, 'graph LR', '<svg><text>SVG-VERSIONE-RISERVATA-F22</text></svg>', 'Versione riservata f22', $2)", [withheldDiagram, at(2)]);
    // FINAL: a diagram the learner reported shows neither drawing nor source in the app; its earlier versions stay out of the archive too.
    const reportedDiagram = await diagram({ entryId: await entry('Un diagramma segnalato.'), svg: '<svg><text>SVG-SEGNALATO-F22</text></svg>', summary: 'Diagramma segnalato f22', contentVersion: 2 });
    await pool.query("INSERT INTO static_artifact_versions (artifact_id, version, source, svg, semantic_summary, replaced_at) VALUES ($1, 1, 'graph LR', '<svg><text>SVG-VERSIONE-SEGNALATA-F22</text></svg>', 'Versione segnalata f22', $2)", [reportedDiagram, at(2)]);
    await pool.query("INSERT INTO artifact_events (id, chart_id, project_id, version, kind, value, created_at, presentation_session_id) VALUES ($1, $2, $3, 1, 'report', '{}'::jsonb, $4, $5)",
      [randomUUID(), reportedDiagram, projectId, at(3), sessionId]);
    const event = (artifactId: string, kind: string, value: object) => pool.query(
      'INSERT INTO artifact_events (id, artifact_id, project_id, version, kind, value, created_at, presentation_session_id) VALUES ($1, $2, $3, 1, $4, $5::jsonb, $6, $7)',
      [randomUUID(), artifactId, projectId, kind, JSON.stringify(value), at(3), sessionId]);
    await event(stepsId, 'step_reached', { step: 2 });
    await event(answeredId, 'prediction_chosen', { choice: 1 });
    await pool.query("INSERT INTO project_pretest_offers (project_id, offered_at, choice, chosen_at) VALUES ($1, $2, 'skip', $3)", [projectId, NOW, at(4)]);
    const runId = randomUUID();
    await pool.query("INSERT INTO assessment_runs (id, project_id, kind, concept_id, status, started_at, concluded_at, conclusion_reason) VALUES ($1, $2, 'test_out', 'concetto-f22', 'concluded', $3, $4, 'exhausted')",
      [runId, projectId, at(5), at(6)]);

    const exportId = await request(accountId);
    await runDataExports(database, freeSlot, () => NOW, 7);
    expect(await stateOf(exportId)).toMatchObject({ status: 'completed' });
    const archive = zipEntries(readFileSync(join(directory, `${exportId}.zip`)));
    const everything = [...archive.values()].join('\n');
    const records = (file: string) => (JSON.parse(archive.get(file)!) as { records: Record<string, unknown>[] }).records;

    // The conversation, structured and in Markdown, with what the Tutor showed: steps, comparison, the answered prediction, the drawings.
    const conversations = archive.get('data/conversations.json')!;
    const markdown = archive.get(`sessions/${projectId}/${sessionId}.md`)!;
    for (const shown of ['PASSO-UNO-F22', 'PASSO-DUE-F22', 'CELLA-HASH-F22', 'CELLA-MERGE-F22', 'DOMANDA-RISPOSTA-F22', 'RISULTATO-RIVELATO-F22', 'DOMANDA-APERTA-F22', 'Il flusso di una join f22']) {
      expect(conversations).toContain(shown);
      expect(markdown).toContain(shown);
    }
    expect(conversations).toContain('SVG-DIAGRAMMA-F22');
    expect(conversations).toContain('SVG-RIVELATO-F22');
    expect(archive.get(`sessions/${projectId}/${sessionId}/${diagramId}.svg`)).toContain('SVG-DIAGRAMMA-F22');
    expect(markdown).toContain(`(${sessionId}/${diagramId}.svg)`);
    // What the app still withholds stays out: the result of the unanswered prediction, its drawing and its earlier versions.
    for (const withheld of ['RISULTATO-RISERVATO-F22', 'SVG-RISERVATO-F22', 'Diagramma riservato f22', 'SVG-VERSIONE-RISERVATA-F22']) expect(everything).not.toContain(withheld);
    expect(archive.has(`sessions/${projectId}/${sessionId}/${withheldDiagram}.svg`)).toBe(false);
    expect(conversations).toContain('src/join-f22.ts');
    expect(everything).not.toContain('CODICE-CITATO-F22');

    // Every interaction points to an artifact the archive holds.
    const shownIds = new Set<string>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === 'object') {
        const object = value as Record<string, unknown>;
        if (typeof object.artifactId === 'string') shownIds.add(object.artifactId);
        Object.values(object).forEach(collect);
      }
    };
    collect(records('data/conversations.json'));
    const interactions = records('data/artifact_interactions.json');
    // The steps reached, the prediction chosen and the report of the reported diagram.
    expect(interactions.length).toBe(3);
    for (const interaction of interactions) expect(shownIds).toContain(interaction.artifactId);

    expect(records('data/artifact_versions.json')).toEqual([expect.objectContaining({ artifactId: diagramId, version: 1, svg: expect.stringContaining('SVG-VERSIONE-UNO-F22') })]);
    expect(records('data/assessments.json')).toEqual([expect.objectContaining({
      projectId, pretestOffer: expect.objectContaining({ choice: 'skip' }),
      runs: [expect.objectContaining({ runId, kind: 'test_out', conceptId: 'concetto-f22', status: 'concluded', conclusionReason: 'exhausted' })],
    })]);
    expect(records('data/projects.json')).toEqual([expect.objectContaining({ projectId, learnMentat: { followsInstalledVersion: false } })]);
    // What stays out by choice is said in the README.
    expect(archive.get('README.md')).toContain('Esclusi per scelta');
    expect(everything).not.toContain('SVG-VERSIONE-SEGNALATA-F22');
    // Every field of the versions is described, the drawing's source included.
    expect(archive.get('README.md')).toContain('sorgente del disegno');
  }, 120_000);
});
