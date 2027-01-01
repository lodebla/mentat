import './formats';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { ExerciseViewSchema, ReviewBudgetReservationViewSchema } from './exercise-assessment';
import { CostTotalsSchema } from './project-costs';
import { ExplainAgainOfferSchema, MemoryPolicyMigratedDataSchema, ReviewPlanVersionedDataSchema, ReviewReentryDistributedDataSchema, ReviewReentryRecordedDataSchema, ReviewSessionSummarySchema, ReviewSessionViewSchema } from './review';
import { NextStepSchema, ProjectSessionFocusSchema, SessionClosureSchema } from './session-focus';
import { StudyActivityRecordedDataSchema } from './study-activity';
import { LESSON_PASSAGES, NotebookChangeSchema, NotebookPassageSchema } from './notebook';
import { ProjectWebSearchSchema, WebResourceSchema, WebSearchIssueSchema } from './web-search';
import { TutorPluginCallSchema } from './plugins';
import { CodeExerciseSchema } from './coding';
import { StudyActivitySchema, StudyChangeSchema } from './study-coach';
import { LibraryChangeSchema } from './artifact-library';
import { PracticeAnchorSchema } from './waiting-practice';
import { ExampleViewSchema } from './worked-example';

export * from './notebook';
export * from './web-search';
export * from './coding';
export * from './study-coach';
export * from './plugins';
export * from './waiting-practice';
export * from './artifact-library';
export * from './marketplace';
export * from './worked-example';

const CapabilitySchema = Type.Union([
  Type.Object({ available: Type.Literal(true), reason: Type.Null() }, { additionalProperties: false }),
  Type.Object({ available: Type.Literal(false), reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
]);
export const InstanceCapabilitiesSchema = Type.Object({
  email: CapabilitySchema,
  localRepositories: CapabilitySchema,
  gitRepositories: CapabilitySchema,
  staticArtifacts: CapabilitySchema,
}, { additionalProperties: false });
export type InstanceCapabilities = Static<typeof InstanceCapabilitiesSchema>;

export const UuidSchema = Type.String({ format: 'uuid' });
export const ObjectReferencesSchema = Type.Record(Type.String({ minLength: 1 }), UuidSchema, { minProperties: 1 });
export const UuidV7Schema = Type.String({ format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
export const IsoDateTimeSchema = Type.String({ format: 'date-time' });
export const SetStudyCoachRequestSchema = Type.Object({ commandId: UuidV7Schema, change: StudyChangeSchema }, { additionalProperties: false });
export type SetStudyCoachRequest = Static<typeof SetStudyCoachRequestSchema>;
export const ChangeArtifactLibraryRequestSchema = Type.Object({ commandId: UuidV7Schema, change: LibraryChangeSchema }, { additionalProperties: false });
export type ChangeArtifactLibraryRequest = Static<typeof ChangeArtifactLibraryRequestSchema>;
export const UpdateNotebookRequestSchema = Type.Object({
  commandId: UuidV7Schema, change: NotebookChangeSchema,
}, { additionalProperties: false });
export type UpdateNotebookRequest = Static<typeof UpdateNotebookRequestSchema>;
export const NotebookLessonRequestSchema = Type.Object({
  requestId: UuidV7Schema, disclosureId: Type.String({ pattern: '^[a-f0-9]{64}$', maxLength: 64 }),
  expectedActivationVersion: Type.Integer({ minimum: 0 }),
  passages: Type.Array(NotebookPassageSchema, { minItems: 1, maxItems: LESSON_PASSAGES }),
}, { additionalProperties: false });
export type NotebookLessonRequest = Static<typeof NotebookLessonRequestSchema>;

export function notebookQuestion(quote: string): string {
  return quote === '\uFFFC' ? 'Spiegami questa immagine del Notebook.' : `Spiegami questo passaggio:\n\n${quote.replaceAll('\uFFFC', '[immagine]')}`;
}


export const EmailSchema = Type.String({ format: 'email', maxLength: 254 });
export const UsernameSchema = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$', minLength: 3, maxLength: 32 });
export const PasswordSchema = Type.String({ minLength: 12, maxLength: 256 });
export const EmailTokenSchema = Type.String({ minLength: 32, maxLength: 128 });
export const BirthYearSchema = Type.Integer({ minimum: 1900, maximum: 2200 });
export const TelemetryInformationVersion = 'telemetry-v1';
export const TelemetryLevelSchema = Type.Union([
  Type.Literal('diagnostics'),
  Type.Literal('quality'),
  Type.Literal('content'),
]);

const TelemetryDecisionScopeSchema = Type.Union([Type.Literal('instance'), Type.Literal('account')]);
const TelemetryDecisionSchema = Type.Object({
  scope: TelemetryDecisionScopeSchema,
  accountId: Type.Union([UuidSchema, Type.Null()]),
  /** Null once the author's account was deleted (F23). */
  authorAccountId: Type.Union([UuidSchema, Type.Null()]),
  level: TelemetryLevelSchema,
  enabled: Type.Boolean(),
  destination: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  informationVersion: Type.String({ minLength: 1 }),
  decidedAt: IsoDateTimeSchema,
});
const TelemetryChoicesSchema = Type.Object({
  diagnostics: Type.Optional(Type.Boolean()),
  quality: Type.Boolean(),
  content: Type.Boolean(),
}, { additionalProperties: false });
const TelemetryInstanceChoicesSchema = Type.Object({
  diagnostics: Type.Boolean(),
  quality: Type.Boolean(),
  content: Type.Boolean(),
}, { additionalProperties: false });
const NullableTelemetryChoicesSchema = Type.Object({
  diagnostics: Type.Union([Type.Boolean(), Type.Null()]),
  quality: Type.Union([Type.Boolean(), Type.Null()]),
  content: Type.Union([Type.Boolean(), Type.Null()]),
});


export const BootstrapRequestSchema = Type.Object(
  {
    code: Type.String({ minLength: 32, maxLength: 128 }),
    email: EmailSchema,
    username: Type.Optional(UsernameSchema),
    password: PasswordSchema,
    birthYear: BirthYearSchema,
  },
  { additionalProperties: false },
);

export const LoginRequestSchema = Type.Object(
  {
    identifier: Type.String({ minLength: 1, maxLength: 254 }),
    password: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const SessionSchema = Type.Object({
  accountId: UuidSchema,
  email: EmailSchema,
  username: Type.Union([UsernameSchema, Type.Null()]),
  isAdmin: Type.Boolean(),
  emailVerified: Type.Boolean(),
  isTestAccount: Type.Boolean(),
  isMinor: Type.Boolean(),
  passwordChangeRequired: Type.Boolean(),
});

export const AccountSessionSchema = Type.Object({
  sessionId: UuidSchema,
  browser: Type.String({ minLength: 1, maxLength: 80 }),
  device: Type.String({ minLength: 1, maxLength: 80 }),
  issuedAt: IsoDateTimeSchema,
  lastUsedAt: IsoDateTimeSchema,
  current: Type.Boolean(),
});
export const AccountSecurityEventSchema = Type.Object({
  eventId: UuidSchema,
  eventType: Type.Union([
    Type.Literal('operator_password_reset'),
    Type.Literal('temporary_password_login'),
    Type.Literal('password_reset_by_email'),
    Type.Literal('password_changed'),
    Type.Literal('sessions_revoked'),
    Type.Literal('account_deactivated'),
    Type.Literal('account_reactivated'),
  ]),
  occurredAt: IsoDateTimeSchema,
});
export const AccountSecuritySchema = Type.Object({
  sessions: Type.Array(AccountSessionSchema),
  events: Type.Array(AccountSecurityEventSchema),
});
export const ChangePasswordRequestSchema = Type.Object(
  {
    currentPassword: Type.String({ minLength: 1, maxLength: 256 }),
    newPassword: PasswordSchema,
  },
  { additionalProperties: false },
);
export const AdminAccountUpdateRequestSchema = Type.Object(
  {
    active: Type.Optional(Type.Boolean()),
    testerViewEnabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);

/**
 * ORIGIN: the origins the server accepts as its own on the requests that change data, as it computes them for the request that read
 * them (its Host, in http and https, and the origin of `MENTAT_PUBLIC_URL`); `publicUrl` is that origin, or null when the accepted ones
 * come from the request alone.
 */
export const InstanceOriginSchema = Type.Object({
  accepted: Type.Array(Type.String()),
  publicUrl: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });

export const PublicAuthConfigurationSchema = Type.Object({
  deploymentMode: Type.Union([Type.Literal('self-hosted'), Type.Literal('managed')]),
  emailEnabled: Type.Boolean(),
  usernameLoginEnabled: Type.Boolean(),
  registrationOpen: Type.Boolean(),
  /** Absent from a server older than ORIGIN. */
  origin: Type.Optional(InstanceOriginSchema),
});

export const ManagedRegistrationRequestSchema = Type.Object(
  { email: EmailSchema, password: PasswordSchema, birthYear: BirthYearSchema },
  { additionalProperties: false },
);
export const CreateAccountRequestSchema = Type.Object(
  {
    email: EmailSchema,
    username: Type.Optional(UsernameSchema),
    password: PasswordSchema,
    birthYear: BirthYearSchema,
    isTest: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export const EmailAddressRequestSchema = Type.Object({ email: EmailSchema }, { additionalProperties: false });
export const EmailTokenRequestSchema = Type.Object({ token: EmailTokenSchema }, { additionalProperties: false });
export const PasswordResetRequestSchema = Type.Object(
  { token: EmailTokenSchema, password: PasswordSchema },
  { additionalProperties: false },
);
export const AuthMessageSchema = Type.Object({ message: Type.String() }, { additionalProperties: false });
export const BootstrapResponseSchema = Type.Union([SessionSchema, AuthMessageSchema]);
export const AdminAccountSchema = Type.Object({
  accountId: UuidSchema,
  email: EmailSchema,
  username: Type.Union([UsernameSchema, Type.Null()]),
  isAdmin: Type.Boolean(),
  emailVerified: Type.Boolean(),
  isTest: Type.Boolean(),
  testerViewEnabled: Type.Boolean(),
  active: Type.Boolean(),
  deactivatedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
  createdAt: IsoDateTimeSchema,
});
export const AdminAccountsSchema = Type.Array(AdminAccountSchema);

export const CredentialKindSchema = Type.Union([
  Type.Literal('provider_api_key'),
  Type.Literal('provider_endpoint'),
  Type.Literal('provider_oauth'),
  Type.Literal('git_token'),
]);
export const CredentialMetadataSchema = Type.Object(
  {
    credentialId: UuidSchema,
    ownerKind: Type.Union([Type.Literal('instance'), Type.Literal('account')]),
    kind: CredentialKindSchema,
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    sourceId: Type.Union([UuidSchema, Type.Null()]),
    origin: Type.Union([Type.String({ minLength: 1, maxLength: 255 }), Type.Null()]),
    lastFour: Type.Union([Type.String({ maxLength: 4 }), Type.Null()]),
    conditionsSummary: Type.Union([Type.String({ maxLength: 2000 }), Type.Null()]),
    linkedAt: IsoDateTimeSchema,
  },
  { additionalProperties: false },
);
export const CredentialMetadataListSchema = Type.Array(CredentialMetadataSchema);
export const InstanceCredentialRequestSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('provider_api_key'), Type.Literal('provider_endpoint')]),
    provider: Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$' }),
    value: Type.String({ minLength: 1, maxLength: 32768 }),
    conditionsSummary: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false },
);
export const GitCredentialRequestSchema = Type.Object(
  {
    sourceId: UuidSchema,
    origin: Type.String({ minLength: 9, maxLength: 255, pattern: '^https://' }),
    token: Type.String({ minLength: 1, maxLength: 16384 }),
  },
  { additionalProperties: false },
);
export const CredentialVaultStatusSchema = Type.Object(
  {
    keyState: Type.Union([
      Type.Literal('ready'),
      Type.Literal('missing'),
      Type.Literal('unreadable'),
      Type.Literal('wrong'),
      Type.Literal('check_missing'),
    ]),
    credentialCount: Type.Integer({ minimum: 0 }),
    rotationPending: Type.Integer({ minimum: 0 }),
    rotationInProgress: Type.Boolean(),
  },
  { additionalProperties: false },
);
export const RecoverSecretsRequestSchema = Type.Union([
  Type.Object({ action: Type.Literal('reload') }, { additionalProperties: false }),
  Type.Object(
    { action: Type.Literal('discard'), confirmation: Type.Literal('DISCARD_CREDENTIALS') },
    { additionalProperties: false },
  ),
]);
export const CredentialMessageSchema = Type.Object({ message: Type.String() }, { additionalProperties: false });
export const SaveTelemetryPreferencesRequestSchema = Type.Object(
  {
    birthYear: Type.Optional(BirthYearSchema),
    account: TelemetryChoicesSchema,
    instance: Type.Optional(TelemetryInstanceChoicesSchema),
  },
  { additionalProperties: false },
);
export const TelemetryPreferencesSchema = Type.Object({
  deploymentMode: Type.Union([Type.Literal('self-hosted'), Type.Literal('managed')]),
  destination: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  informationVersion: Type.String({ minLength: 1 }),
  purposes: Type.Object({
    diagnostics: Type.String({ minLength: 1 }),
    quality: Type.String({ minLength: 1 }),
    content: Type.String({ minLength: 1 }),
  }),
  isMinor: Type.Boolean(),
  birthYearRequired: Type.Boolean(),
  isTestAccount: Type.Boolean(),
  requiresChoice: Type.Boolean(),
  canConfigureInstance: Type.Boolean(),
  choices: Type.Object({
    account: NullableTelemetryChoicesSchema,
    instance: Type.Union([NullableTelemetryChoicesSchema, Type.Null()]),
  }),
  authorized: Type.Object({
    diagnostics: Type.Boolean(),
    quality: Type.Boolean(),
    content: Type.Boolean(),
  }),
  decisions: Type.Array(TelemetryDecisionSchema),
});

export const ErrorResponseSchema = Type.Object(
  { error: Type.String(), message: Type.String() },
  { additionalProperties: false },
);

export const StaleCommandErrorSchema = Type.Object(
  {
    error: Type.Literal('stale'),
    message: Type.String(),
    currentVersion: Type.Integer({ minimum: 0 }),
    snapshotUrl: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export const ConflictCommandErrorSchema = Type.Object(
  {
    error: Type.Literal('conflict'),
    message: Type.String(),
    conflictType: Type.String({ minLength: 1 }),
    factId: UuidSchema,
  },
  { additionalProperties: false },
);

export const AccountClosingErrorSchema = Type.Object(
  { error: Type.Literal('account_closing'), message: Type.String() },
  { additionalProperties: false },
);

export const CommandIdReusedErrorSchema = Type.Object(
  { error: Type.Literal('command_id_reused'), message: Type.String() },
  { additionalProperties: false },
);

export const NotFoundErrorSchema = Type.Object(
  { error: Type.Literal('not_found'), message: Type.String() },
  { additionalProperties: false },
);

export const AttachmentRefusedErrorSchema = Type.Object({
  error: Type.Literal('attachment_refused'),
  message: Type.String(),
  file: Type.String(),
  reason: Type.Union([Type.Literal('invalid_name'), Type.Literal('not_utf8'), Type.Literal('null_byte'), Type.Literal('file_too_large'), Type.Literal('too_many_files'), Type.Literal('project_limit')]),
}, { additionalProperties: false });
export const CommandErrorSchema = Type.Union([
  StaleCommandErrorSchema,
  ConflictCommandErrorSchema,
  AccountClosingErrorSchema,
  CommandIdReusedErrorSchema,
  NotFoundErrorSchema,
  ErrorResponseSchema,
  AttachmentRefusedErrorSchema,
]);

export const ProjectGoalSchema = Type.Object(
  {
    expectedKnowledge: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
    expectedCapabilities: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
  },
  { additionalProperties: false },
);

export const CreateProjectRequestSchema = Type.Object(
  {
    commandId: UuidV7Schema,
    topic: Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' }),
    goal: ProjectGoalSchema,
    scorePredictions: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

export const AcceptedReceiptSchema = Type.Union([
  Type.Object(
    {
      status: Type.Literal('accepted'),
      commandId: UuidV7Schema,
      projectId: UuidSchema,
      refs: ObjectReferencesSchema,
      workId: UuidSchema,
      evaluationRunId: Type.Optional(UuidSchema),
      seq: Type.Integer({ minimum: 1 }),
      acceptedAt: IsoDateTimeSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal('accepted'),
      commandId: UuidV7Schema,
      projectId: UuidSchema,
      refs: ObjectReferencesSchema,
      evaluationRunId: UuidSchema,
      workId: Type.Optional(UuidSchema),
      seq: Type.Integer({ minimum: 1 }),
      acceptedAt: IsoDateTimeSchema,
    },
    { additionalProperties: false },
  ),
]);

export const CompletedReceiptSchema = Type.Object(
  {
    status: Type.Literal('completed'),
    commandId: UuidV7Schema,
    projectId: UuidSchema,
    refs: ObjectReferencesSchema,
    seq: Type.Integer({ minimum: 1 }),
    completedAt: IsoDateTimeSchema,
  },
  { additionalProperties: false },
);
export const LifecycleObjectTypeSchema = Type.Union([
  Type.Literal('project'),
  Type.Literal('roadmap_concept'),
  Type.Literal('roadmap_target'),
  Type.Literal('source'),
  Type.Literal('attachment'),
]);

export const ObjectLifecycleTransitionSchema = Type.Union([
  Type.Literal('archived'),
  Type.Literal('restored'),
]);

export const ObjectLifecycleEventSchema = Type.Object(
  {
    projectId: UuidSchema,
    objectType: LifecycleObjectTypeSchema,
    objectId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
    transition: ObjectLifecycleTransitionSchema,
    occurredAt: IsoDateTimeSchema,
  },
  { additionalProperties: false },
);

export const ArchiveProjectRequestSchema = Type.Object(
  { commandId: UuidV7Schema },
  { additionalProperties: false },
);

export const ProjectArchiveResponseSchema = Type.Object(
  {
    receipt: CompletedReceiptSchema,
    lifecycle: ObjectLifecycleEventSchema,
    retained: Type.Literal(true),
    excludedFromOrdinaryUse: Type.Literal(true),
  },
  { additionalProperties: false },
);

/** What the single archive confirmation tells before archiving: kept, excluded, distinct from erasure. */
export const ProjectArchiveImpactSchema = Type.Object(
  {
    projectId: UuidSchema,
    topic: Type.String(),
    action: Type.Literal('Archivia'),
    retained: Type.Array(Type.Union([
      Type.Literal('roadmap'), Type.Literal('patches'), Type.Literal('archived_nodes'), Type.Literal('history'),
      Type.Literal('repository_copy'), Type.Literal('answers'),
    ])),
    excludedFromOrdinaryUse: Type.Literal(true),
    hasRepositoryCopy: Type.Boolean(),
    pendingWork: Type.Integer({ minimum: 0 }),
    notice: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);


export const CommandReceiptSchema = Type.Union([AcceptedReceiptSchema, CompletedReceiptSchema]);

export const ImportRepositoryRequestSchema = Type.Object(
  {
    commandId: UuidV7Schema,
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    reference: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    private: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/**
 * G17 «Aggiorna»: the commit the source's reference points to now, or the one of the reference the learner chooses instead. G20: on
 * «Impara Mentat» the learner may also choose another repository (a fork); a chosen reference or repository stops following the
 * installed version.
 */
export const UpdateRepositoryRequestSchema = Type.Object(
  {
    commandId: UuidV7Schema,
    reference: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  },
  { additionalProperties: false },
);

/** G20 «Segui la versione installata» and «Riprova»: aligns «Impara Mentat» to the installed build and follows it from then on. */
export const FollowInstalledVersionRequestSchema = Type.Object(
  { commandId: UuidV7Schema },
  { additionalProperties: false },
);

export const LearnMentatStatusSchema = Type.Object(
  {
    repositoryUrl: Type.String({ minLength: 1, maxLength: 2048 }),
    /** The commit of the installed build; null when the build has none and the learner must choose URL and reference. */
    commit: Type.Union([Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }), Type.Null()]),
    version: Type.String(),
    /** The version tag offered when there is no commit. */
    proposedRef: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const CreateLearnMentatProjectRequestSchema = Type.Object(
  {
    commandId: UuidV7Schema,
    scorePredictions: Type.Optional(Type.Literal(true)),
    /** Only for a build without commit: the repository to study. */
    url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    /** Only for a build without commit: the branch, tag or commit to study. */
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  },
  { additionalProperties: false },
);

const LearnMentatNoticeSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('updated'),
    text: Type.String({ minLength: 1, maxLength: 300 }),
    /** The copy the update installed: its comparison report is `getRepositoryImportReport(projectId, undefined, reportSnapshotId)`. */
    reportSnapshotId: UuidSchema,
    changedReferences: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('behind'), text: Type.String({ minLength: 1, maxLength: 300 }), action: Type.Literal('Riprova') }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('manual'), text: Type.String({ minLength: 1, maxLength: 300 }), action: Type.Literal('Segui la versione installata'),
  }, { additionalProperties: false }),
  /** A build with a commit that cannot be followed (its repository URL cannot be imported, its commit is not an id): no action. */
  Type.Object({ kind: Type.Literal('unfollowable'), text: Type.String({ minLength: 1, maxLength: 300 }) }, { additionalProperties: false }),
]);

/**
 * «Impara Mentat» (G10). G20 adds the installed build, the build of the copy being studied and the discreet notice; the facts recorded
 * before G20 carry only `follow`.
 */
export const LearnMentatViewSchema = Type.Object(
  {
    follow: Type.Union([Type.Literal('installed_version'), Type.Literal('manual')]),
    /** The build the worker read at its last start; null before the first start that recorded it. */
    installedVersion: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    installedCommit: Type.Optional(Type.Union([Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }), Type.Null()])),
    /** The version of the build that produced the current copy; null for a copy chosen by hand or imported before G20. */
    studiedVersion: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    studiedCommit: Type.Optional(Type.Union([Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }), Type.Null()])),
    notice: Type.Optional(Type.Union([LearnMentatNoticeSchema, Type.Null()])),
  },
  { additionalProperties: false },
);

export const LocalRepositoryListSchema = Type.Object({
  repositories: Type.Array(Type.String({ minLength: 1, maxLength: 2048 })),
}, { additionalProperties: false });

export const RepositoryReferenceSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 1024 }),
    commit: Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }),
  },
  { additionalProperties: false },
);

