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
  /**
   * The request has no learner cause: the Tutor's turn that asked for it answers no learner's message (its return after an outcome).
   * Absent: a learner's request (the panel, «Lo so già», a test-out, a Tutor turn answering the learner), which automatic work that
   * failed or was held does not stop.
   */
  unattended?: true;
}

/** E18: the target × revision × level is «target da rivedere»: no automatic preparation is started or admitted for it. */
export async function isTargetUnderReview(client: Pool | PoolClient, key: { projectId: string; targetId: string; targetRevision: string; level: number }): Promise<boolean> {
  return Boolean((await client.query('SELECT 1 FROM target_reviews WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND level = $4',
    [key.projectId, key.targetId, key.targetRevision, key.level])).rowCount);
}

/** A combination of the pool; `probe` tells a pretest probe of a run from an ordinary item (absent: ordinary). */
interface PreparationKey { projectId: string; targetId: string; targetRevision: string; level: number; probe?: { runId: string } }

/**
 * The last preparation of a key; `automatic`: study work that no learner's request created or took over (a pool slot, a missing band, the
 * attempt after an outcome, a review re-entry, also when a request without a learner cause promoted it). Recorded on the row, never read
 * from the queue priority (migration `0135_FLAKY`).
 */
interface LastPreparation { work_id: string; status: string; automatic: boolean; tutor_turn_id: string | null }

/**
 * The last preparation of each key (same project and purpose), by the order the requests use: a pending one first, then the most recent.
 * For a probe, a finished preparation of an earlier run does not count. `band`: only the preparations of that band (or of none).
 * `requestsOnly`: the finished pool preparations do not count. `reviewAware`: on a key under review (E18) a pending replacement does not
 * count, as the worker refuses it whatever its priority.
 */
async function lastPreparations(client: Pool | PoolClient, projectId: string, keys: readonly Omit<PreparationKey, 'projectId' | 'probe'>[],
  scope: { band?: ExerciseDifficultyBand | null; requestsOnly?: boolean; reviewAware?: boolean; probe?: { runId: string } | undefined }): Promise<(LastPreparation | undefined)[]> {
  const rows = await client.query<{ work_id: string | null; status: string; automatic: boolean; tutor_turn_id: string | null }>(
    `SELECT last.work_id, last.status, last.automatic, last.tutor_turn_id FROM unnest($2::text[], $3::text[], $4::int[]) WITH ORDINALITY AS k(target_id, target_revision, level, ord)
     LEFT JOIN LATERAL (SELECT p.work_id, p.status, (p.purpose = 'study' AND p.automatic) AS automatic, p.administration_request->>'tutorTurnId' AS tutor_turn_id
       FROM exercise_preparations p JOIN work_items w ON w.id = p.work_id
       WHERE p.project_id = $1 AND p.target_id = k.target_id AND p.target_revision = k.target_revision AND p.level = k.level
         AND (p.status <> 'pending' OR p.roadmap_version = (SELECT r.version FROM project_roadmaps r WHERE r.project_id = p.project_id AND r.status = 'approved'))
         AND ($5::text IS NULL OR p.difficulty_band = $5 OR p.difficulty_band IS NULL)
         AND (NOT $6::boolean OR p.status = 'pending' OR p.unlock_ordinal IS NULL OR p.replaces_item_id IS NOT NULL)
         AND (NOT $7::boolean OR p.replaces_item_id IS NULL OR p.status <> 'pending'
           OR NOT EXISTS (SELECT 1 FROM target_reviews r WHERE r.project_id = p.project_id AND r.target_id = p.target_id AND r.target_revision = p.target_revision AND r.level = p.level))
         AND p.purpose = $8 AND ($9::text IS NULL OR p.status = 'pending' OR p.administration_request->>'assessmentRunId' = $9)
       ORDER BY (p.status = 'pending') DESC, w.accepted_seq DESC, w.accepted_at DESC LIMIT 1) last ON true
     ORDER BY k.ord`,
    [projectId, keys.map((key) => key.targetId), keys.map((key) => key.targetRevision), keys.map((key) => key.level), scope.band ?? null,
      scope.requestsOnly === true, scope.reviewAware === true, scope.probe ? 'pretest_probe' : 'study', scope.probe?.runId ?? null]);
  return rows.rows.map((row) => row.work_id === null ? undefined : { ...row, work_id: row.work_id });
}

/**
 * The preparation an interactive request decides on, per key. With a learner cause, the last preparation of the key, pool included; without
 * one (the Tutor's return after an outcome) and for a pretest probe, the last request, as before automatic work stopped counting: the
 * finished pool preparations are left out. On a key under review a pending replacement does not count (E18).
 */
function lastForInteractive(client: Pool | PoolClient, projectId: string, keys: readonly Omit<PreparationKey, 'projectId' | 'probe'>[], learnerCause: boolean, probe?: { runId: string }) {
  return lastPreparations(client, projectId, keys, { requestsOnly: !learnerCause || probe !== undefined, reviewAware: true, probe });
}

/**
 * The one rule of the stop: the last preparation ended in `hold` or failed. Only the learner's explicit action repeats it («Prepara un
 * nuovo esercizio»), or a new outcome once (D28). Automatic work that failed or was held never stops a request with a learner cause, which
 * starts one interactive preparation of its own; it still stops automatic requests and the Tutor's return, so it never repeats by itself.
 */
function stops(last: LastPreparation | undefined, learnerCause: boolean): boolean {
  return last !== undefined && (last.status === 'hold' || last.status === 'failed') && !(learnerCause && last.automatic);
}

