import type { PoolClient } from 'pg';
import { Pool } from 'pg';
import { evaluateExerciseWorkType } from './assessment';
import { exerciseEvaluationQueue } from './evaluation-runs';

export type DatabaseEventListener = PoolClient;
export const projectCreationQueue = 'project.create';
export const repositoryImportQueue = 'repository.import';
export const repositoryInteractiveImportQueue = 'repository.import-interactive';
export const repositoryImportWorkType = 'import_repository';
export const performanceProposalQueue = 'performance.propose';
export const roadmapGenerationQueue = 'roadmap.generate';
export const exercisePreparationQueue = 'exercise.prepare';
export const exerciseBackgroundPreparationQueue = 'exercise.prepare.background';
export const artifactGenerationQueue = 'artifact.generate';
export const secretRotationQueue = 'secret.rotate';
/** Background jobs that evaluate and deliver one learner's review reminder (V06): never an interactive slot. */
export const reviewReminderQueue = 'review.reminder';
export interface DatabaseConnection {
  readonly pool: Pool;
}

export function createDatabase(connectionString = process.env.DATABASE_URL, maxConnections = 10): DatabaseConnection {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required.');
  }

  const pool = new Pool({ connectionString, max: maxConnections, application_name: 'mentat' });
  return { pool };
}
export * from './provider-verifications';
export * from './instance-identity';
export * from './accounts';
export * from './account-deletion';
export * from './deletion-register';
export * from './runtime-heartbeats';
export * from './abandoned-trial';
export * from './assessment';
export * from './exercise-administration';
export * from './exercise-clarifications';
export * from './exercise-preparations';
export * from './exercise-retirement';
export * from './evaluation-contestation';
export * from './contestation-replies';
export * from './reference-cases';
export * from './assessment-runs';
export * from './learning-sessions';
export * from './review-offers';
export * from './review-plan';
export * from './review-sessions';
export * from './study-activity';
export * from './account-time-zone';
export * from './reminders';
export * from './return-plans';
export * from './data-exports';
export * from './data-export-categories';
export * from './push-configuration';
export { calculateProjectLearning, persistProjectLearning, readPretestOrientations } from './learning-progress';
export { readCoveredTargetIds, readTargetExerciseStates } from './target-coverage';
export * from './progress-reading';
export * from './personal-dashboard';
export * from './session-costs';
export * from './roadmap-progress';
export { recordRevisionMemory } from './revision-memory';
export * from './memory-policies';
export { renewCodeLinkedRevisions } from './repository-update';
export * from './tutor-conversation';
export * from './attachments';
export type { NotebookHit } from './notebook-rank';
export { readNotebook, readNotebookDocument, readNotebookLinkImage, notebookTurnImages, updateNotebook, hasNotebook, searchNotebook, saveNotebookReads } from './notebook';
export { readNotebook, readNotebookDocument, updateNotebook, hasNotebook, searchNotebook, saveNotebookReads } from './notebook';
export * from './notebook-lesson';
export * from './static-artifacts';
export * from './tutor-artifact-reuse';
export * from './artifact-data';
export * from './model-read-texts';
export * from './tutor-blocks';
export { readCodeWorkspace, saveCodeWorkspace } from './coding';
export { reviewTargetLinks } from './related-criteria';
export { readStudyCoach, setStudyCoach, teachingGuidance, saveStudyGuidance, type StudySuggestion } from './study-mentoring';
export { readArtifactLibrary, changeArtifactLibrary, listLibraryArtifacts, canReuseLibraryArtifact, copyFromLibrary } from './artifact-library';
export { curatePath, PathMaterialError } from './path-template';
export { readWaitingPractice, changeWaitingPractice } from './waiting-practice';
export * from './context-summaries';
export * from './evaluation-runs';
export * from './provider-status';
export * from './provider-sharing';
export * from './provider-disclosures';
export * from './object-lifecycle';
export * from './targeted-erasure';
export * from './technical-retention';
export * from './repository-imports';
export * from './repository-tools';
export * from './history-tools';
export * from './tester-elo';
export * from './tester-selection';
export * from './tester-pool';
export * from './tester-operations';
export * from './tester-preparations';
export * from './tester-reviewer-calibration';
export * from './tester-memory';

/** Queue that delivers a work item of this type; one place decides it for the web and the worker. */
export function queueForWorkType(workType: string): string {
  if (workType === evaluateExerciseWorkType) return exerciseEvaluationQueue;
  if (workType === 'propose_performances') return performanceProposalQueue;
  if (workType === 'generate_roadmap') return roadmapGenerationQueue;
  if (workType === 'prepare_exercise') return exercisePreparationQueue;
  // «Aggiorna dati» runs on the artifact queue: same interactive slot, same child process for the checks.
  if (workType === 'generate_artifact' || workType === 'refresh_artifact_data') return artifactGenerationQueue;
  if (workType === repositoryImportWorkType) return repositoryImportQueue;
  return projectCreationQueue;
}

