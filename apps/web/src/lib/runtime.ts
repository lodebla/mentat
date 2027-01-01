import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PgBoss } from 'pg-boss';
import type { Clock } from '@mentat/engine';
import { instanceClock } from '../../../../packages/instance/src/clock';
import {
  adoptPromptRevisions,
  claimWorkForQueue,
  closeOpenWorkOfArchivedProjects,
  buildMemoryPolicy,
  createDatabase,
  memoryPolicyMismatch,
  deliveryForClaimedWork,
  exerciseEvaluationQueue,
  exercisePreparationQueue,
  exerciseBackgroundPreparationQueue,
  projectCreationQueue,
  performanceProposalQueue,
  roadmapGenerationQueue,
  finishExerciseClarification,
  listOpenExerciseClarifications,
  recoverLessonAttempts,
  repositoryImportQueue,
  repositoryInteractiveImportQueue,
  secretRotationQueue,
  type DatabaseConnection,
  type DatabaseEventListener,
} from '@mentat/db';
import type { ModelConfigurationRequest, ProviderRole } from '@mentat/contract';
import { identityPromptVersion, MODEL_VERIFICATION_PROMPT_VERSION, reviewerPromptVersion, reviseModelConfiguration, T25_BASE_REVISIONS } from '@mentat/llm';
import { CredentialVault } from '@mentat/secrets/vault';
import { authConfiguration, type AuthConfiguration } from './config';
import { processTutorTurn, releaseHeldTutorTurns } from './tutor-conversation';
import { processExerciseClarification } from './exercise-clarification';
import { resumeContestationReplies, scheduleContestationReplies } from './contestation-reply';
import { DiagnosticsExporter } from '../../../../packages/instance/src/diagnostics';
import { readBuildInfo, type BuildInfo } from '../../../../packages/instance/src/build-info';
import { probeInstanceCapabilities, type Capability } from '../../../../packages/instance/src/capabilities';
import { telemetryDestination } from '../../../../packages/instance/src/telemetry';
import { authorizeTelemetry } from './telemetry';

export interface WebRuntime {
  readonly database: DatabaseConnection;
  readonly boss: PgBoss;
  readonly clock: Clock;
  readonly auth: AuthConfiguration;
  /** Read once at startup: without the build metadata the application does not start. */
  readonly build: BuildInfo;
  readonly telemetryDestination: string | null;
  readonly diagnostics: DiagnosticsExporter;
  readonly projectEventNotifications: EventEmitter;
  readonly eventListener: DatabaseEventListener;
  readonly vault: CredentialVault;
  readonly tutorOwners: DatabaseConnection['pool'];
  /** Aborted when the runtime closes: work a request started after its commit and does not await (continuity summaries) stops with it. */
  readonly backgroundWork: AbortController;
  /** F25: the instance capabilities, probed once at start without blocking (they change only with the installation or a restart). */
  readonly capabilities: Promise<Record<string, Capability>>;
}

type RuntimeGlobal = typeof globalThis & { mentatWebRuntime?: Promise<WebRuntime>; mentatWebDraining?: boolean; mentatKnownMigrations?: readonly string[] };

/** F24: the migrations of this build, set by the server before it serves (the schema check of `/ready`). */
export function setKnownMigrations(names: readonly string[]): void {
  (globalThis as RuntimeGlobal).mentatKnownMigrations = names;
}

/** F25: the migrations of this build, as the server set them before serving. */
export function knownMigrationNames(): readonly string[] {
  return (globalThis as RuntimeGlobal).mentatKnownMigrations ?? [];
}

/** F24: the database holds exactly the migrations of this build (an older or a newer schema is not served). */
export async function schemaIsCompatible(pool: DatabaseConnection['pool']): Promise<boolean> {
  const known = (globalThis as RuntimeGlobal).mentatKnownMigrations;
  if (!known) return true;
  const applied = (await pool.query<{ name: string }>('SELECT name FROM mentat_schema_migrations')).rows.map(({ name }) => name);
  const knownSet = new Set(known);
  return applied.length === known.length && applied.every((name) => knownSet.has(name));
}

/** V14: the build's FSRS policy is the active registered one (otherwise not ready until `mentat update` registers it). */
export async function memoryPolicyIsCurrent(pool: DatabaseConnection['pool']): Promise<boolean> {
  return (await memoryPolicyMismatch(pool, await buildMemoryPolicy())) === null;
}

export function isWebDraining(): boolean {
  return (globalThis as RuntimeGlobal).mentatWebDraining === true;
}

export function beginWebShutdown(): void {
  const root = globalThis as RuntimeGlobal;
  if (root.mentatWebDraining) return;
  root.mentatWebDraining = true;
  const runtimePromise = root.mentatWebRuntime;
  if (runtimePromise) {
    void runtimePromise.then((runtime) => {
      runtime.projectEventNotifications.emit('draining');
    }).catch(() => undefined);
  }
}

