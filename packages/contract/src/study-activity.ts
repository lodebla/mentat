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

export const PushPermissionSchema = Type.Union([Type.Literal('default'), Type.Literal('granted'), Type.Literal('denied')]);

/** TZ: `GET`/`PUT /api/account/time-zone`: the account's IANA time zone, the only one; null until the browser or the learner sets it. */
export const AccountTimeZoneSchema = Type.Object({
  timeZone: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
}, { additionalProperties: false });

/**
 * TZ: `PUT /api/account/time-zone`. `onlyIfUnset` is the browser's zone sent at first access: saved only while the account has none, so it
 * never replaces the learner's choice.
 */
export const SetAccountTimeZoneRequestSchema = Type.Object({
  timeZone: Type.String({ minLength: 1, maxLength: 64 }),
  onlyIfUnset: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/** `GET /api/account/reminder-preferences`: the optional review reminder, off until the learner opts in. */
export const ReminderPreferencesViewSchema = Type.Object({
  enabled: Type.Boolean(),
  channel: Type.Union([ReminderChannelSchema, Type.Null()]),
  localTime: Type.Union([LocalTime, Type.Null()]),
  /** TZ: the account's IANA time zone (`GET /api/account/time-zone`), the one of the chosen hour; UTC while the account has none. */
  timeZone: Type.String({ minLength: 1 }),
  /** The channels this instance and account can deliver now; the learner chooses exactly one of them. */
  availableChannels: Type.Array(ReminderChannelSchema),
  /** V08: the browser permission the learner reported and whether their own push subscription is stored. */
  push: Type.Object({ permission: PushPermissionSchema, subscribed: Type.Boolean() }, { additionalProperties: false }),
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
  /** TZ: when sent, it becomes the account's time zone (the profile's, the same the review plan day counts in). */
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

/** V08 `GET /api/push/configuration`: whether the instance delivers Web Push, and the VAPID key a browser subscribes with. */
export const PushConfigurationSchema = Type.Object({
  available: Type.Boolean(),
  publicKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
}, { additionalProperties: false });

/** A browser `PushSubscription` as JSON: the endpoint of its push service and the keys the payload is encrypted for. */
export const PushSubscriptionSchema = Type.Object({
  endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
  keys: Type.Object({
    p256dh: Type.String({ minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9_-]+={0,2}$' }),
    auth: Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+={0,2}$' }),
  }, { additionalProperties: true }),
}, { additionalProperties: true });

/** V08 `POST /api/commands/set_push_subscription`: the permission the browser reported and its subscription, or null to remove it. */
export const SetPushSubscriptionRequestSchema = Type.Object({
  commandId: UuidV7,
  permission: PushPermissionSchema,
  subscription: Type.Union([PushSubscriptionSchema, Type.Null()]),
}, { additionalProperties: false });

export const PushSubscriptionReceiptSchema = Type.Object({
  status: Type.Literal('completed'),
  commandId: UuidV7,
  completedAt: IsoDateTime,
  push: Type.Object({ permission: PushPermissionSchema, subscribed: Type.Boolean() }, { additionalProperties: false }),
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

/** V10: the learner's «se… allora» plan, the completion of «Quando ___, faccio le review». */
export const ReturnPlanTextSchema = Type.String({ minLength: 1, maxLength: 200 });

/** V10 `GET /api/account/return-plan`: whether the box is due, the learner's choice and the saved plan. */
export const ReturnPlanViewSchema = Type.Object({
  /** True from the first study session, in any project, until the box is shown once or the learner chooses «Salva» or «Non ora». */
  prompt: Type.Boolean(),
  decision: Type.Union([Type.Literal('saved'), Type.Literal('declined'), Type.Null()]),
  returnPlan: Type.Union([Type.Object({ text: ReturnPlanTextSchema, updatedAt: IsoDateTime }, { additionalProperties: false }), Type.Null()]),
}, { additionalProperties: false });

/** The reminder «Ricordamelo alle» sets with the plan: the same choice as `set_reminder_preferences`, applied all or nothing with it. */
const ReminderChoiceSchema = Type.Object({
  enabled: Type.Boolean(),
  channel: Type.Union([ReminderChannelSchema, Type.Null()]),
  localTime: Type.Union([LocalTime, Type.Null()]),
  timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

/** V10 `POST /api/commands/save_return_plan`: «Salva» from the box, «Oggi» («Modifica») or the settings. */
export const SaveReturnPlanRequestSchema = Type.Object({
  commandId: UuidV7,
  text: ReturnPlanTextSchema,
  reminder: Type.Optional(ReminderChoiceSchema),
}, { additionalProperties: false });

/** V10 `POST /api/commands/decline_return_plan`: «Non ora». */
export const DeclineReturnPlanRequestSchema = Type.Object({ commandId: UuidV7 }, { additionalProperties: false });

export const ReturnPlanReceiptSchema = Type.Object({
  status: Type.Literal('completed'),
  commandId: UuidV7,
  completedAt: IsoDateTime,
  decision: Type.Union([Type.Literal('saved'), Type.Literal('declined')]),
  /** The reminder as the command set it; null when it left the reminder alone. */
  reminder: Type.Union([ReminderPreferencesReceiptSchema.properties.preferences, Type.Null()]),
}, { additionalProperties: false });

/** V10 `POST /api/commands/present_return_plan`: the box is on screen; its one presentation is recorded. */
export const PresentReturnPlanRequestSchema = Type.Object({ commandId: UuidV7 }, { additionalProperties: false });

export const ReturnPlanPresentationReceiptSchema = Type.Object({
  status: Type.Literal('completed'),
  commandId: UuidV7,
  completedAt: IsoDateTime,
  /** False when the box had been shown or answered already, or is not due. */
  presented: Type.Boolean(),
}, { additionalProperties: false });

export type StudyActivityKind = Static<typeof StudyActivityKindSchema>;
export type StudyActivityRecordedData = Static<typeof StudyActivityRecordedDataSchema>;
export type StudyActivityView = Static<typeof StudyActivityViewSchema>;
export type ReminderChannel = Static<typeof ReminderChannelSchema>;
export type AccountTimeZone = Static<typeof AccountTimeZoneSchema>;
export type SetAccountTimeZoneRequest = Static<typeof SetAccountTimeZoneRequestSchema>;
export type ReminderPreferencesView = Static<typeof ReminderPreferencesViewSchema>;
export type ReturnPlanView = Static<typeof ReturnPlanViewSchema>;
export type SaveReturnPlanRequest = Static<typeof SaveReturnPlanRequestSchema>;
export type DeclineReturnPlanRequest = Static<typeof DeclineReturnPlanRequestSchema>;
export type ReturnPlanReceipt = Static<typeof ReturnPlanReceiptSchema>;
export type PresentReturnPlanRequest = Static<typeof PresentReturnPlanRequestSchema>;
export type ReturnPlanPresentationReceipt = Static<typeof ReturnPlanPresentationReceiptSchema>;
export type SetReminderPreferencesRequest = Static<typeof SetReminderPreferencesRequestSchema>;
export type ReminderPreferencesReceipt = Static<typeof ReminderPreferencesReceiptSchema>;
export type AdminDiagnostics = Static<typeof AdminDiagnosticsSchema>;
export type PushPermission = Static<typeof PushPermissionSchema>;
export type PushConfiguration = Static<typeof PushConfigurationSchema>;
export type SetPushSubscriptionRequest = Static<typeof SetPushSubscriptionRequestSchema>;
export type PushSubscriptionReceipt = Static<typeof PushSubscriptionReceiptSchema>;
