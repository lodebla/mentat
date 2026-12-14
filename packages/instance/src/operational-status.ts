import type { OperationalStatus } from '../../contract/src/operational-status';
import { HEARTBEAT_FRESH_SECONDS } from '../../db/src/runtime-heartbeats';
import type { DatabaseConnection } from '../../db/src/index';
import { buildMemoryPolicy, memoryPolicyMismatch, readMemoryPolicyStatus } from '../../db/src/memory-policies';
import type { BuildInfo } from './build-info';
import type { Capability } from './capabilities';
import { TEST_MODE_REASON } from './test-mode';

/**
 * F25: the operational status of the instance (§16.13), read the same way by `GET /api/admin/status` and `mentat status`. Every query
 * aggregates: counts by type, states, versions and instants of the instance. No identifier of an account, project, export or work, no
 * text of a learner or a provider, no credential leaves this function.
 */
type Queryable = DatabaseConnection['pool'];

export interface OperationalStatusInput {
  readonly database: Queryable;
  readonly now: Date;
  /** The migrations of this build, in order. */
  readonly knownMigrations: readonly string[];
  readonly build: BuildInfo;
  readonly capabilities: Readonly<Record<string, Capability>>;
  /** The master key state and the number of encrypted credentials, as the credential vault reads them. */
  readonly vaultStatus: () => Promise<{ readonly keyState: NonNullable<OperationalStatus['secrets']>['keyState']; readonly credentialCount: number }>;
  /**
   * B-TESTMODE: the test-mode section of the reading process, as `testModeStatus` reads it from its environment. The switches the fresh
   * web and worker processes report in their heartbeats are added to it; with neither, the status is unchanged.
   */
  readonly testMode: OperationalStatus['testMode'] | null;
}

const PROVIDER_ROLES = ['tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary'] as const;
const FAILED_VERIFICATIONS = new Set(['failed', 'rejected', 'configuration_error', 'uncertain', 'quota_exhausted']);

type Workers = NonNullable<OperationalStatus['workers']>;
type Provider = NonNullable<OperationalStatus['providers']>[number];
type Secrets = NonNullable<OperationalStatus['secrets']>;

export async function readOperationalStatus(input: OperationalStatusInput): Promise<OperationalStatus> {
  const build = { version: input.build.version, commit: input.build.commit, repositoryUrl: withoutCredentials(input.build.repositoryUrl) };
  const capabilities = Object.fromEntries(Object.entries(input.capabilities).map(([name, { available, reason }]) => [name, { available, reason }]));
  const expected = input.knownMigrations.length;
  let applied: string[];
  try {
    applied = await appliedMigrations(input.database);
  } catch {
    return {
      overall: 'not_ready', database: { reachable: false, schema: { state: 'unknown', applied: 0, expected } },
      workers: null, queues: null, jobs: null, providers: null, secrets: null, memoryPolicy: null, build, capabilities,
      ...(input.testMode ? { testMode: input.testMode } : {}),
    };
  }
  const known = new Set(input.knownMigrations);
  const appliedSet = new Set(applied);
  const schemaState = applied.some((name) => !known.has(name)) ? 'newer' : input.knownMigrations.some((name) => !appliedSet.has(name)) ? 'older' : 'compatible';
  // A schema of another version may lack a table: that section is unknown, the others are still read.
  const [workers, queues, jobs, providers, secrets, memoryPolicy, reportedTestSwitches] = await Promise.all([
    orNull(() => readWorkers(input.database, input.now)),
    orNull(() => readQueues(input.database, input.now)),
    orNull(() => readJobs(input.database)),
    orNull(() => readProviders(input.database)),
    orNull(() => readSecrets(input.database, input.vaultStatus)),
    // V14: the FSRS policy migration after `mentat update`, as counts of projects only; a build whose policy is not registered does not serve.
    orNull(async () => {
      const { active, migratedProjects, pendingProjects } = await readMemoryPolicyStatus(input.database);
      return { active, buildPolicyRegistered: (await memoryPolicyMismatch(input.database, await buildMemoryPolicy())) === null, migratedProjects, pendingProjects };
    }),
    // B-TESTMODE: the test switches each fresh web or worker process reports in its heartbeat (they may run with other environments).
    orNull(async () => (await input.database.query<{ test_switches: string[] }>(
      'SELECT test_switches FROM runtime_heartbeats WHERE test_switches IS NOT NULL AND beat_at > $1::timestamptz - make_interval(secs => $2)',
      [input.now, HEARTBEAT_FRESH_SECONDS])).rows.map((row) => row.test_switches)),
  ]);
  const reported = reportedTestSwitches ?? [];
  const testMode = input.testMode || reported.length > 0
    ? { reason: TEST_MODE_REASON, switches: [...new Set([...(input.testMode?.switches ?? []), ...reported.flat()])].sort() }
    : null;
  const degraded = workers?.state !== 'running' || providers === null || providers.some(({ state }) => state === 'degraded') || secrets === null || secrets.blockedFunctions.length > 0
    || testMode !== null;
  return {
    overall: schemaState !== 'compatible' || memoryPolicy?.buildPolicyRegistered === false ? 'not_ready' : degraded ? 'degraded' : 'ready',
    database: { reachable: true, schema: { state: schemaState, applied: applied.length, expected } },
    workers, queues, jobs, providers, secrets, memoryPolicy, build, capabilities,
    ...(testMode ? { testMode } : {}),
  };
}

