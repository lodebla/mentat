import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey(),
    email: text('email').notNull(),
    username: text('username'),
    passwordHash: text('password_hash').notNull(),
    passwordChangeRequired: boolean('password_change_required').notNull().default(false),
    isAdmin: boolean('is_admin').notNull().default(false),
    birthYear: integer('birth_year'),
    isTest: boolean('is_test').notNull().default(false),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true, mode: 'date' }),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true, mode: 'date' }),
    testerViewEnabled: boolean('tester_view_enabled').notNull().default(false),
    testerViewActive: boolean('tester_view_active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    uniqueIndex('accounts_email_unique').on(sql`lower(${table.email})`),
    uniqueIndex('accounts_username_unique').on(sql`lower(${table.username})`).where(sql`${table.username} IS NOT NULL`),
    uniqueIndex('accounts_single_admin_unique').on(table.isAdmin).where(sql`${table.isAdmin} = true`),
  ],
);
export const secretCredentials = pgTable(
  'secret_credentials',
  {
    id: uuid('id').primaryKey(),
    ownerKind: text('owner_kind').notNull(),
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    provider: text('provider').notNull(),
    sourceId: uuid('source_id'),
    sourceOrigin: text('source_origin'),
    conditionsSummary: text('conditions_summary'),
    lastFour: text('last_four'),
    linkedAt: timestamp('linked_at', { withTimezone: true, mode: 'date' }).notNull(),
    keyId: text('key_id').notNull(),
    ciphertext: text('ciphertext').notNull(),
    active: boolean('active').notNull().default(true),
  },
  (table) => [
    check(
      'secret_credentials_owner_kind_check',
      sql`(${table.ownerKind} = 'instance' AND ${table.accountId} IS NULL AND ${table.kind} IN ('provider_api_key', 'provider_endpoint'))
        OR (${table.ownerKind} = 'account' AND ${table.accountId} IS NOT NULL AND ${table.kind} IN ('provider_oauth', 'git_token'))`,
    ),
    check(
      'secret_credentials_source_scope_check',
      sql`(${table.kind} = 'git_token' AND ${table.sourceId} IS NOT NULL AND ${table.sourceOrigin} IS NOT NULL)
        OR (${table.kind} <> 'git_token' AND ${table.sourceId} IS NULL AND ${table.sourceOrigin} IS NULL)`,
    ),
    check(
      'secret_credentials_conditions_summary_check',
      sql`${table.conditionsSummary} IS NULL OR ${table.kind} = 'provider_endpoint'`,
    ),
    check('secret_credentials_last_four_check', sql`${table.lastFour} IS NULL OR length(${table.lastFour}) <= 4`),
    index('secret_credentials_owner_idx').on(table.ownerKind, table.accountId, table.kind, table.provider),
    index('secret_credentials_key_idx').on(table.keyId),
    uniqueIndex('secret_credentials_instance_provider_unique')
      .on(table.kind, table.provider)
      .where(sql`${table.ownerKind} = 'instance' AND ${table.active}`),
    uniqueIndex('secret_credentials_account_oauth_unique')
      .on(table.accountId, table.provider)
      .where(sql`${table.kind} = 'provider_oauth'`),
    uniqueIndex('secret_credentials_account_git_unique')
      .on(table.accountId, table.sourceId)
      .where(sql`${table.kind} = 'git_token'`),
  ],
);
export const providerDisclosureAcknowledgements = pgTable(
  'provider_disclosure_acknowledgements',
  {
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    disclosureId: text('disclosure_id').notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('provider_disclosure_acknowledgements_role_check', sql`${table.role} in ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')`),
    check('provider_disclosure_acknowledgements_id_check', sql`${table.disclosureId} ~ '^[a-f0-9]{64}$'`),
    uniqueIndex('provider_disclosure_acknowledgements_unique').on(table.accountId, table.role, table.disclosureId),
  ],
);


export const secretKeyChecks = pgTable('secret_key_checks', {
  keyId: text('key_id').primaryKey(),
  value: text('value').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
});
 
export const bootstrapCodes = pgTable('bootstrap_codes', {
  tokenHash: text('token_hash').primaryKey(),
  issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
});
 
export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  userAgent: text('user_agent'),
  issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
});
 
export const accountSecurityEvents = pgTable(
  'account_security_events',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check(
      'account_security_events_type_check',
      sql`${table.eventType} in ('operator_password_reset', 'temporary_password_login', 'password_reset_by_email', 'password_changed', 'sessions_revoked', 'account_deactivated', 'account_reactivated')`,
    ),
    index('account_security_events_account_occurred_idx').on(table.accountId, table.occurredAt),
  ],
);

export const accountDeletionRequests = pgTable(
  'account_deletion_requests',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().unique().references(() => accounts.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' }).notNull(),
    deleteAfter: timestamp('delete_after', { withTimezone: true, mode: 'date' }).notNull(),
    immediate: boolean('immediate').notNull(),
    previousDeactivatedAt: timestamp('previous_deactivated_at', { withTimezone: true, mode: 'date' }),
    failures: integer('failures').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' }),
    cancelCodeHash: text('cancel_code_hash'),
  },
  (table) => [
    check('account_deletion_requests_requested_by_check', sql`${table.requestedBy} in ('learner', 'administrator')`),
    index('account_deletion_requests_due_idx').on(table.deleteAfter),
  ],
);
 
export const accountEmailTokens = pgTable(
  'account_email_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('account_email_tokens_purpose_check', sql`${table.purpose} in ('verify_email', 'reset_password')`),
    index('account_email_tokens_account_purpose_idx').on(table.accountId, table.purpose),
    index('account_email_tokens_expires_at_idx').on(table.expiresAt),
  ],
);
 
