// R14: what was persisted before the archive stays readable as it was; the archive records no new fact except the removals that stay distinct from it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let cookie = '';
let client: MentatClient;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

async function readyProject(topic: string): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Conservare lo storico.', expectedCapabilities: 'Rileggerlo.' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  return projectId;
}

async function allEvents(projectId: string): Promise<{ seq: number; type: string }[]> {
  const events: { seq: number; type: string }[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100, { includeArchived: true });
    events.push(...page.events.map(({ seq, type }) => ({ seq, type })));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    before = page.nextBefore;
  }
}

async function insertFact(projectId: string, type: string): Promise<void> {
  await database.pool.query(
    `INSERT INTO project_events (project_id, seq, event_id, schema_version, event_type, occurred_at, refs, data)
     VALUES ($1, (SELECT COALESCE(max(seq), 0) + 1 FROM project_events WHERE project_id = $1), gen_random_uuid(), 1, $2, now(), $3::jsonb, '{}'::jsonb)`,
    [projectId, type, JSON.stringify({ projectId })],
  );
}

/** The facts as stored, read without the public schema (the hand-written ones carry no snapshot). */
async function storedTypes(projectId: string): Promise<string[]> {
  return (await database.pool.query<{ event_type: string }>('SELECT event_type FROM project_events WHERE project_id = $1 ORDER BY seq', [projectId])).rows.map(({ event_type: type }) => type);
}

describe('R14: archived history stays readable, no late fact is recorded', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r14-history@example.test', password: 'a-long-r14-history-password', birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('keeps the persisted snapshot and facts readable, refuses any later fact but the distinct removals, and lets erasure run', async () => {
    const projectId = await readyProject('Storico da conservare');
    const before = await client.getProject(projectId);
    const persisted = await allEvents(projectId);
    expect(persisted.length).toBeGreaterThan(0);

    const archived = await client.archiveProject(projectId, { commandId: newCommandId() });
    const { archivedAt, asOfSeq, ...kept } = await client.getProject(projectId, { includeArchived: true });
    const { asOfSeq: beforeSeq, ...previous } = before;
    expect(archivedAt).toBe(archived.lifecycle.occurredAt);
    expect(asOfSeq).toBe(beforeSeq + 1);
    expect(kept).toEqual(previous);
    expect(await allEvents(projectId)).toEqual([...persisted, { seq: archived.receipt.seq, type: 'project_archived' }]);

    // A late result, whoever writes it, records nothing on the archived project.
    await expect(insertFact(projectId, 'roadmap_generation_completed')).rejects.toMatchObject({ code: 'MRA01' });
    await expect(insertFact(projectId, 'conversation_updated')).rejects.toMatchObject({ code: 'MRA01' });
    expect(await storedTypes(projectId)).toEqual([...persisted.map(({ type }) => type), 'project_archived']);
    // The removals that stay distinct from archiving still record their fact.
    await insertFact(projectId, 'repository_credential_disconnected');
    expect((await storedTypes(projectId)).at(-1)).toBe('repository_credential_disconnected');

    // The informed confirmation exists only for an active project; the archived one is reached only through the archive area.
    expect((await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/archive-impact`)).status).toBe(404);

    // Archiving is not erasure: the targeted erasure still removes the archived project.
    expect(await environment.runCli(['erase', '--project', projectId])).toBe('Project erased.');
    expect((await database.pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rowCount).toBe(0);
  }, 120_000);

  it('an active project still records its facts', async () => {
    const projectId = await readyProject('Progetto attivo');
    await insertFact(projectId, 'roadmap_generation_completed');
    expect((await storedTypes(projectId)).at(-1)).toBe('roadmap_generation_completed');
  }, 120_000);
});
