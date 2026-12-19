import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { applyModelVerificationPayloadPolicy } from './provider-policy';
import { REVIEWER_VERDICT_TOOL } from './reviewer-tool';
import { SOLVER_FEEDBACK_TOOL } from './solver-tool';
import { dropStrictNulls, toStrictToolSchema } from './strict-schema';
import { NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL } from './tutor-agent';
import { CORE_TUTOR_TOOLS, HISTORY_TUTOR_TOOLS, REPOSITORY_TUTOR_TOOLS } from './tutor-tools';

type Json = Record<string, unknown>;

/**
 * What OpenAI refuses in a strict schema, from the documented subset: a property left out of `required`, an object that accepts
 * unknown properties, a keyword outside the supported ones, a root that is not an object.
 */
function strictViolations(schema: unknown, path = '/'): string[] {
  const node = schema as Json;
  const supported = ['type', 'description', 'title', 'enum', 'const', 'anyOf', 'items', 'properties', 'required', 'additionalProperties',
    'pattern', 'format', 'multipleOf', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems'];
  const found = Object.keys(node).filter((key) => !supported.includes(key)).map((key) => `${path} keyword ${key}`);
  if (path === '/' && node.type !== 'object') found.push('/ root is not an object');
  if (node.type === undefined && node.anyOf === undefined) found.push(`${path} has no type`);
  if (node.type === 'object') {
    const properties = (node.properties ?? {}) as Json;
    if (node.additionalProperties !== false) found.push(`${path} accepts unknown properties`);
    for (const key of Object.keys(properties)) {
      if (!(node.required as string[] | undefined)?.includes(key)) found.push(`${path} required misses ${key}`);
      found.push(...strictViolations(properties[key], `${path}${key}/`));
    }
  }
  if (node.items) found.push(...strictViolations(node.items, `${path}items/`));
  for (const [index, variant] of ((node.anyOf ?? []) as unknown[]).entries()) found.push(...strictViolations(variant, `${path}anyOf/${index}/`));
  return found;
}

const Path = Type.Intersect([Type.String({ minLength: 1, pattern: '^(?!\\.)[^/]+$' }), Type.String({ pattern: '\\S' })]);
const CodeRef = Type.Object({ path: Path, startLine: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false });
const Contract = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 200 }),
  note: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  codeRefs: Type.Optional(Type.Array(CodeRef, { maxItems: 5 })),
  block: Type.Union([
    Type.Object({ kind: Type.Literal('steps'), steps: Type.Array(Type.String()), caption: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('compare'), criteria: Type.Array(Type.String()) }, { additionalProperties: false }),
  ]),
});

describe('strict tool schemas', () => {
  it('makes every property required, optional ones nullable, and keeps the contract untouched', () => {
    const before = JSON.stringify(Contract);
    const strict = toStrictToolSchema(Contract) as { properties: Record<string, Json>; required: string[]; additionalProperties: unknown };

    expect(strictViolations(strict)).toEqual([]);
    expect(strict.required).toEqual(['title', 'note', 'codeRefs', 'block']);
    expect(strict.additionalProperties).toBe(false);
    // Already nullable: left as written. Optional without null: null is added. Required: unchanged.
    expect(strict.properties.note).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(strict.properties.codeRefs).toMatchObject({ anyOf: [{ type: 'array', maxItems: 5 }, { type: 'null' }] });
    expect(strict.properties.title).toEqual({ type: 'string', description: '(minLength: 1, maxLength: 200)' });
    // An intersection is one schema; a pattern with a lookahead is described, not sent as a constraint.
    const path = (toStrictToolSchema(CodeRef) as { properties: Record<string, Json> }).properties.path;
    expect(path).toEqual({ type: 'string', pattern: '\\S', description: '(minLength: 1, pattern: "^(?!\\\\.)[^/]+$")' });
    expect(JSON.stringify(Contract)).toBe(before);
  });

  it('reads the arguments of a strict call as the contract writes them', () => {
    const received = {
      title: 'Join', note: null,
      codeRefs: [{ path: 'a.sql', startLine: null }, { path: 'b.sql', startLine: 3 }],
      block: { kind: 'steps', steps: ['uno'], caption: null },
    };
    expect(Value.Check(Contract, received)).toBe(false);

    const args = dropStrictNulls(Contract, received);
    expect(args).toEqual({
      title: 'Join', note: null,
      codeRefs: [{ path: 'a.sql' }, { path: 'b.sql', startLine: 3 }],
      block: { kind: 'steps', steps: ['uno'] },
    });
    expect(Value.Check(Contract, args)).toBe(true);
    // An omitted optional list arrives as null too.
    expect(dropStrictNulls(Contract, { ...received, codeRefs: null })).not.toHaveProperty('codeRefs');
    // pi-ai hands the session a serialized copy of an agent's tools, without what TypeBox adds to its schemas: plain JSON Schema.
    expect(dropStrictNulls(JSON.parse(JSON.stringify(Contract)), received)).toEqual(args);
  });

  it('does not hide an invalid call: a null where the contract requires a value stays', () => {
    const args = dropStrictNulls(Contract, { title: null, block: { kind: 'compare', criteria: null } });
    expect(args).toEqual({ title: null, block: { kind: 'compare', criteria: null } });
    expect(Value.Check(Contract, args)).toBe(false);
  });

  it('reads a union by its literals when the variants have the same property names', () => {
    const Item = Type.Union([
      Type.Object({ type: Type.Union([Type.Literal('choice'), Type.Literal('order')]), hint: Type.Optional(Type.String()) }, { additionalProperties: false }),
      Type.Object({ type: Type.Literal('open'), hint: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: false }),
    ]);
    expect(dropStrictNulls(Item, { type: 'order', hint: null })).toEqual({ type: 'order' });
    expect(dropStrictNulls(Item, { type: 'open', hint: null })).toEqual({ type: 'open', hint: null });
  });

  it('sends every tool of the Tutor, the Reviewer and the solver inside the strict subset', () => {
    const tools = [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL, REVIEWER_VERDICT_TOOL, SOLVER_FEEDBACK_TOOL];
    const violations = tools.flatMap((tool) => strictViolations(toStrictToolSchema(tool.parameters)).map((violation) => `${tool.name}: ${violation}`));
    expect(violations).toEqual([]);
  });

  it('applies the strict schema wherever the request declares a tool', () => {
    const tool = { type: 'function', name: 'ask', description: 'Ask.', parameters: Contract };
    const { payload } = applyModelVerificationPayloadPolicy(
      { tools: [tool], input: [{ type: 'additional_tools', tools: [tool] }] }, 'openai-responses', 'tutor',
    );
    const sent = payload as { tools: Array<{ strict: boolean; parameters: unknown }>; input: Array<{ tools: Array<{ strict: boolean; parameters: unknown }> }> };
    for (const declared of [sent.tools[0]!, sent.input[0]!.tools[0]!]) {
      expect(declared.strict).toBe(true);
      expect(strictViolations(declared.parameters)).toEqual([]);
    }
  });
});
