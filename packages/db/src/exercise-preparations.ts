import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { PRETEST_MAX_DURATION_SECONDS, type ExerciseDifficultyBand } from '@mentat/engine';

export interface PreparationInput {
  accountId: string; projectId: string; commandId: string; now: Date;
  target: { id: string; revision: string; statement: string }; level: 1 | 2 | 3; roadmapVersion: number;
  priority: 'interactive' | 'background'; difficultyBand?: ExerciseDifficultyBand; unlockOrdinal?: number;
  /**
   * A pretest probe for the run `runId`: prepared for the pretest only, within its duration; only a probe preparation is
   * joined or blocks it, and a failed or held probe blocks only within its run (an explicit restart of the pretest prepares it again).
   */
  probe?: { runId: string };
  /** Only answer whether a preparation would be requested: no row is written. */
  dryRun?: boolean;
  /**
   * D28: the request an evaluated outcome makes for the next exercise of its target (`requestPreparationAfterOutcome`). Each outcome is
   * worth one automatic attempt: a last failed or held preparation does not stop it. No other request passes over one.
   */
  afterOutcome?: true;
}

/** E18: the target × revision × level is «target da rivedere»: no automatic preparation is started or admitted for it. */
export async function isTargetUnderReview(client: Pool | PoolClient, key: { projectId: string; targetId: string; targetRevision: string; level: number }): Promise<boolean> {
  return Boolean((await client.query('SELECT 1 FROM target_reviews WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND level = $4',
    [key.projectId, key.targetId, key.targetRevision, key.level])).rowCount);
}

/** A combination of the pool; `probe` tells a pretest probe of a run from an ordinary item (absent: ordinary). */
interface PreparationKey { projectId: string; targetId: string; targetRevision: string; level: number; probe?: { runId: string } }

/**
 * SQL (over the preparation alias): automatic study work, which no learner's request started or took over (a pool refill, a missing band,
 * the attempt after an outcome). A request takes a pending one over as interactive; a replacement is the one a retirement asked for.
 */
export const automaticPreparation = (alias: string) => `(${alias}.purpose = 'study' AND ${alias}.priority = 'background' AND ${alias}.replaces_item_id IS NULL)`;

/**
 * The last preparation of a combination of the same purpose, by the order the requests use: a pending one first, then the most recent.
 * For a probe, a finished preparation of an earlier run does not count. `withoutPendingReplacements` leaves out the pending replacements,
 * which the worker refuses on a key under review whatever their priority (E18). For an interactive request only what a learner's request
 * started counts once it ended (not the pool's items, and no automatic work that failed or was held: that never stops a learner).
 */
async function lastPreparation(client: Pool | PoolClient, key: PreparationKey, band: string | null, interactive: boolean, withoutPendingReplacements = false): Promise<{ rows: { work_id: string; status: string }[] }> {
  return client.query<{ work_id: string; status: string }>(`SELECT p.work_id, p.status FROM exercise_preparations p JOIN work_items w ON w.id=p.work_id WHERE p.project_id=$1 AND p.target_id=$2 AND p.target_revision=$3 AND p.level=$4 AND ($5::text IS NULL OR p.difficulty_band=$5 OR p.difficulty_band IS NULL) AND (NOT $6::boolean OR p.status='pending' OR ((p.unlock_ordinal IS NULL OR p.replaces_item_id IS NOT NULL) AND NOT (p.status IN ('hold', 'failed') AND ${automaticPreparation('p')}))) AND (NOT $7::boolean OR p.replaces_item_id IS NULL OR p.status<>'pending') AND p.purpose=$8 AND ($9::text IS NULL OR p.status='pending' OR p.administration_request->>'assessmentRunId' = $9) ORDER BY (p.status='pending') DESC, w.accepted_seq DESC, w.accepted_at DESC LIMIT 1`, [key.projectId, key.targetId, key.targetRevision, key.level, band, interactive, withoutPendingReplacements, key.probe ? 'pretest_probe' : 'study', key.probe?.runId ?? null]);
}

/**
 * The preparations a request cannot queue: the last one ended in `hold` or failed (only the learner's explicit action repeats it). For a
 * learner's (interactive) request only a preparation that a learner's request started stops it; automatic work that failed never does. On
 * a key under review (E18) no background preparation starts for any band: the selection must say so, not declare one queued. An
 * interactive request decides as `requestExercisePreparation`: on a key under review a pending replacement does not count.
 */
export async function blockedPreparations(client: Pool | PoolClient, key: PreparationKey): Promise<{ interactive: boolean; bands: ExerciseDifficultyBand[] }> {
  const blocked = (rows: { status: string }[]) => rows[0] !== undefined && (rows[0].status === 'hold' || rows[0].status === 'failed');
  const bands: ExerciseDifficultyBand[] = [];
  const underReview = await isTargetUnderReview(client, key);
  for (const band of ['easy', 'intermediate', 'hard'] as const) if (underReview || blocked((await lastPreparation(client, key, band, false)).rows)) bands.push(band);
  return { interactive: blocked((await lastPreparation(client, key, null, true, underReview)).rows), bands };
}

/**
 * D28: whether the last study preparation of a target × revision × level (a pending one first, then the most recent, pool preparations
 * included, as «Mettiti alla prova» reads it) ended in `hold` or failed: the state an outcome retries once.
 */
export async function lastPreparationStopped(client: Pool | PoolClient, key: PreparationKey): Promise<boolean> {
  const last = (await lastPreparation(client, key, null, false)).rows[0];
  return last?.status === 'hold' || last?.status === 'failed';
}

