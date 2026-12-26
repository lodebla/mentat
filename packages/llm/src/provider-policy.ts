import type { ProviderApi, ProviderRole } from '@mentat/contract';
import { roleRequiresToolVerification } from './model-configurations';
import { chatgptRequestViolations } from './role-verification';
import { toStrictToolSchema } from './strict-schema';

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

/**
 * Anthropic's limits across the strict schemas of one request (structured outputs, «Schema complexity limits»): strict tools,
 * optional parameters, parameters with a union. Beyond them it refuses the request with a 400. Counted at every depth.
 */
const ANTHROPIC_STRICT_LIMITS = { tools: 20, optional: 24, unions: 16 } as const;

function anthropicComplexity(schema: unknown, total: { optional: number; unions: number }): { optional: number; unions: number } {
  const node = record(schema);
  if (!node) return total;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  for (const [key, property] of Object.entries(record(node.properties) ?? {})) {
    if (!required.has(key)) total.optional += 1;
    const child = record(property);
    if (Array.isArray(child?.anyOf) || Array.isArray(child?.type)) total.unions += 1;
    anthropicComplexity(property, total);
  }
  anthropicComplexity(node.items, total);
  if (Array.isArray(node.anyOf)) for (const variant of node.anyOf) anthropicComplexity(variant, total);
  return total;
}

/**
 * The request with its tools strict: those of `tools` and those added mid-conversation (`tool_addition` blocks), pi-ai's deferred
 * placeholder aside (never active, never callable). Undefined when the request offers no tool or its strict schemas would pass
 * Anthropic's limits: it then goes as it is, and its tools are not strict.
 */
function anthropicStrictRequest(source: Record<string, unknown>): Record<string, unknown> | undefined {
  const sent: Record<string, unknown>[] = [];
  const strictTool = (tool: unknown): unknown => {
    const definition = record(tool);
    if (!definition || definition.defer_loading === true) return tool;
    const strict = { ...definition, input_schema: toStrictToolSchema(definition.input_schema, 'anthropic'), strict: true };
    sent.push(strict);
    return strict;
  };
  const tools = Array.isArray(source.tools) ? source.tools.map(strictTool) : undefined;
  const messages = Array.isArray(source.messages) ? source.messages.map((message) => {
    const entry = record(message);
    if (!entry || !Array.isArray(entry.content) || !entry.content.some((block) => record(block)?.type === 'tool_addition')) return message;
    return {
      ...entry,
      content: entry.content.map((block) => {
        const addition = record(block);
        const added = record(addition?.tool);
        return addition?.type === 'tool_addition' && added ? { ...addition, tool: { ...added, definition: strictTool(added.definition) } } : block;
      }),
    };
  }) : undefined;
  const { optional, unions } = sent.reduce<{ optional: number; unions: number }>((total, tool) => anthropicComplexity(tool.input_schema, total), { optional: 0, unions: 0 });
  if (sent.length === 0 || sent.length > ANTHROPIC_STRICT_LIMITS.tools || optional > ANTHROPIC_STRICT_LIMITS.optional || unions > ANTHROPIC_STRICT_LIMITS.unions) {
    return undefined;
  }
  return { ...source, ...(tools ? { tools } : {}), ...(messages ? { messages } : {}) };
}

/** Only report a limit crossed by the installation. The existing policy still judges the model and the built-in tools. */
export function anthropicPluginLimit(core: readonly { parameters: unknown }[], extensions: readonly { parameters: unknown }[]): string | null {
  if (!extensions.length) return null;
  const counts = { tools: core.length, optional: 0, unions: 0 };
  for (const tool of core) anthropicComplexity(tool.parameters, counts);
  const baseline = { ...counts };
  counts.tools += extensions.length;
  for (const tool of extensions) anthropicComplexity(tool.parameters, counts);
  const labels = { tools: 'strumenti', optional: 'parametri facoltativi', unions: 'parametri con unione' };
  for (const key of ['tools', 'optional', 'unions'] as const) {
    const limit = ANTHROPIC_STRICT_LIMITS[key];
    if (baseline[key] <= limit && counts[key] > limit) {
      return `Con i plugin installati la richiesta ha ${counts[key]} ${labels[key]} (limite Anthropic: ${limit}). Riduci le estensioni del ruolo e riavvia i servizi, oppure scegli un altro fornitore.`;
    }
  }
  return null;
}

/** `anthropicStrictTools`: the model's catalog entry supports strict tools (`compat.supportsStrictTools`). */
export function applyModelVerificationPayloadPolicy(
  payload: unknown,
  api: ProviderApi,
  role: ProviderRole,
  anthropicStrictTools = false,
): PolicyAppliedPayload {
  const source = record(payload);
  if (!source || !roleRequiresToolVerification(role)) {
    return { payload, capabilities: { strictTools: false, parallelToolCallsDisabled: false } };
  }
  if (api === 'anthropic-messages') {
    const strict = anthropicStrictTools ? anthropicStrictRequest(source) : undefined;
    const type = anthropicThinkingOn(source) ? 'auto' : 'any';
    return {
      payload: { ...(strict ?? source), tool_choice: { type, disable_parallel_tool_use: true } },
      capabilities: { strictTools: strict !== undefined, parallelToolCallsDisabled: true },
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
  options: { readonly chatgptSubscription: boolean; readonly anthropicStrictTools: boolean },
): (payload: unknown) => unknown {
  return (payload) => {
    const result = applyModelVerificationPayloadPolicy(payload, api, role, options.anthropicStrictTools);
    observed.strictTools = result.capabilities.strictTools;
    observed.parallelToolCallsDisabled = result.capabilities.parallelToolCallsDisabled;
    if (options.chatgptSubscription) Object.assign(observed, chatgptRequestViolations(result.payload));
    return result.payload;
  };
}