export const authRateLimits = pgTable(
  'auth_rate_limits',
  {
    keyHash: text('key_hash').primaryKey(),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true, mode: 'date' }).notNull(),
    attempts: integer('attempts').notNull(),
  },
  (table) => [index('auth_rate_limits_window_started_at_idx').on(table.windowStartedAt)],
);
export const telemetryDecisions = pgTable(
  'telemetry_decisions',
  {
    id: uuid('id').primaryKey(),
    decisionOrder: bigserial('decision_order', { mode: 'number' }).notNull().unique(),
    scope: text('scope').notNull(),
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
    authorAccountId: uuid('author_account_id').references(() => accounts.id, { onDelete: 'set null' }),
    level: text('level').notNull(),
    enabled: boolean('enabled').notNull(),
    destination: text('destination'),
    informationVersion: text('information_version').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }).notNull(),
    contentSeq: bigint('content_seq', { mode: 'number' }).notNull(),
  },
  (table) => [
    check('telemetry_decisions_scope_check', sql`${table.scope} in ('instance', 'account')`),
    check('telemetry_decisions_level_check', sql`${table.level} in ('diagnostics', 'quality', 'content')`),
    check(
      'telemetry_decisions_scope_account_check',
      sql`(${table.scope} = 'instance' AND ${table.accountId} IS NULL) OR (${table.scope} = 'account' AND ${table.accountId} IS NOT NULL)`,
    ),
    index('telemetry_decisions_latest_idx').on(table.scope, table.accountId, table.level, table.decidedAt, table.decisionOrder),
  ],
);


export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    topic: text('topic').notNull(),
    goal: jsonb('goal').$type<{ expectedKnowledge: string; expectedCapabilities: string }>(),
    status: text('status').notNull(),
    activationVersion: integer('activation_version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
    /** V14: the FSRS policy the project's memory is computed with (set to the active one at creation, moved by its migration). */
    memoryPolicyVersion: text('memory_policy_version').notNull().default('fsrs-v1'),
  },
  (table) => [
    check('projects_status_check', sql`${table.status} in ('creating', 'ready', 'failed')`),
    check('projects_activation_version_check', sql`${table.activationVersion} >= 0`),
  ],
);

export const projectPerformanceSelections = pgTable('project_performance_selections', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  confirmed: jsonb('confirmed').$type<Array<{ id: string; statement: string }>>().notNull(),
  proposed: jsonb('proposed').$type<Array<{ id: string; statement: string }>>().notNull().default([]),
  diagnostic: jsonb('diagnostic').$type<Array<{ question: string; answer: string }>>().notNull().default([]),
  estimatedStartingPoint: text('estimated_starting_point'),
  proposalStatus: text('proposal_status'),
}, (table) => [
  check('project_performance_selections_version_check', sql`${table.version} >= 0`),
  check('project_performance_selections_confirmed_check', sql`jsonb_typeof(${table.confirmed}) = 'array'`),
]);

export const learningSessions = pgTable(
  'learning_sessions',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    /** Null only for a `preparation` session (TUTORPREP). */
    nodeId: text('node_id'),
    status: text('status').notNull(),
    activationVersion: integer('activation_version').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    activatedAt: timestamp('activated_at', { withTimezone: true, mode: 'date' }).notNull(),
    suspendedAt: timestamp('suspended_at', { withTimezone: true, mode: 'date' }),
    /** `review`: a session started by the day's review plan (V03). `preparation`: the Tutor conversation before the roadmap is approved. */
    kind: text('kind').notNull().default('study'),
  },
  (table) => [
    check('learning_sessions_status_check', sql`${table.status} in ('active', 'suspended')`),
    check('learning_sessions_activation_version_check', sql`${table.activationVersion} >= CASE WHEN ${table.kind} = 'preparation' THEN 0 ELSE 1 END`),
    check('learning_sessions_node_id_check', sql`length(btrim(${table.nodeId})) > 0 AND length(${table.nodeId}) <= 128`),
    check('learning_sessions_kind_check', sql`${table.kind} in ('study', 'review', 'preparation')`),
    check('learning_sessions_node_by_kind_check', sql`(${table.nodeId} IS NULL) = (${table.kind} = 'preparation')`),
    uniqueIndex('learning_sessions_one_preparation_per_project_idx').on(table.projectId).where(sql`${table.kind} = 'preparation'`),
    uniqueIndex('learning_sessions_one_active_per_project_idx')
      .on(table.projectId)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex('learning_sessions_id_project_unique').on(table.id, table.projectId),
    index('learning_sessions_project_history_idx').on(table.projectId, table.startedAt, table.id),
  ],
);
export const objectLifecycleEvents = pgTable(
  'object_lifecycle_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transitionOrder: bigserial('transition_order', { mode: 'number' }).notNull().unique(),
    // The reference survives hard deletion so a restore can reapply the recorded lifecycle state.
    projectId: uuid('project_id').notNull(),
    objectType: text('object_type').notNull(),
    objectId: text('object_id').notNull(),
    transition: text('transition').notNull(),
    commandId: uuid('command_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check(
      'object_lifecycle_events_type_check',
      sql`${table.objectType} in ('project', 'roadmap_concept', 'roadmap_target', 'source', 'attachment')`,
    ),
    check(
      'object_lifecycle_events_id_check',
      sql`length(${table.objectId}) between 1 and 200 AND ${table.objectId} ~ '[^[:space:]]'`,
    ),
    check('object_lifecycle_events_transition_check', sql`${table.transition} in ('archived', 'restored')`),
    uniqueIndex('object_lifecycle_events_command_unique')
      .on(table.projectId, table.objectType, table.objectId, table.commandId, table.transition),
    index('object_lifecycle_events_latest_idx')
      .on(table.projectId, table.objectType, table.objectId, table.transitionOrder),
  ],
);
export const deletionEvents = pgTable(
  'deletion_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    eventOrder: bigserial('event_order', { mode: 'number' }).notNull().unique(),
    objectType: text('object_type').notNull(),
    objectId: uuid('object_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    /** F24: sha256 (hex) of the account id on the entries of an account deletion. */
    accountDigest: text('account_digest'),
  },
  (table) => [
    check('deletion_events_type_check', sql`${table.objectType} in ('project', 'session', 'attachment', 'telemetry_request', 'account_deletion_requested', 'account_deletion_cancelled', 'account_deletion_completed', 'personal_credential')`),
    uniqueIndex('deletion_events_object_unique').on(table.objectType, table.objectId),
  ],
);

