// CORPUS: the project facts of every epoch of the contract, as stored (tests/fixtures/history-corpus, written by
// packages/contract/scripts/history-corpus.ts), read back through the current reading path: the schema of each fact, the history
// route, the SSE replay and the project snapshot. The facts are written in the order of their merges, with the migrations that
// rewrite stored facts run where the deployments ran them. A type of the contract with no example fails the test: a ticket that
// adds or changes a fact adds its epoch to the corpus.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { ProjectEventTypeValues } from '../packages/contract/src/index';
import { currentSchemaErrors, type CorpusEpoch, type CorpusEvent } from '../packages/contract/scripts/history-corpus-schema';
import { isProjectSnapshotEventType, projectEventFromRow, type ProjectEventRow } from '../apps/web/src/lib/project-events';

const corpusDirectory = resolve(process.cwd(), 'tests/fixtures/history-corpus');
const migrationsDirectory = resolve(process.cwd(), 'packages/db/migrations');
const epochs = readdirSync(corpusDirectory).filter((name) => name.endsWith('.json')).sort()
  .map((name) => JSON.parse(readFileSync(join(corpusDirectory, name), 'utf8')) as CorpusEpoch);

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every object nested in a stored payload, the payload included. */
function objectsIn(value: unknown): JsonObject[] {
  if (Array.isArray(value)) return value.flatMap(objectsIn);
  return isObject(value) ? [value, ...Object.values(value).flatMap(objectsIn)] : [];
}

/**
 * Stored facts the current reading path cannot read (history 503, stream `resync`), found by the corpus and described in
 * /workspace/mentat-shared/decisions/CORPUS.md. The facts a defect matches are written to a separate project and must stay
 * unreadable there, the others must all be readable: once a defect is fixed, its entry goes.
 */
const KNOWN_UNREADABLE: readonly { readonly id: string; readonly reference: string; holds(data: unknown): boolean }[] = [
  {
    id: 'CORPUS-1',
    reference: 'FIXR10 (1eecd6ba) requires availability[].reconfirmTargetIds: focus copies and session_switched stored from R07 to R10 lack it',
    holds: (data) => objectsIn(data).some((object) => Array.isArray(object.availability)
      && object.availability.some((entry) => isObject(entry) && !('reconfirmTargetIds' in entry))),
  },
  {
    id: 'CORPUS-2',
    reference: 'R10 (718b6122) requires roadmapPatch.appliedAt and appliedRoadmapVersion: snapshot copies stored from R08 to T16 lack them',
    holds: (data) => objectsIn(data).some((object) => isObject(object.roadmapPatch) && !('appliedAt' in object.roadmapPatch)),
  },
  {
    id: 'CORPUS-3',
    reference: 'E10 (252126c8) requires failure.message and failure.retryLabel in the error view: exercise views stored from F14 to E11 hold failure { reason } only',
    holds: (data) => objectsIn(data).some((object) => object.phase === 'error' && isObject(object.failure) && !('message' in object.failure)),
  },
  {
    id: 'CORPUS-4',
    reference: 'E05 (bdca6a66) turns targetRevision into a string: exercise views stored from F14 to T03 hold a number',
    holds: (data) => objectsIn(data).some((object) => 'phase' in object && typeof object.targetRevision === 'number'),
  },
];

const knownDefectsOf = (data: unknown) => KNOWN_UNREADABLE.filter((defect) => defect.holds(data)).map((defect) => defect.id);

const label = (epoch: CorpusEpoch, event: CorpusEvent) => `${epoch.commit.slice(0, 8)}/${event.type}/${event.variant}`;

/** The `UPDATE project_events` statements of a migration, the only ones that rewrite facts already stored. */
function factRewrites(migration: string): string[] {
  const sql = readFileSync(join(migrationsDirectory, migration), 'utf8').replace(/--[^\n]*/g, '');
  return sql.split(/;\s*(?:\n|$)/).map((statement) => statement.trim()).filter((statement) => /^UPDATE\s+project_events\b/i.test(statement));
}

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let readableProjectId = '';
let unreadableProjectId = '';
/** The corpus fact behind each stored row (`<projectId>:<seq>`), with the known defects it carries. */
const stored = new Map<string, { readonly name: string; readonly defects: readonly string[] }>();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

async function storedRows(projectId: string): Promise<ProjectEventRow[]> {
  return (await database.pool.query<ProjectEventRow>(
    `SELECT seq, event_id, project_id, schema_version, session_id, event_type, occurred_at, recorded_at, caused_by, refs, support_deleted, data
     FROM project_events WHERE project_id = $1 ORDER BY seq`,
    [projectId],
  )).rows;
}

