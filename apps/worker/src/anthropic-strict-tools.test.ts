import { describe, expect, it } from 'vitest';
import { applyModelVerificationPayloadPolicy, CORE_TUTOR_TOOLS, HISTORY_TUTOR_TOOLS, OPEN_NODE_TUTOR_TOOL, REPOSITORY_TUTOR_TOOLS } from '@mentat/llm';
import type { ProviderRole } from '@mentat/contract';
import { artifactTool } from './static-artifacts';

type Json = Record<string, unknown>;
interface AnthropicTool { readonly name: string; readonly strict?: boolean; readonly input_schema: Json }

/**
 * What Anthropic refuses in a strict tool schema, from its documented limits
 * (https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations): a keyword outside the supported
 * ones (numeric and string constraints, `maxItems`, `minItems` other than 0 or 1, `oneOf`, `not`), an object that accepts unknown
 * properties, `anyOf` beside `type` or `properties`, an unsupported string format, a regular expression with a lookaround, a
 * backreference or a word boundary.
 */
const SUPPORTED = new Set(['type', 'description', 'title', 'enum', 'const', 'anyOf', 'allOf', '$ref', '$defs', 'definitions', 'default',
  'required', 'additionalProperties', 'properties', 'items', 'format', 'minItems', 'pattern']);
const FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);

function violations(schema: unknown, path = '/'): string[] {
  const node = schema as Json;
  const found = Object.keys(node).filter((key) => !SUPPORTED.has(key)).map((key) => `${path} keyword ${key}`);
  if (node.minItems !== undefined && node.minItems !== 0 && node.minItems !== 1) found.push(`${path} minItems ${String(node.minItems)}`);
  if (node.format !== undefined && !FORMATS.has(String(node.format))) found.push(`${path} format ${String(node.format)}`);
  if (typeof node.pattern === 'string' && /\(\?[=!<]|\\[1-9bB]/.test(node.pattern)) found.push(`${path} pattern ${node.pattern}`);
  if (node.anyOf !== undefined && (node.type !== undefined || node.properties !== undefined)) found.push(`${path} anyOf beside type or properties`);
  if (node.type === 'object' && node.additionalProperties !== false) found.push(`${path} accepts unknown properties`);
  for (const [key, property] of Object.entries((node.properties ?? {}) as Json)) found.push(...violations(property, `${path}${key}/`));
  if (node.items) found.push(...violations(node.items, `${path}items/`));
  for (const [index, variant] of ((node.anyOf ?? []) as unknown[]).entries()) found.push(...violations(variant, `${path}anyOf/${index}/`));
  return found;
}

/** The counts Anthropic limits across every strict schema of one request: optional parameters (24) and parameters with a union (16). */
function complexity(schema: unknown, total = { optional: 0, unions: 0 }): { optional: number; unions: number } {
  const node = schema as Json;
  const required = new Set((node.required ?? []) as string[]);
  for (const [key, property] of Object.entries((node.properties ?? {}) as Json)) {
    if (!required.has(key)) total.optional += 1;
    const child = property as Json;
    if (Array.isArray(child.anyOf) || Array.isArray(child.type)) total.unions += 1;
    complexity(child, total);
  }
  if (node.items) complexity(node.items, total);
  for (const variant of (node.anyOf ?? []) as unknown[]) complexity(variant, total);
  return total;
}

/** The tools of an Anthropic request as pi-ai 1.10.0 sends them (`convertTools`): the schema's object keywords only, under `input_schema`. */
function anthropicRequest(tools: readonly { name: string; description: string; parameters: unknown }[]): Json {
  return {
    tools: tools.map((tool) => {
      const schema = JSON.parse(JSON.stringify(tool.parameters)) as Json;
      return {
        name: tool.name,
        description: tool.description,
        input_schema: {
          type: 'object', properties: schema.properties ?? {}, required: schema.required ?? [],
          ...(schema.additionalProperties === undefined ? {} : { additionalProperties: schema.additionalProperties }),
        },
      };
    }),
  };
}

function sent(tools: readonly { name: string; description: string; parameters: unknown }[], role: ProviderRole) {
  const result = applyModelVerificationPayloadPolicy(anthropicRequest(tools), 'anthropic-messages', role, true);
  return { tools: (result.payload as { tools: AnthropicTool[] }).tools, capabilities: result.capabilities };
}

describe('Anthropic strict tools', () => {
  it.each(['diagram', 'chart', 'interactive_chart'] as const)('sends submit_artifact for a %s strict, inside the documented subset and limits', (type) => {
    const { tools, capabilities } = sent([artifactTool(type)], 'artifact_generator');

    expect(capabilities.strictTools).toBe(true);
    expect(tools[0]!.strict).toBe(true);
    expect(violations(tools[0]!.input_schema)).toEqual([]);
    const { optional, unions } = complexity(tools[0]!.input_schema);
    expect(optional).toBeLessThanOrEqual(24);
    expect(unions).toBeLessThanOrEqual(16);
  });

  it('sends each Tutor tool strict, inside the documented subset', () => {
    const tutorTools = [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, OPEN_NODE_TUTOR_TOOL];
    const found = tutorTools.flatMap((tool) => {
      const [declared] = sent([tool], 'tutor').tools;
      return declared!.strict === true ? violations(declared!.input_schema).map((violation) => `${tool.name}: ${violation}`) : [`${tool.name}: not strict`];
    });
    expect(found).toEqual([]);
  });

  it('does not send strict a set of tools beyond the documented limits, which Anthropic would refuse with a 400', () => {
    const tutorTools = [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, OPEN_NODE_TUTOR_TOOL];
    const request = anthropicRequest(tutorTools);
    const total = (request.tools as AnthropicTool[]).reduce((sum, tool) => complexity(tool.input_schema, sum), { optional: 0, unions: 0 });
    expect(total.optional).toBeGreaterThan(24);

    const { tools, capabilities } = sent(tutorTools, 'tutor');
    expect(capabilities.strictTools).toBe(false);
    expect(tools.every((tool) => tool.strict === undefined)).toBe(true);
  });
});
