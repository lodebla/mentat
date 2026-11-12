import { FormatRegistry, Type, type Static } from '@sinclair/typebox';

FormatRegistry.Set('email', (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
FormatRegistry.Set('uuid', (value) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value));
FormatRegistry.Set(
  'date-time',
  (value) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value)),
);

export const UuidSchema = Type.String({ format: 'uuid' });
export const UuidV7Schema = Type.String({ format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
export const IsoDateTimeSchema = Type.String({ format: 'date-time' });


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
  authorAccountId: UuidSchema,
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
export const AccountStatusRequestSchema = Type.Object(
  { active: Type.Boolean() },
  { additionalProperties: false },
);

export const PublicAuthConfigurationSchema = Type.Object({
  deploymentMode: Type.Union([Type.Literal('self-hosted'), Type.Literal('managed')]),
  emailEnabled: Type.Boolean(),
  usernameLoginEnabled: Type.Boolean(),
  registrationOpen: Type.Boolean(),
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
  active: Type.Boolean(),
  deactivatedAt: Type.Union([IsoDateTimeSchema, Type.Null()]),
  createdAt: IsoDateTimeSchema,
});
export const AdminAccountsSchema = Type.Array(AdminAccountSchema);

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

export const CreateProjectRequestSchema = Type.Object(
  {
    commandId: UuidV7Schema,
    name: Type.String({ minLength: 1, maxLength: 100 }),
  },
  { additionalProperties: false },
);

export const AcceptedReceiptSchema = Type.Object({
  status: Type.Literal('accepted'),
  commandId: UuidV7Schema,
  workId: UuidSchema,
  projectId: UuidSchema,
  seq: Type.Integer({ minimum: 1 }),
  acceptedAt: IsoDateTimeSchema,
});

export const ProjectStateSchema = Type.Union([Type.Literal('creating'), Type.Literal('ready'), Type.Literal('failed')]);

export const ProjectSnapshotSchema = Type.Object({
  projectId: UuidSchema,
  name: Type.String({ minLength: 1, maxLength: 100 }),
  status: ProjectStateSchema,
  asOfSeq: Type.Integer({ minimum: 0 }),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});

export const ProjectSummarySchema = Type.Object({
  projectId: UuidSchema,
  name: Type.String({ minLength: 1, maxLength: 100 }),
  status: ProjectStateSchema,
  asOfSeq: Type.Integer({ minimum: 0 }),
});

export const ProjectListSchema = Type.Array(ProjectSummarySchema);

export const ProjectEventSchema = Type.Object({
  v: Type.Literal(1),
  seq: Type.Integer({ minimum: 1 }),
  eventId: UuidSchema,
  projectId: UuidSchema,
  type: Type.Union([Type.Literal('project_creation_accepted'), Type.Literal('project_created'), Type.Literal('project_creation_failed')]),
  occurredAt: IsoDateTimeSchema,
  causedBy: UuidV7Schema,
  data: ProjectSnapshotSchema,
});

export type BootstrapRequest = Static<typeof BootstrapRequestSchema>;
export type LoginRequest = Static<typeof LoginRequestSchema>;
export type Session = Static<typeof SessionSchema>;
export type AccountSession = Static<typeof AccountSessionSchema>;
export type AccountSecurityEvent = Static<typeof AccountSecurityEventSchema>;
export type AccountSecurity = Static<typeof AccountSecuritySchema>;
export type ChangePasswordRequest = Static<typeof ChangePasswordRequestSchema>;
export type AccountStatusRequest = Static<typeof AccountStatusRequestSchema>;
export type ErrorResponse = Static<typeof ErrorResponseSchema>;
export type PublicAuthConfiguration = Static<typeof PublicAuthConfigurationSchema>;
export type BootstrapResponse = Static<typeof BootstrapResponseSchema>;
export type ManagedRegistrationRequest = Static<typeof ManagedRegistrationRequestSchema>;
export type CreateAccountRequest = Static<typeof CreateAccountRequestSchema>;
export type TelemetryPreferences = Static<typeof TelemetryPreferencesSchema>;
export type SaveTelemetryPreferencesRequest = Static<typeof SaveTelemetryPreferencesRequestSchema>;
export type TelemetryDecision = Static<typeof TelemetryDecisionSchema>;

export type EmailAddressRequest = Static<typeof EmailAddressRequestSchema>;
export type EmailTokenRequest = Static<typeof EmailTokenRequestSchema>;
export type CreateProjectRequest = Static<typeof CreateProjectRequestSchema>;
export type PasswordResetRequest = Static<typeof PasswordResetRequestSchema>;
export type AuthMessage = Static<typeof AuthMessageSchema>;
export type AdminAccount = Static<typeof AdminAccountSchema>;
export type AcceptedReceipt = Static<typeof AcceptedReceiptSchema>;
export type ProjectState = Static<typeof ProjectStateSchema>;
export type ProjectList = Static<typeof ProjectListSchema>;
export type ProjectSnapshot = Static<typeof ProjectSnapshotSchema>;
export type ProjectSummary = Static<typeof ProjectSummarySchema>;
export type ProjectEvent = Static<typeof ProjectEventSchema>;