async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** A repository URL with a user or password in it is shown without them. */
function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//');
  }
}

const ageSeconds = (now: Date, at: Date) => Math.max(0, Math.floor((now.getTime() - at.getTime()) / 1000));

async function appliedMigrations(database: Queryable): Promise<string[]> {
  const table = await database.query<{ present: boolean }>("SELECT to_regclass('public.mentat_schema_migrations') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return [];
  return (await database.query<{ name: string }>('SELECT name FROM mentat_schema_migrations ORDER BY name')).rows.map(({ name }) => name);
}

/** Running: a worker beat less than `HEARTBEAT_FRESH_SECONDS` ago; stale: only expired worker heartbeats (a process that died); stopped: none. */
async function readWorkers(database: Queryable, now: Date): Promise<Workers> {
  const rows = (await database.query<{ kind: 'web' | 'worker'; version: string; beat_at: Date }>(
    'SELECT kind, version, beat_at FROM runtime_heartbeats ORDER BY kind DESC, beat_at DESC')).rows;
  const heartbeats = rows.map((row) => {
    const age = ageSeconds(now, row.beat_at);
    return { kind: row.kind, version: row.version, beatAt: row.beat_at.toISOString(), ageSeconds: age, state: age < HEARTBEAT_FRESH_SECONDS ? 'fresh' as const : 'stale' as const };
  });
  const workers = heartbeats.filter(({ kind }) => kind === 'worker');
  return { state: workers.some(({ state }) => state === 'fresh') ? 'running' : workers.length > 0 ? 'stale' : 'stopped', heartbeats };
}

/** The work waiting for the worker, by type, with the age of the oldest: works of the projects, personal exports, model verifications. */
async function readQueues(database: Queryable, now: Date): Promise<NonNullable<OperationalStatus['queues']>> {
  const rows = (await database.query<{ type: string; waiting: number; oldest: Date }>(
    `SELECT type, count(*)::int AS waiting, min(since) AS oldest FROM (
       SELECT work_type AS type, accepted_at AS since FROM work_items WHERE status = 'accepted'
       UNION ALL SELECT 'data_export', requested_at FROM data_exports WHERE status = 'pending'
       UNION ALL SELECT 'model_verification', accepted_at FROM model_verifications WHERE status = 'queued'
     ) waiting GROUP BY type ORDER BY type`)).rows;
  return rows.map((row) => ({ type: row.type, waiting: row.waiting, oldestAgeSeconds: ageSeconds(now, row.oldest) }));
}

/** Failed worker jobs, and provider invocations whose outcome is uncertain: sent, without a known answer. */
async function readJobs(database: Queryable): Promise<NonNullable<OperationalStatus['jobs']>> {
  const row = (await database.query<{ failed: number; uncertain: number }>(
    `SELECT (SELECT count(*) FROM worker_executions WHERE outcome IN ('failed', 'error'))::int AS failed,
            (SELECT count(*) FROM provider_attempts WHERE status = 'uncertain' AND simulation_id IS NULL)::int AS uncertain`)).rows[0];
  return { failed: row?.failed ?? 0, uncertain: row?.uncertain ?? 0 };
}

interface AttemptRow {
  status: string;
  cause: string | null;
  unavailability: string | null;
  provider_status: number | null;
  stop_reason: string | null;
  completed_at: Date;
}

/**
 * Invocations that say nothing about the provider of a role: a QA simulation (I21), an invocation Mentat cancelled itself (graceful stop,
 * cancelled work; a stop by the silence, first-content or total duration limit stays a fault) and, for a role in `subscription` mode, a failure of the learner's own
 * account (reconnection, personal quota, refused credential): each invocation of such a role uses the personal ChatGPT access of the
 * learner who asked, so its failure is individual diagnostics (`packages/db/src/provider-status.ts`), never an instance state.
 */
const RELEVANT_ATTEMPT = `completed_at IS NOT NULL AND simulation_id IS NULL
  AND NOT (cause IS NOT DISTINCT FROM 'stopped' AND stop_reason IS DISTINCT FROM 'silence' AND stop_reason IS DISTINCT FROM 'no_content' AND stop_reason IS DISTINCT FROM 'total_duration')
  AND NOT ($3::boolean AND (unavailability IS NOT NULL OR provider_status IN (401, 403, 429)))`;

/**
 * Each role with its active configuration: degraded when its last relevant invocation was a provider fault, or when its last
 * verification failed with nothing successful after it. A role without configuration is `not_configured`, not degraded.
 */
async function readProviders(database: Queryable): Promise<Provider[]> {
  const configured = new Map((await database.query<{ role: string; model_config_id: string; provider: string; model: string; access_mode: string }>(
    `SELECT r.role, c.model_config_id, c.provider, c.model, c.access_mode
     FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id`)).rows.map((row) => [row.role, row]));
  return Promise.all(PROVIDER_ROLES.map(async (role): Promise<Provider> => {
    const configuration = configured.get(role);
    if (!configuration) return { role, modelConfigId: null, provider: null, model: null, state: 'not_configured', verification: null, lastError: null };
    const attemptParameters = [configuration.model_config_id, role, configuration.access_mode === 'subscription'];
    const [verificationRows, latestRows, faultRows] = await Promise.all([
      database.query<{ status: string; completed_at: Date | null }>(
        'SELECT status, completed_at FROM model_verifications WHERE role = $1 AND model_config_id = $2 ORDER BY accepted_at DESC, id DESC LIMIT 1',
        [role, configuration.model_config_id]),
      database.query<AttemptRow>(
        `SELECT status, cause, unavailability, provider_status, stop_reason, completed_at FROM provider_attempts
         WHERE model_config_id = $1 AND role = $2 AND ${RELEVANT_ATTEMPT} ORDER BY completed_at DESC LIMIT 1`,
        attemptParameters),
      database.query<AttemptRow>(
        `SELECT status, cause, unavailability, provider_status, stop_reason, completed_at FROM provider_attempts
         WHERE model_config_id = $1 AND role = $2 AND ${RELEVANT_ATTEMPT}
           AND status <> 'received' AND cause IS DISTINCT FROM 'invalid_output' ORDER BY completed_at DESC LIMIT 1`,
        attemptParameters),
    ]);
    const verification = verificationRows.rows[0];
    const latest = latestRows.rows[0];
    const fault = faultRows.rows[0];
    const failedVerification = verification && verification.completed_at && FAILED_VERIFICATIONS.has(verification.status) ? verification as { status: string; completed_at: Date } : null;
    // A provider fault: the provider refused, failed, did not answer or could not be reached; an output Mentat refused is not one.
    const degraded = (latest !== undefined && latest.status !== 'received' && latest.cause !== 'invalid_output')
      || (failedVerification !== null && (latest === undefined || latest.completed_at.getTime() <= failedVerification.completed_at.getTime()));
    const lastError = fault && (!failedVerification || fault.completed_at.getTime() >= failedVerification.completed_at.getTime())
      ? { at: fault.completed_at.toISOString(), message: attemptFailureMessage(fault) }
      : failedVerification ? { at: failedVerification.completed_at.toISOString(), message: VERIFICATION_MESSAGES[failedVerification.status] ?? 'Verifica non riuscita' } : null;
    return {
      role,
      modelConfigId: configuration.model_config_id,
      provider: configuration.provider,
      model: configuration.model,
      state: degraded ? 'degraded' : 'ok',
      verification: verification ? { status: verification.status, completedAt: verification.completed_at?.toISOString() ?? null } : null,
      lastError,
    };
  }));
}

const UNAVAILABILITY_MESSAGES: Record<string, string> = {
  provider_busy: 'Provider occupato: ha chiesto di riprovare più tardi',
  quota_exhausted: 'Quota del provider esaurita',
  reconnect_required: 'Il provider chiede di ricollegare l’account',
  misconfigured: 'Configurazione del provider non valida',
  key_missing: 'Chiave master assente: credenziale non leggibile',
  key_unreadable: 'Chiave master illeggibile: credenziale non leggibile',
  key_wrong: 'Chiave master errata: credenziale non leggibile',
  key_check_missing: 'Controllo della chiave master mancante: credenziale non leggibile',
  secret_corrupt: 'Credenziale cifrata corrotta',
};

const STATUS_MESSAGES: Record<string, string> = {
  rejected: 'Richiesta rifiutata dal provider',
  configuration_error: 'Errore di configurazione del provider',
  failed: 'Errore del provider',
  uncertain: 'Esito incerto: la richiesta è partita, la risposta non è arrivata',
};

const STOP_MESSAGES = {
  silence: 'Invocazione interrotta: il provider è rimasto in silenzio oltre il limite',
  no_content: 'Invocazione interrotta: il provider non ha inviato contenuto entro il limite',
  total_duration: 'Invocazione interrotta: la risposta ha superato la durata massima',
} as const;

/** Written by Mentat from the class of the failure and the HTTP status: the provider's own text may repeat what it was sent. */
function attemptFailureMessage(attempt: AttemptRow): string {
  // Among the stopped invocations only the three limits reach here (`RELEVANT_ATTEMPT`), each told by its code (L3POOL).
  const base = attempt.cause === 'stopped'
    ? STOP_MESSAGES[attempt.stop_reason as keyof typeof STOP_MESSAGES]
    : (attempt.unavailability && UNAVAILABILITY_MESSAGES[attempt.unavailability]) ?? STATUS_MESSAGES[attempt.status] ?? 'Errore del provider';
  return attempt.provider_status ? `${base} (HTTP ${attempt.provider_status})` : base;
}

const VERIFICATION_MESSAGES: Record<string, string> = {
  failed: 'Verifica non riuscita per un errore del provider',
  rejected: 'Verifica rifiutata dal provider',
  configuration_error: 'Verifica non riuscita: errore di configurazione',
  uncertain: 'Verifica dall’esito incerto',
  quota_exhausted: 'Verifica non riuscita: quota del provider esaurita',
};

/** The functions a master key that is not ready blocks, from the kinds of credentials stored (never which account holds them). */
async function readSecrets(database: Queryable, vaultStatus: OperationalStatusInput['vaultStatus']): Promise<Secrets> {
  const { keyState, credentialCount } = await vaultStatus();
  if (keyState === 'ready') return { keyState, credentialCount, blockedFunctions: [], reason: null };
  const kinds = new Set((await database.query<{ kind: string }>('SELECT DISTINCT kind FROM secret_credentials')).rows.map(({ kind }) => kind));
  const blockedFunctions = [
    'credential_management',
    ...(['provider_api_key', 'provider_endpoint', 'provider_oauth'].some((kind) => kinds.has(kind)) ? ['provider_invocations'] : []),
    ...(kinds.has('git_token') ? ['private_repositories'] : []),
  ];
  const state = {
    missing: 'Chiave master assente',
    unreadable: 'Chiave master illeggibile',
    wrong: 'La chiave master non corrisponde alle credenziali cifrate',
    check_missing: 'Manca il valore di controllo della chiave master',
  }[keyState];
  const reason = `${state}: le funzioni che usano le ${credentialCount} credenziali cifrate sono bloccate. Ripristina il file della chiave dal backup e usa \`mentat secrets recover --reload\`, oppure scarta le sole credenziali con \`mentat secrets recover --discard --confirm=DISCARD_CREDENTIALS\`.`;
  return { keyState, credentialCount, blockedFunctions, reason };
}