/** F24: the heartbeat of every running web and worker process, with the build version it serves (read by `mentat update`). */
export const runtimeHeartbeats = pgTable('runtime_heartbeats', {
  processId: uuid('process_id').primaryKey(),
  kind: text('kind').notNull(),
  version: text('version').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
  beatAt: timestamp('beat_at', { withTimezone: true, mode: 'date' }).notNull(),
});



export const commands = pgTable(
  'commands',
  {
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    commandType: text('command_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    projectId: uuid('project_id').notNull(),
    workId: uuid('work_id'),
    seq: integer('seq').notNull(),
    receipt: jsonb('receipt').$type<Record<string, unknown>>().notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.commandId] })],
);

export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    projectId: uuid('project_id').notNull(),
    workType: text('work_type').notNull(),
    status: text('status').notNull(),
    acceptedSeq: integer('accepted_seq').notNull(),
    completedSeq: integer('completed_seq'),
    attemptCount: integer('attempt_count').notNull().default(0),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }).notNull(),
    queuedAt: timestamp('queued_at', { withTimezone: true, mode: 'date' }),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    outcome: jsonb('outcome').$type<Record<string, unknown>>(),
    exerciseId: uuid('exercise_id').references(() => exerciseAdministrations.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id'),
    leaseToken: uuid('lease_token'),
  },
  (table) => [
    check('work_items_status_check', sql`${table.status} in ('accepted', 'blocked', 'running', 'completed', 'failed')`),
    uniqueIndex('work_items_one_evaluation_per_exercise_idx')
      .on(table.exerciseId)
      .where(sql`${table.workType} = 'evaluate_exercise'`),
    uniqueIndex('work_items_command_unique').on(table.accountId, table.commandId),
  ],
);

export const workerExecutions = pgTable('worker_executions', {
  id: uuid('id').primaryKey(),
  jobId: uuid('job_id').notNull(),
  workId: uuid('work_id'),
  cycleId: uuid('cycle_id'),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
  workType: text('work_type').notNull(),
  priority: integer('priority').notNull(),
  slot: integer('slot'),
  backendPid: integer('backend_pid').notNull(),
  backendStartedAt: timestamp('backend_started_at', { withTimezone: true, mode: 'date' }).notNull(),
  queuedAt: timestamp('queued_at', { withTimezone: true, mode: 'date' }),
  claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  outcome: text('outcome'),
}, (table) => [
  check('worker_executions_slot_check', sql`${table.slot} IS NULL OR ${table.slot} > 0`),
  index('worker_executions_work_id_idx').on(table.workId),
]);

export const projectEvents = pgTable(
  'project_events',
  {
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    eventId: uuid('event_id').notNull().unique(),
    schemaVersion: integer('schema_version').notNull().default(1),
    eventType: text('event_type').notNull(),
    sessionId: uuid('session_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull().default(sql`clock_timestamp()`),
    causedBy: uuid('caused_by'),
    refs: jsonb('refs').$type<Record<string, string>>().notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    supportDeleted: boolean('support_deleted').notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.seq] }),
    check('project_events_schema_version_check', sql`${table.schemaVersion} >= 1`),
    check('project_events_refs_non_empty_check', sql`jsonb_typeof(${table.refs}) = 'object' AND ${table.refs} <> '{}'::jsonb`),
  ],
);

export const projectEventDeliveries = pgTable(
  'project_event_deliveries',
  {
    projectId: uuid('project_id').notNull(),
    seq: integer('seq').notNull(),
    eventId: uuid('event_id').notNull(),
    eventType: text('event_type').notNull(),
    refs: jsonb('refs').$type<Record<string, string>>().notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.seq] }),
    foreignKey({
      columns: [table.projectId, table.seq],
      foreignColumns: [projectEvents.projectId, projectEvents.seq],
      name: 'project_event_deliveries_fact_fk',
    }).onDelete('cascade'),
    index('project_event_deliveries_retention_idx').on(table.recordedAt),
    uniqueIndex('project_event_deliveries_event_id_unique').on(table.eventId),
  ],
);

export const localRepositoryListings = pgTable('local_repository_listings', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  repositories: jsonb('repositories').$type<string[] | null>(),
}, (table) => [check('local_repository_listings_repositories_check', sql`${table.repositories} IS NULL OR jsonb_typeof(${table.repositories}) = 'array'`)]);

