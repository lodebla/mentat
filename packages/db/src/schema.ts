import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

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
    lastFour: text('last_four'),
    linkedAt: timestamp('linked_at', { withTimezone: true, mode: 'date' }).notNull(),
    keyId: text('key_id').notNull(),
    ciphertext: text('ciphertext').notNull(),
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
    check('secret_credentials_last_four_check', sql`${table.lastFour} IS NULL OR length(${table.lastFour}) <= 4`),
    index('secret_credentials_owner_idx').on(table.ownerKind, table.accountId, table.kind, table.provider),
    index('secret_credentials_key_idx').on(table.keyId),
    uniqueIndex('secret_credentials_instance_provider_unique')
      .on(table.kind, table.provider)
      .where(sql`${table.ownerKind} = 'instance'`),
    uniqueIndex('secret_credentials_account_oauth_unique')
      .on(table.accountId, table.provider)
      .where(sql`${table.kind} = 'provider_oauth'`),
    uniqueIndex('secret_credentials_account_git_unique')
      .on(table.accountId, table.sourceId)
      .where(sql`${table.kind} = 'git_token'`),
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
    authorAccountId: uuid('author_account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    level: text('level').notNull(),
    enabled: boolean('enabled').notNull(),
    destination: text('destination'),
    informationVersion: text('information_version').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }).notNull(),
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
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check('projects_status_check', sql`${table.status} in ('creating', 'ready', 'failed')`),
  ],
);

export const commands = pgTable(
  'commands',
  {
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
    commandId: uuid('command_id').notNull(),
    commandType: text('command_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    projectId: uuid('project_id').notNull(),
    workId: uuid('work_id').notNull(),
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
  },
  (table) => [
    check('work_items_status_check', sql`${table.status} in ('accepted', 'running', 'completed', 'failed')`),
    uniqueIndex('work_items_command_unique').on(table.accountId, table.commandId),
  ],
);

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