export function getRuntime(): Promise<WebRuntime> {
  const root = globalThis as RuntimeGlobal;
  root.mentatWebRuntime ??= startRuntime();
  return root.mentatWebRuntime;
}

async function recoverClarifications(runtime: WebRuntime, reactivatedAccountId?: string): Promise<void> {
  for (const round of await listOpenExerciseClarifications(runtime.database.pool, reactivatedAccountId)) {
    if (round.status === 'running') await finishExerciseClarification(runtime.database.pool, round.id, { failure: 'interrupted' }, runtime.clock.now());
    else void processExerciseClarification(runtime, round.id).catch((error: unknown) => console.error('Clarification recovery failed:', error));
  }
}

/** Call after the account change commits, so the claims see its new state. */
export function resumeAccountWork(runtime: WebRuntime, accountId: string): void {
  void releaseHeldTutorTurns(runtime, accountId).catch((error: unknown) => console.error('Tutor recovery failed:', error));
  void recoverClarifications(runtime, accountId).catch((error: unknown) => console.error('Clarification recovery failed:', error));
  scheduleContestationReplies(runtime, accountId);
}

async function startRuntime(): Promise<WebRuntime> {
  const auth = authConfiguration();
  const build = readBuildInfo();
  const database = createDatabase();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required.');
  }

  const boss = new PgBoss({ connectionString });
  const vault = new CredentialVault(database.pool);
  const projectEventNotifications = new EventEmitter();
  let eventListener: DatabaseEventListener | undefined;
  try {
    const vaultStatus = await vault.initialize();
    await boss.start();
    await boss.createQueue(projectCreationQueue);
    await boss.createQueue(repositoryImportQueue);
    await boss.createQueue(repositoryInteractiveImportQueue);
    await boss.createQueue(performanceProposalQueue);
    await boss.createQueue(roadmapGenerationQueue);
    await boss.createQueue(exercisePreparationQueue);
    await boss.createQueue(exerciseBackgroundPreparationQueue);
    await boss.createQueue(exerciseEvaluationQueue);
    await boss.createQueue(secretRotationQueue);
    eventListener = await database.pool.connect();
    await eventListener.query('LISTEN mentat_project_events');
    await eventListener.query('LISTEN mentat_diagnostics');
    await eventListener.query('LISTEN mentat_diagnostics_invalidated');
    await eventListener.query('LISTEN mentat_tutor_turns');
    await eventListener.query('LISTEN mentat_account_events');
    await eventListener.query('LISTEN mentat_account_reactivated');
    eventListener.on('notification', (notification) => {
      if (notification.channel === 'mentat_project_events' && notification.payload) {
        projectEventNotifications.emit('project', notification.payload);
      }
      // F22: the account's own stream (its exports), keyed by account id.
      if (notification.channel === 'mentat_account_events' && notification.payload) {
        projectEventNotifications.emit('account', notification.payload);
      }
      if (notification.channel === 'mentat_account_reactivated' && notification.payload) {
        resumeAccountWork(runtime, notification.payload);
      }
      if (notification.channel === 'mentat_tutor_turns' && notification.payload) {
        // Outcome, failure or unavailability of an exercise starts a Tutor turn from the worker: only the web process can run it.
        void processTutorTurn(runtime, notification.payload).catch((error: unknown) => console.error('Tutor turn after an exercise failed:', error));
      }
      if (notification.channel === 'mentat_diagnostics_invalidated') diagnostics.clear();
      if (notification.channel === 'mentat_diagnostics' && notification.payload) {
        try {
          const entry = JSON.parse(notification.payload) as { sourceId: string; measurements: unknown[] };
          if (typeof entry.sourceId === 'string' && Array.isArray(entry.measurements)) diagnostics.enqueue(entry.sourceId, entry.measurements);
        } catch { /* Malformed notifications are not exportable. */ }
      }
    });
    eventListener.on('error', (error: unknown) => {
      console.error('Project event notification connection failed:', error);
    });
    const diagnostics = new DiagnosticsExporter({
      destination: telemetryDestination(),
      now: () => runtime.clock.now(),
      authorize: async (sourceId) => {
        const source = await database.pool.query<{ account_id: string }>(
          `SELECT t.account_id FROM tutor_turns t JOIN accounts a ON a.id=t.account_id
           JOIN learning_sessions s ON s.id=t.session_id JOIN projects p ON p.id=t.project_id
           WHERE t.id=$1 AND t.status IN ('completed','failed') AND a.deactivated_at IS NULL
           UNION ALL SELECT e.account_id FROM worker_executions e JOIN accounts a ON a.id=e.account_id
           WHERE e.id=$1 AND e.completed_at IS NOT NULL AND a.deactivated_at IS NULL`,
          [sourceId],
        );
        const accountId = source.rows[0]?.account_id;
        return accountId !== undefined && await authorizeTelemetry(runtime, accountId, 'diagnostics', false);
      },
    });
    const runtime: WebRuntime = {
      database,
      boss,
      clock: instanceClock(),
      auth,
      build,
      telemetryDestination: telemetryDestination(),
      diagnostics,
      projectEventNotifications,
      eventListener,
      vault,
      tutorOwners: createDatabase(connectionString).pool,
      backgroundWork: new AbortController(),
      capabilities: probeInstanceCapabilities(),
    };
    diagnostics.start();
    // Nothing of an archived project is resumed: closed first, without facts (R14).
    await closeOpenWorkOfArchivedProjects(database.pool, runtime.clock.now());
    await recoverLessonAttempts(database.pool, runtime.clock.now());
    // A new revision of a role's prompts or rules: its configuration takes a new identity, to be verified again (T25), before any turn.
    await adoptPromptRevisions(database.pool, {
      revisionOf: (role) => identityPromptVersion(role as ProviderRole),
      derive: (configuration) => reviseModelConfiguration(configuration as unknown as ModelConfigurationRequest),
      legacyPromptVersion: MODEL_VERIFICATION_PROMPT_VERSION,
      legacyRevisionOf: (role) => T25_BASE_REVISIONS[role as keyof typeof T25_BASE_REVISIONS],
      reviewerPromptVersion: reviewerPromptVersion(),
      now: runtime.clock.now(),
    });
    await dispatchAcceptedWorks(runtime);
    const turns = await database.pool.query<{ id: string; status: string }>("SELECT id, status FROM tutor_turns WHERE status IN ('accepted', 'running') ORDER BY started_at");
    for (const turn of turns.rows) {
      if (turn.status === 'running') await processTutorTurn(runtime, turn.id);
      else void processTutorTurn(runtime, turn.id).catch((error: unknown) => console.error('Tutor recovery failed:', error));
    }
    await recoverClarifications(runtime);
    await resumeContestationReplies(runtime);
    if (vaultStatus.rotationInProgress) await enqueueCredentialRotation(runtime);
    return runtime;
  } catch (error) {
    eventListener?.release();
    await boss.stop().catch(() => undefined);
    await database.pool.end();
    throw error;
  }
}

