import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

// v1: the only executable field is the source of a pure function. Authoring/inspection never evaluates it.
const utf8 = new TextEncoder();
const closed = { additionalProperties: false } as const;
const id = Type.String({ pattern: '^[a-z][a-z0-9]{0,19}$' });
const label = Type.String({ minLength: 1, maxLength: 80, pattern: '\\S' });
const description = Type.String({ minLength: 1, maxLength: 480, pattern: '\\S' });
const field = Type.Object({
  id, description,
  type: Type.Union([Type.Literal('text'), Type.Literal('number'), Type.Literal('boolean'), Type.Literal('list')]),
}, closed);
const handler = {
  id, description, fields: Type.Array(field, { minItems: 1, maxItems: 12 }),
  run: Type.String({ minLength: 1, maxLength: 32_768, pattern: '\\S' }),
};
const provider = Type.Object({
  id, label,
  api: Type.Union([Type.Literal('openai-responses'), Type.Literal('openai-completions')]),
  accessMode: Type.Union([Type.Literal('local'), Type.Literal('api_key')]),
  models: Type.Array(Type.Object({ id: Type.String({ minLength: 1, maxLength: 160, pattern: '^[^\\s\\x00-\\x1f]+$' }), name: label }, closed),
    { minItems: 1, maxItems: 64 }),
}, closed);
const members = { minItems: 1, maxItems: 8 } as const;
export const MentatPluginSchema = Type.Object({
  apiVersion: Type.Literal(1), id, name: label,
  version: Type.String({ pattern: '^(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})$' }),
  tools: Type.Optional(Type.Array(Type.Object(handler, closed), members)),
  artifacts: Type.Optional(Type.Array(Type.Object(handler, closed), members)),
  exercises: Type.Optional(Type.Array(Type.Object({ ...handler, level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]) }, closed), members)),
  providers: Type.Optional(Type.Array(provider, members)),
}, closed);

export type MentatPlugin = Static<typeof MentatPluginSchema>;
export type PluginField = Static<typeof field>;
export type PluginHandler = NonNullable<MentatPlugin['tools']>[number];
export type PluginProvider = Static<typeof provider>;
export const PluginProviderListSchema = Type.Array(Type.Object({
  ...provider.properties, pluginId: id, pluginName: label, version: MentatPluginSchema.properties.version,
}, closed));
export type PluginProviderChoice = Static<typeof PluginProviderListSchema>[number];

const distinct = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

/** Validate JSON at the plugin boundary. Member ids are local to the plugin and the kind. */
export function isMentatPlugin(value: unknown): value is MentatPlugin {
  if (!Value.Check(MentatPluginSchema, value)) return false;
  const { tools = [], artifacts = [], exercises = [], providers = [] } = value;
  const handlers = [...tools, ...artifacts, ...exercises];
  return handlers.length + providers.length > 0 && [tools, artifacts, exercises, providers].every(distinct)
    && handlers.every((member) => distinct(member.fields) && member.fields.every(({ id: key }) => !['then', 'constructor', 'prototype'].includes(key))
      && utf8.encode(member.run).length <= 32_768)
    && providers.every((entry) => distinct(entry.models));
}
