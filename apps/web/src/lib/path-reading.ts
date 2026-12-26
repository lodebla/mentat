import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { PathTemplateSchema, type Marketplace, type PathCard, type PathCopy, type PathMaterials, type PathRelease, type PathTemplate, type Session } from '@mentat/contract';

// Catalog queries never load private selection IDs or fetch a document for every result.
type Db = Pool | PoolClient;
export const cardColumns = `r.id AS "releaseId", r.path_id AS "pathId", r.edition, r.status AS state,
  r.template->>'title' AS title, r.template->>'byline' AS byline, r.template->>'summary' AS summary, r.template->>'language' AS language,
  r.created_at AS created, r.published_at AS published, l.creator_id = $1 AS mine,
  CASE WHEN l.creator_id = $1 THEN r.reason END AS reason,
  jsonb_array_length(r.template->'roadmap'->'concepts') AS concepts,
  (SELECT sum((node->>'estimatedMinutes')::float8) FROM jsonb_array_elements(r.template->'roadmap'->'concepts') node) AS minutes,
  jsonb_array_length(r.template->'sources') + jsonb_array_length(r.template->'links')
    + CASE WHEN length(btrim(r.template->>'guide')) > 0 THEN 1 ELSE 0 END AS "sourceCount",
  jsonb_array_length(r.template->'exercises') AS exercises, jsonb_array_length(r.template->'artifacts') AS "artifactCount"`;

export type CardRow = Omit<PathCard, 'createdAt' | 'publishedAt' | 'reason'> & { created: Date; published: Date | null; reason: string | null };
export function card(row: CardRow): PathCard {
  return {
    releaseId: row.releaseId, pathId: row.pathId, edition: row.edition, state: row.state, mine: row.mine,
    title: row.title, byline: row.byline, summary: row.summary, language: row.language,
    concepts: row.concepts, minutes: row.minutes, sourceCount: row.sourceCount, exercises: row.exercises, artifactCount: row.artifactCount,
    createdAt: row.created.toISOString(), ...(row.published ? { publishedAt: row.published.toISOString() } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

const readable = `FROM path_releases r JOIN learning_paths l ON l.id = r.path_id
  LEFT JOIN live_path_releases live ON live.id = r.id
  WHERE (live.id IS NOT NULL OR l.creator_id = $1 OR ($2 AND r.status = 'pending'))`;

export async function readPathRelease(db: Db, session: Session, releaseId: string): Promise<PathRelease | null> {
  const { rows: [row] } = await db.query<CardRow & { template: PathTemplate }>(
    `SELECT ${cardColumns}, r.template ${readable} AND r.id = $3`, [session.accountId, session.isAdmin, releaseId]);
  return row && Value.Check(PathTemplateSchema, row.template) ? { card: card(row), template: row.template } : null;
}

const activeCopy = `p.account_id = $1 AND NOT COALESCE((
  SELECT transition = 'archived' FROM object_lifecycle_events e
  WHERE e.project_id = p.id AND e.object_id = p.id::text AND e.object_type = 'project'
  ORDER BY transition_order DESC LIMIT 1), false)`;

export async function pathCopies(db: Db, accountId: string, projectId?: string): Promise<PathCopy[]> {
  const { rows } = await db.query<PathCopy & { editionAvailable: number | null; releaseId: string | null }>(
    `SELECT c.project_id AS "projectId", p.topic, c.path_id AS "pathId", c.edition,
            c.following AND c.path_id IS NOT NULL AS following, live.id AS "releaseId", live.edition AS "editionAvailable"
     FROM path_copies c JOIN projects p ON p.id = c.project_id
     LEFT JOIN live_path_releases live ON c.path_id = live.path_id
     WHERE ${activeCopy} AND ($2::uuid IS NULL OR c.project_id = $2)
     ORDER BY p.created_at DESC, p.id`, [accountId, projectId ?? null]);
  return rows.map(({ editionAvailable, releaseId, ...copy }) => releaseId && editionAvailable
    ? { ...copy, latest: { edition: editionAvailable, releaseId } } : copy);
}

export async function readMarketplace(db: Db, session: Session): Promise<Marketplace> {
  const { rows } = await db.query<CardRow & { visible: boolean }>(
    `SELECT ${cardColumns}, live.id IS NOT NULL AS visible ${readable} ORDER BY r.created_at DESC, r.id`, [session.accountId, session.isAdmin]);
  const board: Marketplace = { catalog: [], mine: [], moderation: [], canModerate: session.isAdmin, copies: await pathCopies(db, session.accountId) };
  for (const row of rows) {
    const item = card(row);
    if (row.visible) board.catalog.push(item);
    if (row.mine) board.mine.push(item);
    if (row.state === 'pending' && board.canModerate) board.moderation.push(item);
  }
  return board;
}

export async function readPathMaterials(db: Db, accountId: string, projectId: string): Promise<PathMaterials | null> {
  const result = await db.query<{ materials: PathMaterials }>(
    `SELECT c.materials FROM path_copies c JOIN projects p ON p.id = c.project_id WHERE ${activeCopy} AND p.id = $2`,
    [accountId, projectId]);
  return result.rows[0]?.materials ?? null;
}
