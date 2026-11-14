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
    Type.Literal('key_missing'),
    Type.Literal('key_unreadable'),
    Type.Literal('key_wrong'),
    Type.Literal('key_check_missing'),
    Type.Literal('secret_corrupt'),
  ]),
  observedAt: Type.Union([IsoDateTime, Type.Null()]),
  retryAt: Type.Union([IsoDateTime, Type.Null()]),
}, { additionalProperties: false });

export type PersonalProviderStatus = Static<typeof PersonalProviderStatusSchema>;
