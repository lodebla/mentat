import type { PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';
import { evaluateExerciseWorkType } from './assessment';
import { exerciseEvaluationQueue } from './evaluation-runs';

export { schema };
export type { NodePgDatabase };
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
  readonly db: NodePgDatabase<typeof schema>;
  readonly pool: Pool;
}

export function createDatabase(connectionString = process.env.DATABASE_URL, maxConnections = 10): DatabaseConnection {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required.');
  }

  const pool = new Pool({ connectionString, max: maxConnections, application_name: 'mentat' });
  return { db: drizzle(pool, { schema }), pool };
}
export * from './provider-verifications';
export * from './instance-identity';
export * from './accounts';
export * from './account-deletion';
export * from './deletion-register';
export * from './runtime-heartbeats';
export * from './assessment';
export * from './exercise-administration';
export * from './exercise-clarifications';
export * from './exercise-preparations';
export * from './exercise-retirement';
export * from './evaluation-contestation';
export * from './reference-cases';
export * from './assessment-runs';
export * from './learning-sessions';
export * from './review-offers';
export * from './review-plan';
export * from './review-sessions';
export * from './study-activity';
export * from './reminders';
export * from './return-plans';
export * from './data-exports';
export * from './data-export-categories';
export * from './push-configuration';
export { calculateProjectLearning, persistProjectLearning } from './learning-progress';
export * from './progress-reading';
export * from './personal-dashboard';
export * from './session-costs';
export * from './roadmap-progress';
export { recordRevisionMemory } from './revision-memory';
export * from './memory-policies';
export { renewCodeLinkedRevisions } from './repository-update';
export * from './tutor-conversation';
export * from './attachments';
export * from './static-artifacts';
export * from './tutor-artifact-reuse';
export * from './artifact-data';
export * from './tutor-blocks';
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
 * Queue and pg-boss priority for a work the caller has just claimed (`claimWorkForQueue`). The preparation priority is read here,
 * after the claim took the row lock: a pool preparation promoted to interactive since the caller listed it is then never delivered
 * to the background queue, where it would wait behind the whole pool backlog while background jobs yield to it.
 */
export async function deliveryForClaimedWork(client: Pick<PoolClient, 'query'>, workId: string, workType: string): Promise<{ queue: string; priority: 1 | -1 }> {
  if (workType === 'prepare_exercise') {
    const preparation = await client.query<{ priority: string }>('SELECT priority FROM exercise_preparations WHERE work_id=$1', [workId]);
    return preparation.rows[0]?.priority === 'background' ? { queue: exerciseBackgroundPreparationQueue, priority: -1 } : { queue: exercisePreparationQueue, priority: 1 };
  }
  if (workType === repositoryImportWorkType) {
    // The learner's updates are interactive; the update of «Impara Mentat» the worker accepts at startup is background work (G20).
    const importing = await client.query<{ purpose: string; automatic: boolean }>('SELECT purpose, automatic FROM repository_imports WHERE work_id=$1', [workId]);
    return importing.rows[0]?.purpose === 'update' && !importing.rows[0].automatic
      ? { queue: repositoryInteractiveImportQueue, priority: 1 } : { queue: repositoryImportQueue, priority: -1 };
  }
  return { queue: queueForWorkType(workType), priority: 1 };
}
export * from './attachment-archive';
export * from './attachment-erasure';
export * from './content-telemetry';
export * from './quality-telemetry';
export * from './telemetry-deletion';
export * from './provider-simulations';
export * from './test-qa';
export * from './tutor-trace';
