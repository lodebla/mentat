import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentTools,
  type Api,
  type Model,
  type Provider,
  type ProviderStreams,
  type StreamFunction,
  type StreamOptions,
  type ThinkingLevel,
  type ToolCall,
} from '@earendil-works/pi-ai';
import type { CatalogPrice } from '@mentat/engine';
import type { ModelConfigurationRequest, ProviderApi } from '@mentat/contract';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import { MODEL_VERIFICATION_TOOL, createModelVerificationPayloadHook, type ProviderRequestCapabilities } from './provider-policy';
import { roleRequiresToolVerification, type ImmutableModelConfiguration } from './model-configurations';
import { dropStrictNulls } from './strict-schema';

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const providerApis: Readonly<Record<ProviderApi, ProviderStreams>> = {
  'openai-responses': { stream: openaiResponses.stream, streamSimple: openaiResponses.streamSimple },
  'openai-completions': { stream: openaiCompletions.stream, streamSimple: openaiCompletions.streamSimple },
  'anthropic-messages': { stream: anthropicMessages.stream, streamSimple: anthropicMessages.streamSimple },
};

/**
 * Every consumer of a session reads tool-call arguments that follow the tool's own schema: a strict-mode provider sends `null`
 * for an optional property it would have omitted (`toStrictToolSchema`), and those nulls are removed as the response passes.
 */
function withContractArguments<Options extends StreamOptions>(run: StreamFunction<Api, Options>): StreamFunction<Api, Options> {
  return (model, context, options) => {
    const schemas = new Map(getCurrentTools(context.messages).map((tool) => [tool.name, tool.parameters]));
    const clean = (call: ToolCall) => {
      const schema = schemas.get(call.name);
      if (schema) call.arguments = dropStrictNulls(schema, call.arguments) as ToolCall['arguments'];
    };
    const source = run(model, context, options);
    const output = createAssistantMessageEventStream();
    void (async () => {
      try {
        for await (const event of source) {
          if (event.type === 'toolcall_end') clean(event.toolCall);
          if (event.type === 'done') for (const part of event.message.content) if (part.type === 'toolCall') clean(part);
          output.push(event);
        }
      } finally {
        output.end();
      }
    })();
    return output;
  };
}

export interface PiModelSession {
  readonly provider: Provider;
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly reasoning?: ThinkingLevel;
  readonly systemPrompt: string;
  readonly tools?: readonly [typeof MODEL_VERIFICATION_TOOL];
  readonly capabilities: ProviderRequestCapabilities;
  readonly onPayload: (payload: unknown, model: Model<Api>) => unknown;
  readonly catalogPrice?: CatalogPrice;
}

export function createPiModelSession(input: {
  readonly configuration: ImmutableModelConfiguration | ModelConfigurationRequest;
  readonly endpoint?: string | null;
  readonly apiKey?: string | null;
}): PiModelSession {
  const { configuration } = input;
  if (configuration.provider === 'openai-compatible' && !input.endpoint) {
    throw new TypeError('OpenAI-compatible model configuration requires an endpoint credential.');
  }
  if (configuration.accessMode === 'api_key' && !input.apiKey) {
    throw new TypeError('Model configuration requires a linked API key credential.');
  }
  const baseUrl = input.endpoint ?? (configuration.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
  const parsedBaseUrl = new URL(baseUrl);
  if (parsedBaseUrl.protocol !== 'https:' && parsedBaseUrl.protocol !== 'http:') {
    throw new TypeError('Provider endpoint must use HTTP or HTTPS.');
  }
  const catalog = configuration.provider === 'anthropic'
    ? anthropicProvider().getModels().find((candidate) => candidate.id === configuration.model)
    : configuration.provider === 'openai'
      ? openaiProvider().getModels().find((candidate) => candidate.id === configuration.model)
      : undefined;
  const model: Model<Api> = {
    ...(catalog ?? {}),
    id: configuration.model,
    name: catalog?.name ?? configuration.model,
    api: configuration.api,
    provider: configuration.provider,
    baseUrl,
    reasoning: catalog?.reasoning ?? Boolean(configuration.parameters.reasoningEffort),
    input: ['text'],
    cost: catalog?.cost ?? ZERO_COST,
    contextWindow: catalog?.contextWindow ?? 128_000,
    maxTokens: catalog?.maxTokens ?? 4_096,
    ...(configuration.api === 'openai-responses'
      ? {
          compat: {
            ...catalog?.compat,
            supportsMidConvoSystemMessages: true,
            supportsAdditionalTools: true,
            supportsStrictMode: true,
          },
        }
      : {}),
  };
  const authProvider = configuration.provider === 'anthropic' ? anthropicProvider() : openaiProvider();
  const provider = createProvider({
    id: configuration.provider,
    name: configuration.provider === 'openai-compatible' ? 'OpenAI-compatible endpoint' : authProvider.name,
    baseUrl,
    auth: authProvider.auth,
    models: [model],
    api: { [configuration.api]: { stream: withContractArguments(providerApis[configuration.api].stream), streamSimple: withContractArguments(providerApis[configuration.api].streamSimple) } },
  });
  const capabilities: ProviderRequestCapabilities = { strictTools: false, parallelToolCallsDisabled: false };
  const requiresTool = roleRequiresToolVerification(configuration.role);
  const systemPrompt = requiresTool
    ? `Perform a technical check for the ${configuration.role} role. Call the required ${MODEL_VERIFICATION_TOOL.name} tool once with ready=true and a short summary. Do not produce a learner result.`
    : `Perform a technical check for the ${configuration.role} role. Return a brief UTF-8 confirmation. Do not produce a learner result.`;
  return {
    provider,
    model,
    ...(input.apiKey ? { apiKey: input.apiKey } : configuration.accessMode === 'local' ? { apiKey: 'mentat-local-endpoint' } : {}),
    ...(configuration.parameters.reasoningEffort ? { reasoning: configuration.parameters.reasoningEffort } : {}),
    systemPrompt,
    ...(requiresTool ? { tools: [MODEL_VERIFICATION_TOOL] as const } : {}),
    capabilities,
    onPayload: createModelVerificationPayloadHook(configuration.api, configuration.role, capabilities, {
      chatgptSubscription: configuration.accessMode === 'subscription',
      anthropicStrictTools: configuration.provider === 'anthropic' && catalog?.compat !== undefined && 'supportsStrictTools' in catalog.compat && catalog.compat.supportsStrictTools === true,
    }),
    ...(catalog?.cost ? { catalogPrice: catalog.cost } : {}),
  };
}
