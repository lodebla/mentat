import { Type, type Static } from '@sinclair/typebox';
import { ProviderApiSchema, ProviderRoleSchema } from './provider-verification';

const ModelConfigId = Type.String({ pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 });
const DisclosureId = Type.String({ pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 });
const IsoDateTime = Type.String({ format: 'date-time' });

export const ProviderDisclosureSchema = Type.Object({
  role: ProviderRoleSchema,
  modelConfigId: ModelConfigId,
  provider: Type.Union([Type.Literal('openai'), Type.Literal('openai-compatible'), Type.Literal('anthropic')]),
  api: ProviderApiSchema,
  accessMode: Type.Union([Type.Literal('api_key'), Type.Literal('local'), Type.Literal('subscription')]),
  model: Type.String({ minLength: 1, maxLength: 160 }),
  verificationStatus: Type.Union([
    Type.Literal('experimental'),
    Type.Literal('verified'),
    Type.Literal('limited'),
    Type.Literal('unsuitable'),
  ]),
  conditionsSummary: Type.Union([Type.String({ maxLength: 2000 }), Type.Null()]),
  disclosureId: DisclosureId,
  acknowledgedAt: Type.Union([IsoDateTime, Type.Null()]),
}, { additionalProperties: false });

export const ProviderDisclosureListSchema = Type.Array(ProviderDisclosureSchema);
export const AcknowledgeProviderDisclosureRequestSchema = Type.Object({
  role: ProviderRoleSchema,
  disclosureId: DisclosureId,
}, { additionalProperties: false });

export type ProviderDisclosure = Static<typeof ProviderDisclosureSchema>;
export type AcknowledgeProviderDisclosureRequest = Static<typeof AcknowledgeProviderDisclosureRequestSchema>;
