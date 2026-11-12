import './formats';
import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });

export const ChatGPTOAuthLoginStartedSchema = Type.Object({
  loginId: Uuid,
  authorizationUrl: Type.String({ minLength: 1, maxLength: 4096, format: 'uri' }),
}, { additionalProperties: false });

export const ChatGPTOAuthCallbackRequestSchema = Type.Object({
  callbackUrl: Type.String({ minLength: 1, maxLength: 4096 }),
}, { additionalProperties: false });

export const ChatGPTOAuthLoginSnapshotSchema = Type.Object({
  loginId: Uuid,
  status: Type.Union([Type.Literal('pending'), Type.Literal('connected'), Type.Literal('failed')]),
}, { additionalProperties: false });

export type ChatGPTOAuthLoginStarted = Static<typeof ChatGPTOAuthLoginStartedSchema>;
export type ChatGPTOAuthCallbackRequest = Static<typeof ChatGPTOAuthCallbackRequestSchema>;
export type ChatGPTOAuthLoginSnapshot = Static<typeof ChatGPTOAuthLoginSnapshotSchema>;
