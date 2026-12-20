// MARKETPLACE (§15.3–15.4), adozione: un'edizione approvata diventa un progetto nuovo e pronto del learner, con roadmap approvata,
// pretest offerto e copie proprie dei materiali rivisti; nessun progresso ereditato, nessun riferimento al progetto dell'autore.
// L'edizione nasce dalle API di produzione (anteprima, invio, approvazione); il progetto dell'autore e il learner sono righe seminate.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdoptPathRequest, PathRelease } from '../packages/contract/src/index';
import { createDatabase, readNotebook, readNotebookDocument, type DatabaseConnection } from '../packages/db/src/index';
import { adoptPath } from '../apps/web/src/lib/adopt-path';
import { hashPassword } from '../apps/web/src/lib/auth';
import { dataExportCategories } from '../packages/db/src/data-export-categories';
import { createSmtpCapture } from './fixtures/smtp';
import { readProjectSnapshot } from '../apps/web/src/lib/projects';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const T0 = new Date('2026-12-01T09:00:00.000Z');
const creatorEmail = 'autore-percorso@example.test';
let environment: TestEnvironment;
let database: DatabaseConnection;
let creator: MentatClient;
let clock = T0.getTime();
const tick = () => new Date(clock += 60_000);

let creatorProjectId = '';
let creatorSourceId = '';
let creatorPerformanceId = '';
let release: PathRelease;

