import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createImmutableModelConfiguration, createPiModelSession, invokePiAi, PiAiInvocationError } from '@mentat/llm';
import { classifyProviderAttempt } from '@mentat/engine';
import { observationForError } from './provider-verifications';

let mode: 'drop' | 'broken_stream' | 'server_error' = 'drop';
const chunk = `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'in corso' }, finish_reason: null }] })}\n\n`;
const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    if (mode === 'drop') request.socket.destroy();
    else if (mode === 'server_error') response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'failed' } }));
    else {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      // The stream breaks once the response has begun.
      response.write(chunk, () => response.destroy());
    }
  });
});

const configuration = createImmutableModelConfiguration({
  role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'controlled-provider',
  endpointCredentialId: '123e4567-e89b-42d3-a456-426614174001', apiKeyCredentialId: null, parameters: {},
});
let endpoint = '';

beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  provider.closeAllConnections();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

async function invocationError(): Promise<unknown> {
  try {
    await invokePiAi({ ...createPiModelSession({ configuration, endpoint }), input: 'ping', silenceTimeoutMs: 5_000, firstContentTimeoutMs: 5_000, totalTimeoutMs: 5_000 });
  } catch (error) {
    return error;
  }
  throw new Error('The invocation was expected to fail.');
}

describe('observationForError (decision ticket 20)', () => {
  it('calls `uncertain` a request whose connection fell before any response: the provider may have executed it', async () => {
    mode = 'drop';
    const error = await invocationError();
    expect(error).toBeInstanceOf(PiAiInvocationError);
    expect(classifyProviderAttempt(observationForError(error)).class).toBe('uncertain');
  });

  it('keeps `failed` for a stream broken after the response began, and for an error status', async () => {
    mode = 'broken_stream';
    expect(classifyProviderAttempt(observationForError(await invocationError())).class).toBe('failed');
    mode = 'server_error';
    expect(classifyProviderAttempt(observationForError(await invocationError())).class).toBe('failed');
  });
});
