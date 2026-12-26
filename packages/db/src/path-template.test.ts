// MARKETPLACE: a path template carries only what the author selected, under a fresh graph, and refuses anything stale, foreign or personal.
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { PathSelection } from '@mentat/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestEnvironment, type TestEnvironment } from '../../testing/src/index';
import { canonicalJson } from './assessment';
import { curatePath } from './path-template';

let environment: TestEnvironment;
let pool: Pool;
const at = new Date('2026-12-01T10:00:00.000Z');
const perfA = '11111111-1111-4111-8111-111111111111';
const perfB = '22222222-2222-4222-8222-222222222222';

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  pool = new Pool({ connectionString: environment.databaseUrl });
});

afterAll(async () => {
  await pool?.end();
  await environment?.close();
});

const roadmap = () => ({
  version: '7',
  concepts: [
    { id: 'base-raw', title: 'Fondamenti', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'next-raw', title: 'Applicazioni', estimatedMinutes: 25, prerequisiteIds: ['base-raw'] },
  ],
  targets: [
    { id: 'tgt-raw-1', conceptId: 'next-raw', revision: '4', statement: 'Applica la regola', requiredLevel: 3 },
    { id: 'tgt-raw-2', conceptId: 'base-raw', revision: '2', statement: 'Spiega la regola', requiredLevel: 2 },
  ],
  performances: [
    { id: perfB, description: 'Risolvi un caso reale', conceptIds: ['next-raw', 'base-raw'] },
    { id: perfA, description: 'Spiega il metodo', conceptIds: ['base-raw'] },
  ],
  archivedConcepts: [{ concept: { id: 'old-raw', title: 'Segreto archiviato', estimatedMinutes: 20, prerequisiteIds: [] }, targetIds: [], archivedAt: at.toISOString() }],
});
const approved = [{ id: perfA, statement: 'Spiega il metodo' }, { id: perfB, statement: 'Risolvi un caso reale' }];