export const RepositoryImportCountsSchema = Type.Object(
  {
    files: Type.Integer({ minimum: 0 }),
    bytes: Type.Integer({ minimum: 0 }),
    excluded: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const RepositoryExcludedEntrySchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1, maxLength: 80 }),
    commit: Type.Optional(Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' })),
  },
  { additionalProperties: false },
);

export const RepositoryImportReportSchema = Type.Object(
  {
    counts: RepositoryImportCountsSchema,
    excluded: Type.Array(RepositoryExcludedEntrySchema),
    excludedByReason: Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const RepositoryExcludedPathsSchema = Type.Array(
  Type.String({ minLength: 1, pattern: '^(?!.*(?:^|/)\\.{1,2}(?:/|$))[^/\\\\\\x00-\\x1f\\x7f]+(?:/[^/\\\\\\x00-\\x1f\\x7f]+)*$' }),
  { uniqueItems: true },
);
export const CodeRefSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
const RepositoryReferenceChangeSchema = Type.Union([
  Type.Object({ reference: CodeRefSchema, status: Type.Union([Type.Literal('moved'), Type.Literal('renamed')]), updatedReference: CodeRefSchema }, { additionalProperties: false }),
  Type.Object({ reference: CodeRefSchema, status: Type.Literal('changed') }, { additionalProperties: false }),
  Type.Object({ reference: CodeRefSchema, status: Type.Literal('deleted'), reason: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })) }, { additionalProperties: false }),
]);
export type RepositoryReferenceChange = Static<typeof RepositoryReferenceChangeSchema>;
const RepositoryChangeReportSchema = Type.Object({
  previousSnapshotId: UuidSchema,
  references: Type.Array(RepositoryReferenceChangeSchema),
}, { additionalProperties: false });
export type RepositoryChangeReport = Static<typeof RepositoryChangeReportSchema>;

export const RepositorySnapshotSchema = Type.Object(
  {
    snapshotId: UuidSchema,
    commit: Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }),
    ref: Type.String({ minLength: 1, maxLength: 1024 }),
    createdAt: IsoDateTimeSchema,
    counts: RepositoryImportCountsSchema,
    importReport: RepositoryImportReportSchema,
    excludedPaths: Type.Optional(RepositoryExcludedPathsSchema),
    changeReport: Type.Optional(RepositoryChangeReportSchema),
  },
  { additionalProperties: false },
);
const RepositoryCredentialSchema = Type.Object({
  kind: Type.Literal('git_token'),
  lastFour: Type.Union([Type.String({ maxLength: 4 }), Type.Null()]),
  linkedAt: IsoDateTimeSchema,
}, { additionalProperties: false });


export const RepositorySourceSchema = Type.Object(
  {
    sourceId: UuidSchema,
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    private: Type.Optional(Type.Boolean()),
    credential: Type.Optional(Type.Union([RepositoryCredentialSchema, Type.Null()])),
    isPrivate: Type.Optional(Type.Boolean()),
    /** The notice of a private source (I13); absent from the facts recorded before it. */
    contentNotice: Type.Optional(Type.String({ minLength: 1 })),
    ref: Type.String({ minLength: 1, maxLength: 1024 }),
    excludedPaths: Type.Optional(RepositoryExcludedPathsSchema),
    snapshot: RepositorySnapshotSchema,
  },
  { additionalProperties: false },
);

export const RepositoryImportStateSchema = Type.Object(
  {
    status: Type.Union([
      Type.Literal('importing'),
      Type.Literal('awaiting_reference'),
      Type.Literal('redirect_required'),
      Type.Literal('failed'),
      Type.Literal('completed'),
      Type.Literal('cancelled'),
    ]),
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    reference: Type.Union([Type.String({ minLength: 1, maxLength: 1024 }), Type.Null()]),
    private: Type.Optional(Type.Boolean()),
    credential: Type.Optional(Type.Union([RepositoryCredentialSchema, Type.Null()])),
    /** Fixed by the producer when the import is accepted (I13); absent from the facts recorded before it. */
    isPrivate: Type.Optional(Type.Boolean()),
    contentNotice: Type.Optional(Type.String({ minLength: 1 })),
    availableReferences: Type.Array(RepositoryReferenceSchema),
    redirectUrl: Type.Optional(Type.String({ minLength: 9, maxLength: 2048 })),
    errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    message: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  },
  { additionalProperties: false },
);

/** The latest «Aggiorna» of the project's source (G17); the first import keeps its own view. */
export const RepositoryUpdateStateSchema = Type.Object(
  {
    updateId: UuidSchema,
    status: Type.Union([
      Type.Literal('updating'),
      Type.Literal('up_to_date'),
      Type.Literal('updated'),
      Type.Literal('reference_missing'),
      Type.Literal('failed'),
      Type.Literal('cancelled'),
    ]),
    reference: Type.String({ minLength: 1, maxLength: 1024 }),
    previousCommit: Type.String({ minLength: 40, maxLength: 64 }),
    operation: Type.Optional(Type.Literal('exclusions')),
    newCommit: Type.Union([Type.String({ minLength: 40, maxLength: 64 }), Type.Null()]),
    availableReferences: Type.Array(RepositoryReferenceSchema),
    errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    message: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    requestedAt: IsoDateTimeSchema,
    completedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const RepositoryImportReportViewSchema = Type.Object(
  {
    snapshotId: UuidSchema,
    commit: Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }),
    excludedPaths: Type.Optional(RepositoryExcludedPathsSchema),
    changeReport: Type.Optional(RepositoryChangeReportSchema),
    counts: RepositoryImportCountsSchema,
    excludedByReason: Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 0 })),
    entries: Type.Array(RepositoryExcludedEntrySchema),
  },
  { additionalProperties: false },
);

export const RepositoryFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    kind: Type.Union([Type.Literal('file'), Type.Literal('alias')]),
    content: Type.String(),
    targetPath: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export const RepositoryImportReportReasonSchema = Type.String({ minLength: 1, maxLength: 80 });

export const TargetPerformanceSchema = Type.Object({
  id: UuidSchema,
  statement: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
}, { additionalProperties: false });
export const PerformanceSelectionSchema = Type.Object({
  version: Type.Integer({ minimum: 0 }),
  confirmed: Type.Array(TargetPerformanceSchema),
  proposed: Type.Optional(Type.Array(TargetPerformanceSchema)),
  diagnostic: Type.Optional(Type.Array(Type.Object({
    question: Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' }),
    answer: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
  }, { additionalProperties: false }), { maxItems: 5 })),
  estimatedStartingPoint: Type.Optional(Type.Union([Type.String({ maxLength: 5000 }), Type.Null()])),
  proposalStatus: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('completed'), Type.Literal('failed')])),
}, { additionalProperties: false });
export const ConfirmPerformancesRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  expectedVersion: Type.Integer({ minimum: 0 }),
  performances: Type.Array(TargetPerformanceSchema),
}, { additionalProperties: false });
export const ProposePerformancesRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  diagnostic: Type.Array(Type.Object({
    question: Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' }),
    answer: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
  }, { additionalProperties: false }), { maxItems: 5 }),
}, { additionalProperties: false });

