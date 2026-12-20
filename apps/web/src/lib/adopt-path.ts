import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AdoptPathRequest, CompletedReceipt, PathMaterials, PathTemplate } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, offerPretestInTransaction } from '@mentat/db';
import { validateRoadmap } from '@mentat/engine';
import { notebookChunks } from '../../../../packages/db/src/notebook-text';
import { lockPublishedPath } from './path-registry';
import { readProjectSnapshot } from './projects';

const commandType = 'adopt_path';
const guideTitle = 'Guida di partenza';

type Block = PathTemplate['artifacts'][number]['block'];
interface NotebookCopy { readonly title: string; readonly format: string; readonly url: string | null; readonly text: string }

/** A text the database can hold and the notebook can index: no NUL, no lone surrogate. */
function storable(value: string): boolean {
  return !value.includes('\0') && value.isWellFormed();
}

/** An HTTPS address without credentials, or null: the address is only stored, never fetched. */
function httpsAddress(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

function copyBlock(block: Block): Block {
  switch (block.type) {
    case 'steps': return { type: 'steps', steps: [...block.steps] };
    case 'compare': return { type: 'compare', alternatives: [...block.alternatives], criteria: [...block.criteria], cells: block.cells.map((row) => [...row]) };
    case 'predict': return { type: 'predict', question: block.question, options: [...block.options], reveal: block.reveal };
  }
}

/**
 * The materials of the personal copy: only the reviewed fields of the edition, rebuilt field by field, nothing from the creator's project.
 */
function personalMaterials(template: PathTemplate, edition: number): PathMaterials {
  return {
    title: template.title,
    byline: template.byline,
    edition,
    links: template.links.map(({ title, url, reason }) => ({ title, url, reason })),
    exercises: template.exercises.map(({ conceptId, prompt, explanation }) => ({ conceptId, prompt, explanation })),
    artifacts: template.artifacts.map(({ title, summary, block }) => ({ title, summary, block: copyBlock(block) })),
  };
}

/**
 * The notebook of the new project: the guide (when written), every reviewed text, every reviewed link as a link-only source. Null when
 * two would carry the same title or the same address, when a text cannot be stored, or when a reviewed text claims a reserved format
 * (the personal page, a link): the copy would be ambiguous.
 */
function notebookCopies(template: PathTemplate): NotebookCopy[] | null {
  const copies: NotebookCopy[] = [];
  if (template.guide.trim()) copies.push({ title: guideTitle, format: 'text', url: null, text: template.guide });
  for (const { title, format, text } of template.sources) {
    if (format === 'appunti' || format === 'link') return null;
    copies.push({ title, format, url: null, text });
  }
  const addresses = new Set<string>();
  for (const { title, url, reason } of template.links) {
    const href = httpsAddress(url);
    if (!href || addresses.has(href)) return null;
    addresses.add(href);
    copies.push({ title, format: 'link', url: href,
      text: `${title}\n${href}\n\nPerché: ${reason}\n\nSolo collegamento. Il contenuto della pagina non è stato importato.` });
  }
  const titles = new Set(copies.map(({ title }) => title.trim().toLocaleLowerCase('it')));
  if (titles.size !== copies.length) return null;
  return copies.every(({ title, format, text }) => storable(title) && storable(format) && storable(text)) ? copies : null;
}

/**
 * The roadmap of the new project from the edition's neutral graph: the same positional concept and target keys, a new identity for
 * every performance, confirmed with the reviewed result in the same order. The engine validates it as it validates any approval.
 */
function adoptedRoadmap(template: PathTemplate) {
  const { roadmap, results } = template;
  if (results.length !== roadmap.performances.length) return null;
  if (roadmap.performances.some(({ description }, index) => description !== results[index])) return null;
  const confirmed = roadmap.performances.map(({ description }) => ({ id: randomUUID(), statement: description }));
  const checked = validateRoadmap({
    version: '1',
    concepts: roadmap.concepts.map(({ id, title, estimatedMinutes, prerequisiteIds }) => ({ id, title, estimatedMinutes, prerequisiteIds: [...prerequisiteIds] })),
    targets: roadmap.targets.map(({ id, conceptId, statement, requiredLevel }) => ({ id, conceptId, revision: '1', statement, requiredLevel })),
    performances: roadmap.performances.map(({ conceptIds }, index) => ({ id: confirmed[index]!.id, description: confirmed[index]!.statement, conceptIds: [...conceptIds] })),
  });
  if (!checked.usable || !checked.proposal) return null;
  return { confirmed, proposal: checked.proposal, issues: checked.issues };
}

async function insertNotebookCopy(client: PoolClient, projectId: string, copy: NotebookCopy, now: Date): Promise<void> {
  const sourceId = randomUUID();
  await client.query(`INSERT INTO notebook_sources (id, project_id, title, format, url, body, images, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, $7)`, [sourceId, projectId, copy.title, copy.format, copy.url, copy.text, now]);
  const chunks = notebookChunks(copy.text, copy.title);
  if (chunks.length) await client.query(`INSERT INTO notebook_chunks (source_id, from_offset, to_offset, body, terms)
    SELECT $1, c.start, c."end", c.body, to_tsvector('simple', c.words)
    FROM jsonb_to_recordset($2::jsonb) c(start integer, "end" integer, body text, words text)`, [sourceId, JSON.stringify(chunks)]);
}

/**
 * «Adotta»: a new, ready project of the learner from a live edition, with its roadmap approved and the pretest offered, in one
 * transaction. The project owns copies of the reviewed texts and links and of the curated materials; it holds no reference to the
 * creator's project, no progress, no session. The same commandId with the same request returns its first receipt, also once the
 * edition is withdrawn; null for an unavailable actor or edition, a commandId used otherwise, or an edition that cannot be copied whole.
 */
export async function adoptPath(pool: Pool, accountId: string, input: AdoptPathRequest, now: Date): Promise<CompletedReceipt | null> {
  const payload = { releaseId: input.releaseId, follow: input.follow, topic: input.topic };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const actor = await client.query('SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [accountId]);
    if (!actor.rowCount) { await client.query('ROLLBACK'); return null; }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([accountId, input.commandId])]);
    const prior = (await client.query<{ command_type: string; payload: unknown; receipt: CompletedReceipt }>(
      'SELECT command_type, payload, receipt FROM commands WHERE account_id = $1 AND command_id = $2', [accountId, input.commandId])).rows[0];
    if (prior) {
      await client.query('ROLLBACK');
      return prior.command_type === commandType && canonicalJson(prior.payload) === canonicalJson(payload) ? prior.receipt : null;
    }
    const release = await lockPublishedPath(client, input.releaseId);
    const roadmap = release && adoptedRoadmap(release.template);
    const notebook = release && notebookCopies(release.template);
    if (!release || !roadmap || !notebook || !storable(input.topic)) { await client.query('ROLLBACK'); return null; }
    const { template } = release;
    const projectId = randomUUID();
    const goal = { expectedKnowledge: template.goal.expectedKnowledge, expectedCapabilities: template.goal.expectedCapabilities };
    await client.query(`INSERT INTO projects (id, account_id, topic, goal, status, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, 'ready', $5, $5)`,
      [projectId, accountId, input.topic, JSON.stringify(goal), now]);
    for (const copy of notebook) await insertNotebookCopy(client, projectId, copy, now);
    await client.query('INSERT INTO path_copies (project_id, path_id, edition, following, materials) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [projectId, release.pathId, release.edition, input.follow, JSON.stringify(personalMaterials(template, release.edition))]);
    const created = await readProjectSnapshot(client, accountId, projectId);
    if (!created) throw new Error('Adopted project unavailable');
    await appendProjectEvent(client, { projectId, type: 'project_created', now, causedBy: input.commandId, refs: { projectId }, data: { ...created, asOfSeq: 1 } });
    await client.query('INSERT INTO project_performance_selections (project_id, version, confirmed) VALUES ($1, 1, $2::jsonb)',
      [projectId, JSON.stringify(roadmap.confirmed)]);
    await client.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, issues, performance_version, approved_at, approved_performances, approved_issues)
      VALUES ($1, 1, 'approved', $2::jsonb, $3::jsonb, 1, $4, $5::jsonb, $3::jsonb)`,
    [projectId, JSON.stringify(roadmap.proposal), JSON.stringify(roadmap.issues), now, JSON.stringify(roadmap.confirmed)]);
    const approved = await readProjectSnapshot(client, accountId, projectId);
    if (!approved) throw new Error('Adopted project unavailable');
    const event = await appendProjectEvent(client, { projectId, type: 'roadmap_approved', now, causedBy: input.commandId, refs: { projectId }, data: { ...approved, asOfSeq: approved.asOfSeq + 1 } });
    await offerPretestInTransaction(client, projectId, now, input.commandId);
    const receipt: CompletedReceipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId }, seq: event.seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, NULL, $6, $7::jsonb, $8)`,
    [accountId, input.commandId, commandType, JSON.stringify(payload), projectId, event.seq, JSON.stringify(receipt), now]);
    await client.query('COMMIT');
    return receipt;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