describe('history corpus', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'corpus@example.test', password: 'a-long-corpus-password', birthYear: 1990 });
    const goal = { expectedKnowledge: 'Lo storico dei fatti.', expectedCapabilities: 'Rileggerlo.' };
    readableProjectId = (await client.createProject({ commandId: newCommandId(), topic: 'Corpus storico', goal })).projectId;
    unreadableProjectId = (await client.createProject({ commandId: newCommandId(), topic: 'Corpus illeggibile', goal })).projectId;

    // The deployments' timeline: before the facts of an epoch, the fact-rewriting migrations it brought run over the older facts.
    const ran = new Set<string>();
    const runMigrations = async (migrations: readonly string[]) => {
      for (const migration of migrations) {
        if (ran.has(migration)) continue;
        ran.add(migration);
        for (const statement of factRewrites(migration)) await database.pool.query(statement);
      }
    };
    for (const epoch of epochs) {
      await runMigrations(epoch.dataMigrations);
      for (const event of epoch.events) {
        const defects = knownDefectsOf(epoch.data[event.data]);
        const projectId = defects.length > 0 ? unreadableProjectId : readableProjectId;
        const inserted = await database.pool.query<{ seq: number }>(
          `INSERT INTO project_events (project_id, seq, event_id, schema_version, event_type, session_id, occurred_at, caused_by, refs, data, support_deleted)
           SELECT $1, COALESCE(max(seq), 0) + 1, gen_random_uuid(), 1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8 FROM project_events WHERE project_id = $1
           RETURNING seq`,
          [projectId, event.type, event.sessionId ?? null, `${epoch.date}T12:00:00.000Z`, event.causedBy ?? null,
            JSON.stringify(event.refs ?? { projectId }), JSON.stringify(epoch.data[event.data]), event.supportDeleted ?? false],
        );
        stored.set(`${projectId}:${inserted.rows[0]!.seq}`, { name: label(epoch, event), defects });
      }
    }
    await runMigrations(readdirSync(migrationsDirectory).filter((name) => factRewrites(name).length > 0).sort());
  }, 300_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 30_000);

  it('holds an example of every fact type of the current contract and of every known defect', () => {
    const covered = new Set(epochs.flatMap((epoch) => epoch.events.map((event) => event.type)));
    expect(ProjectEventTypeValues.filter((type) => !covered.has(type))).toEqual([]);
    const matched = new Set([...stored.values()].flatMap((fact) => fact.defects));
    expect(KNOWN_UNREADABLE.map((defect) => defect.id).filter((id) => !matched.has(id))).toEqual([]);
  });

  it('reads every stored fact with the current schema, except the known unreadable ones', async () => {
    const readSchema = async (projectId: string) => {
      const snapshot = await client.getProject(projectId);
      return (await storedRows(projectId)).flatMap((row) => {
        const fact = stored.get(`${projectId}:${row.seq}`);
        if (!fact) return [];
        if (isProjectSnapshotEventType(row.event_type)) row.data = { ...snapshot };
        const event = projectEventFromRow(row);
        if (event) return [{ ...fact, readable: true, errors: [] as string[] }];
        const raw = { v: 1, seq: row.seq, eventId: row.event_id, projectId, type: row.event_type, occurredAt: row.occurred_at.toISOString(),
          recordedAt: row.recorded_at.toISOString(), ...(row.session_id ? { sessionId: row.session_id } : {}),
          ...(row.caused_by ? { causedBy: row.caused_by } : {}), refs: row.refs, data: row.data };
        return [{ ...fact, readable: false, errors: currentSchemaErrors(raw) }];
      });
    };
    const readable = await readSchema(readableProjectId);
    const unreadable = await readSchema(unreadableProjectId);
    expect(readable.length + unreadable.length).toBe(epochs.reduce((total, epoch) => total + epoch.events.length, 0));
    expect(readable.filter((fact) => !fact.readable).map((fact) => `${fact.name}: ${fact.errors.join('; ')}`)).toEqual([]);
    // A known defect fixed: its facts read again, and its entry in KNOWN_UNREADABLE goes.
    expect(unreadable.filter((fact) => fact.readable).map((fact) => `${fact.name} (${fact.defects.join(', ')})`)).toEqual([]);
  }, 120_000);

  it('serves the whole stored history', async () => {
    const latest = (await storedRows(readableProjectId)).length;
    const seqs: number[] = [];
    let before: number | undefined;
    do {
      const page = await client.getProjectEventHistory(readableProjectId, before, 100);
      seqs.unshift(...page.events.map((event) => event.seq));
      before = page.nextBefore ?? undefined;
    } while (before !== undefined);
    expect(seqs).toEqual(Array.from({ length: latest }, (_, index) => index + 1));
    await expect(client.getProjectEventHistory(unreadableProjectId)).rejects.toMatchObject({ status: 503 });
  }, 120_000);

  it('replays the whole stored history on the stream', async () => {
    const latest = (await storedRows(readableProjectId)).length;
    // No deadline of its own: a stream that stops short fails on the test's timeout, and closing the environment ends it.
    const controller = new AbortController();
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${readableProjectId}/events?after=0`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let transcript = '';
    try {
      while (!transcript.includes(`\nid: ${latest}\n`) && !transcript.startsWith(`id: ${latest}\n`) && !/event: (resync|closed|client_outdated)\n/.test(transcript)) {
        const next = await reader.read();
        if (next.done) break;
        transcript += decoder.decode(next.value, { stream: true });
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
    expect(transcript.match(/event: (?:resync|closed|client_outdated)\n[^\n]*/)?.[0] ?? null).toBeNull();
    const delivered = [...transcript.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(delivered).toEqual(Array.from({ length: latest }, (_, index) => index + 1));
  }, 120_000);

  it('builds the snapshot of the projects holding the stored history', async () => {
    const latest = (await storedRows(readableProjectId)).length;
    await expect(client.getProject(readableProjectId)).resolves.toMatchObject({ projectId: readableProjectId, asOfSeq: latest });
    const unreadableLatest = (await storedRows(unreadableProjectId)).length;
    await expect(client.getProject(unreadableProjectId)).resolves.toMatchObject({ projectId: unreadableProjectId, asOfSeq: unreadableLatest });
  }, 60_000);
});
