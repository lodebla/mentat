import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { instanceClock } from '../../../packages/instance/src/clock';
import { readLimits } from '../../../packages/instance/src/limits';
import { reviewPlanSettings } from '../../../packages/instance/src/review-settings';
import { readTestMode, testModeStartupLine, testModeStatus } from '../../../packages/instance/src/test-mode';
import { PgBoss } from 'pg-boss';
import type { Clock } from '@mentat/engine';
import {
  adoptPromptRevisions,
  applyTechnicalRetention,
  startRuntimeHeartbeat,
  completeDueAccountDeletions,
  migrateMemoryPolicies,
  expireDeletionLog,
  closeOpenWorkOfArchivedProjects,
  eraseExpiredAttachments,
  createDatabase,
  exerciseEvaluationQueue,
  exercisePreparationQueue,
  exerciseBackgroundPreparationQueue,
  modelVerificationQueue,
  projectCreationQueue,
  performanceProposalQueue,
  roadmapGenerationQueue,
  repositoryImportQueue,
  repositoryInteractiveImportQueue,
  reviewReminderQueue,
  secretRotationQueue,
  type DatabaseConnection,
} from '@mentat/db';
import type { ModelConfigurationRequest, ProviderRole } from '@mentat/contract';
import { identityPromptVersion, MODEL_VERIFICATION_PROMPT_VERSION, reviewerPromptVersion, reviseModelConfiguration, T25_BASE_REVISIONS } from '@mentat/llm';
import { CredentialVault, CredentialVaultError } from '@mentat/secrets/vault';
import {
  dispatchPendingProviderVerifications,
  processProviderVerification,
  startProviderVerificationDispatch,
  type ProviderVerificationWorkerInput,
} from './provider-verifications';
import {
  dispatchPendingEvaluations,
  processExerciseEvaluation,
  startExerciseEvaluationDispatch,
  type ExerciseEvaluationWorkerInput,
} from './exercise-evaluations';
import { processRepositoryImport, removeRepositoryImportDirectories } from './repository-import';
import { alignFollowingProjects, recordInstalledBuild } from './follow-installed-version';
import { processLocalRepositoryListings } from './local-repository-listings';
import { processPerformanceProposal } from './performance-proposals';
import { processRoadmapGeneration } from './roadmap-generation';
import { processExercisePreparation } from './exercise-preparation';
import { dispatchPending } from './dispatch';
import { WorkerSlots } from './worker-slots';
import { processStaticArtifact } from './static-artifacts';
import { processArtifactDataRefresh } from './artifact-data-refresh';
import { artifactGenerationQueue } from '@mentat/db';
import { readBuildInfo } from '../../../packages/instance/src/build-info';
import { waitForCompatibleSchema } from '../../../packages/db/src/migrations';
import { processReviewReminder, scheduleReviewReminders, type ReviewReminderJob } from './review-reminders';
import { runContentTelemetry } from './content-telemetry';
import { runQualityTelemetry } from './quality-telemetry';
import { runDataExports, sendDataExportEmails, sweepDataExports } from './data-export';
import { runTelemetryDeletions } from './telemetry-deletions';

interface CreateProjectJob {
  readonly workId: string;
}

interface ModelVerificationJob {
  readonly verificationId: string;
}

interface WorkRow {
  id: string;
  account_id: string;
  project_id: string;
  command_id: string;
  status: string;
}