export const repositorySources = pgTable(
  'repository_sources',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    private: boolean('private').notNull().default(false),
    isPrivate: boolean('is_private').notNull().default(false),
    ref: text('ref').notNull(),
    currentSnapshotId: uuid('current_snapshot_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [uniqueIndex('repository_sources_project_unique').on(table.projectId)],
);

export const repositorySnapshots = pgTable(
  'repository_snapshots',
  {
    id: uuid('id').primaryKey(),
    sourceId: uuid('source_id').notNull().references(() => repositorySources.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    commitId: text('commit_id').notNull(),
    ref: text('ref').notNull(),
    counts: jsonb('counts').$type<{ files: number; bytes: number; excluded: number }>().notNull(),
    importReport: jsonb('import_report').$type<{
      counts: { files: number; bytes: number; excluded: number };
      excluded: Array<{ path: string; reason: string; commit?: string }>;
      excludedByReason: Record<string, number>;
    }>().notNull(),
    excludedPaths: jsonb('excluded_paths').$type<readonly string[]>().notNull(),
    changeReport: jsonb('change_report'),
    buildVersion: text('build_version'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    index('repository_snapshots_source_created_idx').on(table.sourceId, table.createdAt),
    check('repository_snapshots_change_report_check', sql`jsonb_typeof(${table.changeReport}) = 'object'`),
  ],
);

export const repositoryContents = pgTable(
  'repository_contents',
  {
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    digest: text('digest').notNull(),
    byteSize: integer('byte_size').notNull(),
    content: bytea('content').notNull(),
    searchText: text('search_text').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.digest] }),
    check('repository_contents_digest_check', sql`${table.digest} ~ '^[a-f0-9]{64}$'`),
    check('repository_contents_byte_size_check', sql`${table.byteSize} >= 0`),
    index('repository_contents_search_trgm_idx').using('gin', sql`${table.searchText} gin_trgm_ops`),
  ],
);

export const repositorySnapshotFiles = pgTable(
  'repository_snapshot_files',
  {
    snapshotId: uuid('snapshot_id').notNull().references(() => repositorySnapshots.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull(),
    path: text('path').notNull(),
    kind: text('kind').notNull(),
    digest: text('digest').notNull(),
    aliasTargetPath: text('alias_target_path'),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.path] }),
    foreignKey({
      columns: [table.accountId, table.digest],
      foreignColumns: [repositoryContents.accountId, repositoryContents.digest],
      name: 'repository_snapshot_files_content_fk',
    }).onDelete('cascade'),
    check('repository_snapshot_files_kind_check', sql`${table.kind} in ('file', 'alias')`),
    check(
      'repository_snapshot_files_alias_check',
      sql`(${table.kind} = 'file' AND ${table.aliasTargetPath} IS NULL) OR (${table.kind} = 'alias' AND ${table.aliasTargetPath} IS NOT NULL)`,
    ),
    index('repository_snapshot_files_path_idx').on(table.accountId, table.path),
  ],
);

