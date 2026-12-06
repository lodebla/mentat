import { Type, type Static } from '@sinclair/typebox';
import { ProviderRoleSchema } from './provider-verification';

/**
 * F25: the operational status of the instance, for the administrator (`GET /api/admin/status`) and the CLI (`mentat status --json`).
 * Aggregates only: counts, states, versions and instants of the instance; never a learner, a project, a text, an export or a credential.
 */
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });
const Count = Type.Integer({ minimum: 0 });

export const OperationalStatusSchema = Type.Object({
  /** `not_ready`: the database is unreachable or its schema is not this build's; `degraded`: it serves, with a part not working. */
  overall: Type.Union([Type.Literal('ready'), Type.Literal('degraded'), Type.Literal('not_ready')]),
  database: Type.Object({
    reachable: Type.Boolean(),
    schema: Type.Object({
      state: Type.Union([Type.Literal('compatible'), Type.Literal('older'), Type.Literal('newer'), Type.Literal('unknown')]),
      applied: Count,
      expected: Count,
    }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  /** The sections read from the database are null while it is unreachable: nothing of what it holds is known. */
  workers: Type.Union([Type.Object({
    state: Type.Union([Type.Literal('running'), Type.Literal('stale'), Type.Literal('stopped')]),
    heartbeats: Type.Array(Type.Object({
      kind: Type.Union([Type.Literal('web'), Type.Literal('worker')]),
      version: Type.String(),
      beatAt: IsoDateTime,
      ageSeconds: Count,
      state: Type.Union([Type.Literal('fresh'), Type.Literal('stale')]),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }), Type.Null()]),
  queues: Type.Union([Type.Array(Type.Object({
    type: Type.String({ pattern: '^[a-z_]+$' }),
    waiting: Count,
    oldestAgeSeconds: Count,
  }, { additionalProperties: false })), Type.Null()]),
  /** Worker jobs that failed, and provider invocations whose outcome is uncertain (sent, answer unknown). */
  jobs: Type.Union([Type.Object({ failed: Count, uncertain: Count }, { additionalProperties: false }), Type.Null()]),
  providers: Type.Union([Type.Array(Type.Object({
    role: ProviderRoleSchema,
    modelConfigId: Type.Union([Type.String({ pattern: '^[a-f0-9]{64}$' }), Type.Null()]),
    provider: Type.Union([Type.String(), Type.Null()]),
    model: Type.Union([Type.String(), Type.Null()]),
    state: Type.Union([Type.Literal('ok'), Type.Literal('degraded'), Type.Literal('not_configured')]),
    verification: Type.Union([Type.Object({ status: Type.String(), completedAt: Type.Union([IsoDateTime, Type.Null()]) }, { additionalProperties: false }), Type.Null()]),
    /** A message written by Mentat from the class of the failure, never the provider's text. */
    lastError: Type.Union([Type.Object({ at: IsoDateTime, message: Type.String() }, { additionalProperties: false }), Type.Null()]),
  }, { additionalProperties: false })), Type.Null()]),
  secrets: Type.Union([Type.Object({
    keyState: Type.Union([Type.Literal('ready'), Type.Literal('missing'), Type.Literal('unreadable'), Type.Literal('wrong'), Type.Literal('check_missing')]),
    credentialCount: Count,
    blockedFunctions: Type.Array(Type.String({ pattern: '^[a-z_]+$' })),
    reason: Type.Union([Type.String(), Type.Null()]),
  }, { additionalProperties: false }), Type.Null()]),
  /**
   * V14: the FSRS policy registered last by `mentat update`, whether it is this build's (otherwise `overall` is `not_ready`), and how many
   * projects are on it or still to migrate (counts only).
   */
  memoryPolicy: Type.Union([Type.Object({ active: Type.String(), buildPolicyRegistered: Type.Boolean(), migratedProjects: Count, pendingProjects: Count }, { additionalProperties: false }), Type.Null()]),
  build: Type.Object({ version: Type.String(), commit: Type.String(), repositoryUrl: Type.String() }, { additionalProperties: false }),
  capabilities: Type.Record(Type.String(), Type.Object({ available: Type.Boolean(), reason: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: false })),
  /**
   * B-TESTMODE: present only while test mode (MENTAT_TEST_MODE=1) is active, in the reading process or in a fresh web or worker process
   * (from its heartbeat), on a process that does not declare itself a test instance; `overall` is then at best `degraded`. The names of
   * the switches in effect in any of them, never their values.
   */
  testMode: Type.Optional(Type.Object({ reason: Type.String(), switches: Type.Array(Type.String()) }, { additionalProperties: false })),
}, { additionalProperties: false });

export type OperationalStatus = Static<typeof OperationalStatusSchema>;

export interface OperationalStatusEntry {
  readonly label: 'Database' | 'Worker' | 'Code' | 'Provider' | 'Chiave master' | 'Build' | 'Capacità' | 'Modalità di test';
  readonly summary: string;
  readonly details: readonly string[];
}

const OVERALL_WORDS: Record<OperationalStatus['overall'], string> = {
  ready: 'pronto',
  degraded: 'degradato: serve le richieste, ma una parte non funziona',
  not_ready: 'non pronto: non serve le richieste',
};

const ROLE_WORDS: Record<string, string> = {
  tutor: 'Tutor',
  reviewer: 'Revisore',
  solver: 'Solver',
  exercise_generator: 'Generatore di esercizi',
  roadmap_generator: 'Generatore di roadmap',
  artifact_generator: 'Generatore di artefatti',
  continuity_summary: 'Riassunto di continuità',
};

const PROVIDER_STATE_WORDS: Record<string, string> = { ok: 'funzionante', degraded: 'degradato', not_configured: 'non configurato' };

const KEY_WORDS: Record<string, string> = {
  ready: 'pronta',
  missing: 'assente',
  unreadable: 'illeggibile',
  wrong: 'errata',
  check_missing: 'valore di controllo mancante',
};

const FUNCTION_WORDS: Record<string, string> = {
  credential_management: 'gestione delle credenziali',
  provider_invocations: 'invocazioni dei modelli con credenziali',
  private_repositories: 'repository Git privati',
};

const UNKNOWN = 'sconosciuto: database non raggiungibile';

/** F25: the status in words, the same for `mentat status` and the administrator's view: no state is told by colour alone. */
export function describeOperationalStatus(status: OperationalStatus): { readonly overall: string; readonly entries: readonly OperationalStatusEntry[] } {
  const { database, workers, queues, jobs, providers, secrets, build, capabilities, testMode } = status;
  const schema = database.schema;
  const databaseSummary = !database.reachable ? 'non raggiungibile'
    : schema.state === 'compatible' ? `raggiungibile, schema compatibile (${schema.applied} di ${schema.expected} migrazioni)`
      : schema.state === 'older' ? `raggiungibile, schema più vecchio della build (${schema.applied} di ${schema.expected} migrazioni): in attesa di mentat update`
        : 'raggiungibile, schema più recente della build: questa versione non lo serve (indietro solo con mentat restore)';
  const workerSummary = !workers ? UNKNOWN
    : workers.state === 'running' ? 'attivo: heartbeat recente'
      : workers.state === 'stale' ? 'fermo: heartbeat scaduto, il worker si è interrotto senza arresto ordinato'
        : 'fermo: nessun heartbeat';
  const waiting = queues?.reduce((total, queue) => total + queue.waiting, 0) ?? 0;
  const providerCount = (state: string) => providers?.filter((provider) => provider.state === state).length ?? 0;
  const disabled = Object.values(capabilities).filter(({ available }) => !available).length;
  return {
    overall: OVERALL_WORDS[status.overall],
    entries: [
      { label: 'Database', summary: databaseSummary, details: [] },
      {
        label: 'Worker',
        summary: workerSummary,
        details: (workers?.heartbeats ?? []).map((beat) => `${beat.kind === 'web' ? 'app web' : 'worker'} ${beat.version}: ultimo heartbeat ${beat.ageSeconds} s fa (${beat.state === 'fresh' ? 'recente' : 'scaduto'})`),
      },
      {
        label: 'Code',
        summary: !queues || !jobs ? UNKNOWN
          : `${waiting === 0 ? 'nessun lavoro in attesa' : `${waiting} lavori in attesa`}; lavori falliti: ${jobs.failed}; invocazioni dall’esito incerto: ${jobs.uncertain}`,
        details: (queues ?? []).map((queue) => `${queue.type}: ${queue.waiting} in attesa, il più vecchio da ${queue.oldestAgeSeconds} s`),
      },
      {
        label: 'Provider',
        summary: !providers ? UNKNOWN
          : `${providerCount('degraded')} ruoli degradati, ${providerCount('ok')} funzionanti, ${providerCount('not_configured')} non configurati`,
        details: (providers ?? []).map((provider) => [
          `${ROLE_WORDS[provider.role] ?? provider.role}: ${PROVIDER_STATE_WORDS[provider.state]}`,
          provider.provider ? ` (${provider.provider}, modello ${provider.model})` : '',
          provider.state === 'not_configured' ? '' : `; verifica: ${provider.verification ? provider.verification.status : 'nessuna'}`,
          provider.lastError ? `; ultimo errore: ${provider.lastError.message} (${provider.lastError.at})` : '',
        ].join('')),
      },
      {
        label: 'Chiave master',
        summary: !secrets ? UNKNOWN : `${KEY_WORDS[secrets.keyState]}; ${secrets.credentialCount} credenziali cifrate`,
        details: secrets && secrets.blockedFunctions.length > 0
          ? [`Funzioni bloccate: ${secrets.blockedFunctions.map((name) => FUNCTION_WORDS[name] ?? name).join(', ')}.`, ...(secrets.reason ? [secrets.reason] : [])]
          : [],
      },
      { label: 'Build', summary: `versione ${build.version}, ${build.commit ? `commit ${build.commit}` : 'senza commit'}, sorgente ${build.repositoryUrl}`, details: [] },
      {
        label: 'Capacità',
        summary: disabled === 0 ? 'tutte disponibili' : `${disabled} disattivate`,
        details: Object.entries(capabilities).map(([name, capability]) => `${name}: ${capability.available ? 'disponibile' : `disattivata: ${capability.reason ?? 'motivo non indicato'}`}`),
      },
      ...(testMode ? [{
        label: 'Modalità di test' as const,
        summary: `${testMode.reason} in un processo dell’istanza (app web, worker o CLI) che non si dichiara di test (MENTAT_INSTANCE_KIND=test)`,
        details: testMode.switches.length > 0 ? [`Interruttori attivi: ${testMode.switches.join(', ')}.`] : ['Nessun interruttore attivo.'],
      }] : []),
    ],
  };
}