/** Caller holds the project lock. Failed automatic work is never silently retried: only a new outcome gets one attempt (`afterOutcome`). */
export async function requestExercisePreparation(client: PoolClient, input: PreparationInput): Promise<string | null> {
  // A background preparation is automatic (pool refill, missing band): none starts on a key under review (E18). An interactive request
  // for a learner who is waiting stays possible.
  if (input.priority === 'background' && await isTargetUnderReview(client, { projectId: input.projectId, targetId: input.target.id, targetRevision: input.target.revision, level: input.level })) return null;
  if (input.unlockOrdinal !== undefined) {
    const existing = await client.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1 AND target_id=$2 AND target_revision=$3 AND level=$4 AND unlock_ordinal=$5', [input.projectId, input.target.id, input.target.revision, input.level, input.unlockOrdinal]);
    if (existing.rowCount) return null;
  } else {
    // Only a failed or held preparation that a learner's request started (an interactive request, or the replacement a retirement asked
    // for) stops the next interactive request; automatic work that failed or was held (a pool refill, a missing band, the attempt after an
    // outcome) never does, and is never repeated on its own: a background request still stops at it. A failed replacement is a request
    // even when it took the pool slot of the retired item: only «Riprova generazione» repeats it.
    // On a key under review the worker refuses a pending replacement whatever its priority (E18): a waiting learner does not join it, the
    // request gets (or reuses) a preparation of its own, and a dry run answers the same way.
    const key = { projectId: input.projectId, targetId: input.target.id, targetRevision: input.target.revision, level: input.level, ...(input.probe ? { probe: input.probe } : {}) };
    const interactive = input.priority === 'interactive';
    const existing = await lastPreparation(client, key, interactive ? null : input.difficultyBand ?? null, interactive, interactive && await isTargetUnderReview(client, key));
    const last = existing.rows[0];
    if (last?.status === 'pending') {
      if (input.priority === 'interactive' && !input.dryRun) {
        await client.query("UPDATE exercise_preparations SET priority='interactive' WHERE work_id=$1", [last.work_id]);
        // A background job already queued waits behind the whole pool backlog: release the claim so the caller re-enqueues it
        // on the interactive queue. The worker claims a work only once, so the leftover background message is a no-op.
        await client.query("UPDATE work_items SET queued_at = NULL WHERE id=$1 AND status='accepted'", [last.work_id]);
      }
      return last.work_id;
    }
    if ((last?.status === 'hold' || last?.status === 'failed') && !input.afterOutcome) return null;
  }
  if (input.dryRun) return 'dry-run';
  const workId = randomUUID();
  await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) SELECT $1,$2,$3,$4,'prepare_exercise','accepted',COALESCE(max(seq),0)+1,$5 FROM project_events WHERE project_id=$4`, [workId, input.accountId, input.commandId, input.projectId, input.now]);
  await client.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, priority, difficulty_band, unlock_ordinal, purpose, max_duration_seconds, after_outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,$12,$13)`, [workId, input.projectId, input.target.id, input.target.revision, input.target.statement, input.level, input.roadmapVersion, input.priority, input.difficultyBand ?? null, input.unlockOrdinal ?? null, input.probe ? 'pretest_probe' : 'study', input.probe ? PRETEST_MAX_DURATION_SECONDS : null, input.afterOutcome === true]);
  return workId;
}

export interface ReplacementInput {
  accountId: string; projectId: string; commandId: string; now: Date;
  target: { id: string; revision: string; statement: string }; level: 1 | 2 | 3; roadmapVersion: number;
  difficultyBand: ExerciseDifficultyBand;
  /** The retired item this preparation replaces. */
  replacesItemId: string;
  /** Set when this is «Riprova generazione» of a failed replacement. */
  retryOfWorkId?: string;
  /** The pool slot the retired item held on the replaced revision: the replacement takes it, so the pool is not refilled twice. */
  unlockOrdinal?: number | null;
}

/**
 * Queues one background preparation that replaces a retired item. It is an ordinary preparation (same worker, same checks) with a new item
 * identity, for the retired item's level, band and purpose: a retired probe is replaced by a probe, within the probe's duration. Caller holds
 * the project lock. The unique indexes make a second automatic replacement of the same item, or a second retry of the same failure,
 * impossible.
 */
export async function requestItemReplacement(client: PoolClient, input: ReplacementInput): Promise<string> {
  const workId = randomUUID();
  await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) SELECT $1,$2,$3,$4,'prepare_exercise','accepted',COALESCE(max(seq),0)+1,$5 FROM project_events WHERE project_id=$4`, [workId, input.accountId, input.commandId, input.projectId, input.now]);
  const slotTaken = input.unlockOrdinal === undefined || input.unlockOrdinal === null ? false
    : (await client.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1 AND target_id=$2 AND target_revision=$3 AND level=$4 AND unlock_ordinal=$5', [input.projectId, input.target.id, input.target.revision, input.level, input.unlockOrdinal])).rowCount !== 0;
  await client.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, priority, difficulty_band, unlock_ordinal, replaces_item_id, retry_of_work_id, purpose, max_duration_seconds)
    SELECT $1,$2,$3,$4,$5,$6,$7,'pending','background',$8,$9,$10,$11, purpose, CASE WHEN purpose = 'pretest_probe' THEN $12::int END
    FROM (SELECT COALESCE((SELECT purpose FROM exercise_preparations WHERE project_id = $2 AND item_id = $10 LIMIT 1), 'study') AS purpose) retired`,
  [workId, input.projectId, input.target.id, input.target.revision, input.target.statement, input.level, input.roadmapVersion, input.difficultyBand, slotTaken ? null : input.unlockOrdinal ?? null, input.replacesItemId, input.retryOfWorkId ?? null, PRETEST_MAX_DURATION_SECONDS]);
  return workId;
}
