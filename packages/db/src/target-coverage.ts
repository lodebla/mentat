import { EXERCISE_REQUEST_MESSAGE } from '@mentat/contract';
import { coveredTargetIds, targetExerciseStates, type EvidenceOrigin, type TargetExerciseState } from '@mentat/engine';
import type { Pool, PoolClient } from 'pg';
import { readTestMode } from '../../instance/src/test-mode';
import { readEvidenceValidityEvents, readPretestVerifiedConcepts, readProjectEvidence } from './learning-progress';
import { readLastExercise } from './exercise-administration';

type Queryable = Pool | PoolClient;
type RoadmapTarget = { id: string; conceptId: string; revision: string; requiredLevel: 1 | 2 | 3 };

/** Where each administration of the project comes from: a pretest or test-out run, a review session, otherwise study. */
async function readOrigins(client: Queryable, projectId: string): Promise<Map<string, EvidenceOrigin>> {
  const rows = await client.query<{ id: string; origin: EvidenceOrigin }>(
    `SELECT a.id, CASE WHEN r.kind = 'pretest' THEN 'pretest' WHEN r.kind = 'test_out' OR a.test_out THEN 'test_out' WHEN s.kind = 'review' THEN 'review' ELSE 'study' END AS origin
     FROM exercise_administrations a LEFT JOIN assessment_runs r ON r.id = a.assessment_run_id LEFT JOIN learning_sessions s ON s.id = a.session_id
     WHERE a.project_id = $1`, [projectId]);
  return new Map(rows.rows.map((row) => [row.id, row.origin]));
}

/**
 * TAUGHT: the facts coverage is read from, and the covered targets of the approved roadmap (`coveredTargetIds`). Under the test switch
 * `MENTAT_TEST_TARGETS_COVERED` (test mode only) every target counts as covered. D27: a delivered explanation or block declares its targets
 * at once; a question only once the learner replied to it, i.e. wrote a message after it in the same section of its chat: its session,
 * before the chat moved to another node (ONECHAT; a chat that never moved is one section). An exercise answer is no message of the
 * conversation, and the composer's exercise request (`EXERCISE_REQUEST_MESSAGE`) asks for an exercise, it answers nothing.
 */
async function readCoverage(client: Queryable, projectId: string, now: Date) {
  const roadmap = await client.query<{ proposal: { targets: RoadmapTarget[] } }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
  const targets = roadmap.rows[0]?.proposal.targets ?? [];
  const evidence = await readProjectEvidence(client, projectId);
  const validityEvents = await readEvidenceValidityEvents(client, projectId);
  const origins = await readOrigins(client, projectId);
  if (readTestMode().targetsCovered) return { targets, evidence, validityEvents, origins, covered: new Set(targets.map((target) => target.id)) };
  const declared = await client.query<{ target_id: string }>(
    `SELECT DISTINCT unnest(a.covered_target_ids) AS target_id FROM tutor_entries a
     WHERE a.project_id = $1 AND a.author = 'tutor' AND a.delivery_status = 'delivered' AND NOT a.interrupted
       AND (a.action <> 'ask' OR EXISTS (SELECT 1 FROM tutor_entries r WHERE r.session_id = a.session_id AND r.author = 'learner' AND r.seq > a.seq AND r.text IS DISTINCT FROM $2
         AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = a.session_id AND c.seq > a.seq AND c.seq < r.seq)))`,
    [projectId, EXERCISE_REQUEST_MESSAGE]);
  const covered = coveredTargetIds({ targets, declaredTargetIds: declared.rows.map((row) => row.target_id), evidence, validityEvents, origins,
    pretestVerifiedConceptIds: await readPretestVerifiedConcepts(client, projectId, now), now });
  return { targets, evidence, validityEvents, origins, covered };
}

/** The covered targets of the project's approved roadmap: a study exercise is administered only on one of these, or on the learner's claim. */
export async function readCoveredTargetIds(client: Queryable, projectId: string, now: Date): Promise<Set<string>> {
  return (await readCoverage(client, projectId, now)).covered;
}

/**
 * D8: the exercises of each target of the approved roadmap, in its order (`targetExerciseStates`): the Tutor reads those of its node in
 * every turn, and those of the node's direct neighbours in the map (TUTORCTX).
 */
export async function readTargetExerciseStates(client: Queryable, projectId: string, now: Date): Promise<TargetExerciseState[]> {
  const { targets, evidence, validityEvents, origins, covered } = await readCoverage(client, projectId, now);
  // The study pool only: a pretest probe is never served by a study exercise.
  const pool = await client.query<{ item_id: string; target_id: string; target_revision: string; level: number }>(
    `SELECT p.item_id, p.target_id, p.target_revision, p.level FROM exercise_preparations p
     WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item IS NOT NULL AND p.purpose = 'study'
       AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)`, [projectId]);
  return targetExerciseStates({ targets, covered, evidence, validityEvents, origins, now,
    pretestVerifiedConceptIds: await readPretestVerifiedConcepts(client, projectId, now),
    poolItems: pool.rows.map((row) => ({ itemId: row.item_id, targetId: row.target_id, targetRevision: row.target_revision, level: Number(row.level) })),
    lastItemId: (await readLastExercise(client, projectId))?.itemId ?? null });
}