export const RoadmapProposalSchema = Type.Object({
  version: Type.String({ minLength: 1 }),
  concepts: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    estimatedMinutes: Type.Number(),
    prerequisiteIds: Type.Array(Type.String({ minLength: 1 })),
    codeRefs: Type.Optional(Type.Array(CodeRefSchema)),
  }, { additionalProperties: false })),
  targets: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    conceptId: Type.String({ minLength: 1 }),
    revision: Type.String({ minLength: 1 }),
    statement: Type.String({ minLength: 1 }),
    requiredLevel: Type.Union([Type.Literal(2), Type.Literal(3)]),
  }, { additionalProperties: false })),
  performances: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    description: Type.String({ minLength: 1 }),
    conceptIds: Type.Array(Type.String({ minLength: 1 })),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export const RoadmapIssueSchema = Type.Object({
  code: Type.String(), control: Type.String(),
  severity: Type.Union([Type.Literal('blocking'), Type.Literal('warning')]),
  message: Type.String(),
  affected: Type.Array(Type.Object({
    kind: Type.Union([Type.Literal('roadmap'), Type.Literal('concept'), Type.Literal('target'), Type.Literal('performance')]),
    id: Type.Optional(Type.String()), index: Type.Optional(Type.Integer()),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export const RoadmapViewSchema = Type.Object({
  version: Type.Integer({ minimum: 0 }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('proposed'), Type.Literal('failed'), Type.Literal('approved')]),
  // An approved roadmap that went through patches keeps its archive («Archiviati») and earlier target revisions.
  proposal: Type.Union([Type.Object({
    ...RoadmapProposalSchema.properties,
    archivedConcepts: Type.Optional(Type.Array(Type.Object({ concept: RoadmapProposalSchema.properties.concepts.items, targetIds: Type.Array(Type.String()), archivedAt: IsoDateTimeSchema }, { additionalProperties: false }))),
    archivedTargets: Type.Optional(Type.Array(Type.Object({ target: RoadmapProposalSchema.properties.targets.items, archivedAt: IsoDateTimeSchema }, { additionalProperties: false }))),
    targetRevisionHistory: Type.Optional(Type.Array(Type.Object({ target: RoadmapProposalSchema.properties.targets.items, supersededAt: IsoDateTimeSchema, supersededByRevision: Type.String() }, { additionalProperties: false }))),
  }, { additionalProperties: false }), Type.Null()]),
  issues: Type.Array(RoadmapIssueSchema),
  performanceVersion: Type.Integer({ minimum: 0 }),
  failure: Type.Union([Type.String(), Type.Null()]),
  approvedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
}, { additionalProperties: false });
export const GenerateRoadmapRequestSchema = Type.Object({
  commandId: UuidV7Schema, expectedPerformanceVersion: Type.Integer({ minimum: 0 }),
  expectedRoadmapVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  modification: Type.Optional(Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' })),
}, { additionalProperties: false });
export const ApproveRoadmapRequestSchema = Type.Object({
  commandId: UuidV7Schema, expectedVersion: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
const PatchConceptSchema = RoadmapProposalSchema.properties.concepts.items;
const PatchTargetSchema = Type.Omit(RoadmapProposalSchema.properties.targets.items, ['conceptId']);
const PatchPerformanceSchema = RoadmapProposalSchema.properties.performances.items;
export const RoadmapPatchOperationSchema = Type.Union([
  Type.Object({ type: Type.Literal('add_concept'), concept: PatchConceptSchema, targets: Type.Array(PatchTargetSchema) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('remove_concept'), conceptId: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('add_prerequisite'), conceptId: Type.String({ minLength: 1 }), prerequisiteId: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('remove_prerequisite'), conceptId: Type.String({ minLength: 1 }), prerequisiteId: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('split_concept'), conceptId: Type.String({ minLength: 1 }), concepts: Type.Array(PatchConceptSchema), targetAssignments: Type.Array(Type.Object({ targetId: Type.String({ minLength: 1 }), conceptId: Type.String({ minLength: 1 }) }, { additionalProperties: false })) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('merge_concepts'), conceptIds: Type.Array(Type.String({ minLength: 1 })), concept: PatchConceptSchema }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('update_target'), targetId: Type.String({ minLength: 1 }), change: Type.Union([
    Type.Object({ kind: Type.Literal('same_objective'), statement: Type.String({ minLength: 1 }), requiredLevel: Type.Union([Type.Literal(2), Type.Literal(3)]) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('new_objective'), target: PatchTargetSchema }, { additionalProperties: false }),
  ]) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('upsert_performance'), performance: PatchPerformanceSchema }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('remove_performance'), performanceId: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
]);
export const RoadmapPatchOutputSchema = Type.Object({ operations: Type.Array(RoadmapPatchOperationSchema, { minItems: 1 }) }, { additionalProperties: false });
const PatchReferenceRewriteSchema = Type.Object({
  owner: Type.Object({ kind: Type.Union([Type.Literal('concept'), Type.Literal('performance')]), id: Type.String() }, { additionalProperties: false }),
  replacedConceptId: Type.String(), replacementConceptIds: Type.Array(Type.String()),
}, { additionalProperties: false });
const PatchEffectSchema = Type.Union([
  Type.Object({ type: Type.Literal('concept_added'), conceptId: Type.String(), targetIds: Type.Array(Type.String()), targetProgress: Type.Literal('new_targets_without_inherited_evidence') }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('concept_archived'), conceptId: Type.String(), targetIds: Type.Array(Type.String()), evidencePreserved: Type.Literal(true), historicalMilestonesAndAccessesPreserved: Type.Literal(true), removedReferences: Type.Array(PatchReferenceRewriteSchema) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('concepts_split'), sourceConceptId: Type.String(), newConceptIds: Type.Array(Type.String()), targetIds: Type.Array(Type.String()), targetAssignments: Type.Array(Type.Object({ targetId: Type.String(), conceptId: Type.String() }, { additionalProperties: false })), targetProgress: Type.Literal('derived_from_transferred_targets'), rewrittenReferences: Type.Array(PatchReferenceRewriteSchema) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('concepts_merged'), sourceConceptIds: Type.Array(Type.String()), mergedConceptId: Type.String(), targetIds: Type.Array(Type.String()), targetProgress: Type.Literal('derived_from_transferred_targets'), rewrittenReferences: Type.Array(PatchReferenceRewriteSchema) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('prerequisite_changed'), action: Type.Union([Type.Literal('added'), Type.Literal('removed')]), conceptId: Type.String(), prerequisiteId: Type.String() }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('target_revision_created'), targetId: Type.String(), previousRevision: Type.String(), currentRevision: Type.String(), requiresReconfirmation: Type.Literal(true), historicalEvidencePreserved: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('target_replaced'), oldTargetId: Type.String(), newTargetId: Type.String(), archivedAt: IsoDateTimeSchema, inheritedEvidence: Type.Literal(false) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('performance_changed'), action: Type.Union([Type.Literal('added'), Type.Literal('updated'), Type.Literal('removed')]), performanceId: Type.String(), previous: Type.Optional(PatchPerformanceSchema), current: Type.Optional(PatchPerformanceSchema) }, { additionalProperties: false }),
]);
const PatchPreviewSchema = RoadmapViewSchema.properties.proposal.anyOf[0];
export const RequestRoadmapPatchSchema = Type.Object({
  commandId: UuidV7Schema,
  expectedRoadmapVersion: Type.Integer({ minimum: 1 }),
  expectedPatchVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  request: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
}, { additionalProperties: false });
export type RequestRoadmapPatch = Static<typeof RequestRoadmapPatchSchema>;
export const RoadmapPatchViewSchema = Type.Object({
  workId: UuidSchema,
  version: Type.Integer({ minimum: 1 }),
  baseVersion: Type.Integer({ minimum: 1 }),
  previousWorkId: Type.Union([UuidSchema, Type.Null()]),
  request: Type.String(),
  status: Type.Union([Type.Literal('pending'), Type.Literal('proposed'), Type.Literal('failed'), Type.Literal('applied')]),
  operations: Type.Array(RoadmapPatchOperationSchema),
  effects: Type.Array(PatchEffectSchema),
  preview: Type.Union([PatchPreviewSchema, Type.Null()]),
  issues: Type.Array(RoadmapIssueSchema),
  failure: Type.Union([Type.String(), Type.Null()]),
  createdAt: IsoDateTimeSchema,
  completedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
  /** Set once the learner confirmed the whole proposal: the roadmap version it produced and when. */
  appliedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
  appliedRoadmapVersion: Type.Union([Type.Integer({ minimum: 2 }), Type.Null()]),
}, { additionalProperties: false });
/** The single confirmation of a whole patch proposal: identity (workId + version) and the expected roadmap version. */
export const ConfirmRoadmapPatchSchema = Type.Object({
  commandId: UuidV7Schema,
  workId: UuidSchema,
  expectedRoadmapVersion: Type.Integer({ minimum: 1 }),
  expectedPatchVersion: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type ConfirmRoadmapPatch = Static<typeof ConfirmRoadmapPatchSchema>;
export const SetSearchExclusionRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  excludeFromOtherProjectsSearch: Type.Boolean(),
}, { additionalProperties: false });
const PublicTermsSchema = Type.String({ minLength: 1, maxLength: 960 });
export const SetWebSearchRequestSchema = Type.Object({
  commandId: UuidV7Schema, provider: ProjectWebSearchSchema.properties.provider,
  enabled: Type.Boolean(), expectedVersion: Type.Integer({ minimum: 0 }),
  publicTerms: Type.Optional(PublicTermsSchema),
}, { additionalProperties: false });
export type SetWebSearchRequest = Static<typeof SetWebSearchRequestSchema>;
export const SaveCodeWorkspaceRequestSchema = Type.Object({
  commandId: UuidV7Schema, sessionId: UuidSchema, artifactId: UuidSchema,
  expectedVersion: CodeExerciseSchema.properties.version, draft: CodeExerciseSchema.properties.draft,
}, { additionalProperties: false });
export type SaveCodeWorkspaceRequest = Static<typeof SaveCodeWorkspaceRequestSchema>;
export const ApplyRepositoryExclusionsRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  excludedPaths: RepositoryExcludedPathsSchema,
}, { additionalProperties: false });
export type ApplyRepositoryExclusionsRequest = Static<typeof ApplyRepositoryExclusionsRequestSchema>;

export const PrepareExerciseRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  targetId: Type.String({ minLength: 1, pattern: '\\S' }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
}, { additionalProperties: false });
export type PrepareExerciseRequest = Static<typeof PrepareExerciseRequestSchema>;
/** No level: the code chooses it (the next step of the target's ladder for a study exercise, the required level for a test-out). */
export const AdministerExerciseRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  targetId: PrepareExerciseRequestSchema.properties.targetId,
  testOut: Type.Optional(Type.Boolean()),
  study: Type.Optional(PracticeAnchorSchema),
  /** TAUGHT: the learner says they already know the target (the side panel's «Lo so già»): a study exercise starts even if nothing covered it. */
  alreadyKnown: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type AdministerExerciseRequest = Static<typeof AdministerExerciseRequestSchema>;
export const RetireExerciseItemRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  itemId: Type.String({ minLength: 1, maxLength: 200 }),
  /** Required for a manual retirement; the server rejects a blank note with 400. */
  note: Type.String({ maxLength: 2000 }),
}, { additionalProperties: false });
export type RetireExerciseItemRequest = Static<typeof RetireExerciseItemRequestSchema>;
export const RetryItemReplacementRequestSchema = Type.Object({ commandId: UuidV7Schema, workId: UuidSchema }, { additionalProperties: false });
export type RetryItemReplacementRequest = Static<typeof RetryItemReplacementRequestSchema>;
export const ArchiveAttachmentRequestSchema = Type.Object({ commandId: UuidV7Schema, attachmentId: UuidSchema }, { additionalProperties: false });
export type ArchiveAttachmentRequest = Static<typeof ArchiveAttachmentRequestSchema>;
/** What archiving an attachment will do, shown before the confirmation: the pool items that cite it are replaced, the exercise already open is completed on the passages it shows. */
export const AttachmentArchiveImpactSchema = Type.Object({
  attachmentId: UuidSchema,
  name: Type.String({ minLength: 1 }),
  status: Type.Union([Type.Literal('active'), Type.Literal('archived')]),
  /** Pool items citing the file: each is retired as `source_archived` and gets one replacement that never sees the file. */
  replacedExercises: Type.Integer({ minimum: 0 }),
  /** Exercises shown and not yet evaluated that cite the file: they keep the passages they already show, and are evaluated on them. */
  openExercises: Type.Array(UuidSchema),
  /** Days after the archiving in which the file can still be restored; after that it is deleted for good. */
  restoreWindowDays: Type.Integer({ minimum: 1 }),
  /** The warning the confirmation shows, in the interface language. */
  notice: Type.String({ minLength: 1 }),
}, { additionalProperties: false });
export type AttachmentArchiveImpact = Static<typeof AttachmentArchiveImpactSchema>;
export const RestoreAttachmentRequestSchema = Type.Object({ commandId: UuidV7Schema, attachmentId: UuidSchema }, { additionalProperties: false });
export type RestoreAttachmentRequest = Static<typeof RestoreAttachmentRequestSchema>;
export const AttachmentRestoredSchema = Type.Object({
  attachmentId: UuidSchema,
  name: Type.String({ minLength: 1 }),
  restoredAt: IsoDateTimeSchema,
}, { additionalProperties: false });
export const AttachmentDeletedSchema = Type.Object({
  attachmentId: UuidSchema,
  name: Type.String({ minLength: 1 }),
  deletedAt: IsoDateTimeSchema,
}, { additionalProperties: false });
export const AttachmentArchivedSchema = Type.Object({
  attachmentId: UuidSchema,
  name: Type.String({ minLength: 1 }),
  replacedExercises: Type.Integer({ minimum: 0 }),
  openExercises: Type.Array(UuidSchema),
  archivedAt: IsoDateTimeSchema,
}, { additionalProperties: false });
export const ItemRetirementReasonSchema = Type.Union([Type.Literal('revision_changed'), Type.Literal('contested'), Type.Literal('manual'), Type.Literal('source_archived')]);
/** Shown on the preparation that produced a retired item: the item and its evidences stay in the history; `evidenceIds` are the valid ones, the active evidences that remain (a contested one is not among them). */
export const ExerciseItemRetirementViewSchema = Type.Object({
  reason: ItemRetirementReasonSchema,
  note: Type.Union([Type.String(), Type.Null()]),
  retiredAt: IsoDateTimeSchema,
  newRevision: Type.Union([Type.String(), Type.Null()]),
  evidenceIds: Type.Array(UuidSchema),
}, { additionalProperties: false });
export const ExerciseItemRetiredSchema = Type.Object({
  itemId: Type.String({ minLength: 1 }),
  workId: UuidSchema,
  reason: ItemRetirementReasonSchema,
  note: Type.Optional(Type.String()),
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  retiredAt: IsoDateTimeSchema,
  replacementWorkId: Type.Union([UuidSchema, Type.Null()]),
}, { additionalProperties: false });
export const ExercisePreparationViewSchema = Type.Object({
  workId: UuidSchema,
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  status: Type.Union([Type.Literal('pending'), Type.Literal('admitted'), Type.Literal('hold'), Type.Literal('failed')]),
  itemId: Type.Union([Type.String(), Type.Null()]),
  failure: Type.Union([Type.String(), Type.Null()]),
  /** A pending trial that will be delivered to this chat. A background refill has no recipient. */
  pendingSessionId: Type.Optional(UuidSchema),
  /** A pending standalone test-out has no chat and holds study exercises across the project. */
  pendingTestOut: Type.Optional(Type.Literal(true)),
  /** The question can be used for practice only, not for a graded trial. */
  practiceOnly: Type.Optional(Type.Literal(true)),
  /** Present when this preparation replaces a retired item; a held or failed one is a «sostituzione non riuscita» with `failure` as the reason. */
  replacesItemId: Type.Optional(Type.String()),
  /** Present when this is «Riprova generazione» of the failed replacement with this work id. */
  retryOfWorkId: Type.Optional(UuidSchema),
  /** Present when the item this preparation produced was retired. */
  retirement: Type.Optional(ExerciseItemRetirementViewSchema),
  /** Present when this preparation is a pretest probe: only the pretest serves it, and no study readiness counts it. */
  purpose: Type.Optional(Type.Literal('pretest_probe')),
}, { additionalProperties: false });
/**
 * A learner's study request (the panel's «Inizia», a test-out at the required level) that the server refuses on this target × revision ×
 * level: the last preparation of it, which a learner's request started, ended in `hold` or failed (`workId`). Only «Prepara un nuovo
 * esercizio» or a new outcome lifts it. Automatic work that failed or was held never stops a learner's request.
 */
export const PreparationStopViewSchema = Type.Object({
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  workId: UuidSchema,
  tutorTurnId: Type.Optional(UuidSchema),
}, { additionalProperties: false });
export const ExercisePreparationRequestedSchema = Type.Object({
  workId: UuidSchema,
  targetId: Type.String(),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  status: Type.Literal('pending'),
  replacesItemId: Type.Optional(Type.String()),
}, { additionalProperties: false });
/** E18: a target × revision × level whose replacement lineage reached the contestation threshold: «target da rivedere». */
export const TargetReviewSchema = Type.Object({
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  threshold: Type.Integer({ minimum: 1 }),
  /** The contested items of the lineage, oldest first, with the learner's reason when given. Erasing the contested exercise removes its
   * reason and its exercise reference and leaves `supportDeleted`: the stop sign stays. */
  chain: Type.Array(Type.Object({
    itemId: Type.String({ minLength: 1 }), exerciseId: Type.Optional(UuidSchema), reason: Type.Union([Type.String(), Type.Null()]), retiredAt: IsoDateTimeSchema,
    supportDeleted: Type.Optional(Type.Literal(true)),
  }, { additionalProperties: false })),
  markedAt: IsoDateTimeSchema,
}, { additionalProperties: false });
export type TargetReview = Static<typeof TargetReviewSchema>;

