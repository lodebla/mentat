import { Type } from '@sinclair/typebox';
import type { Tool } from '@earendil-works/pi-ai';
import type { ProviderApi, ProviderRole } from '@mentat/contract';
import { roleRequiresToolVerification } from './model-configurations';
import { chatgptRequestViolations } from './role-verification';
import { toStrictToolSchema } from './strict-schema';

export const MODEL_VERIFICATION_TOOL_NAME = 'mentat_model_verification';

export const ModelVerificationToolArgumentsSchema = Type.Object(
  {
    ready: Type.Boolean(),
    summary: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);

export const MODEL_VERIFICATION_TOOL: Tool = {
  name: MODEL_VERIFICATION_TOOL_NAME,
  description: 'Report a brief technical verification result for the configured model role.',
  parameters: ModelVerificationToolArgumentsSchema,
};

export interface ProviderRequestCapabilities {
  strictTools: boolean;
  parallelToolCallsDisabled: boolean;
  /** Sign in with ChatGPT only: the request as sent offered a tool with a namespace. */
  namespacedTools?: boolean;
  /** Sign in with ChatGPT only: request fields that endpoint refuses. */
  disallowedParameters?: readonly string[];
}

export interface PolicyAppliedPayload {
  readonly payload: unknown;
  readonly capabilities: ProviderRequestCapabilities;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** `strict: true` needs a schema inside the strict subset: the tool's schema is sent as `toStrictToolSchema` derives it. */
function strictTool(tool: unknown): { readonly tool: unknown; readonly strict: boolean } {
  const outer = record(tool);
  if (!outer) return { tool, strict: false };
  const nested = record(outer.function);
  if (nested) {
    const functionTool = { ...nested, parameters: toStrictToolSchema(nested.parameters), strict: true };
    return { tool: { ...outer, function: functionTool }, strict: true };
  }
  return { tool: { ...outer, parameters: toStrictToolSchema(outer.parameters), strict: true }, strict: true };
}

/**
 * Anthropic refuses a forced tool choice (`any`, `tool`) while extended thinking is on, and pi-ai puts `thinking` in the request whenever
 * it is (budget or adaptive, also for the models whose catalog forces adaptive thinking). Such a request lets the model choose (`auto`):
 * the call stays mandatory, as the verification and every role refuse an answer without it.
 */
function anthropicThinkingOn(payload: Record<string, unknown>): boolean {
  const thinking = record(payload.thinking);
  return thinking !== undefined && thinking.type !== 'disabled';
}

export function applyModelVerificationPayloadPolicy(
  payload: unknown,
  api: ProviderApi,
  role: ProviderRole,
): PolicyAppliedPayload {
  const source = record(payload);
  if (!source || !roleRequiresToolVerification(role)) {
    return { payload, capabilities: { strictTools: false, parallelToolCallsDisabled: false } };
  }
  if (api === 'anthropic-messages') {
    const type = anthropicThinkingOn(source) ? 'auto' : 'any';
    return {
      payload: { ...source, tool_choice: { type, disable_parallel_tool_use: true } },
      capabilities: { strictTools: false, parallelToolCallsDisabled: true },
    };
  }
  const tools = Array.isArray(source.tools) ? source.tools : [];
  const strict = tools.map(strictTool);
  const responseInput = api === 'openai-responses' && Array.isArray(source.input) ? source.input : undefined;
  const responseTools: Array<{ readonly tool: unknown; readonly strict: boolean }> = [];
  const nextInput = responseInput?.map((item) => {
    const entry = record(item);
    if (entry?.type !== 'additional_tools' || !Array.isArray(entry.tools)) return item;
    const strictResponseTools = entry.tools.map(strictTool);
    responseTools.push(...strictResponseTools);
    return { ...entry, tools: strictResponseTools.map(({ tool }) => tool) };
  });
  const allTools = [...strict, ...responseTools];
  const next: Record<string, unknown> = {
    ...source,
    ...(tools.length > 0 ? { tools: strict.map(({ tool }) => tool) } : {}),
    ...(responseTools.length > 0 && nextInput ? { input: nextInput } : {}),
    tool_choice: 'required',
    parallel_tool_calls: false,
  };
  return {
    payload: next,
    capabilities: {
      strictTools: allTools.length > 0 && allTools.every(({ strict: isStrict }) => isStrict),
      parallelToolCallsDisabled: next.parallel_tool_calls === false,
    },
  };
}

export function createModelVerificationPayloadHook(
  api: ProviderApi,
  role: ProviderRole,
  observed: ProviderRequestCapabilities,
  chatgptSubscription = false,
): (payload: unknown) => unknown {
  return (payload) => {
    const result = applyModelVerificationPayloadPolicy(payload, api, role);
    observed.strictTools = result.capabilities.strictTools;
    observed.parallelToolCallsDisabled = result.capabilities.parallelToolCallsDisabled;
    if (chatgptSubscription) Object.assign(observed, chatgptRequestViolations(result.payload));
    return result.payload;
  };
}