function sessionClient(env: TestEnvironment): MentatClient {
  let cookie = '';
  return new MentatClient({ baseUrl: env.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    headers.set('origin', env.baseUrl!);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function learner(): Promise<string> {
  const accountId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', T0]);
  return accountId;
}

async function count(sql: string, values: unknown[]): Promise<number> {
  return (await database.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) rows`, values)).rows[0]!.n;
}

/** The creator's ready project: approved roadmap, one reviewed text with a private note on it, and the personal Appunti.md. */
async function seedCreatorProject(database: DatabaseConnection, accountId: string) {
  const creatorProjectId = randomUUID();
  const creatorPerformanceId = randomUUID();
  const statement = 'Scrivere una query che unisce due tabelle e filtra il risultato.';
  await database.pool.query(`INSERT INTO projects (id, account_id, topic, goal, status, created_at, updated_at) VALUES ($1, $2, 'SQL dell’autore', $3::jsonb, 'ready', $4, $4)`,
    [creatorProjectId, accountId, JSON.stringify({ expectedKnowledge: 'Le basi di SQL.', expectedCapabilities: 'Interrogare un database.' }), T0]);
  await database.pool.query('INSERT INTO project_performance_selections (project_id, version, confirmed) VALUES ($1, 1, $2::jsonb)',
    [creatorProjectId, JSON.stringify([{ id: creatorPerformanceId, statement }])]);
  const targets = (concept: string, prefix: string) => [1, 2, 3].map((n) => ({ id: `${prefix}-${n}`, conceptId: concept, revision: '1', statement: `Obiettivo ${n} di ${concept}`, requiredLevel: n === 3 ? 3 : 2 }));
  const proposal = {
    version: '1',
    concepts: [
      { id: 'basi', title: 'Basi di SELECT', estimatedMinutes: 30, prerequisiteIds: [] },
      { id: 'join', title: 'Unire tabelle', estimatedMinutes: 40, prerequisiteIds: ['basi'] },
    ],
    targets: [...targets('basi', 'b'), ...targets('join', 'j')],
    performances: [{ id: creatorPerformanceId, description: statement, conceptIds: ['join'] }],
  };
  await database.pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version, approved_at, approved_performances, approved_issues)
    VALUES ($1, 1, 'approved', $2::jsonb, 1, $3, $4::jsonb, '[]'::jsonb)`, [creatorProjectId, JSON.stringify(proposal), T0, JSON.stringify([{ id: creatorPerformanceId, statement }])]);
  const creatorSourceId = randomUUID();
  const body = 'SELECT sceglie le colonne.\nJOIN unisce le righe di due tabelle con una condizione.';
  const { rows: [source] } = await database.pool.query<{ version: number }>(`INSERT INTO notebook_sources (id, project_id, title, format, body, images, created_at)
    VALUES ($1, $2, 'Dispensa sui join', 'text', $3, '[]'::jsonb, $4) RETURNING version`, [creatorSourceId, creatorProjectId, body, T0]);
  await database.pool.query(`INSERT INTO notebook_marks (id, source_id, version, from_offset, to_offset, quote, kind, note) VALUES ($1, $2, $3, 0, 6, 'SELECT', 'note', 'Nota privata dell’autore')`,
    [randomUUID(), creatorSourceId, source!.version]);
  await database.pool.query(`INSERT INTO notebook_sources (id, project_id, title, format, body, images, created_at) VALUES ($1, $2, 'Appunti.md', 'appunti', 'Appunti privati', '[]'::jsonb, $3)`,
    [randomUUID(), creatorProjectId, T0]);
  const selection = {
    title: 'SQL in una settimana', byline: 'Prof. Rossi', summary: 'Dalle SELECT ai join, con esercizi di auto-verifica.', language: 'it',
    guide: 'Parti dalle SELECT, poi passa ai join.',
    links: [{ title: 'Manuale di PostgreSQL', url: 'https://www.postgresql.org/docs/current/queries.html', reason: 'Il riferimento ufficiale delle query.' }],
    exercises: [{ conceptId: 'join', prompt: 'Che cosa fa una LEFT JOIN?', explanation: 'Tiene tutte le righe della tabella di sinistra.' }],
    projectId: creatorProjectId, roadmapVersion: 1, sources: [{ sourceId: creatorSourceId, version: source!.version }], artifacts: [],
  };
  return { creatorProjectId, creatorPerformanceId, creatorSourceId, selection };
}

describe('MARKETPLACE: adozione di un percorso', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    database = createDatabase(environment.databaseUrl, 6);
    creator = sessionClient(environment);
    await creator.bootstrap({ code: await createBootstrapCode(environment), email: creatorEmail, password: 'a-path-creator-password', birthYear: 1985 });
    const creatorId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [creatorEmail])).rows[0]!.id;
    const seeded = await seedCreatorProject(database, creatorId);
    ({ creatorProjectId, creatorPerformanceId, creatorSourceId } = seeded);
    const { selection } = seeded;
    const { digest } = await creator.previewPath(selection);
    const card = await creator.publishPath({ commandId: newCommandId(), selection, digest, rightsConfirmed: true, allowPersonalCopies: true });
    await creator.decidePath({ releaseId: card.releaseId, action: 'approve' });
    release = await creator.getPathRelease(card.releaseId);
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('crea un progetto pronto e indipendente, con roadmap approvata, pretest offerto e nessun progresso', async () => {
    const accountId = await learner();
    const input: AdoptPathRequest = { commandId: newCommandId(), releaseId: release.card.releaseId, follow: true, topic: 'Il mio SQL' };
    const receipt = await adoptPath(database.pool, accountId, input, tick());
    expect(receipt).toMatchObject({ status: 'completed', commandId: input.commandId, refs: { projectId: receipt!.projectId } });
    const projectId = receipt!.projectId;
    expect(projectId).not.toBe(creatorProjectId);

    const snapshot = (await readProjectSnapshot(database, accountId, projectId))!;
    expect(snapshot).toMatchObject({ status: 'ready', topic: 'Il mio SQL', goal: release.template.goal });
    expect(snapshot.roadmap?.status).toBe('approved');
    const confirmed = snapshot.performances!.confirmed;
    expect(confirmed.map(({ statement }) => statement)).toEqual(release.template.results);
    expect(confirmed.map(({ id }) => id)).not.toContain(creatorPerformanceId);
    expect(snapshot.roadmap!.proposal!.performances.map(({ id }) => id)).toEqual(confirmed.map(({ id }) => id));
    expect(snapshot.roadmap!.proposal!.concepts.map(({ id, title }) => ({ id, title }))).toEqual(release.template.roadmap.concepts.map(({ id, title }) => ({ id, title })));
    expect(JSON.stringify(snapshot)).not.toContain(creatorProjectId);

    // Il pretest è offerto come dopo ogni approvazione; nessuna sessione, prova, evidenza o esecuzione viene ereditata.
    expect(await count('SELECT 1 FROM project_pretest_offers WHERE project_id = $1', [projectId])).toBe(1);
    expect(await count("SELECT 1 FROM project_events WHERE project_id = $1 AND event_type = 'pretest_offered'", [projectId])).toBe(1);
    for (const table of ['learning_sessions', 'exercise_administrations', 'exercise_evidences', 'assessment_runs', 'exercise_preparations']) {
      expect(await count(`SELECT 1 FROM ${table} WHERE project_id = $1`, [projectId]), table).toBe(0);
    }

    // Copie proprie: guida, testo rivisto e collegamento, senza note, evidenziazioni, Appunti.md o collegamenti alla chat.
    const notebook = (await readNotebook(database.pool, { accountId, projectId }))!;
    expect(notebook.marks).toEqual([]);
    expect(notebook.links).toEqual([]);
    expect(notebook.sources.map(({ title, format, url }) => ({ title, format, url })).sort((a, b) => a.title.localeCompare(b.title))).toEqual([
      { title: 'Dispensa sui join', format: release.template.sources[0]!.format, url: undefined },
      { title: 'Guida di partenza', format: 'text', url: undefined },
      { title: 'Manuale di PostgreSQL', format: 'link', url: 'https://www.postgresql.org/docs/current/queries.html' },
    ]);
    expect(notebook.sources.map(({ sourceId }) => sourceId)).not.toContain(creatorSourceId);
    const copied = notebook.sources.find(({ title }) => title === 'Dispensa sui join')!;
    expect((await readNotebookDocument(database.pool, { accountId, projectId, sourceId: copied.sourceId }))!.text).toBe(release.template.sources[0]!.text);
    const guide = notebook.sources.find(({ title }) => title === 'Guida di partenza')!;
    expect((await readNotebookDocument(database.pool, { accountId, projectId, sourceId: guide.sourceId }))!.text).toBe(release.template.guide);

    const copy = (await database.pool.query<{ path_id: string; edition: number; following: boolean; materials: unknown }>(
      'SELECT path_id, edition, following, materials FROM path_copies WHERE project_id = $1', [projectId])).rows[0]!;
    expect(copy).toEqual({ path_id: release.card.pathId, edition: release.card.edition, following: true, materials: {
      title: release.template.title, byline: release.template.byline, edition: release.card.edition,
      links: release.template.links, exercises: release.template.exercises, artifacts: release.template.artifacts,
    } });
  });

  it('serializza le richieste concorrenti: un comando crea un solo progetto, comandi diversi progetti distinti', async () => {
    const accountId = await learner();
    const input: AdoptPathRequest = { commandId: newCommandId(), releaseId: release.card.releaseId, follow: false, topic: 'SQL in parallelo' };
    const now = tick();
    const receipts = await Promise.all([1, 2, 3].map(() => adoptPath(database.pool, accountId, input, now)));
    expect(receipts.every((receipt) => receipt !== null && receipt.projectId === receipts[0]!.projectId)).toBe(true);
    const other = await Promise.all([1, 2].map(() => adoptPath(database.pool, accountId, { ...input, commandId: newCommandId() }, now)));
    expect(new Set(other.map((receipt) => receipt?.projectId)).size).toBe(2);
    expect(await count('SELECT 1 FROM projects WHERE account_id = $1', [accountId])).toBe(3);
  });

  it('rifiuta un commandId riusato con un’altra richiesta e, dopo il ritiro, accetta solo la ripetizione identica', async () => {
    const accountId = await learner();
    const input: AdoptPathRequest = { commandId: newCommandId(), releaseId: release.card.releaseId, follow: true, topic: 'SQL prima del ritiro' };
    const receipt = await adoptPath(database.pool, accountId, input, tick());
    expect(receipt).not.toBeNull();
    expect(await adoptPath(database.pool, accountId, { ...input, topic: 'Un altro argomento' }, tick())).toBeNull();
    expect(await adoptPath(database.pool, accountId, { ...input, follow: false }, tick())).toBeNull();

    await creator.decidePath({ releaseId: release.card.releaseId, action: 'withdraw' });
    expect(await adoptPath(database.pool, accountId, input, tick())).toEqual(receipt);
    expect(await adoptPath(database.pool, accountId, { ...input, commandId: newCommandId() }, tick())).toBeNull();
    expect(await adoptPath(database.pool, await learner(), { ...input, commandId: newCommandId() }, tick())).toBeNull();
    expect(await count('SELECT 1 FROM projects WHERE account_id = $1', [accountId])).toBe(1);

    // La copia personale resta utilizzabile anche se il percorso dell'autore sparisce.
    await database.pool.query('DELETE FROM learning_paths WHERE id = $1', [release.card.pathId]);
    const snapshot = await readProjectSnapshot(database, accountId, receipt!.projectId);
    expect(snapshot).toMatchObject({ status: 'ready', roadmap: { status: 'approved' } });
    const copy = (await database.pool.query<{ path_id: string | null; materials: { title: string } }>('SELECT path_id, materials FROM path_copies WHERE project_id = $1', [receipt!.projectId])).rows[0]!;
    expect(copy).toMatchObject({ path_id: null, materials: { title: release.template.title } });
  });
});