async function project(options: { proposal?: unknown; approved?: unknown; status?: string; email?: string } = {}) {
  const accountId = randomUUID();
  const projectId = randomUUID();
  await pool.query(`INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, 'x', $3)`, [accountId, options.email ?? `${accountId}@example.test`, at]);
  await pool.query(`INSERT INTO projects (id, account_id, topic, status, goal, created_at, updated_at) VALUES ($1, $2, 'Statistica', 'ready', $3::jsonb, $4, $4)`,
    [projectId, accountId, JSON.stringify({ expectedKnowledge: 'Come si stima', expectedCapabilities: 'Stimare un intervallo' }), at]);
  await pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version, approved_at, approved_performances)
    VALUES ($1, 3, $2, $3::jsonb, 1, $4, $5::jsonb)`,
  [projectId, options.status ?? 'approved', JSON.stringify(options.proposal ?? roadmap()), at, JSON.stringify(options.approved ?? approved)]);
  return { accountId, projectId };
}

async function document(projectId: string, format: string, body: string) {
  const id = randomUUID();
  const { rows: [row] } = await pool.query<{ version: number }>(
    `INSERT INTO notebook_sources (id, project_id, title, format, url, body, images, created_at) VALUES ($1, $2, $3, $4, NULL, $5, '[]'::jsonb, $6) RETURNING version`,
    [id, projectId, `Documento ${format}`, format, body, at]);
  return { sourceId: id, version: row!.version };
}

async function libraryItem(scope: { accountId: string; projectId: string }, content: unknown, visual = false) {
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const entryId = randomUUID();
  const blockId = randomUUID();
  await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at, suspended_at) VALUES ($1, $2, $3, 'n1', 'suspended', 1, $4, $4, $4)`, [sessionId, scope.accountId, scope.projectId, at]);
  await pool.query(`INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at) VALUES ($1, $2, $3, $4, 1, 'completed', $5, $5)`, [turnId, sessionId, scope.projectId, scope.accountId, at]);
  await pool.query(`INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text)
    SELECT $1, $2, $3, $4, COALESCE(max(seq), 0) + 1, 'tutor', 'Conversazione privata' FROM tutor_entries WHERE project_id = $3`,
  [entryId, sessionId, scope.projectId, turnId]);
  await pool.query(`INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1, $2, $3, $4, 'steps', $5::jsonb, 'Due passi')`,
    [blockId, entryId, sessionId, scope.projectId, JSON.stringify(content)]);
  if (visual) {
    const workId = randomUUID();
    await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'generate_artifact', 'completed', 1, $4, $4)`, [workId, scope.accountId, scope.projectId, at]);
    await pool.query(`INSERT INTO static_artifacts (id, work_id, entry_id, session_id, project_id, type, goal, status, source, svg, semantic_summary, citations, block_id, step_index, reveal_index)
      VALUES ($1, $1, $2, $3, $4, 'diagram', 'Richiesta', 'ready', 'graph TD; A-->B', '<svg/>', 'Diagramma', '[]'::jsonb, $5, 0, 0)`, [workId, entryId, sessionId, scope.projectId, blockId]);
  }
  const steps = (content as { steps: { text: string }[] }).steps;
  const material = { type: 'steps', summary: 'Due passi', steps: steps.map(({ text }, index) => ({ text, visuals: visual && index === 0
    ? [{ type: 'diagram', summary: 'Diagramma', source: 'graph TD; A-->B', svg: '<svg/>', controls: null, sampledStates: null }] : [] })) };
  const fingerprint = createHash('sha256').update(canonicalJson(material)).digest('hex');
  const id = randomUUID();
  await pool.query(`INSERT INTO artifact_library (id, account_id, source_project_id, block_id, source_target_id, source_revision, source_statement, source_concept,
      level, language, title, material_type, summary, content_version, fingerprint, saved_at)
    VALUES ($1, $2, $3, $4, 'tgt-raw-2', '2', 'Spiega la regola', 'Fondamenti', 2, 'it', 'Procedura in due passi', 'steps', 'Due passi', 1, $5, $6)`,
  [id, scope.accountId, scope.projectId, blockId, fingerprint, at]);
  return { id, fingerprint };
}

function selection(projectId: string, extra: Partial<PathSelection> = {}): PathSelection {
  return { projectId, roadmapVersion: 3, title: 'Statistica di base', byline: 'Ada', summary: 'Un percorso breve.', language: 'it',
    guide: 'Parti dai fondamenti.', links: [], exercises: [], sources: [], artifacts: [], ...extra };
}

async function curate(accountId: string, input: PathSelection) {
  const client = await pool.connect();
  try {
    return await curatePath(client, accountId, input);
  } finally {
    client.release();
  }
}

it('projects the approved roadmap under fresh positional keys with exactly the selected materials and nothing of the source project', async () => {
  const owner = await project();
  const source = await document(owner.projectId, 'pdf', 'Capitolo uno\n\uFFFC\nFine.');
  const item = await libraryItem(owner, { steps: [{ text: 'Primo' }, { text: 'Secondo' }] });
  await pool.query(`INSERT INTO notebook_marks (id, source_id, version, from_offset, to_offset, quote, kind, note) VALUES ($1, $2, $3, 0, 4, 'Capi', 'note', 'Nota privata')`,
    [randomUUID(), source.sourceId, source.version]);
  const template = await curate(owner.accountId, selection(owner.projectId, {
    links: [{ title: 'Dispensa', url: 'https://example.org/corso?capitolo=2', reason: 'Approfondisce i fondamenti' }],
    exercises: [{ conceptId: 'next-raw', prompt: 'Applica la regola a un caso.', explanation: 'Si parte dalla definizione.' }],
    sources: [source], artifacts: [item],
  }));

  expect(template).toEqual({
    title: 'Statistica di base', byline: 'Ada', summary: 'Un percorso breve.', language: 'it', guide: 'Parti dai fondamenti.',
    links: [{ title: 'Dispensa', url: 'https://example.org/corso?capitolo=2', reason: 'Approfondisce i fondamenti' }],
    exercises: [{ conceptId: 'c2', prompt: 'Applica la regola a un caso.', explanation: 'Si parte dalla definizione.' }],
    goal: { expectedKnowledge: 'Come si stima', expectedCapabilities: 'Stimare un intervallo' },
    roadmap: { version: '1',
      concepts: [{ id: 'c1', title: 'Fondamenti', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'c2', title: 'Applicazioni', estimatedMinutes: 25, prerequisiteIds: ['c1'] }],
      targets: [{ id: 't1', conceptId: 'c2', revision: '1', statement: 'Applica la regola', requiredLevel: 3 }, { id: 't2', conceptId: 'c1', revision: '1', statement: 'Spiega la regola', requiredLevel: 2 }],
      performances: [{ id: 'p1', description: 'Risolvi un caso reale', conceptIds: ['c2', 'c1'] }, { id: 'p2', description: 'Spiega il metodo', conceptIds: ['c1'] }] },
    results: ['Risolvi un caso reale', 'Spiega il metodo'],
    sources: [{ title: 'Documento pdf', format: 'pdf', text: 'Capitolo uno\n\nFine.' }],
    artifacts: [{ title: 'Procedura in due passi', summary: 'Due passi', block: { type: 'steps', steps: ['Primo', 'Secondo'] } }],
  });
  const published = JSON.stringify(template);
  for (const secret of ['raw', perfA, perfB, owner.projectId, owner.accountId, source.sourceId, item.id, 'Segreto', 'Nota privata', 'Conversazione privata']) {
    expect(published).not.toContain(secret);
  }
});

it('refuses a project that is not the author’s ready, active, approved and current one', async () => {
  const owner = await project();
  expect(await curate(randomUUID(), selection(owner.projectId))).toBeNull();
  expect(await curate(owner.accountId, selection(owner.projectId, { roadmapVersion: 2 }))).toBeNull();
  expect(await curate(owner.accountId, selection(randomUUID()))).toBeNull();

  const proposed = await project({ status: 'proposed' });
  expect(await curate(proposed.accountId, selection(proposed.projectId))).toBeNull();

  const archived = await project();
  await pool.query(`INSERT INTO object_lifecycle_events (project_id, object_type, object_id, transition, command_id, occurred_at) VALUES ($1, 'project', $4, 'archived', $2, $3)`,
    [archived.projectId, randomUUID(), at, archived.projectId]);
  expect(await curate(archived.accountId, selection(archived.projectId))).toBeNull();

  const repository = await project();
  await pool.query(`INSERT INTO repository_sources (id, account_id, project_id, url, ref, created_at) VALUES ($1, $2, $3, 'https://example.org/r.git', 'main', $4)`,
    [randomUUID(), repository.accountId, repository.projectId, at]);
  expect(await curate(repository.accountId, selection(repository.projectId))).toBeNull();

  const email = `${randomUUID()}@example.test`;
  const signed = await project({ email });
  expect(await curate(signed.accountId, selection(signed.projectId, { byline: email.toUpperCase() }))).toBeNull();
  expect(await curate(signed.accountId, selection(signed.projectId))).not.toBeNull();
});

it('refuses a roadmap with ambiguous, dangling or repository references, or performances other than the approved ones', async () => {
  const broken = [
    { ...roadmap(), concepts: [roadmap().concepts[0], { ...roadmap().concepts[1], prerequisiteIds: ['missing'] }] },
    { ...roadmap(), concepts: [roadmap().concepts[0], { ...roadmap().concepts[1], id: 'base-raw' }] },
    { ...roadmap(), concepts: [roadmap().concepts[0], { ...roadmap().concepts[1], prerequisiteIds: ['base-raw', 'base-raw'] }] },
    { ...roadmap(), concepts: [{ ...roadmap().concepts[0], codeRefs: [{ path: 'src/a.ts' }] }, roadmap().concepts[1]] },
    { ...roadmap(), targets: [{ ...roadmap().targets[0], conceptId: 'missing' }] },
    { ...roadmap(), targets: [roadmap().targets[0], { ...roadmap().targets[1], id: 'tgt-raw-1' }] },
    { ...roadmap(), performances: [{ ...roadmap().performances[0], description: 'Riscritta' }, roadmap().performances[1]] },
    { ...roadmap(), performances: [roadmap().performances[0]] },
    { ...roadmap(), extra: true },
  ];
  for (const proposal of broken) {
    const owner = await project({ proposal });
    expect(await curate(owner.accountId, selection(owner.projectId))).toBeNull();
  }
  const duplicated = await project({ approved: [...approved, approved[0]] });
  expect(await curate(duplicated.accountId, selection(duplicated.projectId))).toBeNull();
});

it('refuses personal, stale, foreign or duplicated documents, unsafe links and exercises on unknown concepts', async () => {
  const owner = await project();
  const other = await project();
  const notes = await document(owner.projectId, 'appunti', 'Le mie note');
  const bookmark = await document(owner.projectId, 'link', 'Titolo\nhttps://example.org\n\nObiettivo: privato');
  const picture = await document(owner.projectId, 'image', '\uFFFC');
  const good = await document(owner.projectId, 'markdown', '# Testo');
  const foreign = await document(other.projectId, 'markdown', '# Altro');
  const refused: Partial<PathSelection>[] = [
    { sources: [notes] }, { sources: [bookmark] }, { sources: [foreign] },
    { sources: [{ ...good, version: good.version + 1 }] }, { sources: [good, good] },
    ...['http://example.org/a', 'https://user:pw@example.org/a', 'https://example.org/a?access_token=x', 'https://example.org/a#sig=x',
      'https://localhost/a', 'https://10.0.0.1/a', 'https://example.org:8443/a', 'nota']
      .map((url) => ({ links: [{ title: 'Pagina', url, reason: 'Motivo' }] })),
    { links: [{ title: 'A', url: 'https://example.org/a', reason: 'Motivo' }, { title: 'B', url: 'https://EXAMPLE.org/a', reason: 'Motivo' }] },
    { exercises: [{ conceptId: 'c1', prompt: 'Domanda', explanation: 'Commento' }] },
  ];
  for (const extra of refused) expect(await curate(owner.accountId, selection(owner.projectId, extra))).toBeNull();
  await expect(curate(owner.accountId, selection(owner.projectId, { sources: [picture] }))).rejects.toThrow('non contiene testo');
  expect(await curate(owner.accountId, selection(owner.projectId, { sources: [good] }))).not.toBeNull();
});

it('accepts 80,000 characters after image removal and explains which document exceeds the limit', async () => {
  const owner = await project();
  const text = 'a'.repeat(80_000);
  const limit = await document(owner.projectId, 'pdf', text + '\uFFFC');
  const tooLong = await document(owner.projectId, 'docx', text + 'b');
  expect((await curate(owner.accountId, selection(owner.projectId, { sources: [limit] })))?.sources[0]?.text).toBe(text);
  await expect(curate(owner.accountId, selection(owner.projectId, { sources: [limit, tooLong] }))).rejects.toThrow('«Documento docx» supera 80.000');
});

it('refuses library items that are foreign, altered, duplicated or would lose their visuals', async () => {
  const owner = await project();
  const other = await project();
  const item = await libraryItem(owner, { steps: [{ text: 'Primo' }, { text: 'Secondo' }] });
  const single = await libraryItem(owner, { steps: [{ text: 'Solo' }] });
  const illustrated = await libraryItem(owner, { steps: [{ text: 'Primo' }, { text: 'Secondo' }] }, true);
  const foreign = await libraryItem(other, { steps: [{ text: 'Primo' }, { text: 'Secondo' }] });
  for (const artifacts of [[{ ...item, fingerprint: 'b'.repeat(64) }], [item, item], [foreign], [{ id: randomUUID(), fingerprint: item.fingerprint }]]) {
    expect(await curate(owner.accountId, selection(owner.projectId, { artifacts }))).toBeNull();
  }
  await expect(curate(owner.accountId, selection(owner.projectId, { artifacts: [single] }))).rejects.toThrow('da 2 a 8 passi');
  await expect(curate(owner.accountId, selection(owner.projectId, { artifacts: [illustrated] }))).rejects.toThrow('include elementi visivi');
  expect(await curate(other.accountId, selection(other.projectId, { artifacts: [item] }))).toBeNull();
  expect(await curate(owner.accountId, selection(owner.projectId, { artifacts: [item] }))).not.toBeNull();
});
