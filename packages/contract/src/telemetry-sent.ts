import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });
const Cursor = Type.String({ pattern: '^\\d+$' });
const TelemetryCopyLevelSchema = Type.Union([Type.Literal('content'), Type.Literal('quality')]);

/**
 * «Dati inviati» (I16): a Content copy or a Quality report actually sent (2xx of the collector) and not yet expired. A Quality report is of
 * the instance: the learner sees only that it left, in a period they contributed to, never its content; it is an aggregate, so no deletion
 * request names it and it stays `sent` until it expires. `destination` is null for what was sent before the destination was recorded.
 */
export const TelemetrySentEntrySchema = Type.Object({
  level: TelemetryCopyLevelSchema,
  copyId: Type.Optional(Uuid),
  reportId: Type.Optional(Uuid),
  destination: Type.Union([Type.String(), Type.Null()]),
  period: Type.Object({ from: IsoDateTime, to: IsoDateTime }, { additionalProperties: false }),
  collectedAt: IsoDateTime,
  sentAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: Type.Union([Type.Literal('sent'), Type.Literal('deletion_requested')]),
}, { additionalProperties: false });

/**
 * A copy prepared and not sent yet, withdrawn by a revocation and never sent, or handed to the collector without an answer that says
 * whether it took it (`uncertain`: a deletion request names it). No text of the copy.
 */
export const TelemetryNotSentEntrySchema = Type.Object({
  level: Type.Literal('content'),
  copyId: Uuid,
  collectedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: Type.Union([Type.Literal('prepared'), Type.Literal('never_sent'), Type.Literal('uncertain')]),
}, { additionalProperties: false });

/**
 * A deletion request and its actual state: `local` the local copies are removed; `remote` the request was accepted by the collector
 * (`delivered_unconfirmed`: never a confirmation, which no real service, protocol and credentials can give yet), could not be delivered
 * before what it names expired, or was not needed (nothing had left).
 */
export const TelemetryDeletionRequestViewSchema = Type.Object({
  requestId: Uuid,
  commandId: Type.Union([Uuid, Type.Null()]),
  origin: Type.Union([Type.Literal('learner'), Type.Literal('targeted_erasure'), Type.Literal('account_deletion')]),
  requestedAt: IsoDateTime,
  copyIds: Type.Array(Uuid),
  local: Type.Union([Type.Literal('pending'), Type.Literal('removed')]),
  remote: Type.Union([Type.Literal('pending'), Type.Literal('delivered_unconfirmed'), Type.Literal('undeliverable'), Type.Literal('not_needed')]),
}, { additionalProperties: false });

/** `GET /api/telemetry/sent`: the lists, newest first and bounded (`totals` counts them all), and the cursor of the event stream. */
export const TelemetrySentViewSchema = Type.Object({
  subject: Type.Union([Uuid, Type.Null()]),
  sent: Type.Array(TelemetrySentEntrySchema),
  notSent: Type.Array(TelemetryNotSentEntrySchema),
  totals: Type.Object({ sent: Type.Integer({ minimum: 0 }), notSent: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  deletionRequests: Type.Array(TelemetryDeletionRequestViewSchema),
  cursor: Cursor,
}, { additionalProperties: false });

export const RequestTelemetryDeletionRequestSchema = Type.Object({ commandId: Uuid }, { additionalProperties: false });

export const TelemetryDeletionReceiptSchema = Type.Object({
  status: Type.Literal('accepted'),
  requestId: Uuid,
  cursor: Cursor,
}, { additionalProperties: false });

/** Data of the `telemetry_deletion_updated` event of `GET /api/telemetry/sent/events`. */
export const TelemetryDeletionUpdatedSchema = Type.Object({
  requestId: Uuid,
  local: TelemetryDeletionRequestViewSchema.properties.local,
  remote: TelemetryDeletionRequestViewSchema.properties.remote,
}, { additionalProperties: false });

export type TelemetrySentEntry = Static<typeof TelemetrySentEntrySchema>;
export type TelemetryNotSentEntry = Static<typeof TelemetryNotSentEntrySchema>;
export type TelemetryDeletionRequestView = Static<typeof TelemetryDeletionRequestViewSchema>;
export type TelemetrySentView = Static<typeof TelemetrySentViewSchema>;
export type RequestTelemetryDeletionRequest = Static<typeof RequestTelemetryDeletionRequestSchema>;
export type TelemetryDeletionReceipt = Static<typeof TelemetryDeletionReceiptSchema>;
export type TelemetryDeletionUpdated = Static<typeof TelemetryDeletionUpdatedSchema>;
