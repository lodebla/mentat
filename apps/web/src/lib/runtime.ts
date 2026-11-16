import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PgBoss } from 'pg-boss';
import { fixedClock, systemClock, type Clock } from '@mentat/engine';
import {
  claimWorkForQueue,
  createDatabase,
  exerciseEvaluationQueue,
  exercisePreparationQueue,
  projectCreationQueue,
  performanceProposalQueue,
  roadmapGenerationQueue,
  queueForWorkType,
  repositoryImportQueue,
  secretRotationQueue,
  type DatabaseConnection,
  type DatabaseEventListener,
} from '@mentat/db';
import { CredentialVault } from '@mentat/secrets/vault';
import { authConfiguration, type AuthConfiguration } from './config';
import { processTutorTurn } from './tutor-conversation';

export interface WebRuntime {
  readonly database: DatabaseConnection;
  readonly boss: PgBoss;
  readonly clock: Clock;
  readonly auth: AuthConfiguration;
  readonly telemetryDestination: string | null;
  readonly projectEventNotifications: EventEmitter;
  readonly eventListener: DatabaseEventListener;
  readonly vault: CredentialVault;
  readonly tutorOwners: DatabaseConnection['pool'];
}

type RuntimeGlobal = typeof globalThis & { mentatWebRuntime?: Promise<WebRuntime>; mentatWebDraining?: boolean };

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

function configuredClock(): Clock {
  if (process.env.MENTAT_TEST_MODE === '1' && process.env.MENTAT_TEST_NOW) {
    return fixedClock(new Date(process.env.MENTAT_TEST_NOW));
  }
  return systemClock;
}
function configuredTelemetryDestination(): string | null {
  const destination = process.env.MENTAT_TELEMETRY_DESTINATION?.trim() ?? '';
  if (!destination) return null;
  if (destination.length > 200 || /[\r\n]/.test(destination)) {
    throw new Error('MENTAT_TELEMETRY_DESTINATION must be a short, single-line public destination label.');
  }
  return destination;
}

export function getRuntime(): Promise<WebRuntime> {
  const root = globalThis as RuntimeGlobal;
  root.mentatWebRuntime ??= startRuntime();
  return root.mentatWebRuntime;
}

async function startRuntime(): Promise<WebRuntime> {
  const auth = authConfiguration();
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
    await boss.createQueue(performanceProposalQueue);
    await boss.createQueue(roadmapGenerationQueue);
    await boss.createQueue(exercisePreparationQueue);
    await boss.createQueue(exerciseEvaluationQueue);
    await boss.createQueue(secretRotationQueue);
    eventListener = await database.pool.connect();
    await eventListener.query('LISTEN mentat_project_events');
    eventListener.on('notification', (notification) => {
      if (notification.channel === 'mentat_project_events' && notification.payload) {
        projectEventNotifications.emit('project', notification.payload);
      }
    });
    eventListener.on('error', (error: unknown) => {
      console.error('Project event notification connection failed:', error);
    });
    const runtime: WebRuntime = {
      database,
      boss,
      clock: configuredClock(),
      auth,
      telemetryDestination: configuredTelemetryDestination(),
      projectEventNotifications,
      eventListener,
      vault,
      tutorOwners: createDatabase(connectionString).pool,
    };
    await dispatchAcceptedWorks(runtime);
    const turns = await database.pool.query<{ id: string; status: string }>("SELECT id, status FROM tutor_turns WHERE status IN ('accepted', 'running') ORDER BY started_at");
    for (const turn of turns.rows) {
      if (turn.status === 'running') await processTutorTurn(runtime, turn.id);
      else void processTutorTurn(runtime, turn.id).catch((error: unknown) => console.error('Tutor recovery failed:', error));
    }
    if (vaultStatus.rotationInProgress) await enqueueCredentialRotation(runtime);
    return runtime;
  } catch (error) {
    eventListener?.release();
    await boss.stop().catch(() => undefined);
    await database.pool.end();
    throw error;
  }
}

export async function enqueueWork(runtime: WebRuntime, workId: string): Promise<void> {
  const found = await runtime.database.pool.query<{ work_type: string }>(
    'SELECT work_type FROM work_items WHERE id = $1',
    [workId],
  );
  const queue = queueForWorkType(found.rows[0]?.work_type ?? '');
  if (queue === exerciseEvaluationQueue || queue === exercisePreparationQueue || queue === performanceProposalQueue || queue === roadmapGenerationQueue || queue === repositoryImportQueue) {
    await claimWorkForQueue(runtime.database.pool, workId, runtime.clock.now(), (client) =>
      runtime.boss.send(queue, { workId }, {
        id: randomUUID(), retryLimit: 0, priority: queue === repositoryImportQueue ? -1 : 1,
        db: { executeSql: (text, values) => client.query(text, values) },
      }));
    return;
  }
  await runtime.boss.send(queue, { workId }, { id: workId, retryLimit: 0, priority: found.rows[0]?.work_type === 'create_project' ? 1 : -1 });
  await runtime.database.pool.query(
    'UPDATE work_items SET queued_at = COALESCE(queued_at, $2) WHERE id = $1',
    [workId, runtime.clock.now()],
  );
}
export async function enqueueCredentialRotation(runtime: WebRuntime): Promise<void> {
  await runtime.boss.send(secretRotationQueue, {}, { retryLimit: 5, retryDelay: 30, expireInSeconds: 300, priority: -1 });
}

async function dispatchAcceptedWorks(runtime: WebRuntime): Promise<void> {
  const pending = await runtime.database.pool.query<{ id: string }>(
    `SELECT id FROM work_items WHERE status = 'accepted' AND queued_at IS NULL ORDER BY accepted_at`,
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
    await runtime.boss.stop({ graceful: true, timeout: 10_000 });
    await runtime.tutorOwners.end();
    await runtime.eventListener.query('UNLISTEN mentat_project_events').catch(() => undefined);
    runtime.eventListener.release();
    await runtime.database.pool.end();
  }
}

