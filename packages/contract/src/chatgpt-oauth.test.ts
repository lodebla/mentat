import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ChatGPTOAuthCallbackRequestSchema,
  ChatGPTOAuthLoginSnapshotSchema,
  ChatGPTOAuthLoginStartedSchema,
} from './chatgpt-oauth';

const loginId = '123e4567-e89b-42d3-a456-426614174001';

describe('ChatGPT OAuth contracts', () => {
  it('returns only the authorization URL and opaque login identity', () => {
    expect(Value.Check(ChatGPTOAuthLoginStartedSchema, {
      loginId,
      authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=opaque',
    })).toBe(true);
    expect(Value.Check(ChatGPTOAuthLoginStartedSchema, {
      loginId,
      authorizationUrl: 'not-a-uri',
    })).toBe(false);
    expect(Value.Check(ChatGPTOAuthLoginStartedSchema, {
      loginId,
      authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?state=opaque',
      accessToken: 'not-public',
    })).toBe(false);
  });

  it('accepts only a bounded final callback URL and public connection state', () => {
    expect(Value.Check(ChatGPTOAuthCallbackRequestSchema, { callbackUrl: 'http://127.0.0.1:1455/auth/callback?code=code&state=state' })).toBe(true);
    expect(Value.Check(ChatGPTOAuthLoginSnapshotSchema, { loginId, status: 'connected' })).toBe(true);
    expect(Value.Check(ChatGPTOAuthLoginSnapshotSchema, { loginId, status: 'connected', accessToken: 'secret' })).toBe(false);
  });
});