async function startWork(database: DatabaseConnection, workId: string, now: Date): Promise<WorkRow | null> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<WorkRow>(
      'SELECT id, account_id, project_id, command_id, status FROM work_items WHERE id = $1 FOR UPDATE',
      [workId],
    );
    const work = result.rows[0] ?? null;
    if (!work || work.status === 'completed' || work.status === 'failed') {
      await client.query('COMMIT');
      return null;
    }
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [work.account_id],
    );
    if (activeAccount.rowCount === 0) {
      await client.query(
        `UPDATE work_items SET status = 'accepted', queued_at = NULL WHERE id = $1`,
        [workId],
      );
      await client.query('COMMIT');
      return null;
    }
    await client.query(
      `UPDATE work_items SET status = 'running', started_at = COALESCE(started_at, $2), attempt_count = attempt_count + 1
       WHERE id = $1`,
      [workId, now],
    );
    await client.query('COMMIT');
    return work;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function completeWork(database: DatabaseConnection, work: WorkRow, now: Date): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const candidateResult = await client.query<WorkRow>(
      'SELECT id, account_id, project_id, command_id, status FROM work_items WHERE id = $1',
      [work.id],
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) {
      await client.query('COMMIT');
      return;
    }
    const project = await client.query<{
      id: string;
      topic: string;
      goal: { expectedKnowledge: string; expectedCapabilities: string } | null;
      created_at: Date;
      exclude_from_other_projects_search: boolean;
    }>('SELECT id, topic, goal, created_at, exclude_from_other_projects_search FROM projects WHERE id = $1 FOR UPDATE', [candidate.project_id]);
    const current = await client.query<WorkRow>(
      'SELECT id, account_id, project_id, command_id, status FROM work_items WHERE id = $1 FOR UPDATE',
      [work.id],
    );
    const currentWork = current.rows[0];
    if (!currentWork || currentWork.status === 'completed' || currentWork.status === 'failed') {
      await client.query('COMMIT');
      return;
    }
    const projectRow = project.rows[0];
    if (!projectRow) {
      await client.query(
        `UPDATE work_items SET status = 'failed', completed_at = $2, outcome = $3::jsonb WHERE id = $1`,
        [work.id, now, JSON.stringify({ status: 'failed', reason: 'project_missing' })],
      );
      await client.query('COMMIT');
      return;
    }
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [currentWork.account_id],
    );
    if (activeAccount.rowCount === 0) {
      await client.query(
        `UPDATE work_items SET status = 'accepted', queued_at = NULL WHERE id = $1`,
        [work.id],
      );
      await client.query('COMMIT');
      return;
    }

    const sequence = await client.query<{ seq: number }>(
      'SELECT (COALESCE(max(seq), 0) + 1)::int AS seq FROM project_events WHERE project_id = $1',
      [currentWork.project_id],
    );
    const seq = sequence.rows[0]?.seq ?? 1;
    const snapshot = {
      projectId: projectRow.id,
      topic: projectRow.topic,
      goal: projectRow.goal,
      excludeFromOtherProjectsSearch: projectRow.exclude_from_other_projects_search,
      focus: { projectId: projectRow.id, activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
      status: 'ready',
      asOfSeq: seq,
      createdAt: projectRow.created_at.toISOString(),
      updatedAt: now.toISOString(),
      repositorySource: null,
      repositoryImport: null,
    };
    await client.query(
      'UPDATE projects SET status = $2, updated_at = $3 WHERE id = $1',
      [currentWork.project_id, 'ready', now],
    );
    await client.query(
      `INSERT INTO project_events
         (project_id, seq, event_id, schema_version, event_type, occurred_at, caused_by, refs, data)
       VALUES ($1, $2, $3, 1, 'project_created', $4, $5, $6::jsonb, $7::jsonb)`,
      [currentWork.project_id, seq, randomUUID(), now, currentWork.command_id, JSON.stringify({ projectId: currentWork.project_id }), JSON.stringify(snapshot)],
    );
    await client.query(
      `UPDATE work_items SET status = 'completed', completed_seq = $2, completed_at = $3, outcome = $4::jsonb
       WHERE id = $1`,
      [work.id, seq, now, JSON.stringify({ status: 'created', projectId: currentWork.project_id })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function failWork(database: DatabaseConnection, work: WorkRow, now: Date): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const candidateResult = await client.query<WorkRow>(
      'SELECT id, account_id, project_id, command_id, status FROM work_items WHERE id = $1',
      [work.id],
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) {
      await client.query('COMMIT');
      return;
    }
    const project = await client.query<{
      id: string;
      topic: string;
      goal: { expectedKnowledge: string; expectedCapabilities: string } | null;
      created_at: Date;
      exclude_from_other_projects_search: boolean;
    }>(
      'SELECT id, topic, goal, created_at, exclude_from_other_projects_search FROM projects WHERE id = $1 FOR UPDATE',
      [candidate.project_id],
    );
    const current = await client.query<WorkRow>(
      'SELECT id, account_id, project_id, command_id, status FROM work_items WHERE id = $1 FOR UPDATE',
      [work.id],
    );
    const currentWork = current.rows[0];
    if (!currentWork || currentWork.status === 'completed' || currentWork.status === 'failed') {
      await client.query('COMMIT');
      return;
    }
    const projectRow = project.rows[0];
    if (!projectRow) {
      await client.query(
        `UPDATE work_items SET status = 'failed', completed_at = $2, outcome = $3::jsonb WHERE id = $1`,
        [work.id, now, JSON.stringify({ status: 'failed', reason: 'project_missing' })],
      );
      await client.query('COMMIT');
      return;
    }
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [currentWork.account_id],
    );
    if (activeAccount.rowCount === 0) {
      await client.query(
        `UPDATE work_items SET status = 'accepted', queued_at = NULL WHERE id = $1`,
        [work.id],
      );
      await client.query('COMMIT');
      return;
    }

    const sequence = await client.query<{ seq: number }>(
      'SELECT (COALESCE(max(seq), 0) + 1)::int AS seq FROM project_events WHERE project_id = $1',
      [currentWork.project_id],
    );
    const seq = sequence.rows[0]?.seq ?? 1;
    const snapshot = {
      projectId: projectRow.id,
      topic: projectRow.topic,
      goal: projectRow.goal,
      excludeFromOtherProjectsSearch: projectRow.exclude_from_other_projects_search,
      focus: { projectId: projectRow.id, activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
      status: 'failed',
      asOfSeq: seq,
      createdAt: projectRow.created_at.toISOString(),
      updatedAt: now.toISOString(),
      repositorySource: null,
      repositoryImport: null,
    };
    await client.query('UPDATE projects SET status = $2, updated_at = $3 WHERE id = $1', [currentWork.project_id, 'failed', now]);
    await client.query(
      `INSERT INTO project_events
         (project_id, seq, event_id, schema_version, event_type, occurred_at, caused_by, refs, data)
       VALUES ($1, $2, $3, 1, 'project_creation_failed', $4, $5, $6::jsonb, $7::jsonb)`,
      [currentWork.project_id, seq, randomUUID(), now, currentWork.command_id, JSON.stringify({ projectId: currentWork.project_id }), JSON.stringify(snapshot)],
    );
    await client.query(
      `UPDATE work_items SET status = 'failed', completed_seq = $2, completed_at = $3, outcome = $4::jsonb
       WHERE id = $1`,
      [work.id, seq, now, JSON.stringify({ status: 'failed', reason: 'work_failed' })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}


async function runWork(database: DatabaseConnection, clock: Clock, workId: string): Promise<void> {
  const work = await startWork(database, workId, clock.now());
  if (!work) {
    return;
  }

  try {
    await completeWork(database, work, clock.now());
  } catch (error) {
    await failWork(database, work, clock.now());
    throw error;
  }
}

async function enqueueCredentialRotation(boss: PgBoss): Promise<void> {
  await boss.send(secretRotationQueue, {}, { retryLimit: 5, retryDelay: 30, expireInSeconds: 300, priority: -1 });
}

async function runCredentialRotation(vault: CredentialVault): Promise<void> {
  try {
    while (true) {
      const batch = await vault.rotateBatch();
      if (batch.pending === 0) return;
      if (batch.processed === 0) throw new Error('Secret rotation made no progress.');
    }
  } catch (error) {
    const code = error instanceof CredentialVaultError ? error.code : 'rotation_failed';
    console.error(`Secret rotation stopped (${code}).`);
    throw new Error(`Secret rotation stopped (${code}).`);
  }
}

async function main(): Promise<void> {
  // F25: the configuration is checked before anything else: a missing build or invalid limits are fatal errors naming their file.
  const build = readBuildInfo();
  readLimits();
  // B-TESTMODE: an active test mode is said at start, with the names of its switches.
  const testModeLine = testModeStartupLine(readTestMode());
  if (testModeLine) console.warn(testModeLine);
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required.');
  }
  // F24: an older schema waits for `mentat update`, a newer one is fatal: the worker never serves a schema of another version. F25: an
  // unreachable database is waited with a growing back-off.
  await waitForCompatibleSchema(connectionString, { process: 'worker' });

  const database = createDatabase(connectionString);
  const clock = instanceClock();
  // Nothing of an archived project is recovered or redelivered: closed first, without facts (R14).
  await closeOpenWorkOfArchivedProjects(database.pool, clock.now());
  // A new revision of a role's prompts or rules: its configuration takes a new identity, to be verified again (T25), before any work.
  await adoptPromptRevisions(database.pool, {
    revisionOf: (role) => identityPromptVersion(role as ProviderRole),
    derive: (configuration) => reviseModelConfiguration(configuration as unknown as ModelConfigurationRequest),
    legacyPromptVersion: MODEL_VERIFICATION_PROMPT_VERSION,
    legacyRevisionOf: (role) => T25_BASE_REVISIONS[role as keyof typeof T25_BASE_REVISIONS],
    reviewerPromptVersion: reviewerPromptVersion(),
    now: clock.now(),
  });
  // «Impara Mentat» follows the installed build (G20): which projects to align is decided before any import is delivered, so a busy
  // source gets nothing more; the updates themselves are accepted in the background once the worker serves its queues.
  const installedVersionFollow = await recordInstalledBuild(database, build, clock.now());
  const configuredSlots = Number(process.env.MENTAT_WORKER_SLOTS || readLimits().workerConcurrency);
  const slotsDatabase = createDatabase(connectionString, Number.isSafeInteger(configuredSlots) && configuredSlots > 0 ? Math.max(32, configuredSlots * 4 + 4) : 32);
  const slots = new WorkerSlots(slotsDatabase, () => clock.now());
  await slots.recover();
  const vault = new CredentialVault(database.pool);
  const vaultStatus = await vault.initialize();
  const boss = new PgBoss({ connectionString });
  await boss.start();
  await boss.createQueue(projectCreationQueue);
  await boss.createQueue(repositoryImportQueue);
  await boss.createQueue(repositoryInteractiveImportQueue);
  await boss.createQueue(performanceProposalQueue);
  await boss.createQueue(roadmapGenerationQueue);
  await boss.createQueue(exercisePreparationQueue);
  await boss.createQueue(exerciseBackgroundPreparationQueue);
  await boss.createQueue(artifactGenerationQueue);
  // A refresh interrupted by a restart starts again from the download: nothing of it was published.
  await database.pool.query(`UPDATE work_items w SET status='accepted', queued_at=NULL, lease_token=NULL WHERE work_type IN ('generate_artifact','refresh_artifact_data') AND status IN ('accepted','running') AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id=w.id AND e.completed_at IS NULL)`);
  await boss.createQueue(secretRotationQueue);
  await boss.createQueue(exerciseEvaluationQueue);
  await boss.createQueue(reviewReminderQueue);
  await database.pool.query(`UPDATE work_items w SET status = 'accepted', queued_at = NULL, lease_token = NULL WHERE w.work_type IN ('propose_performances', 'generate_roadmap') AND w.status = 'running' AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id = w.id AND e.completed_at IS NULL)`);
  await database.pool.query(`UPDATE pgboss.job j SET state = 'failed', completed_on = now()
    WHERE j.state = 'active' AND EXISTS (
      SELECT 1 FROM worker_executions e WHERE e.job_id = j.id AND e.outcome = 'interrupted'
        AND e.work_type IN ('propose_performances', 'generate_roadmap')
    )`);
  await database.pool.query(`UPDATE work_items w SET queued_at = NULL
    WHERE w.work_type IN ('propose_performances', 'generate_roadmap') AND w.status = 'accepted' AND w.queued_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.data->>'workId' = w.id::text AND j.state IN ('created', 'retry', 'active'))`);
  await database.pool.query(`UPDATE work_items w SET status = 'accepted', queued_at = NULL, lease_token = NULL WHERE w.work_type = 'prepare_exercise' AND w.status = 'running' AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id = w.id AND e.completed_at IS NULL)`);
  // Set on SIGTERM/SIGINT: no new work is acquired, and a running verification suite stops before its next provider request.
  let stopping = false;
  const providerVerifications: ProviderVerificationWorkerInput = {
    database,
    boss,
    vault,
    now: () => clock.now(),
    stopping: () => stopping,
  };
  await startProviderVerificationDispatch(providerVerifications);
  const exerciseEvaluations: ExerciseEvaluationWorkerInput = {
    database,
    boss,
    vault,
    now: () => clock.now(),
  };
  await startExerciseEvaluationDispatch(exerciseEvaluations);
  await boss.work<CreateProjectJob>(projectCreationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      await slots.run({ jobId: job.id, type: 'create_project', interactive: true, workId: job.data.workId }, () => runWork(database, clock, job.data.workId));
    }
  });
  for (const queue of [repositoryImportQueue, repositoryInteractiveImportQueue]) {
    await boss.work<CreateProjectJob>(queue, { localConcurrency: slots.capacity }, async ([job]) => {
      if (job?.data && typeof job.data.workId === 'string') {
        const { workId } = job.data;
        // Updates already delivered before the queue split still need interactive slots; the automatic one of «Impara Mentat» never does.
        const interactive = queue === repositoryInteractiveImportQueue || (await database.pool.query(
          "SELECT 1 FROM repository_imports WHERE work_id=$1 AND purpose='update' AND NOT automatic", [workId],
        )).rows.length !== 0;
        await slots.run({ jobId: job.id, type: 'import_repository', interactive, workId }, () => processRepositoryImport(database, vault, () => clock.now(), workId));
      }
    });
  }
  await boss.work<ModelVerificationJob>(modelVerificationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.verificationId === 'string') {
      await slots.run({ jobId: job.id, type: 'model_verification', interactive: false, verificationId: job.data.verificationId }, () => processProviderVerification(providerVerifications, job.data.verificationId));
    }
  });
  await boss.work<{ readonly workId: string }>(exerciseEvaluationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      await slots.run({ jobId: job.id, type: 'evaluate_exercise', interactive: true, workId: job.data.workId }, () => processExerciseEvaluation(exerciseEvaluations, job.data.workId));
    }
  });
  await boss.work<CreateProjectJob>(performanceProposalQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      await slots.run({ jobId: job.id, type: 'propose_performances', interactive: true, workId: job.data.workId }, () => processPerformanceProposal(database, vault, () => clock.now(), job.data.workId));
    }
  });
  await boss.work<CreateProjectJob>(roadmapGenerationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      await slots.run({ jobId: job.id, type: 'generate_roadmap', interactive: true, workId: job.data.workId }, () => processRoadmapGeneration(database, vault, () => clock.now(), job.data.workId));
    }
  });
  await boss.work<CreateProjectJob>(exercisePreparationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      // The expiry runs from the fetch, also while the job waits for a place (L3POOL).
      const delivery = { signal: job.signal, expiresAt: performance.now() + job.expireInSeconds * 1_000 };
      await slots.run({ jobId: job.id, type: 'prepare_exercise', interactive: true, workId: job.data.workId }, () => processExercisePreparation(database, vault, () => clock.now(), job.data.workId, delivery));
    }
  });
  await boss.work<CreateProjectJob>(exerciseBackgroundPreparationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      const delivery = { signal: job.signal, expiresAt: performance.now() + job.expireInSeconds * 1_000 };
      const priority = await database.pool.query<{ priority: string }>('SELECT priority FROM exercise_preparations WHERE work_id=$1', [job.data.workId]);
      await slots.run({ jobId: job.id, type: 'prepare_exercise', interactive: priority.rows[0]?.priority === 'interactive', workId: job.data.workId }, () => processExercisePreparation(database, vault, () => clock.now(), job.data.workId, delivery));
    }
  });
  await boss.work<CreateProjectJob>(artifactGenerationQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.workId === 'string') {
      const { workId } = job.data;
      const refresh = (await database.pool.query("SELECT 1 FROM work_items WHERE id=$1 AND work_type='refresh_artifact_data'", [workId])).rowCount !== 0;
      await slots.run({ jobId: job.id, type: refresh ? 'refresh_artifact_data' : 'generate_artifact', interactive: true, workId },
        () => refresh ? processArtifactDataRefresh(database, vault, () => clock.now(), workId) : processStaticArtifact(database, vault, () => clock.now(), workId));
    }
  });
  await boss.work(secretRotationQueue, { localConcurrency: 1 }, async ([job]) => {
    if (job) await slots.run({ jobId: job.id, type: 'secret_rotation', interactive: false }, () => runCredentialRotation(vault));
  });
  // A reminder is evaluated without a slot; its delivery is background work that never takes the slot reserved for interactive jobs.
  await boss.work<ReviewReminderJob>(reviewReminderQueue, { localConcurrency: slots.capacity }, async ([job]) => {
    if (job?.data && typeof job.data.accountId === 'string') {
      const { accountId } = job.data;
      await processReviewReminder(database, () => clock.now(), accountId, readLimits().reminders,
        (delivery) => slots.run({ jobId: job.id, type: 'review_reminder', interactive: false }, delivery));
    }
  });
  if (vaultStatus.rotationInProgress) await enqueueCredentialRotation(boss);
  await applyTechnicalRetention(database.pool, clock.now());
  await eraseExpiredAttachments(database.pool, { now: clock.now(), restoreWindowDays: readLimits().attachments.restoreWindowDays });
  await dispatchPending(database, boss, clock);
  await scheduleReviewReminders(database, boss, clock.now());
  let dispatchRunning = false;
  let dispatchInProgress: Promise<void> = Promise.resolve();
  let retentionInProgress: Promise<void> = Promise.resolve();
  let retentionRunning = false;
  const retain = () => {
    if (stopping || retentionRunning) return;
    retentionRunning = true;
    retentionInProgress = applyTechnicalRetention(database.pool, clock.now())
      // Attachments archived for longer than the restore window are erased for good, once, whatever the number of restarts.
      .then(() => eraseExpiredAttachments(database.pool, { now: clock.now(), restoreWindowDays: readLimits().attachments.restoreWindowDays }))
      // F23: the deletion register keeps its entries for the backups' horizon plus the grace period of an account deletion.
      .then(() => expireDeletionLog(database.pool, { now: clock.now(), graceDays: readLimits().accountDeletionGraceDays }))
      .then(() => undefined)
      .catch((error: unknown) => { console.error('Technical retention failed:', error); })
      .finally(() => { retentionRunning = false; });
  };
  const retentionTimer = setInterval(retain, 24 * 60 * 60 * 1000);
  retentionTimer.unref();
  const dispatch = () => {
    if (stopping || dispatchRunning) return;
    dispatchRunning = true;
    dispatchInProgress = Promise.all([
      dispatchPending(database, boss, clock),
      dispatchPendingProviderVerifications(providerVerifications),
      dispatchPendingEvaluations(exerciseEvaluations),
      processLocalRepositoryListings(database),
    ]).then(() => undefined).catch(() => undefined).finally(() => {
      dispatchRunning = false;
    });
  };
  const dispatchTimer = setInterval(dispatch, 5_000);
  dispatchTimer.unref();
  // G20: the updates of «Impara Mentat» are accepted while the worker already serves its queues, then delivered as background work.
  const followInProgress = alignFollowingProjects(database, installedVersionFollow, () => clock.now(), () => stopping)
    .catch((error: unknown) => { console.error('«Impara Mentat» could not follow the installed build:', error instanceof Error ? error.message : 'unknown'); })
    .finally(dispatch);
  const reminderTimer = setInterval(() => {
    if (!stopping) scheduleReviewReminders(database, boss, clock.now()).catch((error: unknown) => { console.error('Review reminder scheduling failed:', error instanceof Error ? error.message : 'unknown'); });
  }, 60_000);
  reminderTimer.unref();
  // Content telemetry (I13): a periodic background work, never during a turn and never in front of interactive work. The deletion
  // requests of the telemetry copies (I16) run first, so that nothing a learner asked to remove is sent in the same run.
  let contentRunning = false;
  let contentInProgress: Promise<void> = Promise.resolve();
  const contentTimer = setInterval(() => {
    if (stopping || contentRunning) return;
    contentRunning = true;
    contentInProgress = runTelemetryDeletions(database, slots, () => clock.now())
      .catch((error: unknown) => { console.error('Telemetry deletions failed:', error instanceof Error ? error.message : 'unknown'); })
      .then(() => runContentTelemetry(database, slots, () => clock.now()))
      .catch((error: unknown) => { console.error('Content telemetry failed:', error instanceof Error ? error.message : 'unknown'); })
      .finally(() => { contentRunning = false; });
  }, readLimits().contentTelemetryIntervalSeconds * 1000);
  contentTimer.unref();
  // Quality telemetry (I14): the same kind of periodic background work, with aggregates only.
  let qualityRunning = false;
  let qualityInProgress: Promise<void> = Promise.resolve();
  const qualityTimer = setInterval(() => {
    if (stopping || qualityRunning) return;
    qualityRunning = true;
    qualityInProgress = runQualityTelemetry(database, slots, () => clock.now())
      .catch((error: unknown) => { console.error('Quality telemetry failed:', error instanceof Error ? error.message : 'unknown'); })
      .finally(() => { qualityRunning = false; });
  }, readLimits().qualityTelemetryIntervalSeconds * 1000);
  qualityTimer.unref();
  // F22: personal exports (background slot), their completion emails, and the expiry of links with the erasure of their files.
  let exportRunning = false;
  let exportInProgress: Promise<void> = Promise.resolve();
  const exportWork = () => {
    if (stopping || exportRunning) return;
    exportRunning = true;
    const linkDays = readLimits().dataExportLinkDays;
    exportInProgress = sweepDataExports(database, clock.now())
      .then(() => runDataExports(database, slots, () => clock.now(), linkDays))
      .then(() => sendDataExportEmails(database, linkDays))
      .catch((error: unknown) => { console.error('Data export work failed:', error instanceof Error ? error.message : 'unknown'); })
      .finally(() => { exportRunning = false; });
  };
  const exportTimer = setInterval(exportWork, 3_000);
  exportTimer.unref();
  exportWork();
  // F23: the account deletions whose grace period ended (at once for an immediate one), each in its own transaction.
  let accountDeletionRunning = false;
  let accountDeletionInProgress: Promise<void> = Promise.resolve();
  const accountDeletionWork = () => {
    if (stopping || accountDeletionRunning) return;
    accountDeletionRunning = true;
    accountDeletionInProgress = completeDueAccountDeletions(database.pool, clock.now())
      .then((importWorkIds) => removeRepositoryImportDirectories(importWorkIds))
      .catch((error: unknown) => { console.error('Account deletions failed:', error instanceof Error ? error.message : 'unknown'); })
      .finally(() => { accountDeletionRunning = false; });
  };
  const accountDeletionTimer = setInterval(accountDeletionWork, 2_000);
  accountDeletionTimer.unref();
  accountDeletionWork();
  // V14: the rebuild of every project's memory after `mentat update` registered a new FSRS policy, one project per transaction; a
  // stop between projects, or a crash, leaves each project wholly migrated or not at all, and the next run goes on from there.
  let memoryPolicyRunning = false;
  let memoryPolicyInProgress: Promise<void> = Promise.resolve();
  const memoryPolicyWork = () => {
    if (stopping || memoryPolicyRunning) return;
    memoryPolicyRunning = true;
    memoryPolicyInProgress = migrateMemoryPolicies(database.pool, { now: () => clock.now(), settings: reviewPlanSettings(), stopping: () => stopping })
      .then(() => undefined)
      .catch((error: unknown) => { console.error('Memory policy migration failed:', error instanceof Error ? error.message : 'unknown'); })
      .finally(() => { memoryPolicyRunning = false; });
  };
  const memoryPolicyTimer = setInterval(memoryPolicyWork, 2_000);
  memoryPolicyTimer.unref();
  memoryPolicyWork();
  // F24: the heartbeat of this version, which `mentat update` reads before migrating. F25: each beat written also touches
  // `MENTAT_HEARTBEAT_FILE` when set, the file the Compose healthcheck of the worker reads.
  const heartbeatFile = process.env.MENTAT_HEARTBEAT_FILE;
  const heartbeat = await startRuntimeHeartbeat(database.pool, {
    kind: 'worker', version: build.version, now: () => clock.now(), testSwitches: testModeStatus()?.switches ?? null,
    ...(heartbeatFile ? { onBeat: () => { void writeFile(heartbeatFile, `${process.pid}\n`).catch((error: unknown) => { console.error('Heartbeat file not written:', error instanceof Error ? error.message : 'unknown'); }); } } : {}),
  });
  console.log('WORKER_READY');

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    clearInterval(dispatchTimer);
    clearInterval(reminderTimer);
    clearInterval(retentionTimer);
    clearInterval(contentTimer);
    clearInterval(qualityTimer);
    clearInterval(exportTimer);
    clearInterval(accountDeletionTimer);
    clearInterval(memoryPolicyTimer);
    console.log('WORKER_DRAINING');
    shutdownPromise = (async () => {
      try {
        await Promise.all([
          boss.stop({ graceful: true, timeout: 60_000 }),
          dispatchInProgress,
          followInProgress,
          retentionInProgress,
          contentInProgress,
          qualityInProgress,
          exportInProgress,
          accountDeletionInProgress,
          memoryPolicyInProgress,
        ]);
      } finally {
        await heartbeat.stop().catch(() => undefined);
        await Promise.all([database.pool.end(), slotsDatabase.pool.end()]);
      }
    })();
    return shutdownPromise;
  };
  process.once('SIGTERM', () => void shutdown().catch((error: unknown) => {
    console.error('Worker shutdown failed:', error);
    process.exitCode = 1;
  }));
  process.once('SIGINT', () => void shutdown().catch((error: unknown) => {
    console.error('Worker shutdown failed:', error);
    process.exitCode = 1;
  }));
}

// F25: a fatal error at start exits explicitly with its reason (Compose restarts the worker), even with connections already open.
main().catch((error: unknown) => {
  console.error(`Worker fatal error: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exit(1);
});