/**
 * L3POOL: pg-boss priority of a pool preparation `p` in the background queue (higher is taken first, then the oldest): first those of
 * the learner's active node, the node of the active chat, by their place among the items of the same target and level (-1 for the
 * first item, -2 for the second, -3 for the third); then the others by place (-4, -5, -6). Items with the same priority keep the order
 * the roadmap scheduled them: target by target and, inside a target, level by level. So a node gets, for its first target, the first
 * item of level 1, of level 2 and of level 3, then the same for its second target, and only then the second items. A learner who
 * passes an exercise goes up one level on the same target at once: the first item of the next level is needed sooner than another
 * item of the same level, which only a failed attempt asks for. A learner's request never waits here: it goes to the interactive
 * queue, and so does a pool preparation it promotes (`requestExercisePreparation`), whose message left in this queue is a no-op.
 */
const BACKGROUND_PREPARATION_PRIORITY = `(CASE
  WHEN (SELECT t->>'conceptId' FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') t
        WHERE r.project_id = p.project_id AND r.status = 'approved' AND t->>'id' = p.target_id LIMIT 1)
     = (SELECT s.node_id FROM learning_sessions s WHERE s.project_id = p.project_id AND s.status = 'active' AND s.kind <> 'preparation' LIMIT 1)
  THEN -1 ELSE -4 END - COALESCE(p.unlock_ordinal, 0))`;

/**
 * Queue and pg-boss priority for a work the caller has just claimed (`claimWorkForQueue`). The preparation priority is read here,
 * after the claim took the row lock: a pool preparation promoted to interactive since the caller listed it is then never delivered
 * to the background queue, where it would wait behind the whole pool backlog while background jobs yield to it.
 */
export async function deliveryForClaimedWork(client: Pick<PoolClient, 'query'>, workId: string, workType: string): Promise<{ queue: string; priority: number }> {
  if (workType === 'prepare_exercise') {
    const preparation = await client.query<{ priority: string; queue_priority: number }>(`SELECT p.priority, ${BACKGROUND_PREPARATION_PRIORITY} AS queue_priority FROM exercise_preparations p WHERE p.work_id=$1`, [workId]);
    const row = preparation.rows[0];
    return row?.priority === 'background' ? { queue: exerciseBackgroundPreparationQueue, priority: row.queue_priority } : { queue: exercisePreparationQueue, priority: 1 };
  }
  if (workType === repositoryImportWorkType) {
    // The learner's updates are interactive; the update of «Impara Mentat» the worker accepts at startup is background work (G20).
    const importing = await client.query<{ purpose: string; automatic: boolean }>('SELECT purpose, automatic FROM repository_imports WHERE work_id=$1', [workId]);
    return importing.rows[0]?.purpose === 'update' && !importing.rows[0].automatic
      ? { queue: repositoryInteractiveImportQueue, priority: 1 } : { queue: repositoryImportQueue, priority: -1 };
  }
  return { queue: queueForWorkType(workType), priority: 1 };
}

/**
 * L3POOL: re-ranks the pool preparations still waiting in the background queue after the active node changed, with the priority
 * `deliveryForClaimedWork` gives them. A job a worker already took is left alone. Returns how many jobs moved.
 */
export async function reorderQueuedPoolPreparations(client: Pick<PoolClient, 'query'>): Promise<number> {
  if (!(await client.query<{ present: boolean }>("SELECT to_regclass('pgboss.job') IS NOT NULL AS present")).rows[0]?.present) return 0;
  const moved = await client.query(
    `UPDATE pgboss.job j SET priority = ranked.queue_priority
     FROM (SELECT p.work_id::text AS work_id, ${BACKGROUND_PREPARATION_PRIORITY} AS queue_priority FROM exercise_preparations p WHERE p.status = 'pending' AND p.priority = 'background') ranked
     WHERE j.name = $1 AND j.state IN ('created', 'retry') AND j.data->>'workId' = ranked.work_id AND j.priority <> ranked.queue_priority`,
    [exerciseBackgroundPreparationQueue],
  );
  return moved.rowCount ?? 0;
}
export * from './attachment-archive';
export * from './attachment-erasure';
export * from './content-telemetry';
export * from './quality-telemetry';
export * from './telemetry-deletion';
export * from './provider-simulations';
export * from './test-qa';
export * from './tutor-trace';
