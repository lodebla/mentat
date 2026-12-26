import { Type, type Static } from '@sinclair/typebox';
import { TelemetryDeletionRequestViewSchema } from './telemetry-sent';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });

/**
 * F23 `POST /api/commands/request_account_deletion`: the learner's own request, with the password and an explicit confirmation.
 * `immediate` is «Cancella subito»: no grace period, no cancellation.
 */
export const RequestAccountDeletionSchema = Type.Object({
  commandId: UuidV7,
  password: Type.String({ minLength: 1, maxLength: 256 }),
  confirm: Type.Literal(true),
  immediate: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/** F23 `POST /api/admin/accounts/:accountId/deletion` (self-hosted, administrator): the request for another account, without its data. */
export const AdminAccountDeletionRequestSchema = Type.Object({
  commandId: UuidV7,
  confirm: Type.Literal(true),
}, { additionalProperties: false });

/**
 * 202 of both requests. `deleteAfter`: end of the grace period, null for «Cancella subito». `cancelCode`: the one-time code that cancels
 * the learner's own request (128 random bits, base64url), shown only in this receipt; null for the administrator's request, for «Cancella
 * subito» and for a replayed command. No data of the account.
 */
export const AccountDeletionReceiptSchema = Type.Object({
  status: Type.Literal('accepted'),
  requestId: Uuid,
  deleteAfter: Type.Union([IsoDateTime, Type.Null()]),
  cancelCode: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
}, { additionalProperties: false });

/**
 * F23 `GET /api/account/deletion` (with a session): the section «Cancella l'account». A session exists only without a pending request
 * (the request blocks the account), so the status is `none`; the export is proposed before the request.
 */
export const AccountDeletionStatusSchema = Type.Object({
  status: Type.Literal('none'),
  exportProposal: Type.Object({ command: Type.Literal('request_data_export') }, { additionalProperties: false }),
  graceDays: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

/**
 * F23 `POST /api/account/deletion/cancel`: without a session (the request revoked them). With the one-time code of the receipt (no attempt
 * limit), or with the password of the requester under the login's limit.
 */
export const CancelAccountDeletionSchema = Type.Union([
  Type.Object({
    identifier: Type.String({ minLength: 1, maxLength: 254 }),
    cancelCode: Type.String({ minLength: 1, maxLength: 64 }),
  }, { additionalProperties: false }),
  Type.Object({
    identifier: Type.String({ minLength: 1, maxLength: 254 }),
    password: Type.String({ minLength: 1, maxLength: 256 }),
  }, { additionalProperties: false }),
]);

export const AccountDeletionCancelledSchema = Type.Object({ status: Type.Literal('cancelled') }, { additionalProperties: false });

/**
 * 403 of the login of an account with a pending deletion, once the password is verified: when the account goes and whether this person
 * can cancel (the learner's own request; one of the administrator is cancelled by the administrator).
 */
export const AccountClosingLoginErrorSchema = Type.Object({
  error: Type.Literal('account_closing'),
  message: Type.String(),
  deleteAfter: IsoDateTime,
  cancellable: Type.Boolean(),
}, { additionalProperties: false });

/** F23 `GET /api/admin/telemetry-deletions`: the state of the removal requests sent to the collector, with no identity of an account. */
export const AdminTelemetryDeletionSchema = Type.Object({
  requestId: Uuid,
  origin: TelemetryDeletionRequestViewSchema.properties.origin,
  requestedAt: IsoDateTime,
  local: TelemetryDeletionRequestViewSchema.properties.local,
  remote: TelemetryDeletionRequestViewSchema.properties.remote,
}, { additionalProperties: false });
export const AdminTelemetryDeletionsSchema = Type.Array(AdminTelemetryDeletionSchema);

/** One entry of the minimal deletion register (`mentat deletion-log --json`): random identifiers, kind and date only. */
export const DeletionLogEntrySchema = Type.Object({
  entryId: Uuid,
  kind: Type.Union([
    Type.Literal('project'), Type.Literal('session'), Type.Literal('attachment'), Type.Literal('telemetry_request'),
    Type.Literal('account_deletion_requested'), Type.Literal('account_deletion_cancelled'), Type.Literal('account_deletion_completed'),
    Type.Literal('personal_credential'), Type.Literal('notebook_item'),
  ]),
  objectId: Uuid,
  at: IsoDateTime,
}, { additionalProperties: false });

export type RequestAccountDeletion = Static<typeof RequestAccountDeletionSchema>;
export type AdminAccountDeletionRequest = Static<typeof AdminAccountDeletionRequestSchema>;
export type AccountDeletionReceipt = Static<typeof AccountDeletionReceiptSchema>;
export type AccountDeletionStatus = Static<typeof AccountDeletionStatusSchema>;
export type CancelAccountDeletion = Static<typeof CancelAccountDeletionSchema>;
export type AccountClosingLoginError = Static<typeof AccountClosingLoginErrorSchema>;
export type AdminTelemetryDeletion = Static<typeof AdminTelemetryDeletionSchema>;
export type DeletionLogEntry = Static<typeof DeletionLogEntrySchema>;