/**
 * Delivers an accepted work no queue holds yet. The claim and the pg-boss job commit together, and each delivery is a new job: a job
 * of an earlier delivery still kept by pg-boss never absorbs this one, and a work already queued or running is never sent twice.
 */
export async function enqueueWork(runtime: WebRuntime, workId: string): Promise<void> {
  const found = await runtime.database.pool.query<{ work_type: string }>('SELECT work_type FROM work_items WHERE id = $1', [workId]);
  const workType = found.rows[0]?.work_type;
  if (!workType) return;
  await claimWorkForQueue(runtime.database.pool, workId, runtime.clock.now(), async (client) => {
    const delivery = await deliveryForClaimedWork(client, workId, workType);
    await runtime.boss.send(delivery.queue, { workId }, { id: randomUUID(), retryLimit: 0, priority: delivery.priority, db: { executeSql: (text, values) => client.query(text, values) } });
  });
}
export async function enqueueCredentialRotation(runtime: WebRuntime): Promise<void> {
  await runtime.boss.send(secretRotationQueue, {}, { retryLimit: 5, retryDelay: 30, expireInSeconds: 300, priority: -1 });
}

/** A deactivated account's work waits for its reactivation, as in the worker's dispatch. */
async function dispatchAcceptedWorks(runtime: WebRuntime): Promise<void> {
  const pending = await runtime.database.pool.query<{ id: string }>(
    `SELECT w.id FROM work_items w JOIN accounts a ON a.id = w.account_id
     WHERE w.status = 'accepted' AND w.queued_at IS NULL AND a.deactivated_at IS NULL ORDER BY w.accepted_at`,
  );
  for (const { id } of pending.rows) {
    await enqueueWork(runtime, id);
  }
}

export async function closeRuntime(): Promise<void> {
  const root = globalThis as RuntimeGlobal;
  const runtimePromise = root.mentatWebRuntime;
  delete root.mentatWebRuntime;
  if (!runtimePromise) {
    return;
  }
  const runtime = await runtimePromise.catch(() => undefined);
  if (runtime) {
    runtime.backgroundWork.abort();
    runtime.diagnostics.close();
    await runtime.boss.stop({ graceful: true, timeout: 10_000 });
    await runtime.tutorOwners.end();
    await runtime.eventListener.query('UNLISTEN mentat_project_events').catch(() => undefined);
    runtime.eventListener.release();
    await runtime.database.pool.end();
  }
}