export const learnMentatProjects = pgTable('learn_mentat_projects', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  followsInstalledVersion: boolean('follows_installed_version').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const installedMentatBuild = pgTable('installed_mentat_build', {
  singleton: boolean('singleton').primaryKey().default(true),
  repositoryUrl: text('repository_url').notNull(),
  commitId: text('commit_id'),
  version: text('version').notNull(),
  problem: text('problem'),
  recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const repositoryImports = pgTable(
  'repository_imports',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    workId: uuid('work_id').notNull().unique().references(() => workItems.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    private: boolean('private').notNull().default(false),
    isPrivate: boolean('is_private').notNull().default(false),
    reference: text('reference'),
    status: text('status').notNull(),
    redirectUrl: text('redirect_url'),
    errorCode: text('error_code'),
    message: text('message'),
    availableReferences: jsonb('available_references').$type<Array<{ name: string; commit: string }>>().notNull().default([]),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    purpose: text('purpose').notNull().default('import'),
    previousCommit: text('previous_commit'),
    newCommit: text('new_commit'),
    excludedPaths: jsonb('excluded_paths').$type<readonly string[]>(),
    reapplyExclusions: boolean('reapply_exclusions').notNull().default(false),
    buildVersion: text('build_version'),
    automatic: boolean('automatic').notNull().default(false),
  },
  (table) => [
    uniqueIndex('repository_imports_command_unique').on(table.accountId, table.commandId),
    check(
      'repository_imports_status_check',
      sql`${table.status} in ('accepted', 'running', 'awaiting_reference', 'completed', 'failed', 'redirect_required', 'replaced', 'cancelled', 'up_to_date')`,
    ),
    check('repository_imports_purpose_check', sql`${table.purpose} in ('import', 'update')`),
    check('repository_imports_previous_commit_check', sql`${table.previousCommit} ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'`),
    check('repository_imports_new_commit_check', sql`${table.newCommit} ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'`),
    check('repository_imports_update_commit_check', sql`${table.purpose} = 'import' OR ${table.previousCommit} IS NOT NULL`),
    check('repository_imports_excluded_paths_check', sql`jsonb_typeof(${table.excludedPaths}) = 'array'`),
    check('repository_imports_reapply_exclusions_check', sql`NOT ${table.reapplyExclusions} OR (${table.purpose} = 'update' AND ${table.excludedPaths} IS NOT NULL)`),
    index('repository_imports_project_latest_idx').on(table.projectId, table.acceptedAt),
  ],
);

export const modelConfigurations = pgTable(
  'model_configurations',
  {
    modelConfigId: text('model_config_id').primaryKey(),
    role: text('role').notNull(),
    provider: text('provider').notNull(),
    api: text('api').notNull(),
    accessMode: text('access_mode').notNull(),
    model: text('model').notNull(),
    endpointCredentialId: uuid('endpoint_credential_id'),
    apiKeyCredentialId: uuid('api_key_credential_id'),
    parameters: jsonb('parameters').$type<Record<string, unknown>>().notNull(),
    promptVersion: text('prompt_version').notNull(),
    piAiVersion: text('pi_ai_version').notNull(),
    createdByAccountId: uuid('created_by_account_id').references(() => accounts.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('model_configurations_id_check', sql`${table.modelConfigId} ~ '^[a-f0-9]{64}$'`),
    check('model_configurations_role_check', sql`${table.role} in ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')`),
    check('model_configurations_provider_check', sql`${table.provider} in ('openai', 'openai-compatible', 'anthropic')`),
    check('model_configurations_api_check', sql`${table.api} in ('openai-responses', 'openai-completions', 'anthropic-messages')`),
    check('model_configurations_access_mode_check', sql`${table.accessMode} in ('api_key', 'local', 'subscription')`),
    check(
      'model_configurations_access_credentials_check',
      sql`(${table.accessMode} = 'local' AND ${table.apiKeyCredentialId} IS NULL) OR (${table.accessMode} = 'api_key' AND ${table.apiKeyCredentialId} IS NOT NULL) OR (${table.accessMode} = 'subscription' AND ${table.provider} = 'openai' AND ${table.api} = 'openai-responses' AND ${table.endpointCredentialId} IS NULL AND ${table.apiKeyCredentialId} IS NULL)`,
    ),
  ],
);

export const modelRoleConfigurations = pgTable(
  'model_role_configurations',
  {
    role: text('role').primaryKey(),
    modelConfigId: text('model_config_id').notNull().references(() => modelConfigurations.modelConfigId),
    verificationStatus: text('verification_status').notNull(),
    verificationOutcome: jsonb('verification_outcome').$type<Record<string, unknown>>(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('model_role_configurations_role_check', sql`${table.role} in ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')`),
    check('model_role_configurations_status_check', sql`${table.verificationStatus} in ('experimental', 'verified', 'limited', 'unsuitable')`),
  ],
);

export const modelVerifications = pgTable(
  'model_verifications',
  {
    id: uuid('id').primaryKey(),
    workId: uuid('work_id').notNull().unique(),
    cycleId: uuid('cycle_id').notNull().unique(),
    requestedByAccountId: uuid('requested_by_account_id').references(() => accounts.id, { onDelete: 'set null' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    projectAfterSeq: integer('project_after_seq'),
    role: text('role').notNull(),
    modelConfigId: text('model_config_id').notNull().references(() => modelConfigurations.modelConfigId),
    status: text('status').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }).notNull(),
    queuedAt: timestamp('queued_at', { withTimezone: true, mode: 'date' }),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    consecutiveRejections: integer('consecutive_rejections').notNull().default(0),
    waitedMs: integer('waited_ms').notNull().default(0),
    outcome: jsonb('outcome').$type<Record<string, unknown>>(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('model_verifications_role_check', sql`${table.role} in ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')`),
    check('model_verifications_status_check', sql`${table.status} in ('queued', 'running', 'passed', 'unsuitable', 'failed', 'rejected', 'configuration_error', 'uncertain', 'quota_exhausted')`),
    check('model_verifications_rejections_check', sql`${table.consecutiveRejections} >= 0`),
    check(
      'model_verifications_project_cursor_check',
      sql`${table.projectId} IS NULL OR (${table.projectAfterSeq} IS NOT NULL AND ${table.projectAfterSeq} >= 0)`,
    ),
    check('model_verifications_waited_ms_check', sql`${table.waitedMs} >= 0`),
    uniqueIndex('model_verifications_one_active_role_idx')
      .on(table.role)
      .where(sql`${table.status} in ('queued', 'running')`),
    index('model_verifications_queue_idx')
      .on(table.availableAt)
      .where(sql`${table.status} = 'queued' AND ${table.queuedAt} IS NULL`),
    index('model_verifications_project_status_idx').on(table.projectId, table.status).where(sql`${table.projectId} IS NOT NULL`),
    index('model_verifications_requester_idx').on(table.requestedByAccountId, table.acceptedAt),
  ],
);

export const performanceProposalRuns = pgTable('performance_proposal_runs', {
  workId: uuid('work_id').primaryKey().references(() => workItems.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  diagnostic: jsonb('diagnostic').notNull(),
  context: jsonb('context').notNull(),
  contextVersion: text('context_version').notNull(),
  selectionVersion: integer('selection_version').notNull(),
  leaseToken: uuid('lease_token'),
  consecutiveRejections: integer('consecutive_rejections').notNull().default(0),
  waitedMs: integer('waited_ms').notNull().default(0),
  modelConfigId: text('model_config_id').references(() => modelConfigurations.modelConfigId),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
}, (table) => [uniqueIndex('performance_proposal_one_active').on(table.projectId).where(sql`${table.completedAt} IS NULL`)]);

export const providerAttempts = pgTable(
  'provider_attempts',
  {
    id: uuid('id').primaryKey(),
    verificationId: uuid('verification_id').references(() => modelVerifications.id, { onDelete: 'cascade' }),
    workId: uuid('work_id').notNull(),
    cycleId: uuid('cycle_id').notNull(),
    evaluationRunId: uuid('evaluation_run_id').references(() => exerciseEvaluationRuns.id, { onDelete: 'cascade' }),
    performanceProposalWorkId: uuid('performance_proposal_work_id').references(() => performanceProposalRuns.workId, { onDelete: 'cascade' }),
    modelConfigId: text('model_config_id').notNull().references(() => modelConfigurations.modelConfigId),
    role: text('role').notNull(),
    attemptNumber: integer('attempt_number').notNull(),
    status: text('status').notNull(),
    attemptClass: text('attempt_class'),
    cause: text('cause'),
    validation: text('validation'),
    rejectionReason: text('rejection_reason'),
    unavailability: text('unavailability'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    durationMs: integer('duration_ms'),
    firstTokenMs: integer('first_token_ms'),
    providerStatus: integer('provider_status'),
    retryAfterMs: integer('retry_after_ms'),
    requestCapabilities: jsonb('request_capabilities').$type<{ strictTools: boolean; parallelToolCallsDisabled: boolean }>(),
    errorMessage: text('error_message'),
    stopReason: text('stop_reason'),
    rawOutput: jsonb('raw_output').$type<Record<string, unknown>>(),
    tokenUsage: jsonb('token_usage').$type<Record<string, number>>(),
    costUsd: numeric('cost_usd'),
    catalogEstimateUsd: numeric('catalog_estimate_usd'),
    providerReportedUsd: numeric('provider_reported_usd'),
    costProvenance: text('cost_provenance'),
    partialText: text('partial_text'),
    partialTextAt: timestamp('partial_text_at', { withTimezone: true, mode: 'date' }),
    partialTextRetracted: boolean('partial_text_retracted').notNull().default(false),
  },
  (table) => [
    check('provider_attempts_role_check', sql`${table.role} in ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')`),
    check('provider_attempts_number_check', sql`${table.attemptNumber} >= 1`),
    check('provider_attempts_status_check', sql`${table.status} in ('sending', 'rejected', 'configuration_error', 'failed', 'uncertain', 'received')`),
    check('provider_attempts_class_check', sql`${table.attemptClass} IS NULL OR ${table.attemptClass} in ('rejected', 'configuration_error', 'failed', 'uncertain', 'received')`),
    check('provider_attempts_cause_check', sql`${table.cause} IS NULL OR ${table.cause} in ('provider_fault', 'invalid_output', 'stopped')`),
    check('provider_attempts_validation_check', sql`${table.validation} IS NULL OR ${table.validation} in ('pending', 'accepted', 'refused')`),
    check('provider_attempts_unavailability_check', sql`${table.unavailability} IS NULL OR ${table.unavailability} in ('provider_busy', 'quota_exhausted', 'reconnect_required', 'misconfigured', 'key_missing', 'key_unreadable', 'key_wrong', 'key_check_missing', 'secret_corrupt')`),
    check('provider_attempts_duration_check', sql`${table.durationMs} IS NULL OR ${table.durationMs} >= 0`),
    check('provider_attempts_first_token_check', sql`${table.firstTokenMs} IS NULL OR ${table.firstTokenMs} >= 0`),
    check('provider_attempts_retry_after_check', sql`${table.retryAfterMs} IS NULL OR ${table.retryAfterMs} >= 0`),
    check(
      'provider_attempts_request_capabilities_check',
      sql`${table.requestCapabilities} IS NULL OR (jsonb_typeof(${table.requestCapabilities}) = 'object' AND jsonb_typeof(${table.requestCapabilities}->'strictTools') = 'boolean' AND jsonb_typeof(${table.requestCapabilities}->'parallelToolCallsDisabled') = 'boolean')`,
    ),
    check('provider_attempts_cost_usd_check', sql`${table.costUsd} IS NULL OR ${table.costUsd} >= 0`),
    check('provider_attempts_cost_provenance_check', sql`${table.costProvenance} IS NULL OR ${table.costProvenance} in ('provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown')`),
    check('provider_attempts_one_owner_check', sql`num_nonnulls(${table.verificationId}, ${table.evaluationRunId}, ${table.performanceProposalWorkId}) = 1`),
    uniqueIndex('provider_attempts_verification_number_unique').on(table.verificationId, table.attemptNumber),
    uniqueIndex('provider_attempts_run_number_idx')
      .on(table.evaluationRunId, table.attemptNumber)
      .where(sql`${table.evaluationRunId} IS NOT NULL`),
    uniqueIndex('provider_attempts_performance_proposal_number_idx').on(table.performanceProposalWorkId, table.attemptNumber).where(sql`${table.performanceProposalWorkId} IS NOT NULL`),
    index('provider_attempts_verification_idx').on(table.verificationId, table.attemptNumber),
  ],
);
 
export const instanceIdentity = pgTable(
  'instance_identity',
  {
    singleton: boolean('singleton').notNull().default(true).primaryKey(),
    chatgptAgentHostId: uuid('chatgpt_agent_host_id').notNull().unique(),
  },
  (table) => [check('instance_identity_singleton_check', sql`${table.singleton}`)],
);

export const exerciseAdministrations = pgTable(
  'exercise_administrations',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id'),
    item: jsonb('item').$type<Record<string, unknown>>().notNull(),
    targetId: text('target_id').notNull(),
    targetRevision: text('target_revision').notNull(),
    targetStatement: text('target_statement'),
    snapshotId: text('snapshot_id'),
    shownAt: timestamp('shown_at', { withTimezone: true, mode: 'date' }).notNull(),
    version: integer('version').notNull().default(1),
    evaluationStatus: text('evaluation_status').notNull().default('awaiting_answer'),
    failureReason: text('failure_reason'),
    answer: jsonb('answer').$type<Record<string, unknown>>(),
    answeredAt: timestamp('answered_at', { withTimezone: true, mode: 'date' }),
    answerEventId: uuid('answer_event_id'),
    difficultyStatus: text('difficulty_status').notNull().default('pending'),
    perceivedDifficulty: text('perceived_difficulty'),
    difficultySkipReason: text('difficulty_skip_reason'),
    difficultyReportedAt: timestamp('difficulty_reported_at', { withTimezone: true, mode: 'date' }),
    selectionDecision: jsonb('selection_decision'),
    eloPrediction: jsonb('elo_prediction'),
    eloUpdate: jsonb('elo_update'),
    eloAppliedSeq: bigint('elo_applied_seq', { mode: 'number' }),
    assessmentRunId: uuid('assessment_run_id').references(() => assessmentRuns.id, { onDelete: 'set null' }),
    answerDraft: text('answer_draft'),
  },
  (table) => [
    check('exercise_administrations_status_check', sql`${table.evaluationStatus} in ('awaiting_answer', 'pending', 'evaluated', 'error')`),
    check('exercise_administrations_difficulty_check', sql`${table.difficultyStatus} in ('pending', 'recorded', 'skipped')`),
    foreignKey({
      name: 'exercise_administrations_session_project_fk',
      columns: [table.sessionId, table.projectId],
      foreignColumns: [learningSessions.id, learningSessions.projectId],
    }),
    index('exercise_administrations_project_idx').on(table.projectId),
    index('exercise_administrations_session_idx').on(table.sessionId, table.shownAt, table.id)
      .where(sql`${table.sessionId} is not null`),
  ],
);

export const exerciseEvaluationRuns = pgTable(
  'exercise_evaluation_runs',
  {
    id: uuid('id').primaryKey(),
    exerciseId: uuid('exercise_id').notNull().references(() => exerciseAdministrations.id, { onDelete: 'cascade' }),
    workId: uuid('work_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
    cycleNumber: integer('cycle_number').notNull(),
    status: text('status').notNull(),
    consecutiveRejections: integer('consecutive_rejections').notNull().default(0),
    waitedMs: integer('waited_ms').notNull().default(0),
    retryAt: timestamp('retry_at', { withTimezone: true, mode: 'date' }),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('exercise_evaluation_runs_status_check', sql`${table.status} in ('active', 'evaluated', 'error')`),
    uniqueIndex('exercise_evaluation_runs_cycle_unique').on(table.workId, table.cycleNumber),
    uniqueIndex('exercise_evaluation_runs_one_active_idx')
      .on(table.exerciseId)
      .where(sql`${table.status} = 'active'`),
  ],
);

export const exerciseEvidences = pgTable(
  'exercise_evidences',
  {
    id: uuid('id').primaryKey(),
    exerciseId: uuid('exercise_id').notNull().unique().references(() => exerciseAdministrations.id, { onDelete: 'cascade' }),
    evaluationRunId: uuid('evaluation_run_id').notNull().references(() => exerciseEvaluationRuns.id),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    targetId: text('target_id').notNull(),
    targetRevision: text('target_revision').notNull(),
    snapshotId: text('snapshot_id'),
    outcome: text('outcome').notNull(),
    criteria: jsonb('criteria').$type<{ id: string; met: boolean }[]>().notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull(),
    perceivedDifficulty: text('perceived_difficulty'),
    answeredAt: timestamp('answered_at', { withTimezone: true, mode: 'date' }).notNull(),
    reviewerVersion: text('reviewer_version'),
    closedScorerVersion: text('closed_scorer_version'),
    engineVersion: text('engine_version').notNull(),
    policyVersion: text('policy_version').notNull(),
    recallOutcome: text('recall_outcome'),
    fsrsRating: integer('fsrs_rating'),
    recallRuleVersion: text('recall_rule_version'),
    schedulerPolicyVersion: text('scheduler_policy_version'),
    afterClarification: boolean('after_clarification').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('exercise_evidences_outcome_check', sql`${table.outcome} in ('pass', 'partial', 'fail')`),
    index('exercise_evidences_project_idx').on(table.projectId),
  ],
);

export const exerciseClarifications = pgTable(
  'exercise_clarifications',
  {
    id: uuid('id').primaryKey(),
    exerciseId: uuid('exercise_id').notNull().references(() => exerciseAdministrations.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    round: integer('round').notNull(),
    question: text('question').notNull(),
    status: text('status').notNull(),
    explanation: text('explanation'),
    failureReason: text('failure_reason'),
    askedAt: timestamp('asked_at', { withTimezone: true, mode: 'date' }).notNull(),
    explainedAt: timestamp('explained_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('exercise_clarifications_status_check', sql`${table.status} in ('pending', 'running', 'explained', 'failed')`),
    uniqueIndex('exercise_clarifications_exercise_id_round_key').on(table.exerciseId, table.round),
    uniqueIndex('exercise_clarifications_one_open_idx').on(table.exerciseId).where(sql`${table.status} in ('pending', 'running')`),
    index('exercise_clarifications_project_idx').on(table.projectId),
  ],
);

export const learnerReviewBudgets = pgTable(
  'learner_review_budgets',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    budgetDay: date('budget_day', { mode: 'string' }).notNull(),
    budgetSeconds: integer('budget_seconds').notNull(),
    reservedSeconds: integer('reserved_seconds').notNull().default(0),
  },
  (table) => [
    uniqueIndex('learner_review_budgets_day_unique').on(table.accountId, table.budgetDay),
    check('learner_review_budgets_within_check', sql`${table.reservedSeconds} <= ${table.budgetSeconds}`),
  ],
);

export const reviewBudgetReservations = pgTable(
  'review_budget_reservations',
  {
    id: uuid('id').primaryKey(),
    budgetId: uuid('budget_id').notNull().references(() => learnerReviewBudgets.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    seconds: integer('seconds').notNull(),
    reservedAt: timestamp('reserved_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [uniqueIndex('review_budget_reservations_command_unique').on(table.accountId, table.commandId)],
);

export const learnerReviewPreferences = pgTable('learner_review_preferences', {
  accountId: uuid('account_id').primaryKey().references(() => accounts.id, { onDelete: 'cascade' }),
  durationMinutes: integer('duration_minutes').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
}, (table) => [check('learner_review_preferences_duration_check', sql`${table.durationMinutes} BETWEEN 1 AND 240`)]);

export const learnerCommands = pgTable('learner_commands', {
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  commandId: uuid('command_id').notNull(),
  commandType: text('command_type').notNull(),
  payload: jsonb('payload').notNull(),
  receipt: jsonb('receipt').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }).notNull(),
}, (table) => [primaryKey({ columns: [table.accountId, table.commandId] })]);

export const reviewPlans = pgTable('review_plans', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  planDay: date('plan_day', { mode: 'string' }).notNull(),
  timeZone: text('time_zone').notNull(),
  calculatedAt: timestamp('calculated_at', { withTimezone: true, mode: 'date' }).notNull(),
  budgetSeconds: integer('budget_seconds').notNull(),
  availableSeconds: integer('available_seconds').notNull(),
  rulesVersion: text('rules_version').notNull(),
  trigger: text('trigger').notNull(),
  need: jsonb('need').notNull(),
}, (table) => [uniqueIndex('review_plans_account_id_version_key').on(table.accountId, table.version)]);

export const reviews = pgTable('reviews', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  planId: uuid('plan_id').notNull().references(() => reviewPlans.id, { onDelete: 'cascade' }),
  planDay: date('plan_day', { mode: 'string' }).notNull(),
  rank: integer('rank').notNull(),
  status: text('status').notNull(),
  items: jsonb('items').notNull(),
  estimatedSeconds: integer('estimated_seconds').notNull(),
  version: integer('version').notNull().default(1),
  position: integer('position').notNull().default(0),
  sessionId: uuid('session_id').references(() => learningSessions.id, { onDelete: 'set null' }),
  interruptedSessionId: uuid('interrupted_session_id').references(() => learningSessions.id, { onDelete: 'set null' }),
  reservationId: uuid('reservation_id').references(() => reviewBudgetReservations.id, { onDelete: 'set null' }),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  endReason: text('end_reason'),
  mode: text('mode').notNull().default('ordinary'),
  budgetSeconds: integer('budget_seconds'),
  budgetExceeded: boolean('budget_exceeded').notNull().default(false),
  parentReviewId: uuid('parent_review_id').references((): AnyPgColumn => reviews.id, { onDelete: 'set null' }),
}, (table) => [
  check('reviews_status_check', sql`${table.status} in ('proposed', 'started', 'completed', 'superseded')`),
  check('reviews_mode_check', sql`${table.mode} in ('ordinary', 'quick', 'voluntary')`),
  uniqueIndex('reviews_plan_project_unique').on(table.planId, table.projectId).where(sql`${table.mode} = 'ordinary'`),
  uniqueIndex('reviews_one_taken_per_project_day').on(table.projectId, table.planDay).where(sql`${table.mode} = 'ordinary' and ${table.status} in ('started', 'completed')`),
  uniqueIndex('reviews_one_continuation_per_parent').on(table.parentReviewId).where(sql`${table.mode} = 'voluntary'`),
  index('reviews_account_day_idx').on(table.accountId, table.planDay),
  index('reviews_session_idx').on(table.sessionId),
  index('reviews_project_day_live').on(table.projectId, table.planDay).where(sql`${table.mode} = 'ordinary' and ${table.status} <> 'superseded'`),
]);

export const targetMemoryStates = pgTable('target_memory_states', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  targetId: text('target_id').notNull(),
  targetRevision: text('target_revision').notNull(),
  lastEventSeq: integer('last_event_seq').notNull(),
  memory: jsonb('memory').notNull(),
  policy: jsonb('policy').notNull(),
}, (table) => [uniqueIndex('target_memory_states_identity').on(table.projectId, table.targetId, table.targetRevision)]);

export const memorySnapshots = pgTable('memory_snapshots', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  exerciseId: uuid('exercise_id').references(() => exerciseAdministrations.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull(),
  eventSeq: integer('event_seq').notNull(),
  targetId: text('target_id').notNull(),
  targetRevision: text('target_revision').notNull(),
  memory: jsonb('memory').notNull(),
  policy: jsonb('policy').notNull(),
  learning: jsonb('learning'),
}, (table) => [
  uniqueIndex('memory_snapshots_event_identity').on(table.eventId, table.targetId, table.targetRevision),
  index('memory_snapshots_project_seq_idx').on(table.projectId, table.eventSeq),
]);

export const projectLearningCache = pgTable('project_learning_cache', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  lastEventSeq: integer('last_event_seq').notNull(),
  learning: jsonb('learning').notNull(),
});

/** V14: the FSRS policies registered by `mentat update`, `fsrs-v1` first; the highest ordinal is the active one. */
export const memoryPolicies = pgTable('memory_policies', {
  version: text('version').primaryKey(),
  ordinal: integer('ordinal').notNull().unique(),
  previousVersion: text('previous_version'),
  libraryVersion: text('library_version').notNull(),
  algorithm: text('algorithm').notNull(),
  recallRuleVersion: text('recall_rule_version').notNull(),
  configuration: jsonb('configuration').notNull(),
  registeredAt: timestamp('registered_at', { withTimezone: true, mode: 'date' }),
});

export const projectPretestOffers = pgTable('project_pretest_offers', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  offeredAt: timestamp('offered_at', { withTimezone: true, mode: 'date' }).notNull(),
  choice: text('choice'),
  chosenAt: timestamp('chosen_at', { withTimezone: true, mode: 'date' }),
}, (table) => [check('project_pretest_offers_choice_check', sql`${table.choice} in ('start', 'skip')`)]);

export const assessmentRuns = pgTable('assessment_runs', {
  id: uuid('id').primaryKey(),
  ordinal: bigserial('ordinal', { mode: 'number' }).notNull(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  conceptId: text('concept_id'),
  status: text('status').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
  concludedAt: timestamp('concluded_at', { withTimezone: true, mode: 'date' }),
  conclusionReason: text('conclusion_reason'),
  proposal: jsonb('proposal'),
  selectedConceptId: text('selected_concept_id'),
  selectedAt: timestamp('selected_at', { withTimezone: true, mode: 'date' }),
}, (table) => [
  check('assessment_runs_kind_check', sql`${table.kind} in ('pretest', 'test_out')`),
  check('assessment_runs_status_check', sql`${table.status} in ('running', 'concluded')`),
  uniqueIndex('assessment_runs_one_running').on(table.projectId).where(sql`${table.status} = 'running'`),
  index('assessment_runs_project').on(table.projectId, table.kind, table.ordinal),
]);
