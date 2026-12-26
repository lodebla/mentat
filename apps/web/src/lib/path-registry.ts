import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  PathSelectionSchema, PathTemplateSchema, type DecidePathRequest, type FollowPathRequest, type PathCard,
  type PathCopy, type PathPreview, type PathSelection, type PathTemplate, type PublishPathRequest, type Session,
} from '@mentat/contract';
import { canonicalJson, curatePath, isProjectArchived } from '@mentat/db';
import { validateRoadmap } from '@mentat/engine';
import { card, cardColumns, pathCopies, type CardRow } from './path-reading';

export class PathSizeError extends Error {}

// The sole administrator cannot submit an edition nobody else would be able to review.
export function canProposePath(session: Session, selfHosted: boolean) {
  return !session.isMinor && (selfHosted || !session.isAdmin);
}

async function transaction<T>(pool: Pool, session: Session, work: (client: PoolClient, admin: boolean) => Promise<T | null>): Promise<T | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [actor] } = await client.query<{ is_admin: boolean }>(
      'SELECT is_admin FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    const result = actor && actor.is_admin === session.isAdmin ? await work(client, actor.is_admin) : null;
    await client.query(result === null ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

// Bind the owner's choice of source versions as well as everything the reader would receive.
function digest(selection: PathSelection, template: PathTemplate): string {
  return createHash('sha256').update(canonicalJson({ selection, template })).digest('hex');
}

async function preview(client: PoolClient, accountId: string, selection: PathSelection): Promise<PathPreview | null> {
  const template = await curatePath(client, accountId, selection);
  if (!template || !Value.Check(PathTemplateSchema, template) || !validateRoadmap(template.roadmap).usable) return null;
  if (Buffer.byteLength(JSON.stringify(template)) > 1_572_864) throw new PathSizeError();
  return { template, digest: digest(selection, template) };
}

async function lockOrigin(client: PoolClient, accountId: string, projectId: string) {
  const owner = await client.query('SELECT id FROM projects WHERE id=$1 AND account_id=$2 FOR UPDATE', [projectId, accountId]);
  return owner.rowCount === 1;
}

export function previewPath(pool: Pool, session: Session, input: PathSelection) {
  return transaction(pool, session, async client => {
    if (!await lockOrigin(client, session.accountId, input.projectId)) return null;
    return preview(client, session.accountId, input);
  });
}

async function readCard(client: PoolClient, accountId: string, releaseId: string): Promise<PathCard> {
  const updated = await client.query<CardRow>(`SELECT ${cardColumns} FROM path_releases r JOIN learning_paths l ON l.id=r.path_id
    WHERE r.id=$2`, [accountId, releaseId]);
  return card(updated.rows[0]!);
}

// Match both the learner command lock and the project command lock. A command without a project
// (e.g. set_review_duration) reserves the same ID as a project command or an edition submission.
export async function lockPathCommand(client: PoolClient, accountId: string, commandId: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`assessment-command:${accountId}:${commandId}`]);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([accountId, commandId])]);
  return (await client.query('SELECT 1 FROM learner_commands WHERE account_id=$1 AND command_id=$2', [accountId, commandId])).rowCount === 0;
}

export function publishPath(pool: Pool, session: Session, input: PublishPathRequest, now: Date) {
  return transaction(pool, session, async client => {
    const { accountId } = session;
    const { commandId, selection } = input;
    if (!await lockPathCommand(client, accountId, commandId)) return null;
    const { rows: [prior] } = await client.query<{ id: string; selection: PathSelection; submission_digest: string }>(
      `SELECT r.id, r.selection, r.submission_digest FROM path_releases r JOIN learning_paths l ON l.id=r.path_id
       WHERE l.creator_id=$1 AND r.request_id=$2`, [accountId, commandId]);
    if (prior) return prior.submission_digest === input.digest && canonicalJson(prior.selection) === canonicalJson(selection)
      ? readCard(client, accountId, prior.id) : null;
    if (!await lockOrigin(client, accountId, selection.projectId)) return null;
    const chosen = await preview(client, accountId, selection);
    if (!chosen || chosen.digest !== input.digest) return null;
    await client.query(`INSERT INTO learning_paths(id, creator_id, source_project_id) VALUES ($1,$2,$3)
      ON CONFLICT (source_project_id) DO NOTHING`, [randomUUID(), accountId, selection.projectId]);
    const { rows: [path] } = await client.query<{ id: string; last_edition: number }>(
      `UPDATE learning_paths l SET last_edition=last_edition+1 WHERE creator_id=$1 AND source_project_id=$2
       AND NOT EXISTS (SELECT 1 FROM path_releases WHERE path_id=l.id AND status='pending')
       RETURNING id, last_edition`, [accountId, selection.projectId]);
    if (!path) return null;
    const releaseId = randomUUID();
    const origins = selection.artifacts.map(item => item.id);
    const written = await client.query(`INSERT INTO path_releases
      (id, path_id, edition, status, request_id, rights_version, submission_digest, selection, template, created_at, source_sessions)
      SELECT $1,$2,$3,'pending',$4,1,$5,$6::jsonb,$7::jsonb,$8,COALESCE(array_agg(DISTINCT b.session_id),'{}'::uuid[])
      FROM artifact_library l JOIN tutor_blocks b ON b.id=l.block_id
      WHERE l.id=ANY($9::uuid[]) AND l.source_project_id=$10
      HAVING count(*)=cardinality($9::uuid[])`,
    [releaseId, path.id, path.last_edition, commandId, chosen.digest, JSON.stringify(selection), JSON.stringify(chosen.template), now,
      origins, selection.projectId]);
    if (!written.rowCount) return null;
    // Reserve the identity in the shared command ledger without duplicating any erasable text.
    const stored = await client.query(`INSERT INTO commands
      (account_id,command_id,command_type,payload,project_id,work_id,seq,receipt,accepted_at)
      SELECT $1,$2,'publish_path','{}'::jsonb,$3,NULL,COALESCE(max(seq),0),jsonb_build_object('releaseId',$4::uuid),$5
      FROM project_events WHERE project_id=$3 ON CONFLICT (account_id,command_id) DO NOTHING`,
    [accountId, commandId, selection.projectId, releaseId, now]);
    return stored.rowCount === 1 ? readCard(client, accountId, releaseId) : null;
  });
}

