import { createServer } from 'node:http';
import { once } from 'node:events';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { createImmutableModelConfiguration } from './model-configurations';
import { invokePiAi } from './provider-runtime';
import { createPiModelSession } from './provider-session';

const summaryTool = {
  name: 'submit_summary',
  description: 'Submit the summary.',
  parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
};

const localConfiguration = createImmutableModelConfiguration({
  role: 'reviewer',
  provider: 'openai-compatible',
  api: 'openai-completions',
  accessMode: 'local',
  model: 'controlled-provider',
  endpointCredentialId: '123e4567-e89b-42d3-a456-426614174001',
  apiKeyCredentialId: null,
  parameters: { reasoningEffort: 'high' },
});

describe('pi-ai provider requests', () => {
  it('only enables images for a visual Tutor, honours text-only and requires opt-in outside the catalog', () => {
    const compatible = (role: 'tutor' | 'reviewer', imageInput?: boolean) => createPiModelSession({
      configuration: { ...localConfiguration, role, parameters: imageInput === undefined ? {} : { imageInput } },
      endpoint: 'http://127.0.0.1:8080',
    }).model.input;
    expect(compatible('tutor')).not.toContain('image');
    expect(compatible('tutor', true)).toContain('image');
    expect(compatible('reviewer', true)).not.toContain('image');
    const catalog = (parameters: { imageInput?: boolean }) => createPiModelSession({
      configuration: { role: 'tutor', provider: 'anthropic', api: 'anthropic-messages', accessMode: 'api_key',
        model: 'claude-opus-5-5', endpointCredentialId: null, apiKeyCredentialId: localConfiguration.endpointCredentialId!, parameters },
      apiKey: 'controlled',
    }).model.input;
    expect(catalog({})).toContain('image');
    expect(catalog({ imageInput: false })).not.toContain('image');
  });

  it('sends strict required tools, disables parallel calls and makes one streamed HTTP request', async () => {
    const requestObserved = Promise.withResolvers<Record<string, unknown>>();
    let requestCount = 0;
    const server = createServer((request, response) => {
      void (async () => {
        requestCount += 1;
        let body = '';
        for await (const chunk of request) body += Buffer.from(chunk).toString('utf8');
        requestObserved.resolve(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled-provider","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"submit_summary","arguments":"{\\"summary\\":\\"streamed\\"}"}}]},"finish_reason":null}]}\n\n');
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled-provider","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n');
        response.end('data: [DONE]\n\n');
      })();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a TCP port.');

    try {
      const session = createPiModelSession({
        configuration: localConfiguration,
        endpoint: `http://127.0.0.1:${address.port}/v1`,
      });
      const result = await invokePiAi({
        ...session,
        tools: [summaryTool],
        input: 'Verifica l’invocazione del reviewer.',
        silenceTimeoutMs: 1_000, firstContentTimeoutMs: 1_000, totalTimeoutMs: 5_000,
      });
      const payload = await requestObserved.promise;
      const tools = payload.tools as Array<{ function?: Record<string, unknown> }>;

      expect(requestCount).toBe(1);
      expect(payload.stream).toBe(true);
      expect(payload.tool_choice).toBe('required');
      expect(payload.parallel_tool_calls).toBe(false);
      expect(tools[0]?.function?.strict).toBe(true);
      expect(result.message.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'toolCall', name: 'submit_summary' }),
      ]));
      expect(result.message.usage).toMatchObject({ input: 12, output: 3 });
      expect(session.capabilities).toEqual({ strictTools: true, parallelToolCallsDisabled: true });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('streams strict reviewer requests without unsupported ChatGPT output or sampling fields', async () => {
    const requestObserved = Promise.withResolvers<Record<string, unknown>>();
    let requestCount = 0;
    const controlledFetch = async (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requestCount += 1;
      const outbound = new Request(request, init);
      requestObserved.resolve(await outbound.json() as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { message: 'invalid_api_key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };

    const session = createPiModelSession({
      configuration: {
        role: 'reviewer',
        provider: 'openai',
        api: 'openai-responses',
        accessMode: 'subscription',
        model: 'gpt-6.1-sol',
        endpointCredentialId: null,
        apiKeyCredentialId: null,
        parameters: { reasoningEffort: 'high' },
      },
      apiKey: 'controlled-access-token',
    });
    await expect(invokePiAi({
      ...session,
      tools: [summaryTool],
      fetch: controlledFetch,
      input: 'Verifica i controlli del payload Responses.',
      silenceTimeoutMs: 1_000, firstContentTimeoutMs: 1_000, totalTimeoutMs: 5_000,
    })).rejects.toMatchObject({ status: 401 });
    const payload = await requestObserved.promise;

    expect(requestCount).toBe(1);
    expect(payload.stream).toBe(true);
    expect(payload.tool_choice).toBe('required');
    expect(payload.parallel_tool_calls).toBe(false);
    expect(payload.input).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'additional_tools',
        tools: expect.arrayContaining([expect.objectContaining({ name: 'submit_summary', strict: true })]),
      }),
    ]));
    expect(session.capabilities).toEqual({ strictTools: true, parallelToolCallsDisabled: true, namespacedTools: false, disallowedParameters: [] });
    expect(payload).not.toHaveProperty('max_output_tokens');
    expect(payload).not.toHaveProperty('temperature');
    expect(payload.reasoning).toMatchObject({ effort: 'high', summary: 'auto' });
  });



  it('preserves an authentication rejection status for Mentat classification', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'invalid_api_key' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a TCP port.');

    try {
      const session = createPiModelSession({
        configuration: localConfiguration,
        endpoint: `http://127.0.0.1:${address.port}/v1`,
      });
      await expect(invokePiAi({
        ...session,
        input: 'Verifica il rifiuto della credenziale.',
        silenceTimeoutMs: 1_000, firstContentTimeoutMs: 1_000, totalTimeoutMs: 5_000,
      })).rejects.toMatchObject({ status: 401 });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('preserves a certain rate-limit rejection and Retry-After', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
      response.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a TCP port.');

    try {
      const session = createPiModelSession({
        configuration: localConfiguration,
        endpoint: `http://127.0.0.1:${address.port}/v1`,
      });
      await expect(invokePiAi({
        ...session,
        input: 'Verifica il limite del provider.',
        silenceTimeoutMs: 1_000, firstContentTimeoutMs: 1_000, totalTimeoutMs: 5_000,
      })).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  /** The request pi-ai sends for an Anthropic configuration, answered with a 401 once observed. */
  async function anthropicRequest(model: string, reasoningEffort?: 'low') {
    const requestObserved = Promise.withResolvers<Record<string, unknown>>();
    const controlledFetch = async (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requestObserved.resolve(await new Request(request, init).json() as Record<string, unknown>);
      return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };
    const session = createPiModelSession({
      configuration: {
        role: 'artifact_generator',
        provider: 'anthropic',
        api: 'anthropic-messages',
        accessMode: 'api_key',
        model,
        endpointCredentialId: null,
        apiKeyCredentialId: '123e4567-e89b-42d3-a456-426614174002',
        parameters: reasoningEffort ? { reasoningEffort } : {},
      },
      apiKey: 'controlled-api-key',
    });
    await expect(invokePiAi({
      ...session,
      tools: [summaryTool],
      fetch: controlledFetch,
      input: 'Verifica gli strumenti strict di Anthropic.',
      silenceTimeoutMs: 1_000, firstContentTimeoutMs: 1_000, totalTimeoutMs: 5_000,
    })).rejects.toMatchObject({ status: 401 });
    const payload = await requestObserved.promise;
    return { payload, tools: payload.tools as Array<Record<string, unknown>>, capabilities: session.capabilities };
  }

  it('sends strict tools to an Anthropic model whose catalog entry supports them, the schema inside the strict subset', async () => {
    const { payload, tools, capabilities } = await anthropicRequest('claude-opus-5-5', 'low');

    expect(payload.thinking).toMatchObject({ type: 'adaptive' });
    expect(payload.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    // claude-opus-5-5 takes tool changes natively: pi-ai declares its deferred placeholder too, never active, left as it is.
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ name: 'submit_summary', strict: true, input_schema: { type: 'object', additionalProperties: false } });
    expect(tools[1]).toMatchObject({ defer_loading: true });
    expect(tools[1]).not.toHaveProperty('strict');
    // Anthropic refuses string length constraints in a strict schema: they move to the description.
    expect((tools[0]!.input_schema as { properties: Record<string, unknown> }).properties.summary)
      .toEqual({ type: 'string', description: '(minLength: 1, maxLength: 500)' });
    expect(capabilities).toEqual({ strictTools: true, parallelToolCallsDisabled: true });
  });

  it('keeps the tools of an Anthropic model outside the catalog as they are, and records them as not strict', async () => {
    const { payload, tools, capabilities } = await anthropicRequest('claude-controlled');

    expect(payload.tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(tools[0]).not.toHaveProperty('strict');
    expect(capabilities).toEqual({ strictTools: false, parallelToolCallsDisabled: true });
  });
});