/**
 * The preparations a request cannot queue: background work of a band whose last preparation stopped; an interactive request (`learnerCause`
 * as `requestExercisePreparation` decides it) stopped by `stops`. On a key under review (E18) no background preparation starts for any band:
 * the selection must say so, not declare one queued.
 */
export async function blockedPreparations(client: Pool | PoolClient, key: PreparationKey, learnerCause: boolean): Promise<{ interactive: boolean; bands: ExerciseDifficultyBand[] }> {
  const bands: ExerciseDifficultyBand[] = [];
  const underReview = await isTargetUnderReview(client, key);
  for (const band of ['easy', 'intermediate', 'hard'] as const) if (underReview || stops((await lastPreparations(client, key.projectId, [key], { band, probe: key.probe }))[0], false)) bands.push(band);
  return { interactive: stops((await lastForInteractive(client, key.projectId, [key], learnerCause, key.probe))[0], learnerCause), bands };
}

/**
 * D28: whether the last study preparation of a target × revision × level (a pending one first, then the most recent, pool preparations
 * included) ended in `hold` or failed: the state an outcome retries once.
 */
export async function lastPreparationStopped(client: Pool | PoolClient, key: PreparationKey): Promise<boolean> {
  return stops((await lastPreparations(client, key.projectId, [key], { probe: key.probe }))[0], false);
}

/** A study request of the learner stopped on a target × revision × level, and the preparation that stops it (`stops`). */
export interface PreparationStop { targetId: string; targetRevision: string; level: 1 | 2 | 3; workId: string; tutorTurnId?: string }

/**
 * The stops of a learner's study request on every target of the approved roadmap (`targets`, as the caller read it), at the level its next
 * study exercise is asked at (`studyLevels`) and at its required level (a test-out): what `administerExercise` decides about preparing,
 * published in the snapshot for the panels.
 */
export async function readPreparationStops(client: Pool | PoolClient, projectId: string, targets: readonly { id: string; revision: string; requiredLevel: 1 | 2 | 3 }[],
  studyLevels: Readonly<Record<string, 1 | 2 | 3>>): Promise<PreparationStop[]> {
  const keys = targets.flatMap((target) => [...new Set([studyLevels[target.id] ?? target.requiredLevel, target.requiredLevel])]
    .map((level) => ({ targetId: target.id, targetRevision: target.revision, level })));
  if (keys.length === 0) return [];
  const last = await lastForInteractive(client, projectId, keys, true);
  return keys.flatMap((key, index) => {
    const preparation = last[index];
    if (!preparation || !stops(preparation, true)) return [];
    return [{ ...key, workId: preparation.work_id, ...(preparation.tutor_turn_id ? { tutorTurnId: preparation.tutor_turn_id } : {}) }];
  });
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
    // An interactive request decides with `lastForInteractive` and `stops`: automatic work that failed or was held does not stop a
    // learner's request, which starts one interactive preparation; the Tutor's return after an outcome still stops at it. A failed
    // replacement is a request even when it took the pool slot of the retired item: only «Riprova generazione» repeats it. A background
    // request stops at the last preparation of its band, whatever started it.
    // On a key under review the worker refuses a pending replacement whatever its priority (E18): a waiting learner does not join it, the
    // request gets (or reuses) a preparation of its own, and a dry run answers the same way.
    const key = { targetId: input.target.id, targetRevision: input.target.revision, level: input.level };
    const interactive = input.priority === 'interactive';
    const learnerCause = interactive && !input.unattended;
    const [last] = interactive ? await lastForInteractive(client, input.projectId, [key], learnerCause, input.probe)
      : await lastPreparations(client, input.projectId, [key], { band: input.difficultyBand ?? null, probe: input.probe });
    if (last?.status === 'pending') {
      if (input.priority === 'interactive' && !input.dryRun) {
        // A learner's request that takes the work over makes it a learner's request; one without a learner cause leaves it automatic.
        await client.query("UPDATE exercise_preparations SET priority='interactive', automatic = automatic AND NOT $2::boolean WHERE work_id=$1", [last.work_id, learnerCause]);
        // A background job already queued waits behind the whole pool backlog: release the claim so the caller re-enqueues it
        // on the interactive queue. The worker claims a work only once, so the leftover background message is a no-op.
        await client.query("UPDATE work_items SET queued_at = NULL WHERE id=$1 AND status='accepted'", [last.work_id]);
      }
      return last.work_id;
    }
    if (stops(last, learnerCause) && !input.afterOutcome) return null;
  }
  if (input.dryRun) return 'dry-run';
  const workId = randomUUID();
  await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) SELECT $1,$2,$3,$4,'prepare_exercise','accepted',COALESCE(max(seq),0)+1,$5 FROM project_events WHERE project_id=$4`, [workId, input.accountId, input.commandId, input.projectId, input.now]);
  // Automatic: whatever no learner's request created (background work, a request without a learner cause); a pretest probe never is.
  await client.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, priority, difficulty_band, unlock_ordinal, purpose, max_duration_seconds, after_outcome, automatic) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,$12,$13,$14)`, [workId, input.projectId, input.target.id, input.target.revision, input.target.statement, input.level, input.roadmapVersion, input.priority, input.difficultyBand ?? null, input.unlockOrdinal ?? null, input.probe ? 'pretest_probe' : 'study', input.probe ? PRETEST_MAX_DURATION_SECONDS : null, input.afterOutcome === true,
    !input.probe && (input.priority === 'background' || input.unattended === true)]);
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
