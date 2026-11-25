import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });

/** F22 `POST /api/commands/request_data_export`: «Esporta i miei dati». */
export const RequestDataExportSchema = Type.Object({ commandId: UuidV7 }, { additionalProperties: false });

/** 202: the export is queued; `cursor` is the `Last-Event-ID` from which the account stream reports it. */
export const DataExportReceiptSchema = Type.Object({
  status: Type.Literal('accepted'),
  commandId: UuidV7,
  exportId: Uuid,
  workId: Uuid,
  cursor: Type.String({ pattern: '^\\d+$' }),
  acceptedAt: IsoDateTime,
}, { additionalProperties: false });

export const DataExportStatusSchema = Type.Union([
  Type.Literal('pending'), Type.Literal('running'), Type.Literal('completed'), Type.Literal('expired'), Type.Literal('failed'),
]);

/** F22 `GET /api/account/data-export`: the account's latest export, or null. `downloadUrl` only while the archive can be downloaded. */
export const DataExportViewSchema = Type.Object({
  exportId: Uuid,
  status: DataExportStatusSchema,
  progress: Type.Object({ done: Type.Integer({ minimum: 0 }), total: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  requestedAt: IsoDateTime,
  completedAt: Type.Union([IsoDateTime, Type.Null()]),
  expiresAt: Type.Union([IsoDateTime, Type.Null()]),
  downloadUrl: Type.Union([Type.String(), Type.Null()]),
  byteSize: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });

/** F22 `GET /api/account/notifications`: what the app tells the learner; never contents. */
export const AccountNotificationSchema = Type.Object({
  kind: Type.Literal('data_export_ready'),
  exportId: Uuid,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
}, { additionalProperties: false });

export type RequestDataExport = Static<typeof RequestDataExportSchema>;
export type DataExportReceipt = Static<typeof DataExportReceiptSchema>;
export type DataExportStatus = Static<typeof DataExportStatusSchema>;
export type DataExportView = Static<typeof DataExportViewSchema>;
export type AccountNotification = Static<typeof AccountNotificationSchema>;