interface ReleaseSnapshot {
  selection: PathSelection; template: PathTemplate; submission_digest: string;
}

/** A published edition is frozen. Later edits of the project cannot silently change its contents. */
export async function lockPublishedPath(client: PoolClient, releaseId: string) {
  // Resolve the identity without locking the release first. Publication and withdrawal lock
  // the source project before its release; acquire those locks in the same order here.
  const { rows: [source] } = await client.query<{ source_project_id: string; creator_id: string }>(
    `SELECT l.source_project_id, l.creator_id FROM learning_paths l JOIN path_releases r ON l.id=r.path_id
     WHERE r.id=$1 AND r.status='published'`, [releaseId]);
  if (!source) return null;
  const owner = await client.query('SELECT id FROM accounts WHERE id=$1 AND deactivated_at IS NULL FOR SHARE', [source.creator_id]);
  if (!owner.rowCount) return null;
  const ready = await client.query(`SELECT id FROM projects WHERE id=$1 AND account_id=$2 AND status='ready' FOR SHARE`,
    [source.source_project_id, source.creator_id]);
  if (!ready.rowCount || await isProjectArchived(client, source.source_project_id)) return null;
  const { rows: [row] } = await client.query<ReleaseSnapshot & { path_id: string; edition: number }>(`SELECT edition, path_id, selection, template, submission_digest
    FROM path_releases WHERE id=$1 AND status='published' FOR SHARE`, [releaseId]);
  if (!row || !Value.Check(PathSelectionSchema, row.selection)
    || !Value.Check(PathTemplateSchema, row.template) || digest(row.selection, row.template) !== row.submission_digest) return null;
  return { pathId: row.path_id, edition: row.edition, template: row.template };
}

export function decidePath(pool: Pool, session: Session, input: DecidePathRequest, now: Date, selfHosted: boolean) {
  return transaction(pool, session, async (client, admin) => {
    const { accountId } = session;
    const { releaseId, action } = input;
    const { rows: [path] } = await client.query<{ creator_id: string; source_project_id: string; id: string }>(
      `SELECT l.id, l.creator_id, l.source_project_id FROM learning_paths l JOIN path_releases r ON r.path_id=l.id
       WHERE r.id=$1 AND ($2 OR l.creator_id=$3)`, [releaseId, admin, accountId]);
    if (!path) return null;
    const mine = path.creator_id === accountId;
    if (action !== 'withdraw' && (!admin || (mine && !selfHosted))) return null;
    // Same order as submission. A source change while a release awaits review must not be approved unseen.
    if (!await lockOrigin(client, path.creator_id, path.source_project_id)) return null;
    await client.query('SELECT id FROM learning_paths WHERE id=$1 FOR UPDATE', [path.id]);
    const { rows: [release] } = await client.query<ReleaseSnapshot & { status: PathCard['state']; reason: string | null }>(
      'SELECT status, reason, selection, template, submission_digest FROM path_releases WHERE id=$1 FOR UPDATE', [releaseId]);
    if (!release) return null;
    const state = action === 'approve' ? 'published' : action === 'reject' ? 'rejected' : 'withdrawn';
    const reason = action === 'reject' ? input.reason.trim() : null;
    if (release.status === state && release.reason === reason) return readCard(client, accountId, releaseId);
    if (release.status !== 'pending' && !(action === 'withdraw' && release.status === 'published')) return null;
    if (action === 'approve') {
      const current = await preview(client, path.creator_id, release.selection);
      if (!current || current.digest !== release.submission_digest || digest(release.selection, release.template) !== current.digest) return null;
      await client.query(`UPDATE path_releases SET status='superseded' WHERE path_id=$1 AND status='published'`, [path.id]);
    }
    await client.query(`UPDATE path_releases SET status=$2, reason=$3, decided_by=$4, decided_at=$5,
      published_at=CASE WHEN $2='published' THEN $5 ELSE published_at END WHERE id=$1`, [releaseId, state, reason, accountId, now]);
    return readCard(client, accountId, releaseId);
  });
}

export function followPath(pool: Pool, session: Session, input: FollowPathRequest): Promise<PathCopy | null> {
  return transaction(pool, session, async client => {
    if (!await lockOrigin(client, session.accountId, input.projectId) || await isProjectArchived(client, input.projectId)) return null;
    const updated = await client.query(`UPDATE path_copies c SET following=$2 WHERE project_id=$1 AND
      (NOT $2 OR EXISTS (SELECT 1 FROM live_path_releases r WHERE r.path_id=c.path_id))`, [input.projectId, input.follow]);
    if (!updated.rowCount) return null;
    return (await pathCopies(client, session.accountId, input.projectId))[0] ?? null;
  });
}
