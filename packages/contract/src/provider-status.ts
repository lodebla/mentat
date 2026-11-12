import { Type, type Static } from '@sinclair/typebox';

const IsoDateTime = Type.String({ format: 'date-time' });

export const PersonalProviderStatusSchema = Type.Object({
  state: Type.Union([
    Type.Literal('not_connected'),
    Type.Literal('unknown'),
    Type.Literal('available'),
    Type.Literal('provider_busy'),
    Type.Literal('quota_exhausted'),
    Type.Literal('reconnect_required'),
  ]),
  observedAt: Type.Union([IsoDateTime, Type.Null()]),
  retryAt: Type.Union([IsoDateTime, Type.Null()]),
}, { additionalProperties: false });

export type PersonalProviderStatus = Static<typeof PersonalProviderStatusSchema>;
