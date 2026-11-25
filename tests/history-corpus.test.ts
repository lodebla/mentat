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
import { ProjectEventSchema, ProjectEventTypeValues } from '../packages/contract/src/index';
import {
  currentSchemaErrors, factBranches, hash, rewritesStoredFacts, shapesOf, SNAPSHOT_REPLACED_TYPES, storedFactRewrites,
  type CorpusEpoch, type CorpusEvent,
} from '../packages/contract/scripts/history-corpus-schema';
import { isProjectSnapshotEventType, projectEventFromRow, type ProjectEventRow } from '../apps/web/src/lib/project-events';

const corpusDirectory = resolve(process.cwd(), 'tests/fixtures/history-corpus');
const migrationsDirectory = resolve(process.cwd(), 'packages/db/migrations');
const epochs = readdirSync(corpusDirectory).filter((name) => name.endsWith('.json')).sort()
  .map((name) => JSON.parse(readFileSync(join(corpusDirectory, name), 'utf8')) as CorpusEpoch);

/**
 * Stored facts the current reading path cannot read (history 503, stream `resync`), each with a predicate on the stored payload and
 * the reference of the defect (see /workspace/mentat-shared/decisions/CORPUS.md: CORPUS-1…4 were found and fixed this way). The facts
 * a defect matches are written to a separate project and must stay unreadable there, the others must all be readable: a defect the
 * corpus finds goes here until it is fixed, then its entry goes.
 */
const KNOWN_UNREADABLE: readonly { readonly id: string; readonly reference: string; holds(data: unknown): boolean }[] = [];

const knownDefectsOf = (data: unknown) => KNOWN_UNREADABLE.filter((defect) => defect.holds(data)).map((defect) => defect.id);

const label = (epoch: CorpusEpoch, event: CorpusEvent) => `${epoch.commit.slice(0, 8)}/${event.type}/${event.variant}`;

/** The statements of a migration that rewrite stored facts; a rewrite the test cannot replay fails it. */
function factRewrites(migration: string): string[] {
  const sql = readFileSync(join(migrationsDirectory, migration), 'utf8');
  return rewritesStoredFacts(sql) ? storedFactRewrites(migration, sql) : [];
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

  it('holds every shape the current contract admits', () => {
    const payloads = new Set(epochs.flatMap((epoch) => Object.keys(epoch.data)));
    const missing = factBranches(ProjectEventSchema).filter((fact) => !SNAPSHOT_REPLACED_TYPES.includes(fact.type))
      .flatMap((fact) => shapesOf(fact.type, fact.branch).filter((shape) => !payloads.has(hash(shape.event.data))).map((shape) => `${fact.type}/${shape.variant}`));
    expect(missing, 'The contract changed the shape of these facts: run `pnpm exec tsx packages/contract/scripts/history-corpus.ts` and commit the new epoch file in tests/fixtures/history-corpus').toEqual([]);
  }, 120_000);

  it('reads a fact of the current contract exactly as stored, free-form parts included', () => {
    const asRow = (type: string, event: Record<string, unknown>): ProjectEventRow => ({
      seq: event.seq as number, event_id: event.eventId as string, project_id: event.projectId as string, schema_version: event.v as number,
      session_id: (event.sessionId as string | undefined) ?? null, event_type: type, occurred_at: new Date(event.occurredAt as string),
      recorded_at: new Date(event.recordedAt as string), caused_by: (event.causedBy as string | undefined) ?? null,
      refs: event.refs as Record<string, string>, data: event.data as Record<string, unknown>, support_deleted: 'supportDeletionNote' in event,
    });
    // The engine's own availability decision sits in the free-form parts of an exercise view (E09): it is not a node's availability.
    const engineDecision = {
      conceptId: 'joins', isOpen: false, availability: 'locked', recommendation: 'standard', gaps: [], prerequisites: [],
      rules: { engineVersion: 'progress-engine-v1', ruleVersion: 'availability-v1' },
    };
    let withFreeForm = 0;
    const changed = factBranches(ProjectEventSchema).filter((fact) => !SNAPSHOT_REPLACED_TYPES.includes(fact.type)).flatMap((fact) =>
      shapesOf(fact.type, fact.branch).flatMap((shape) => {
        const data = shape.event.data as Record<string, unknown>;
        if ('learning' in data) withFreeForm += 1;
        const stored = 'learning' in data ? { ...data, learning: { availability: engineDecision } } : data;
        const read = projectEventFromRow(asRow(fact.type, { ...shape.event, data: stored }));
        return read && JSON.stringify(read.data) === JSON.stringify(stored) ? [] : [`${fact.type}/${shape.variant}`];
      }));
    expect(withFreeForm).toBeGreaterThan(0);
    expect(changed).toEqual([]);
  }, 120_000);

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
    if (KNOWN_UNREADABLE.length > 0) await expect(client.getProjectEventHistory(unreadableProjectId)).rejects.toMatchObject({ status: 503 });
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