it('separa autore e moderatore su istanza gestita, compresi ritiro e dati personali esportati', async () => {
  const mail = await createSmtpCapture();
  const managed = await createTestEnvironment({ startWeb: true, startWorker: false, deploymentMode: 'managed',
    smtp: { url: mail.url, from: 'mentor@example.test', publicUrl: 'http://mentat.example.test' } }).catch(async error => { await mail.close(); throw error; });
  const db = createDatabase(managed.databaseUrl, 4);
  try {
    const password = 'password-per-le-prove-gestite';
    const hash = await hashPassword(password);
    async function account(email: string, isAdmin: boolean) {
      const id = randomUUID();
      await db.pool.query(`INSERT INTO accounts (id, email, password_hash, created_at, email_verified_at, is_admin, birth_year)
        VALUES ($1, $2, $3, $4, $4, $5, 1991)`, [id, email, hash, T0, isAdmin]);
      const client = sessionClient(managed);
      await client.login({ identifier: email, password });
      return { id, client };
    }
    const author = await account('autrice@example.test', false);
    const operator = await account('responsabile@example.test', true);
    const student = await account('allieva@example.test', false);
    const origin = await seedCreatorProject(db, operator.id);
    await expect(operator.client.previewPath(origin.selection)).rejects.toMatchObject({ status: 403 });
    const { selection } = await seedCreatorProject(db, author.id);
    const { digest } = await author.client.previewPath(selection);
    const propose = () => author.client.publishPath({ commandId: newCommandId(), selection, digest, rightsConfirmed: true, allowPersonalCopies: true });
    const card = await propose();
    // Mentat has exactly one administrator. If the role changes while a proposal is pending,
    // the new holder cannot approve their own work and the former holder cannot moderate.
    async function appoint(id: string) {
      await db.pool.query('UPDATE accounts SET is_admin = false WHERE is_admin');
      await db.pool.query('UPDATE accounts SET is_admin = true WHERE id = $1', [id]);
    }
    await appoint(author.id);
    await expect(author.client.decidePath({ releaseId: card.releaseId, action: 'approve' })).rejects.toMatchObject({ status: 409 });
    await expect(operator.client.decidePath({ releaseId: card.releaseId, action: 'approve' })).rejects.toMatchObject({ status: 403 });
    await expect(propose()).rejects.toMatchObject({ status: 403 });
    expect((await student.client.getMarketplace()).catalog).toEqual([]);
    await appoint(operator.id);
    expect((await operator.client.getMarketplace()).moderation).toMatchObject([{ releaseId: card.releaseId, mine: false }]);
    await operator.client.decidePath({ releaseId: card.releaseId, action: 'approve' });
    const copy = await student.client.adoptPath({ commandId: newCommandId(), releaseId: card.releaseId, topic: 'Progetto del lettore', follow: true });
    await author.client.decidePath({ releaseId: card.releaseId, action: 'withdraw' });
    expect((await operator.client.getMarketplace()).catalog).toEqual([]);
    const category = dataExportCategories().find(item => item.id === 'learning_paths')!;
    const exported = async (accountId: string) => {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const records = [];
        for await (const row of category.records({ accountId, client })) records.push(row);
        return records;
      } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
      }
    };
    const sent = await exported(author.id);
    expect(sent).toMatchObject([{ kind: 'release', data: { id: card.releaseId, status: 'withdrawn', rights_version: 1 } }]);
    for (const hidden of [student.id, operator.id, copy.projectId, 'Progetto del lettore', 'decided_by']) expect(JSON.stringify(sent)).not.toContain(hidden);
    const received = await exported(student.id);
    expect(received).toMatchObject([{ kind: 'copy', projectId: copy.projectId, data: { following: true, materials: { byline: 'Prof. Rossi' } } }]);
    for (const hidden of [author.id, 'Appunti privati', 'selection', 'Nota privata']) expect(JSON.stringify(received)).not.toContain(hidden);
    const large = await db.pool.query<{ id: string; version: number }>(`INSERT INTO notebook_sources (id, project_id, title, format, body, images, created_at)
      SELECT gen_random_uuid(), $1, 'Dispensa ' || n, 'text', repeat('界', 80000), '[]'::jsonb, $2
      FROM generate_series(1,8) AS n RETURNING id, version`, [selection.projectId, T0]);
    await expect(author.client.previewPath({ ...selection, sources: large.rows.map(({ id, version }) => ({ sourceId: id, version })) }))
      .rejects.toMatchObject({ status: 413, code: 'path_too_large' });
    const again = await propose();
    await operator.client.decidePath({ releaseId: again.releaseId, action: 'approve' });
    await operator.client.decidePath({ releaseId: again.releaseId, action: 'withdraw' });
    expect((await student.client.getMarketplace()).catalog).toEqual([]);
    expect((await student.client.getPathMaterials(copy.projectId)).title).toBe(selection.title);
  } finally {
    await db.pool.end();
    await managed.close();
    await mail.close();
  }
}, 120_000);
