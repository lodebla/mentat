import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });
const LocalTime = Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' });

/**
 * What counted as effective study (Review spec, «Pausa, rientro e ripianificazione»): a saved answer, a clarification asked on an
 * exercise, a message to the Tutor or an interaction with one of its artifacts. Logins, page loads and reminders never do.
 */
export const StudyActivityKindSchema = Type.Union([
  Type.Literal('exercise_answered'),
  Type.Literal('exercise_clarification'),
  Type.Literal('tutor_interaction'),
  Type.Literal('artifact_interaction'),
]);

/** The durable fact `study_activity_recorded`: when, in which project and on which targets of the pedagogical log. */
export const StudyActivityRecordedDataSchema = Type.Object({
  activityId: Uuid,
  kind: StudyActivityKindSchema,
  occurredAt: IsoDateTime,
  projectId: Uuid,
  targetIds: Type.Array(Type.String({ minLength: 1 })),
}, { additionalProperties: false });

export const PauseStateSchema = Type.Union([Type.Literal('first_access'), Type.Literal('no_pause'), Type.Literal('significant_pause')]);

/** `GET /api/account/study-activity`: the learner's last effective study activity and the pause measured from it, in UTC. */
export const StudyActivityViewSchema = Type.Object({
  lastStudyActivity: Type.Union([StudyActivityRecordedDataSchema, Type.Null()]),
  pause: Type.Object({ state: PauseStateSchema, thresholdHours: Type.Number({ exclusiveMinimum: 0 }) }, { additionalProperties: false }),
}, { additionalProperties: false });

export const ReminderChannelSchema = Type.Union([Type.Literal('email'), Type.Literal('push')]);

/** `GET /api/account/reminder-preferences`: the optional review reminder, off until the learner opts in. */
export const ReminderPreferencesViewSchema = Type.Object({
  enabled: Type.Boolean(),
  channel: Type.Union([ReminderChannelSchema, Type.Null()]),
  localTime: Type.Union([LocalTime, Type.Null()]),
  /** IANA time zone of the chosen hour; UTC until the learner sets one. */
  timeZone: Type.String({ minLength: 1 }),
  /** The channels this instance and account can deliver now; the learner chooses exactly one of them. */
  availableChannels: Type.Array(ReminderChannelSchema),
  delivery: Type.Object({
    lastCheckedAt: Type.Union([IsoDateTime, Type.Null()]),
    state: Type.Union([Type.Literal('idle'), Type.Literal('stopped_until_study')]),
    /** Reminders sent since the last effective study activity. */
    unansweredCount: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

/** `POST /api/commands/set_reminder_preferences`: explicit opt-in, hour, single channel and time zone; `enabled: false` opts out. */
export const SetReminderPreferencesRequestSchema = Type.Object({
  commandId: UuidV7,
  enabled: Type.Boolean(),
  channel: Type.Union([ReminderChannelSchema, Type.Null()]),
  localTime: Type.Union([LocalTime, Type.Null()]),
  timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

export const ReminderPreferencesReceiptSchema = Type.Object({
  status: Type.Literal('completed'),
  commandId: UuidV7,
  completedAt: IsoDateTime,
  preferences: Type.Object({
    enabled: Type.Boolean(),
    channel: Type.Union([ReminderChannelSchema, Type.Null()]),
    localTime: Type.Union([LocalTime, Type.Null()]),
    timeZone: Type.String({ minLength: 1 }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

const ServiceAvailabilitySchema = Type.Object({
  available: Type.Boolean(),
  /** Why the service is off, in words for the administrator; null when it is available. */
  reason: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
}, { additionalProperties: false });

/** `GET /api/admin/diagnostics`: the optional services of the instance, without data of any learner. */
export const AdminDiagnosticsSchema = Type.Object({
  reminders: Type.Object({ email: ServiceAvailabilitySchema, push: ServiceAvailabilitySchema }, { additionalProperties: false }),
}, { additionalProperties: false });

export type StudyActivityKind = Static<typeof StudyActivityKindSchema>;
export type StudyActivityRecordedData = Static<typeof StudyActivityRecordedDataSchema>;
export type StudyActivityView = Static<typeof StudyActivityViewSchema>;
export type ReminderChannel = Static<typeof ReminderChannelSchema>;
export type ReminderPreferencesView = Static<typeof ReminderPreferencesViewSchema>;
export type SetReminderPreferencesRequest = Static<typeof SetReminderPreferencesRequestSchema>;
export type ReminderPreferencesReceipt = Static<typeof ReminderPreferencesReceiptSchema>;
export type AdminDiagnostics = Static<typeof AdminDiagnosticsSchema>;