const PoolBandSchema = Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('hard')]);
const PoolLevelSchema = Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]);
const NullableRateSchema = Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]);

/** I05: the initial, not calibrated thresholds of the statistical signals, from the instance configuration. */
export const PoolSignalThresholdsViewSchema = Type.Object({
  calibrated: Type.Literal(false),
  minEvidence: Type.Integer({ minimum: 1 }),
  minGapPoints: Type.Number({ minimum: 0, maximum: 100 }),
  minRequestedOpenings: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

/** The reading of one active item against the other active items of its key, always with its sizes. It never retires an item and never changes the selection. */
export const PoolSignalViewSchema = Type.Object({
  evidences: Type.Integer({ minimum: 0 }),
  passes: Type.Integer({ minimum: 0 }),
  passRate: NullableRateSchema,
  peers: Type.Object({ items: Type.Integer({ minimum: 0 }), evidences: Type.Integer({ minimum: 0 }), passes: Type.Integer({ minimum: 0 }), passRate: NullableRateSchema }, { additionalProperties: false }),
  passRateGap: Type.Object({
    status: Type.Union([Type.Literal('flagged'), Type.Literal('below_threshold'), Type.Literal('insufficient_evidence'), Type.Literal('no_peer_evidence')]),
    gapPoints: Type.Union([Type.Number(), Type.Null()]),
  }, { additionalProperties: false }),
  requestedOpenings: Type.Object({ count: Type.Integer({ minimum: 0 }), status: Type.Union([Type.Literal('flagged'), Type.Literal('below_threshold')]) }, { additionalProperties: false }),
  flagged: Type.Boolean(),
}, { additionalProperties: false });

/** The questions the learner asked about an item's text («La domanda non è chiara»): count and texts, for the owner only. */
export const PoolItemClarificationsSchema = Type.Object({
  count: Type.Integer({ minimum: 0 }),
  entries: Type.Array(Type.Object({ exerciseId: UuidSchema, round: Type.Integer({ minimum: 1 }), question: Type.String(), askedAt: IsoDateTimeSchema }, { additionalProperties: false })),
}, { additionalProperties: false });

export const PoolItemDiagnosticSchema = Type.Object({
  itemId: Type.String({ minLength: 1 }),
  workId: UuidSchema,
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: PoolLevelSchema,
  band: Type.Union([PoolBandSchema, Type.Null()]),
  status: Type.Union([Type.Literal('active'), Type.Literal('retired')]),
  /** The item this one replaces, when it is a replacement. */
  replacesItemId: Type.Optional(Type.String()),
  /** The item that replaced this one, once admitted. */
  replacedByItemId: Type.Optional(Type.String()),
  retirement: Type.Optional(Type.Object({ reason: ItemRetirementReasonSchema, note: Type.Union([Type.String(), Type.Null()]), retiredAt: IsoDateTimeSchema, newRevision: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: false })),
  /** The valid, non-contested evidences of the item: those that stay when it is retired. */
  activeEvidenceIds: Type.Array(UuidSchema),
  /** Only for an active item. */
  signal: Type.Optional(PoolSignalViewSchema),
  clarifications: PoolItemClarificationsSchema,
}, { additionalProperties: false });

/** A replacement that was held or failed: no automatic retry, the reason, and whether the explicit «Riprova generazione» was already asked. */
export const FailedReplacementViewSchema = Type.Object({
  workId: UuidSchema,
  replacesItemId: Type.String({ minLength: 1 }),
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: PoolLevelSchema,
  band: Type.Union([PoolBandSchema, Type.Null()]),
  status: Type.Union([Type.Literal('hold'), Type.Literal('failed')]),
  failure: Type.Union([Type.String(), Type.Null()]),
  retryOfWorkId: Type.Optional(UuidSchema),
  retried: Type.Boolean(),
}, { additionalProperties: false });

/** I05: the pool as the tester reads it (view of the owner, enabled and on). Reading it generates nothing. */
export const TesterPoolDiagnosticsViewSchema = Type.Object({
  thresholds: PoolSignalThresholdsViewSchema,
  items: Type.Array(PoolItemDiagnosticSchema),
  failedReplacements: Type.Array(FailedReplacementViewSchema),
  targetReviews: Type.Array(TargetReviewSchema),
}, { additionalProperties: false });
export type TesterPoolDiagnosticsView = Static<typeof TesterPoolDiagnosticsViewSchema>;
export type PoolItemDiagnostic = Static<typeof PoolItemDiagnosticSchema>;
export type PoolSignalView = Static<typeof PoolSignalViewSchema>;
export type FailedReplacementView = Static<typeof FailedReplacementViewSchema>;

const NullableIsoSchema = Type.Union([IsoDateTimeSchema, Type.Null()]);
const OperationalCodeSchema = Type.String({ pattern: '^[a-z][a-z0-9_]*$' });
const NullableCodeSchema = Type.Union([OperationalCodeSchema, Type.Null()]);

export const OperationsLatencyPhaseSchema = Type.Union([
  Type.Literal('tutor_first_token'), Type.Literal('tutor_turn_end'), Type.Literal('evaluation_wait'),
  Type.Literal('roadmap_generation'), Type.Literal('pool_generation'), Type.Literal('queue_wait'),
]);

/** Median and p95 of one wait, in milliseconds, with the size of the sample: observations, never compared with a limit. */
export const OperationsLatencySchema = Type.Object({
  phase: OperationsLatencyPhaseSchema,
  median: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  p95: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  sampleSize: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

/**
 * I22: whether the technical content of a job, turn or evaluation cycle (raw outputs, the Tutor's trace, provider error texts) is still kept. It expires
 * with the technical logs, 90 days after the entry concluded and its last invocation ended; its measurements and every pedagogical fact stay. `none`: a
 * concluded entry that invoked no model, so there is no technical log to keep or to expire.
 */
export const TechnicalDetailsSchema = Type.Union([Type.Literal('available'), Type.Literal('expired'), Type.Literal('none')]);
export type TechnicalDetails = Static<typeof TechnicalDetailsSchema>;

/** One job: a worker execution of a work item, or a Tutor turn (run by the web process, with no worker slot number). */
export const OperationsJobSchema = Type.Object({
  workId: UuidSchema,
  type: OperationalCodeSchema,
  /** 1 for interactive work, -1 for background work. */
  priority: Type.Integer(),
  /** The lane the job held its place in. */
  slot: Type.Union([Type.Literal('interactive'), Type.Literal('background')]),
  /** The worker slot it occupied; null before it got one, and for a Tutor turn. */
  slotNumber: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  /** Provider invocations the job sent, at least 1: a correction, a repetition or a restart is another attempt of the same job. */
  attempt: Type.Integer({ minimum: 1 }),
  queuedAt: NullableIsoSchema,
  startedAt: IsoDateTimeSchema,
  finishedAt: NullableIsoSchema,
  outcome: OperationalCodeSchema,
  interruptionReason: NullableCodeSchema,
  /** I21: the job took a QA simulation of a provider outcome; absent on real work. */
  simulated: Type.Optional(Type.Literal(true)),
  technicalDetails: TechnicalDetailsSchema,
}, { additionalProperties: false });

export const OperationsInvocationSchema = Type.Object({
  providerAttemptId: UuidSchema,
  role: OperationalCodeSchema,
  status: Type.Union([Type.Literal('sending'), Type.Literal('rejected'), Type.Literal('configuration_error'), Type.Literal('failed'), Type.Literal('uncertain'), Type.Literal('received')]),
  unavailability: NullableCodeSchema,
  cause: NullableCodeSchema,
  startedAt: IsoDateTimeSchema,
  durationMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  /** I21: a QA simulation replaced the provider call; absent on real invocations. */
  simulated: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

/** The evaluation cycles of one administration («Riprova valutazione» opens a new one), each with its invocations. */
export const OperationsAdministrationSchema = Type.Object({
  exerciseId: UuidSchema,
  cycles: Type.Array(Type.Object({
    cycleId: UuidSchema,
    status: Type.Union([Type.Literal('active'), Type.Literal('evaluated'), Type.Literal('error')]),
    failureReason: NullableCodeSchema,
    startedAt: IsoDateTimeSchema,
    closedAt: NullableIsoSchema,
    invocations: Type.Array(OperationsInvocationSchema),
    technicalDetails: TechnicalDetailsSchema,
  }, { additionalProperties: false })),
}, { additionalProperties: false });

/** A Tutor turn: its refused responses corrected in the loop, with reason and model, and whether the continuity summary of its session is missing. */
export const OperationsTurnSchema = Type.Object({
  turnId: UuidSchema,
  sessionId: UuidSchema,
  status: OperationalCodeSchema,
  startedAt: IsoDateTimeSchema,
  completedAt: NullableIsoSchema,
  corrections: Type.Array(Type.Object({ providerAttemptId: UuidSchema, reason: OperationalCodeSchema, modelConfigId: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
  /** On the last turn of a session left for another node when its continuity summary could not be written. */
  continuitySummaryMissing: Type.Boolean(),
  /** I21: an invocation of the turn was a QA simulation; absent on real turns. */
  simulated: Type.Optional(Type.Literal(true)),
  technicalDetails: TechnicalDetailsSchema,
}, { additionalProperties: false });

export const OperationsArtifactCheckSchema = Type.Object({
  artifactId: UuidSchema,
  attempt: Type.Integer({ minimum: 1 }),
  type: OperationalCodeSchema,
  dataBytes: Type.Integer({ minimum: 0 }),
  stateCount: Type.Integer({ minimum: 0 }),
  phaseMs: Type.Record(Type.String(), Type.Number({ minimum: 0 })),
  totalMs: Type.Number({ minimum: 0 }),
  outcome: Type.Union([Type.Literal('accepted'), Type.Literal('discarded')]),
  discardRule: NullableCodeSchema,
}, { additionalProperties: false });

export const OperationsArtifactGenerationSchema = Type.Object({
  artifactId: UuidSchema,
  type: OperationalCodeSchema,
  attempts: Type.Integer({ minimum: 0 }),
  tokens: Type.Integer({ minimum: 0 }),
  generatorMs: Type.Integer({ minimum: 0 }),
  /** The generation ended on its final fallback (a textual description) instead of an artifact. */
  fallback: Type.Boolean(),
}, { additionalProperties: false });

/** An interruption of the system: a technical problem, never a grade. */
export const OperationsTechnicalProblemSchema = Type.Object({
  kind: Type.Union([Type.Literal('silence_cap'), Type.Literal('no_content'), Type.Literal('total_duration'), Type.Literal('roadmap_restart'), Type.Literal('roadmap_error'), Type.Literal('import_over_limit')]),
  occurredAt: IsoDateTimeSchema,
  /** The work item, or the Tutor turn, it interrupted. */
  workId: UuidSchema,
  reason: NullableCodeSchema,
  /** I21: caused by a QA simulation; absent on real problems. */
  simulated: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

/** I12: the operations of one project as its owner reads them in the tester view (enabled and on). Metadata only: no answer, message or code. */
export const TesterOperationsViewSchema = Type.Object({
  longestTutorStreak: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  latencies: Type.Array(OperationsLatencySchema),
  providerRejections: Type.Object({ rateLimited: Type.Integer({ minimum: 0 }), quota: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  jobs: Type.Array(OperationsJobSchema),
  administrations: Type.Array(OperationsAdministrationSchema),
  turns: Type.Array(OperationsTurnSchema),
  artifactChecks: Type.Array(OperationsArtifactCheckSchema),
  artifactGenerations: Type.Array(OperationsArtifactGenerationSchema),
  technicalProblems: Type.Array(OperationsTechnicalProblemSchema),
}, { additionalProperties: false });
export type TesterOperationsView = Static<typeof TesterOperationsViewSchema>;
export type OperationsJob = Static<typeof OperationsJobSchema>;
export type OperationsAdministration = Static<typeof OperationsAdministrationSchema>;
export type OperationsTurn = Static<typeof OperationsTurnSchema>;
export type OperationsTechnicalProblem = Static<typeof OperationsTechnicalProblemSchema>;
export type OperationsInvocation = Static<typeof OperationsInvocationSchema>;
export type OperationsLatency = Static<typeof OperationsLatencySchema>;

const DashboardCount = Type.Integer({ minimum: 0 });
const DashboardNode = { node: Type.Union([Type.String(), Type.Null()]), nodeId: Type.Union([Type.String(), Type.Null()]) };

/**
 * `GET /api/account/dashboard[?projectId]` (I11): the learner's own dashboard (Esperienza, Reviewer, Affidabilità, Prestazioni e costi) over all of the
 * account's projects or one of them. Every list holds the most recent cases only; `limits.reached` says which cap was reached. No Elo, no prediction,
 * no technical trace and no text of the learner or of a provider.
 */
export const PersonalDashboardViewSchema = Type.Object({
  projects: Type.Array(Type.Object({ projectId: Type.String(), topic: Type.String(), archived: Type.Boolean() }, { additionalProperties: false })),
  realSample: Type.Boolean(),
  limits: Type.Object({
    listEntries: DashboardCount,
    samplesPerPhase: DashboardCount,
    callsPerProject: DashboardCount,
    reached: Type.Object({
      unresolvedErrors: Type.Boolean(),
      suspendedContents: Type.Boolean(),
      artifacts: Type.Boolean(),
      codeReferences: Type.Boolean(),
      calls: Type.Boolean(),
      phases: Type.Object({
        tutor_first_token: Type.Boolean(), tutor_turn_end: Type.Boolean(), evaluation_wait: Type.Boolean(),
        roadmap_generation: Type.Boolean(), pool_generation: Type.Boolean(), queue_wait: Type.Boolean(),
      }, { additionalProperties: false }),
    }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  experience: Type.Object({
    perceivedDifficulty: Type.Object({
      easy: DashboardCount, effortful: DashboardCount, very_hard: DashboardCount, skipped: DashboardCount, uncertain: DashboardCount, sampleSize: DashboardCount,
    }, { additionalProperties: false }),
    interruptions: DashboardCount,
    continueRequests: DashboardCount,
    feedback: Type.Object({ rephrase: DashboardCount, reports: DashboardCount }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  reviewer: Type.Object({
    outcomes: Type.Object({ pass: DashboardCount, partial: DashboardCount, fail: DashboardCount }, { additionalProperties: false }),
    contested: DashboardCount,
    reviewerErrors: DashboardCount,
    technicalFailures: DashboardCount,
  }, { additionalProperties: false }),
  reliability: Type.Object({
    unresolvedErrors: Type.Array(Type.Object({
      projectId: Type.String(),
      exerciseId: Type.String(),
      kind: Type.Union([Type.Literal('reviewer_error'), Type.Literal('technical'), Type.Literal('invalid_item')]),
      ...DashboardNode,
    }, { additionalProperties: false })),
    suspendedContents: Type.Array(Type.Object({
      projectId: Type.String(),
      itemId: Type.String(),
      reason: Type.String(),
      retiredAt: Type.String(),
      replacement: Type.Union([Type.Literal('pending'), Type.Literal('failed'), Type.Literal('none')]),
      node: DashboardNode.node,
    }, { additionalProperties: false })),
    artifacts: Type.Array(Type.Object({
      projectId: Type.String(),
      artifactId: Type.String(),
      type: Type.String(),
      validity: Type.Union([
        Type.Literal('valid'), Type.Literal('pending'), Type.Literal('not_prepared'), Type.Literal('reported'), Type.Literal('broken'), Type.Literal('retired'),
      ]),
      summary: Type.Union([Type.String(), Type.Null()]),
      ...DashboardNode,
    }, { additionalProperties: false })),
    codeReferences: Type.Array(Type.Object({
      projectId: Type.String(),
      reference: Type.String(),
      validity: Type.Union([Type.Literal('valid'), Type.Literal('moved'), Type.Literal('renamed'), Type.Literal('changed'), Type.Literal('deleted')]),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  performance: Type.Object({ latencies: Type.Array(OperationsLatencySchema), costs: CostTotalsSchema }, { additionalProperties: false }),
}, { additionalProperties: false });
export type PersonalDashboardView = Static<typeof PersonalDashboardViewSchema>;

/** I21: one step of a Tutor invocation in the turn trace, redacted on the server; texts never carry a secret, a solution before the answer, an answer or repository code. */
export const TutorTraceStepSchema = Type.Object({
  kind: Type.Union([Type.Literal('prompt'), Type.Literal('tool_call'), Type.Literal('rejected_arguments'), Type.Literal('code_block'), Type.Literal('correction'), Type.Literal('raw_output')]),
  providerAttemptId: UuidSchema,
  /** The invocation of the turn the step belongs to, from 1. */
  attempt: Type.Integer({ minimum: 1 }),
  /** The tool the model called (`tool_call`) or whose call the code refused (`rejected_arguments`, `code_block`). */
  tool: Type.Optional(Type.String({ minLength: 1 })),
  /** The local tool outcome or code of the refusal, block or correction. */
  reason: Type.Optional(Type.String({ minLength: 1 })),
  text: Type.Optional(Type.String()),
  /** The credential the invocation used: its kind, last four characters and link date only. */
  credential: Type.Optional(Type.Object({ kind: Type.String({ minLength: 1 }), last4: Type.String({ maxLength: 4 }), linkedAt: IsoDateTimeSchema }, { additionalProperties: false })),
  /** A QA simulation replaced the provider call of this invocation. */
  simulated: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

/** I21: the trace of the Tutor's turns of one session, for the owner with the tester view enabled and on. A technical log: `expired` once its 90 days passed. */
export const TutorTraceSchema = Type.Object({
  projectId: UuidSchema,
  sessionId: UuidSchema,
  /** Some turns of the session lost their trace to the technical retention; they are not listed. */
  expired: Type.Boolean(),
  turns: Type.Array(Type.Object({
    turnId: UuidSchema,
    status: OperationalCodeSchema,
    startedAt: IsoDateTimeSchema,
    completedAt: NullableIsoSchema,
    /** I23: the model configuration and the prompt revision of the turn's invocations (the report of the simulated learners names them). */
    modelConfigId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    promptVersion: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    steps: Type.Array(TutorTraceStepSchema),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type TutorTrace = Static<typeof TutorTraceSchema>;
export type TutorTraceStep = Static<typeof TutorTraceStepSchema>;

export const PROVIDER_SIMULATION_OUTCOMES = ['provider_failure', 'timeout', 'quota_exhausted'] as const;
export type ProviderSimulationOutcome = typeof PROVIDER_SIMULATION_OUTCOMES[number];

/** I21: a QA simulation of a provider outcome, on a test account only (owner, tester view enabled and on). */
export const SimulateProviderOutcomeRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  projectId: UuidSchema,
  role: Type.Union([Type.Literal('tutor'), Type.Literal('reviewer')]),
  outcome: Type.Union(PROVIDER_SIMULATION_OUTCOMES.map((outcome) => Type.Literal(outcome))),
}, { additionalProperties: false });
export type SimulateProviderOutcomeRequest = Static<typeof SimulateProviderOutcomeRequestSchema>;

/** The receipt: the simulation is armed for the next `invocations` invocations of the role in the project, then everything is real again. */
export const ProviderSimulationReceiptSchema = Type.Object({
  status: Type.Literal('accepted'),
  commandId: UuidV7Schema,
  simulationId: UuidSchema,
  outcome: Type.Union(PROVIDER_SIMULATION_OUTCOMES.map((outcome) => Type.Literal(outcome))),
  scope: Type.Object({
    projectId: UuidSchema,
    role: Type.Union([Type.Literal('tutor'), Type.Literal('reviewer')]),
    invocations: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false }),
  /** I21: an armed simulation that no invocation took by then is disarmed. */
  expiresAt: Type.String({ format: 'date-time' }),
}, { additionalProperties: false });
export type ProviderSimulationReceipt = Static<typeof ProviderSimulationReceiptSchema>;

/** I21: the simulations armed in a project (not expired, not cancelled, not used up), with what is left of each. */
export const ArmedProviderSimulationsSchema = Type.Object({
  armed: Type.Array(Type.Object({
    simulationId: UuidSchema,
    role: Type.Union([Type.Literal('tutor'), Type.Literal('reviewer')]),
    outcome: Type.Union(PROVIDER_SIMULATION_OUTCOMES.map((outcome) => Type.Literal(outcome))),
    remaining: Type.Integer({ minimum: 1 }),
    expiresAt: Type.String({ format: 'date-time' }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type ArmedProviderSimulations = Static<typeof ArmedProviderSimulationsSchema>;

/** I23: the most days one advance of the test clock moves, and the most its offset reaches. */
export const TEST_CLOCK_MAX_ADVANCE_DAYS = 400;
export const TEST_CLOCK_MAX_OFFSET_DAYS = 3650;

/** I23: advances the clock of the calling test account (owner, tester view enabled and on) by whole days; never another account's. */
export const AdvanceTestClockRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  days: Type.Integer({ minimum: 1, maximum: TEST_CLOCK_MAX_ADVANCE_DAYS }),
}, { additionalProperties: false });
export type AdvanceTestClockRequest = Static<typeof AdvanceTestClockRequestSchema>;

/** I23: the test account's clock: the offset from the instance clock in days and the time it gives the account's learning. */
export const TestClockSchema = Type.Object({
  offsetDays: Type.Integer({ minimum: 0 }),
  now: Type.String({ format: 'date-time' }),
}, { additionalProperties: false });
export type TestClock = Static<typeof TestClockSchema>;

/** I23: what the instance recorded as spent for the test account's learning (all roles), and how many invocations had no known cost. */
export const TestSpendSchema = Type.Object({
  spentUsd: Type.Number({ minimum: 0 }),
  invocations: Type.Integer({ minimum: 0 }),
  unknownCostInvocations: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type TestSpend = Static<typeof TestSpendSchema>;

export const TestClockReceiptSchema = Type.Object({
  status: Type.Literal('advanced'),
  commandId: UuidV7Schema,
  days: Type.Integer({ minimum: 1 }),
  offsetDays: Type.Integer({ minimum: 0 }),
  now: Type.String({ format: 'date-time' }),
}, { additionalProperties: false });
export type TestClockReceipt = Static<typeof TestClockReceiptSchema>;

/** I23: what a reset of a test project removes, in the receipt's words (the exercise items already admitted to the pool stay). */
export const TEST_PROJECT_RESET_REMOVED = [
  'exercises', 'evidences', 'evaluations', 'sessions', 'conversation', 'memory', 'review_plans', 'elo', 'artifacts', 'open_jobs', 'simulations',
  'reference_cases', 'test_out', 'pretest', 'summaries',
] as const;
export type TestProjectResetRemoved = typeof TEST_PROJECT_RESET_REMOVED[number];

export const ResetTestProjectRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  projectId: UuidSchema,
}, { additionalProperties: false });
export type ResetTestProjectRequest = Static<typeof ResetTestProjectRequestSchema>;

/**
 * I23: the receipt of a reset: the data of the project removed, the state it is back to (the approved roadmap, with its goal and
 * performances, as right after the approval), and what it kept.
 */
export const TestProjectResetReceiptSchema = Type.Object({
  status: Type.Literal('reset'),
  commandId: UuidV7Schema,
  projectId: UuidSchema,
  /** The categories that had something to remove, in the order of `TEST_PROJECT_RESET_REMOVED`. */
  removed: Type.Array(Type.Union(TEST_PROJECT_RESET_REMOVED.map((entry) => Type.Literal(entry)))),
  /** Rows removed per category of `TEST_PROJECT_RESET_REMOVED` (zero included). */
  removedCounts: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
  /** Provider attempts of the removed learning kept, detached, as the instance's record of real spending. */
  providerAttemptsKept: Type.Integer({ minimum: 0 }),
  kept: Type.Array(Type.String()),
  initialState: Type.Literal('roadmap_approved'),
  roadmapVersion: Type.Integer({ minimum: 1 }),
  resetAt: Type.String({ format: 'date-time' }),
}, { additionalProperties: false });
export type TestProjectResetReceipt = Static<typeof TestProjectResetReceiptSchema>;

// Only the first offer can be started without a predecessor. A restart refers to the skip or run the learner saw.
export const ChoosePretestRequestSchema = Type.Union([
  Type.Object({ commandId: UuidV7Schema, choice: Type.Literal('skip') }, { additionalProperties: false }),
  Type.Object({ commandId: UuidV7Schema, choice: Type.Literal('start'), restartAfter: Type.Optional(Type.Union([Type.Literal('skip'), UuidSchema])) }, { additionalProperties: false }),
  Type.Object({ commandId: UuidV7Schema, choice: Type.Literal('next'), runId: UuidSchema, afterExerciseId: Type.Union([UuidSchema, Type.Null()]) }, { additionalProperties: false }),
]);
export type ChoosePretestRequest = Static<typeof ChoosePretestRequestSchema>;
export const StopPretestRequestSchema = Type.Object({ commandId: UuidV7Schema, runId: UuidSchema }, { additionalProperties: false });
export type StopPretestRequest = Static<typeof StopPretestRequestSchema>;
export const RequestTestOutRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  conceptId: Type.String({ minLength: 1, pattern: '\\S' }),
  next: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type RequestTestOutRequest = Static<typeof RequestTestOutRequestSchema>;

const PretestStatusSchema = Type.Union([Type.Literal('verified_l2'), Type.Literal('presumed_known'), Type.Literal('needs_check'), Type.Literal('unassessed')]);
const PretestSupportResponseSchema = Type.Object({
  evidenceId: Type.String(), targetId: Type.String(), targetRevision: Type.String(), response: Type.String(),
  verdict: Type.String(), occurredAt: IsoDateTimeSchema,
  /** The exercise that produced the observation and whether it was the pretest or a later direct check. */
  administrationId: Type.Optional(Type.String()), source: Type.Optional(Type.Union([Type.Literal('pretest'), Type.Literal('exercise')])),
  followUp: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export const PretestOrientationSchema = Type.Object({
  id: Type.String(),
  conceptId: Type.String(),
  origin: Type.Union([Type.Literal('direct'), Type.Literal('inferred')]),
  status: PretestStatusSchema,
  roadmapVersion: Type.String(),
  targetRevisions: Type.Array(Type.Object({ targetId: Type.String(), revision: Type.String() }, { additionalProperties: false })),
  supportEvidenceIds: Type.Array(Type.String()),
  supportOrientationIds: Type.Array(Type.String()),
  supportResponses: Type.Array(PretestSupportResponseSchema),
  /** Earlier observations a newer direct check of the same target and revision superseded: still readable, no longer support. */
  supersededResponses: Type.Optional(Type.Array(PretestSupportResponseSchema)),
  occurredAt: IsoDateTimeSchema,
}, { additionalProperties: false });
export const PretestViewSchema = Type.Object({
  status: Type.Union([Type.Literal('offered'), Type.Literal('skipped'), Type.Literal('running'), Type.Literal('concluded')]),
  offer: Type.Object({
    message: Type.String(),
    actions: Type.Tuple([Type.Literal('Inizia'), Type.Literal('Salta, scelgo io')]),
    at: IsoDateTimeSchema,
  }, { additionalProperties: false }),
  choice: Type.Union([Type.Literal('start'), Type.Literal('skip'), Type.Null()]),
  runId: Type.Union([UuidSchema, Type.Null()]),
  /** Upper bound for the run, including follow-up questions on the basics, never above 15. */
  limit: Type.Integer({ minimum: 0, maximum: 15 }),
  answered: Type.Integer({ minimum: 0 }),
  currentExerciseId: Type.Union([UuidSchema, Type.Null()]),
  currentTargetId: Type.Union([Type.String(), Type.Null()]),
  preparing: Type.Boolean(),
  conclusionReason: Type.Union([Type.Literal('exhausted'), Type.Literal('limit'), Type.Literal('stopped'), Type.Null()]),
  classifications: Type.Record(Type.String(), PretestStatusSchema),
  orientations: Type.Array(PretestOrientationSchema),
  proposal: Type.Union([Type.Object({ conceptId: Type.String(), reason: Type.String() }, { additionalProperties: false }), Type.Null()]),
  selectedConceptId: Type.Union([Type.String(), Type.Null()]),
  explainAgain: Type.Union([ExplainAgainOfferSchema, Type.Null()]),
}, { additionalProperties: false });
export type PretestView = Static<typeof PretestViewSchema>;
export const TestOutViewSchema = Type.Object({
  runId: UuidSchema,
  conceptId: Type.String(),
  status: Type.Union([Type.Literal('running'), Type.Literal('concluded')]),
  conclusionReason: Type.Union([Type.Literal('exhausted'), Type.Literal('limit'), Type.Literal('stopped'), Type.Null()]),
  currentExerciseId: Type.Union([UuidSchema, Type.Null()]),
  preparing: Type.Boolean(),
  targets: Type.Array(Type.Object({
    targetId: Type.String(), targetRevision: Type.String(), requiredLevel: Type.Union([Type.Literal(2), Type.Literal(3)]),
    exerciseId: Type.Union([UuidSchema, Type.Null()]),
    // `excluded`: the trial's result does not count, given after a clarification or contested (LEARNQA).
    outcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail'), Type.Literal('excluded'), Type.Null()]),
  }, { additionalProperties: false })),
  explainAgain: Type.Union([ExplainAgainOfferSchema, Type.Null()]),
}, { additionalProperties: false });
export type TestOutView = Static<typeof TestOutViewSchema>;

/** A text file sent with a message. Validity and limits are decided by the server, which names file and reason on refusal. */
export const AttachmentUploadSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 255 }),
  contentBase64: Type.String({ pattern: '^[A-Za-z0-9+/]*={0,2}$' }),
}, { additionalProperties: false });
/**
 * The message the composer's «Chiedi un esercizio» sends (TAUGHT). D27: it asks for an exercise, it answers no question of the Tutor, so
 * it never turns a question into coverage.
 */
export const EXERCISE_REQUEST_MESSAGE = 'Vorrei fare un esercizio.';
export const SOCRATIC_NODE_MESSAGE = 'Spiegami il concetto attuale.';

const TutorTopicSchema = Type.String({
  minLength: 1, maxLength: 200,
  pattern: String.raw`^(?!\s)(?!.*\s$)(?:[^\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]|[\ud800-\udbff][\udc00-\udfff])+$`,
});
export function isTutorTopic(value: string) {
  return Value.Check(TutorTopicSchema, value);
}
export const CriticFocusSchema = Type.Union([
  Type.Literal('criterio'), Type.Literal('confronto'), Type.Literal('dato'),
  Type.Literal('nesso'), Type.Literal('termine'), Type.Literal('limite'),
]);
export type CriticFocus = Static<typeof CriticFocusSchema>;
export function isCriticFocus(value: unknown): value is CriticFocus {
  return Value.Check(CriticFocusSchema, value);
}
const CriticMoveSchema = Type.Union([
  ...CriticFocusSchema.anyOf, Type.Literal('invito'), Type.Literal('riformula'), Type.Literal('motivata'), Type.Literal('aperta'),
]);
export type CriticMove = Static<typeof CriticMoveSchema>;
export const TeachBackStrategySchema = Type.Union([Type.Literal('spiega'), Type.Literal('critico'), Type.Literal('allievo')]);
export type TeachBackStrategy = Static<typeof TeachBackStrategySchema>;
const TeachBackChoiceSchema = Type.Object({
  topic: Type.Optional(TutorTopicSchema),
  strategy: Type.Optional(TeachBackStrategySchema),
}, { additionalProperties: false });
export type TeachBackChoice = Static<typeof TeachBackChoiceSchema>;
const SocraticChoiceSchema = Type.Object({
  strategy: Type.Literal('socratic'),
  point: Type.Union([
    Type.Literal('node'), Type.Literal('topic'),
    Type.Object({ questionEntryId: UuidSchema }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });
export type IsolatedTutorChoice = TeachBackChoice | Static<typeof SocraticChoiceSchema>;
const teachBackAnchor = { conceptId: Type.String({ minLength: 1 }), afterTurnId: UuidSchema };
const TeachBackRequestSchema = Type.Union([
  Type.Object({
    ...teachBackAnchor, topic: Type.Optional(TutorTopicSchema),
    strategy: Type.Optional(Type.Union([Type.Literal('spiega'), Type.Literal('allievo')])),
    /** The notebook passage the explanation recalls: the server quotes it from its own copy and links it to the learner's message. */
    reference: Type.Optional(NotebookPassageSchema),
  }, { additionalProperties: false }),
  Type.Object({
    ...teachBackAnchor, strategy: Type.Literal('critico'), critic: Type.Union([Type.Literal('choice'), Type.Literal('answer')]),
  }, { additionalProperties: false }),
  Type.Object({ ...teachBackAnchor, ...SocraticChoiceSchema.properties }, { additionalProperties: false }),
]);
export type TeachBackRequest = Static<typeof TeachBackRequestSchema>;
const TeachBackEntrySchema = Type.Union([
  Type.Object({ ...TeachBackChoiceSchema.properties, choiceEntryId: Type.Optional(UuidSchema) }, { additionalProperties: false }),
  Type.Object({ entryId: UuidSchema, role: TeachBackStrategySchema }, { additionalProperties: false }),
  Type.Object({ entryId: UuidSchema, role: Type.Literal('critico'), move: CriticMoveSchema, turnId: UuidSchema }, { additionalProperties: false }),
  SocraticChoiceSchema,
  Type.Object({
    entryId: UuidSchema, role: Type.Literal('socratic'), conceptId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    questionSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  }, { additionalProperties: false }),
]);

export const SendTutorMessageRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  sessionId: UuidSchema,
  expectedActivationVersion: Type.Integer({ minimum: 1 }),
  text: Type.String({ minLength: 1, maxLength: 10000, pattern: '\\S' }),
  teachBack: Type.Optional(TeachBackRequestSchema),
  attachments: Type.Optional(Type.Array(AttachmentUploadSchema)),
  passage: Type.Optional(NotebookPassageSchema),
  /** The offer chosen with «Spiegami di nuovo questo»: the Tutor answers this message with an explanation only. */
  explainAgain: Type.Optional(ExplainAgainOfferSchema),
  /** A citation identifies the question. It is not a verdict on the message. */
  replyToEntryId: Type.Optional(UuidSchema),
  /** The learner pressed an option. The server checks its text against this question's options. */
  selectedOption: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
/**
 * Identity of anything that comes from an attachment. The original file has `derivation: 'original'`;
 * quoted passages and other pedagogical derivatives keep the same `attachmentId` and `digest` with their own
 * derivation, so archive, deletion and erase can act on the source without rewriting history.
 */
export const AttachmentSourceRefSchema = Type.Object({
  sourceKind: Type.Literal('attachment'),
  attachmentId: UuidSchema,
  digest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  derivation: Type.Union([Type.Literal('original'), Type.Literal('quoted_passage'), Type.Literal('derivative')]),
}, { additionalProperties: false });
export const AttachmentViewSchema = Type.Object({
  attachmentId: UuidSchema,
  name: Type.String({ minLength: 1 }),
  logicalPath: Type.String({ minLength: 1 }),
  status: Type.Union([Type.Literal('active'), Type.Literal('archived'), Type.Literal('deleted')]),
  byteSize: Type.Integer({ minimum: 0 }),
  sentAt: IsoDateTimeSchema,
  messageEntryId: UuidSchema,
  /** Absent once the attachment is deleted: nothing is left to point at. */
  source: Type.Optional(AttachmentSourceRefSchema),
  /** Present while the original exists: `GET` returns the exact bytes, as exportable data. */
  contentUrl: Type.Optional(Type.String({ minLength: 1 })),
  /** Archived attachments only: when it was archived and the last instant «Ripristina» is accepted. */
  archivedAt: Type.Optional(IsoDateTimeSchema),
  restorableUntil: Type.Optional(IsoDateTimeSchema),
  /** Deleted attachments only: when the content was erased for good. Only id, name and dates are left. */
  deletedAt: Type.Optional(IsoDateTimeSchema),
}, { additionalProperties: false });
export type AttachmentUpload = Static<typeof AttachmentUploadSchema>;
export type AttachmentSourceRef = Static<typeof AttachmentSourceRefSchema>;
export type AttachmentView = Static<typeof AttachmentViewSchema>;
export const StartTutorRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  sessionId: UuidSchema,
  // 0: a preparation conversation (TUTORPREP) retries and stops its turns before any node is opened.
  expectedActivationVersion: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type StartTutorRequest = Static<typeof StartTutorRequestSchema>;
export const OpenTutorRequestSchema = Type.Object({
  ...StartTutorRequestSchema.properties,
  activity: Type.Optional(StudyActivitySchema),
}, { additionalProperties: false });
export type OpenTutorRequest = Static<typeof OpenTutorRequestSchema>;
export const RetryTutorRequestSchema = Type.Object({
  ...StartTutorRequestSchema.properties,
  // A retry from a visible failure must identify it. Without a target the request concerns the current turn.
  failedTurnId: Type.Optional(UuidSchema),
}, { additionalProperties: false });
export type RetryTutorRequest = Static<typeof RetryTutorRequestSchema>;
export const StopTutorRequestSchema = Type.Object({
  ...StartTutorRequestSchema.properties,
  turnId: UuidSchema,
}, { additionalProperties: false });
export const StopTutorReceiptSchema = Type.Object({
  ...CompletedReceiptSchema.properties,
  result: Type.Union([Type.Literal('risposta interrotta: fermata da te'), Type.Literal('turno già concluso')]),
}, { additionalProperties: false });
export type StopTutorRequest = Static<typeof StopTutorRequestSchema>;
export type StopTutorReceipt = Static<typeof StopTutorReceiptSchema>;
/** The code form requires an imported repository copy. */
export const RephraseChoiceSchema = Type.Union([Type.Literal('shorter'), Type.Literal('example'), Type.Literal('diagram'), Type.Literal('detailed'), Type.Literal('contrast'), Type.Literal('challenge'), Type.Literal('simplify'), Type.Literal('code')]);
export type RephraseChoice = Static<typeof RephraseChoiceSchema>;
/** ↻ under a Tutor message: the choice is a learner message linked to `entryId`; the answer is appended at the end. */
export const RephraseTutorEntryRequestSchema = Type.Object({
  ...StartTutorRequestSchema.properties,
  entryId: UuidSchema,
  choice: RephraseChoiceSchema,
  topic: Type.Optional(TutorTopicSchema),
  guided: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type RephraseTutorEntryRequest = Static<typeof RephraseTutorEntryRequestSchema>;
export const RevealExampleRequestSchema = Type.Object({
  ...StartTutorRequestSchema.properties,
  entryId: UuidSchema,
  part: Type.Union([Type.Literal('completion'), Type.Literal('independent'), Type.Literal('contrast'), Type.Literal('challenge')]),
}, { additionalProperties: false });
export type RevealExampleRequest = Static<typeof RevealExampleRequestSchema>;
/** Control values of an interactive chart: the learner's slider positions and menu choices. */
export const ChartControlValuesSchema = Type.Record(Type.String({ minLength: 1, maxLength: 100 }), Type.Union([Type.Number(), Type.String({ maxLength: 200 }), Type.Boolean()]), { minProperties: 1, maxProperties: 3 });
const ArtifactControlValuesSchema = Type.Union([
  ChartControlValuesSchema,
  Type.Record(Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_-]{0,47}$' }), Type.Union([Type.Number(), Type.String({ maxLength: 160 }), Type.Boolean()]),
    { minProperties: 1, maxProperties: 16, additionalProperties: false }),
]);
const GeneratedArtifactType = Type.Union([Type.Literal('diagram'), Type.Literal('chart'), Type.Literal('interactive_chart'), Type.Literal('interactive'), Type.Literal('animation')]);
export const ArtifactReportReasonSchema = Type.Union([Type.Literal('wrong'), Type.Literal('not_working')]);
export type ArtifactReportReason = Static<typeof ArtifactReportReasonSchema>;
const ArtifactOutcomeInput = { commandId: UuidV7Schema, artifactId: UuidSchema, version: Type.Integer({ minimum: 1 }) };

/** Future Quality telemetry may copy counts, never a report's optional pedagogical text. */
export const ArtifactReportCountsSchema = Type.Object({
  wrong: Type.Integer({ minimum: 0 }),
  notWorking: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const RecordArtifactInteractionRequestSchema = Type.Union([
  Type.Object({
    commandId: UuidV7Schema,
    artifactId: UuidSchema,
    /** The chat displaying the block, not necessarily its original chat. */
    sessionId: UuidSchema,
    /** The step reached, counted from 1. */
    step: Type.Integer({ minimum: 1, maximum: 8 }),
  }, { additionalProperties: false }),
  Type.Object({
    commandId: UuidV7Schema,
    artifactId: UuidSchema,
    /** A chart's complete control set or the last states of a simulation, checked against its stored type. */
    values: ArtifactControlValuesSchema,
    /** Both required for a lab: delayed updates belong to the presentation that produced them. Zero means no choices in this session, even after a display event. */
    sessionId: Type.Optional(UuidSchema),
    expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  }, { additionalProperties: false }),
  Type.Object({
    commandId: UuidV7Schema,
    artifactId: UuidSchema,
    sessionId: UuidSchema,
    /** The option chosen in a prediction, counted from 1. The first confirmed choice is final. */
    choice: Type.Integer({ minimum: 1, maximum: 5 }),
  }, { additionalProperties: false }),
  Type.Object({ ...ArtifactOutcomeInput, kind: Type.Literal('displayed'), sessionId: Type.Optional(UuidSchema) }, { additionalProperties: false }),
  Type.Object({ ...ArtifactOutcomeInput, kind: Type.Literal('browser_failure') }, { additionalProperties: false }),
  Type.Object({ ...ArtifactOutcomeInput, kind: Type.Literal('report'),
    value: Type.Object({ reason: ArtifactReportReasonSchema, text: Type.Optional(Type.String({ maxLength: 2_000 })) }, { additionalProperties: false }),
  }, { additionalProperties: false }),
]);
export const RecordArtifactInteractionReceiptSchema = Type.Object({
  ...CompletedReceiptSchema.properties,
  step: Type.Optional(Type.Integer({ minimum: 1 })),
  choice: Type.Optional(Type.Integer({ minimum: 1 })),
  values: Type.Optional(ArtifactControlValuesSchema),
  message: Type.Optional(Type.String()),
  /** Version of the `ArtifactEvent` that now holds the artifact state. */
  version: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type RecordArtifactInteractionRequest = Static<typeof RecordArtifactInteractionRequestSchema>;
export type RecordArtifactInteractionReceipt = Static<typeof RecordArtifactInteractionReceiptSchema>;

/** A repository citation names its snapshot; an attachment citation names the attachment and the digest it was verified against. */
export const CodeCitationSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  snapshotId: Type.Optional(UuidSchema),
  source: Type.Optional(AttachmentSourceRefSchema),
  kind: Type.Union([Type.Literal('file'), Type.Literal('directory')]),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  content: Type.Optional(Type.String()),
  targetPath: Type.Optional(Type.String()),
}, { additionalProperties: false });
export type CodeCitation = Static<typeof CodeCitationSchema>;
export const ChartControlSchema = Type.Union([
  Type.Object({ kind: Type.Literal('slider'), name: Type.String(), min: Type.Number(), max: Type.Number(), step: Type.Number(), initial: Type.Number() }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('menu'), name: Type.String(), options: Type.Array(Type.Union([Type.Number(), Type.String(), Type.Boolean()])), initial: Type.Union([Type.Number(), Type.String(), Type.Boolean()]) }, { additionalProperties: false }),
]);
export type ChartControlView = Static<typeof ChartControlSchema>;
export const ArtifactDataSourceSchema = Type.Object({
  url: Type.String(),
  retrievedAt: IsoDateTimeSchema,
  label: Type.String(),
}, { additionalProperties: false });
export const StaticArtifactSchema = Type.Object({
  libraryCopy: Type.Optional(Type.Literal(true)),
  artifactId: UuidSchema,
  type: GeneratedArtifactType,
  status: Type.Union([Type.Literal('pending'), Type.Literal('ready'), Type.Literal('fallback'), Type.Literal('retired'), Type.Literal('broken'), Type.Literal('reported')]),
  artifactVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  replacesArtifactId: Type.Optional(UuidSchema),
  source: Type.Optional(Type.String()),
  svg: Type.Optional(Type.String()),
  semanticSummary: Type.Optional(Type.String()),
  note: Type.String(),
  citations: Type.Optional(Type.Array(CodeCitationSchema)),
  /** Interactive charts: the sliders and menus that passed the checks. */
  controls: Type.Optional(Type.Array(ChartControlSchema)),
  /** Interactive charts: states of the deterministic sample that the chart passed. */
  sampledStates: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Latest confirmed values and event version in this presentation session. */
  values: Type.Optional(ArtifactControlValuesSchema),
  version: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Browser-only. A successful opening says nothing about an answer or the time spent watching. */
  labSessionId: Type.Optional(UuidSchema),
  labOpened: Type.Optional(Type.Boolean()),
  /** Charts whose data the worker downloaded from `dataSource`: address and day of the copy shown, «Dati del … · Fonte». */
  dataSource: Type.Optional(ArtifactDataSourceSchema),
  /** The latest «Aggiorna dati»: `running` until the worker has published or refused the new version. */
  refresh: Type.Optional(Type.Object({
    workId: UuidSchema,
    status: Type.Union([Type.Literal('running'), Type.Literal('updated'), Type.Literal('up_to_date'), Type.Literal('failed')]),
    message: Type.Union([Type.String(), Type.Null()]),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type StaticArtifact = Static<typeof StaticArtifactSchema>;
/** «Aggiorna dati»: an asynchronous command whose receipt is `accepted`, never an outcome. */
export const RefreshArtifactDataRequestSchema = Type.Object({ commandId: UuidV7Schema, artifactId: UuidSchema }, { additionalProperties: false });
export type RefreshArtifactDataRequest = Static<typeof RefreshArtifactDataRequestSchema>;
/** One immutable version of a static artifact: the current one or one that «Aggiorna dati» replaced. */
export const ArtifactVersionSchema = Type.Object({
  artifactId: UuidSchema,
  artifactVersion: Type.Integer({ minimum: 1 }),
  type: GeneratedArtifactType,
  source: Type.String(),
  svg: Type.String(),
  semanticSummary: Type.String(),
  controls: Type.Optional(Type.Array(ChartControlSchema)),
  sampledStates: Type.Optional(Type.Integer({ minimum: 1 })),
  dataSource: Type.Optional(ArtifactDataSourceSchema),
}, { additionalProperties: false });
export type ArtifactVersion = Static<typeof ArtifactVersionSchema>;
/** A Mentat component whose contents the Tutor wrote; the description is composed by code. */
export const TutorBlockSchema = Type.Union([
  // Starter files, tests and learner changes are fetched on demand. A conversation fact carries only the invitation.
  Type.Object({
    artifactId: UuidSchema, sessionId: UuidSchema, type: Type.Literal('coding'),
    status: Type.Union([Type.Literal('ready'), Type.Literal('reported')]), artifactVersion: Type.Integer({ minimum: 1 }),
    objective: Type.String(), stageCount: Type.Integer({ minimum: 1, maximum: 8 }), semanticSummary: Type.String(),
    libraryCopy: Type.Optional(Type.Literal(true)),
  }, { additionalProperties: false }),
  Type.Object({
    artifactId: UuidSchema,
    type: Type.Literal('steps'),
    status: Type.Union([Type.Literal('ready'), Type.Literal('reported')]),
    artifactVersion: Type.Optional(Type.Integer({ minimum: 1 })),
    semanticSummary: Type.String(),
    libraryCopy: Type.Optional(Type.Literal(true)),
    steps: Type.Array(Type.Object({
      text: Type.String(),
      citations: Type.Optional(Type.Array(CodeCitationSchema)),
      artifacts: Type.Optional(Type.Array(StaticArtifactSchema)),
    }, { additionalProperties: false }), { minItems: 2, maxItems: 8 }),
    step: Type.Optional(Type.Integer({ minimum: 1 })),
    version: Type.Optional(Type.Integer({ minimum: 1 })),
  }, { additionalProperties: false }),
  Type.Object({
    artifactId: UuidSchema,
    type: Type.Literal('compare'),
    status: Type.Union([Type.Literal('ready'), Type.Literal('reported')]),
    artifactVersion: Type.Optional(Type.Integer({ minimum: 1 })),
    semanticSummary: Type.String(),
    libraryCopy: Type.Optional(Type.Literal(true)),
    alternatives: Type.Array(Type.String(), { minItems: 2, maxItems: 4 }),
    criteria: Type.Array(Type.String(), { minItems: 2, maxItems: 6 }),
    /** cells[criterion][alternative] */
    cells: Type.Array(Type.Array(Type.String())),
  }, { additionalProperties: false }),
  Type.Object({
    artifactId: UuidSchema,
    type: Type.Literal('predict'),
    status: Type.Union([Type.Literal('ready'), Type.Literal('reported')]),
    artifactVersion: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Before the choice the description covers only question and options; the result is never in it. */
    semanticSummary: Type.String(),
    libraryCopy: Type.Optional(Type.Literal(true)),
    question: Type.String(),
    options: Type.Array(Type.String(), { minItems: 2, maxItems: 5 }),
    /** The result was available in another chat before this choice. It does not say whether anyone read it. */
    previouslyRevealed: Type.Optional(Type.Literal(true)),
    /** The option chosen, counted from 1, and the version of the `ArtifactEvent` that holds it: present once the choice is stored. */
    choice: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
    version: Type.Optional(Type.Integer({ minimum: 1 })),
    /** The result, present only after the choice: text plus visuals that passed the artifact checks (or their fallback note). */
    reveal: Type.Optional(Type.Object({ text: Type.String(), artifacts: Type.Optional(Type.Array(StaticArtifactSchema)) }, { additionalProperties: false })),
  }, { additionalProperties: false }),
]);
export type TutorBlock = Static<typeof TutorBlockSchema>;


export const ConversationEntrySchema = Type.Object({
  entryId: UuidSchema,
  sessionId: UuidSchema,
  seq: Type.Integer({ minimum: 1 }),
  author: Type.Union([Type.Literal('learner'), Type.Literal('tutor')]),
  text: Type.String(),
  /** ONECHAT: the node the entry belongs to (the node of its turn); absent in the conversation of the preparation. */
  nodeId: Type.Optional(Type.String()),
  /** The question's concept when it differs from the chat section (`nodeId`). */
  questionNodeId: Type.Optional(Type.String()),
  /** Node of the answer assessed by the latest Tutor message. Only on the learner's page. */
  feedbackNodeId: Type.Optional(Type.String()),
  /** The learner requested a hint, even if the Tutor responded with a question. */
  hint: Type.Optional(Type.Literal(true)),
  action: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('explain'), Type.Literal('artifact'), Type.Literal('exercise'), Type.Literal('open_node')])),
  interrupted: Type.Optional(Type.Literal(true)),
  interruptionReason: Type.Optional(Type.Literal('fermata da te')),
  delivery: Type.Optional(Type.Union([Type.Literal('queued'), Type.Literal('delivered')])),
  /** A learner message held behind an exercise the Tutor started. */
  deliveryNote: Type.Optional(Type.Literal('arriverà dopo l’esercizio')),
  replyToEntryId: Type.Optional(UuidSchema),
  /** A question within a message, even when its action is not `ask`. */
  hasQuestion: Type.Optional(Type.Literal(true)),
  /** A Tutor question with no confirmed answer which the conversation went past. Shown plainly, never counted or repeated. */
  open: Type.Optional(Type.Literal(true)),
  questionText: Type.Optional(Type.String()),
  activityLabel: Type.Optional(Type.String({ minLength: 1 })),
  teachBack: Type.Optional(TeachBackEntrySchema),
  example: Type.Optional(ExampleViewSchema),
  /** The entry a «Riformula» choice (learner) or its new explanation (Tutor) refers to; the original itself is never changed. */
  rephraseOf: Type.Optional(UuidSchema),
  rephraseSourceSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  /** The learner choice this explanation answers, even when other choices on the same entry were queued. */
  rephraseRequestSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  simplified: Type.Optional(Type.Literal(true)),
  /** On the learner entry of a «Riformula» choice. */
  choice: Type.Optional(RephraseChoiceSchema),
  options: Type.Optional(Type.Array(Type.String())),
  attachmentIds: Type.Optional(Type.Array(UuidSchema)),
  artifacts: Type.Optional(Type.Array(Type.Union([TutorBlockSchema, StaticArtifactSchema]))),
  citations: Type.Optional(Type.Array(CodeCitationSchema)),
  webResources: Type.Optional(Type.Array(WebResourceSchema, { minItems: 1, maxItems: 2 })),
  webSearchIssue: Type.Optional(WebSearchIssueSchema),
  pluginCalls: Type.Optional(Type.Array(TutorPluginCallSchema, { minItems: 1 })),
}, { additionalProperties: false });
export const ConversationSchema = Type.Object({
  sessionId: Type.Union([UuidSchema, Type.Null()]),
  status: Type.Union([Type.Literal('idle'), Type.Literal('responding'), Type.Literal('failed')]),
  turnId: Type.Optional(UuidSchema),
  /** Last study turn when a comparison follows it. Commands still check turnId. */
  studyTurnId: Type.Optional(UuidSchema),
  /** Open questions outside the latest page: the composer can resume a citation without copying the Tutor's words to disk. */
  earlierOpenQuestions: Type.Optional(Type.Array(Type.Object({ entryId: UuidSchema, text: Type.String() }, { additionalProperties: false }))),
  pausedQuestion: Type.Optional(Type.Object({
    entryId: UuidSchema, exerciseId: UuidSchema, text: Type.String(), options: Type.Optional(Type.Array(Type.String())),
  }, { additionalProperties: false })),
  /** TAUGHT: the active turn comments the outcome of an exercise; no new exercise starts until it ends. */
  commentingExercise: Type.Optional(Type.Literal(true)),
  exerciseInFlight: Type.Optional(Type.Literal(true)),
  unavailability: Type.Optional(Type.Union([Type.Literal('provider_busy'), Type.Literal('quota_exhausted'), Type.Literal('reconnect_required')])),
  message: Type.Optional(Type.String()),
  nextStep: Type.Optional(NextStepSchema),
  reads: Type.Optional(Type.Array(Type.Object({ turnId: UuidSchema, sources: Type.Array(Type.String()) }, { additionalProperties: false }))),
  // Where a suspended session was resumed: the separator sits after the entries with a smaller `seq`.
  resumptions: Type.Optional(Type.Array(Type.Object({ seq: Type.Integer({ minimum: 1 }), suspendedAt: Type.String(), label: Type.String() }, { additionalProperties: false }))),
  /**
   * ONECHAT: the sections of a chat that crossed nodes, in order, whatever page `entries` is: each starts after the entries with a smaller
   * `seq` (the first at 0, the start of the log), on `nodeId`; `by` says who changed node. Absent while the chat stayed on one node.
   */
  sections: Type.Optional(Type.Array(Type.Object({ seq: Type.Integer({ minimum: 0 }), nodeId: Type.String(),
    by: Type.Optional(Type.Union([Type.Literal('learner'), Type.Literal('tutor')])) }, { additionalProperties: false }), { minItems: 2 })),
  /** The log is paginated: `entries` are the latest ones, and this is the `before` cursor of the page of older entries (absent when there are none). */
  olderCursor: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Latest unanswered question left outside the snapshot, for returning from a clarification without opening the log first. */
  olderOpenQuestionSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  entries: Type.Array(ConversationEntrySchema),
}, { additionalProperties: false });
export type SendTutorMessageRequest = Static<typeof SendTutorMessageRequestSchema>;
/**
 * TUTORPREP: a message to the Tutor while the project is in preparation (roadmap not approved yet). It names no session: the first one
 * opens the project's preparation conversation. The project's activation version is 0 until a node is first opened.
 */
export const SendPreparationMessageRequestSchema = Type.Object({
  commandId: UuidV7Schema,
  expectedActivationVersion: Type.Integer({ minimum: 0 }),
  text: Type.String({ minLength: 1, maxLength: 10000, pattern: '\\S' }),
  passage: Type.Optional(NotebookPassageSchema),
}, { additionalProperties: false });
export type SendPreparationMessageRequest = Static<typeof SendPreparationMessageRequestSchema>;

export const ProjectStateSchema = Type.Union([Type.Literal('creating'), Type.Literal('ready'), Type.Literal('failed')]);

export const ProjectSnapshotSchema = Type.Object(
  {
    projectId: UuidSchema,
    topic: Type.String({ minLength: 1, maxLength: 100 }),
    goal: Type.Union([ProjectGoalSchema, Type.Null()]),
    status: ProjectStateSchema,
    asOfSeq: Type.Integer({ minimum: 0 }),
    focus: ProjectSessionFocusSchema,
    conversation: Type.Optional(ConversationSchema),
    /**
     * TUTORPREP: the conversation with the Tutor written while the project was in preparation, once its first message opened it. Open
     * until the roadmap is approved, then readable only.
     */
    preparation: Type.Optional(ConversationSchema),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    repositorySource: Type.Union([RepositorySourceSchema, Type.Null()]),
    repositoryImport: Type.Union([RepositoryImportStateSchema, Type.Null()]),
    repositoryUpdate: Type.Optional(Type.Union([RepositoryUpdateStateSchema, Type.Null()])),
    /** Present only on the «Impara Mentat» project. */
    learnMentat: Type.Optional(LearnMentatViewSchema),
    performances: Type.Optional(PerformanceSelectionSchema),
    roadmap: Type.Optional(RoadmapViewSchema),
    roadmapPatch: Type.Optional(RoadmapPatchViewSchema),
    excludeFromOtherProjectsSearch: Type.Optional(Type.Boolean()),
    webSearch: Type.Optional(Type.Object({ ...ProjectWebSearchSchema.properties, publicTerms: Type.Optional(PublicTermsSchema) }, { additionalProperties: false })),
    exercisePreparations: Type.Optional(Type.Array(ExercisePreparationViewSchema)),
    /** LADDER: by target of the approved roadmap, the level its next study exercise is asked at; the code chooses it, never the caller. */
    studyLevels: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]))),
    /** The stops of a learner's request, per target of the approved roadmap at its study level and its required level; the panels read them. */
    preparationStops: Type.Optional(Type.Array(PreparationStopViewSchema)),
    /** TAUGHT: the targets of the approved roadmap a study exercise may start on without the learner's «Lo so già» (explained, passed, verified in the pretest). */
    coveredTargets: Type.Optional(Type.Array(Type.String())),
    /** E18: «target da rivedere» — no automatic replacement is queued for these until a roadmap patch gives the target a new revision. */
    targetReviews: Type.Optional(Type.Array(TargetReviewSchema)),
    exercises: Type.Optional(Type.Array(ExerciseViewSchema)),
    learning: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    memory: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
    pretest: Type.Optional(PretestViewSchema),
    /** V03: the project's latest review session (started or completed); absent before the first one. */
    review: Type.Optional(ReviewSessionViewSchema),
    testOut: Type.Optional(TestOutViewSchema),
    archivedAt: Type.Optional(Type.Union([IsoDateTimeSchema, Type.Null()])),
    /** The «Allegati» view: every accepted attachment of the project, in sending order. */
    attachments: Type.Optional(Type.Array(AttachmentViewSchema)),
    /** Permanent fact: the project has had at least one accepted attachment, even after archive or deletion. */
    hadAttachments: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ProjectSummarySchema = Type.Object(
  {
    projectId: UuidSchema,
    topic: Type.String({ minLength: 1, maxLength: 100 }),
    status: ProjectStateSchema,
    asOfSeq: Type.Integer({ minimum: 0 }),
    archivedAt: Type.Optional(Type.Union([IsoDateTimeSchema, Type.Null()])),
  },
  { additionalProperties: false },
);

export const TesterViewPanelSchema = Type.Object(
  {
    phase: Type.Literal('projects'),
    screen: Type.Literal('/'),
    accountId: UuidSchema,
    projects: Type.Array(ProjectSummarySchema),
  },
  { additionalProperties: false },
);
export const TesterViewStateSchema = Type.Object(
  {
    enabled: Type.Literal(true),
    active: Type.Boolean(),
    panel: Type.Optional(TesterViewPanelSchema),
    /** I21: present, with the view on, only on a test account: the QA surface offers the simulations of provider outcomes. */
    simulations: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);
export const SetTesterViewStateRequestSchema = Type.Object(
  { active: Type.Boolean() },
  { additionalProperties: false },
);
/** How far the roadmap generation in progress has come (`GET /api/projects/:id/roadmap-progress`): what the waiting learner is told. */
export const RoadmapProgressSchema = Type.Object(
  {
    elapsedSeconds: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    discarded: Type.Integer({ minimum: 0 }),
    reads: Type.Integer({ minimum: 0 }),
    issueCodes: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

export const ProjectListSchema = Type.Array(ProjectSummarySchema);

export const ProjectEventRefsSchema = ObjectReferencesSchema;

const projectEventEnvelopeProperties = {
  v: Type.Literal(1),
  seq: Type.Integer({ minimum: 1 }),
  eventId: UuidSchema,
  projectId: UuidSchema,
  sessionId: Type.Optional(UuidSchema),
  occurredAt: IsoDateTimeSchema,
  recordedAt: IsoDateTimeSchema,
  causedBy: Type.Optional(UuidV7Schema),
  refs: ProjectEventRefsSchema,
  supportDeletionNote: Type.Optional(Type.Literal('supporto cancellato su richiesta')),
};

function confirmedProjectEventSchema<T extends string, S extends TSchema>(type: T, data: S) {
  return Type.Object(
    { ...projectEventEnvelopeProperties, type: Type.Literal(type), data },
    { additionalProperties: false },
  );
}

const projectEventSchemas = [
  confirmedProjectEventSchema('project_creation_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('project_created', ProjectSnapshotSchema),
  confirmedProjectEventSchema('project_archived', ProjectSnapshotSchema),
  confirmedProjectEventSchema('project_creation_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_import_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_reference_selection_required', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_redirect_required', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_import_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_import_succeeded', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_credential_disconnected', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_credential_connected', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_import_cancelled', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_update_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_update_completed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_update_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_references_refreshed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('repository_reference_refresh_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('performances_confirmed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('performance_proposal_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('performance_proposal_completed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('performance_proposal_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_generation_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_generation_completed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_generation_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_approved', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_patch_requested', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_patch_proposed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_patch_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('roadmap_patch_applied', ProjectSnapshotSchema),
  confirmedProjectEventSchema('project_search_exclusion_changed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('web_search_changed', ProjectWebSearchSchema),
  confirmedProjectEventSchema('exercise_preparation_accepted', ProjectSnapshotSchema),
  confirmedProjectEventSchema('exercise_preparation_requested', ExercisePreparationRequestedSchema),
  confirmedProjectEventSchema('exercise_preparation_completed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('exercise_preparation_failed', ProjectSnapshotSchema),
  confirmedProjectEventSchema('attachment_archived', AttachmentArchivedSchema),
  confirmedProjectEventSchema('attachment_restored', AttachmentRestoredSchema),
  confirmedProjectEventSchema('attachment_deleted', AttachmentDeletedSchema),
  confirmedProjectEventSchema('notebook_changed', Type.Object({ sourceId: UuidSchema }, { additionalProperties: false })),
  confirmedProjectEventSchema('code_workspace_changed', Type.Object({ version: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
  confirmedProjectEventSchema('study_coach_changed', Type.Object({ version: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
  confirmedProjectEventSchema('waiting_practice_changed', Type.Object({ practiceId: UuidSchema }, { additionalProperties: false })),
  confirmedProjectEventSchema('artifact_library_changed', Type.Object({ action: Type.Union([Type.Literal('save'), Type.Literal('link'), Type.Literal('unlink'), Type.Literal('remove'), Type.Literal('feedback')]) }, { additionalProperties: false })),
  confirmedProjectEventSchema('exercise_item_retired', ExerciseItemRetiredSchema),
  confirmedProjectEventSchema('exercise_target_review_required', TargetReviewSchema),
  confirmedProjectEventSchema('exercise_administered', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_answer_submitted', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_evaluation_contested', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_contestation_reply_updated', Type.Object({ exerciseId: UuidSchema }, { additionalProperties: false })),
  confirmedProjectEventSchema('exercise_difficulty_closed', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_evaluation_completed', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_evaluation_failed', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_evaluation_retried', ExerciseViewSchema),
  confirmedProjectEventSchema('pretest_offered', PretestViewSchema),
  confirmedProjectEventSchema('pretest_skipped', PretestViewSchema),
  confirmedProjectEventSchema('pretest_started', PretestViewSchema),
  confirmedProjectEventSchema('pretest_question_requested', PretestViewSchema),
  /** E20: the run goes on after an evaluation and its next trial comes after two non-pass outcomes; the view carries `explainAgain`. */
  confirmedProjectEventSchema('pretest_explain_again_offered', PretestViewSchema),
  confirmedProjectEventSchema('pretest_concluded', PretestViewSchema),
  confirmedProjectEventSchema('test_out_started', TestOutViewSchema),
  confirmedProjectEventSchema('test_out_question_requested', TestOutViewSchema),
  confirmedProjectEventSchema('test_out_explain_again_offered', TestOutViewSchema),
  confirmedProjectEventSchema('test_out_concluded', TestOutViewSchema),
  confirmedProjectEventSchema('exercise_clarification_requested', ExerciseViewSchema),
  confirmedProjectEventSchema('exercise_clarification_answered', ExerciseViewSchema),
  confirmedProjectEventSchema('review_budget_reserved', ReviewBudgetReservationViewSchema),
  confirmedProjectEventSchema('session_switched', ProjectSessionFocusSchema),
  confirmedProjectEventSchema('review_started', ReviewSessionViewSchema),
  confirmedProjectEventSchema('review_advanced', ReviewSessionViewSchema),
  confirmedProjectEventSchema('review_completed', ReviewSessionViewSchema),
  confirmedProjectEventSchema('review_plan_versioned', ReviewPlanVersionedDataSchema),
  confirmedProjectEventSchema('memory_policy_migrated', MemoryPolicyMigratedDataSchema),
  confirmedProjectEventSchema('review_reentry_recorded', ReviewReentryRecordedDataSchema),
  confirmedProjectEventSchema('review_reentry_distributed', ReviewReentryDistributedDataSchema),
  confirmedProjectEventSchema('review_session_started', ReviewSessionSummarySchema),
  confirmedProjectEventSchema('review_continuation_started', ReviewSessionSummarySchema),
  confirmedProjectEventSchema('study_activity_recorded', StudyActivityRecordedDataSchema),
  confirmedProjectEventSchema('conversation_updated', ConversationSchema),
  confirmedProjectEventSchema('next_node_requested', Type.Object({ activationVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
  confirmedProjectEventSchema('next_step_proposed', NextStepSchema),
  /** T19: «Termina sessione» ended the session (`sessionId`) on purpose; the data is its score-free closure card. */
  confirmedProjectEventSchema('session_ended', SessionClosureSchema),
  /** The consumption of a session (or of the project, when `sessionId` is null) changed after a call that no other fact announces: a summary of the conversation (I09). */
  confirmedProjectEventSchema('costs_updated', Type.Object({ sessionId: Type.Union([UuidSchema, Type.Null()]) }, { additionalProperties: false })),
  confirmedProjectEventSchema(
    'session_support_deleted',
    Type.Object({ status: Type.Literal('redacted') }, { additionalProperties: false }),
  ),
  confirmedProjectEventSchema(
    'project_support_deleted',
    Type.Object({ status: Type.Literal('redacted') }, { additionalProperties: false }),
  ),
] as const;

export const ProjectEventTypeValues = projectEventSchemas.map((event) => event.properties.type.const);
export const ProjectEventSchema = Type.Union([...projectEventSchemas]);

const ProvisionalTurnEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    projectId: UuidSchema,
    kind: Type.Union([Type.Literal('tutor_delta'), Type.Literal('tutor_retracted'), Type.Literal('turn_snapshot')]),
    turnId: UuidSchema,
    afterSeq: Type.Integer({ minimum: 0 }),
    position: Type.Integer({ minimum: 0 }),
    text: Type.String(),
  },
  { additionalProperties: false },
);
const ProvisionalWorkTextEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    projectId: UuidSchema,
    kind: Type.Union([
      Type.Literal('work_delta'),
      Type.Literal('work_retracted'),
      Type.Literal('work_snapshot'),
      Type.Literal('work_interrupted'),
    ]),
    workId: UuidSchema,
    afterSeq: Type.Integer({ minimum: 0 }),
    position: Type.Integer({ minimum: 0 }),
    text: Type.String(),
  },
  { additionalProperties: false },
);


const ProvisionalProviderBusyEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    projectId: UuidSchema,
    kind: Type.Literal('provider_busy'),
    workId: UuidSchema,
    afterSeq: Type.Integer({ minimum: 0 }),
    waitSeconds: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ProvisionalWorkProgressEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    projectId: UuidSchema,
    kind: Type.Literal('work_progress'),
    workId: UuidSchema,
    afterSeq: Type.Integer({ minimum: 0 }),
    elapsedSeconds: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
const ProvisionalTutorReadsEventSchema = Type.Object({
  v: Type.Literal(1),
  projectId: UuidSchema,
  kind: Type.Literal('tutor_reads'),
  turnId: UuidSchema,
  afterSeq: Type.Integer({ minimum: 0 }),
  sources: Type.Array(Type.String()),
}, { additionalProperties: false });

const ProvisionalTutorBusyEventSchema = Type.Object({
  v: Type.Literal(1),
  projectId: UuidSchema,
  kind: Type.Literal('provider_busy'),
  turnId: UuidSchema,
  afterSeq: Type.Integer({ minimum: 0 }),
  waitSeconds: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });


export const ProvisionalProjectEventSchema = Type.Union([
  ProvisionalTutorReadsEventSchema,
  ProvisionalTutorBusyEventSchema,
  ProvisionalTurnEventSchema,
  ProvisionalWorkTextEventSchema,
  ProvisionalProviderBusyEventSchema,
  ProvisionalWorkProgressEventSchema,
]);

export const ResyncEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    reason: Type.Union([
      Type.Literal('cursor_expired'),
      Type.Literal('cursor_unknown'),
      Type.Literal('delivery_gap'),
      Type.Literal('unknown_event_type'),
    ]),
  },
  { additionalProperties: false },
);

export const ClientOutdatedEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    reason: Type.Literal('protocol_incompatible'),
    requiredProtocol: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);

export const ClosedEventSchema = Type.Object(
  { v: Type.Literal(1), reason: Type.Union([Type.Literal('account_closing'), Type.Literal('server_shutdown')]) },
  { additionalProperties: false },
);

export const EventHistoryPageSchema = Type.Object(
  {
    projectId: UuidSchema,
    events: Type.Array(ProjectEventSchema),
    nextBefore: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const PageSizeSchema = Type.Integer({ minimum: 1, maximum: 100 });

export const PageCursorSchema = Type.Integer({ minimum: 0 });

export const ProjectEventTypeSchema = Type.Union(projectEventSchemas.map((event) => event.properties.type));
export * from './provider-verification';
export * from './chatgpt-oauth';
export * from './session-focus';
export * from './review';
export * from './exercise-assessment';
export * from './tester-elo';
export * from './tester-memory';
export * from './tester-selection';
export * from './tester-preparations';
export * from './tester-reviewer-calibration';
export * from './provider-status';
export * from './study-activity';
export * from './provider-disclosure';
export * from './data-export';
export * from './telemetry-sent';
export * from './account-deletion';
export * from './operational-status';
export * from './project-costs';
export * from './progress-reading';
export * from './opening-prerequisites';


export type BootstrapRequest = Static<typeof BootstrapRequestSchema>;
export type LoginRequest = Static<typeof LoginRequestSchema>;
export type Session = Static<typeof SessionSchema>;
export type AccountSession = Static<typeof AccountSessionSchema>;
export type AccountSecurityEvent = Static<typeof AccountSecurityEventSchema>;
export type AccountSecurity = Static<typeof AccountSecuritySchema>;
export type ChangePasswordRequest = Static<typeof ChangePasswordRequestSchema>;
export type AdminAccountUpdateRequest = Static<typeof AdminAccountUpdateRequestSchema>;
export type TesterViewState = Static<typeof TesterViewStateSchema>;
export type SetTesterViewStateRequest = Static<typeof SetTesterViewStateRequestSchema>;
export type RoadmapProgress = Static<typeof RoadmapProgressSchema>;
export type ErrorResponse = Static<typeof ErrorResponseSchema>;
export type PublicAuthConfiguration = Static<typeof PublicAuthConfigurationSchema>;
export type InstanceOrigin = Static<typeof InstanceOriginSchema>;
export type BootstrapResponse = Static<typeof BootstrapResponseSchema>;
export type ManagedRegistrationRequest = Static<typeof ManagedRegistrationRequestSchema>;
export type CreateAccountRequest = Static<typeof CreateAccountRequestSchema>;
export type TelemetryPreferences = Static<typeof TelemetryPreferencesSchema>;
export type SaveTelemetryPreferencesRequest = Static<typeof SaveTelemetryPreferencesRequestSchema>;
export type TelemetryDecision = Static<typeof TelemetryDecisionSchema>;

export type EmailAddressRequest = Static<typeof EmailAddressRequestSchema>;
export type ConfirmPerformancesRequest = Static<typeof ConfirmPerformancesRequestSchema>;
export type ProposePerformancesRequest = Static<typeof ProposePerformancesRequestSchema>;
export type GenerateRoadmapRequest = Static<typeof GenerateRoadmapRequestSchema>;
export type ApproveRoadmapRequest = Static<typeof ApproveRoadmapRequestSchema>;
export type SetSearchExclusionRequest = Static<typeof SetSearchExclusionRequestSchema>;
export type TargetPerformance = Static<typeof TargetPerformanceSchema>;
export type EmailTokenRequest = Static<typeof EmailTokenRequestSchema>;
export type CreateProjectRequest = Static<typeof CreateProjectRequestSchema>;
export type ImportRepositoryRequest = Static<typeof ImportRepositoryRequestSchema>;
export type UpdateRepositoryRequest = Static<typeof UpdateRepositoryRequestSchema>;
export type FollowInstalledVersionRequest = Static<typeof FollowInstalledVersionRequestSchema>;
export type LearnMentatView = Static<typeof LearnMentatViewSchema>;
export type RepositoryUpdateState = Static<typeof RepositoryUpdateStateSchema>;
export type LearnMentatStatus = Static<typeof LearnMentatStatusSchema>;
export type CreateLearnMentatProjectRequest = Static<typeof CreateLearnMentatProjectRequestSchema>;
export type RepositoryReference = Static<typeof RepositoryReferenceSchema>;
export type RepositoryImportCounts = Static<typeof RepositoryImportCountsSchema>;
export type RepositoryExcludedEntry = Static<typeof RepositoryExcludedEntrySchema>;
export type RepositoryImportReport = Static<typeof RepositoryImportReportSchema>;
export type RepositorySnapshot = Static<typeof RepositorySnapshotSchema>;
export type RepositorySource = Static<typeof RepositorySourceSchema>;
export type RepositoryImportState = Static<typeof RepositoryImportStateSchema>;
export type RepositoryImportReportView = Static<typeof RepositoryImportReportViewSchema>;
export type RepositoryFile = Static<typeof RepositoryFileSchema>;
export type ProjectGoal = Static<typeof ProjectGoalSchema>;
export type PasswordResetRequest = Static<typeof PasswordResetRequestSchema>;
export type AuthMessage = Static<typeof AuthMessageSchema>;
export type AdminAccount = Static<typeof AdminAccountSchema>;
export type CredentialMetadata = Static<typeof CredentialMetadataSchema>;
export type InstanceCredentialRequest = Static<typeof InstanceCredentialRequestSchema>;
export type GitCredentialRequest = Static<typeof GitCredentialRequestSchema>;
export type CredentialVaultStatus = Static<typeof CredentialVaultStatusSchema>;
export type RecoverSecretsRequest = Static<typeof RecoverSecretsRequestSchema>;
export type AcceptedReceipt = Static<typeof AcceptedReceiptSchema>;
export type ProjectState = Static<typeof ProjectStateSchema>;
export type ProjectList = Static<typeof ProjectListSchema>;
export type ProjectSnapshot = Static<typeof ProjectSnapshotSchema>;
export type Conversation = Static<typeof ConversationSchema>;
export type { ActivateSessionRequest, LearningSession, LearningSessionStatus, ProjectSessionFocus } from './session-focus';
export type ProjectSummary = Static<typeof ProjectSummarySchema>;
export type ProjectEvent = Static<typeof ProjectEventSchema>;
export type ProjectEventType = ProjectEvent['type'];
export type StaleCommandError = Static<typeof StaleCommandErrorSchema>;
export type ConflictCommandError = Static<typeof ConflictCommandErrorSchema>;
export type AccountClosingError = Static<typeof AccountClosingErrorSchema>;
export type CommandIdReusedError = Static<typeof CommandIdReusedErrorSchema>;
export type CommandError = Static<typeof CommandErrorSchema>;
export type CompletedReceipt = Static<typeof CompletedReceiptSchema>;
export type LifecycleObjectType = Static<typeof LifecycleObjectTypeSchema>;
export type ObjectLifecycleTransition = Static<typeof ObjectLifecycleTransitionSchema>;
export type ObjectLifecycleEvent = Static<typeof ObjectLifecycleEventSchema>;
export type ArchiveProjectRequest = Static<typeof ArchiveProjectRequestSchema>;
export type ProjectArchiveResponse = Static<typeof ProjectArchiveResponseSchema>;
export type ProjectArchiveImpact = Static<typeof ProjectArchiveImpactSchema>;

export type CommandReceipt = Static<typeof CommandReceiptSchema>;
export type ProjectEventRefs = Static<typeof ProjectEventRefsSchema>;
export type ProvisionalProjectEvent = Static<typeof ProvisionalProjectEventSchema>;
export type ResyncEvent = Static<typeof ResyncEventSchema>;
export type ClientOutdatedEvent = Static<typeof ClientOutdatedEventSchema>;
export type ClosedEvent = Static<typeof ClosedEventSchema>;
export type EventHistoryPage = Static<typeof EventHistoryPageSchema>;
