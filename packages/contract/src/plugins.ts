import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

// v1: the only executable field is the source of a pure function. Authoring/inspection never evaluates it.
const utf8 = new TextEncoder();
const closed = { additionalProperties: false } as const;
const ID = '[a-z][a-z0-9]{0,19}';
const id = Type.String({ pattern: `^${ID}$` });

/** Only the host reports these outcomes. A tool can return any JSON, including an object with its own status. */
export const LOCAL_TOOL_NAME = new RegExp(`^tool_${ID}__${ID}$`);
export const TutorPluginCallSchema = Type.Union([
  Type.Object({ status: Type.Literal('plugin_unavailable') }, closed),
  Type.Object({
    tool: Type.String({ pattern: LOCAL_TOOL_NAME.source }),
    status: Type.Union([Type.Literal('plugin_result'), Type.Literal('plugin_timeout'), Type.Literal('plugin_invalid_output'), Type.Literal('plugin_invalid_input')]),
  }, closed),
]);
export type TutorPluginCall = Static<typeof TutorPluginCallSchema>;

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
  exercises: Type.Optional(Type.Array(Type.Object({ ...handler, example: Type.Record(id, Type.Union([Type.Boolean(), Type.Number(), Type.String(), Type.Array(Type.String())])),
    level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]) }, closed), members)),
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

/** A plugin block contains only nonblank display data. PostgreSQL text and JSONB cannot store U+0000. */
const display = Type.String({ minLength: 1, pattern: '^(?=[^\\u0000]*$)\\s*\\S' });
export const PluginArtifactSchema = Type.Union([
  Type.Object({ type: Type.Literal('steps'), steps: Type.Array(Type.Object({ text: display }, closed), { minItems: 2, maxItems: 8 }) }, closed),
  Type.Object({ type: Type.Literal('compare'), alternatives: Type.Array(display, { minItems: 2, maxItems: 4 }),
    criteria: Type.Array(display, { minItems: 2, maxItems: 6 }), cells: Type.Array(Type.Array(display)) }, closed),
  Type.Object({ type: Type.Literal('predict'), question: display, options: Type.Array(display, { minItems: 2, maxItems: 5 }),
    reveal: Type.Object({ text: display }, closed) }, closed),
]);
export type PluginArtifact = Static<typeof PluginArtifactSchema>;

/** The contribution to a draft, before identity, target and study constraints. Admission still requires the engine and Solver. */
const text = Type.String({ minLength: 1 });
const problem = { prompt: text, estimatedDurationSeconds: Type.Integer({ minimum: 1 }), hints: Type.Optional(Type.Array(text)) };
const measurement = Type.Optional(Type.Union([Type.Literal('recall'), Type.Literal('application')]));
const alternative = { id: text, text, distractorRationale: Type.Optional(text) };
const option = Type.Object({ ...alternative, correct: Type.Boolean() }, closed);
export const PluginExerciseSchema = Type.Union([
  Type.Object({ ...problem, type: Type.Literal('multiple_choice'), options: Type.Array(option, { minItems: 2 }) }, closed),
  Type.Object({ ...problem, type: Type.Literal('true_false'), options: Type.Array(option, { minItems: 2, maxItems: 2 }) }, closed),
  Type.Object({ ...problem, type: Type.Literal('open_short'), referenceAnswer: text,
    evaluation: Type.Object({ criteria: Type.Array(Type.Object({ id: text, text, measurement }, closed), { minItems: 2, maxItems: 4 }) }, closed) }, closed),
  Type.Object({ ...problem, type: Type.Literal('matching'),
    leftItems: Type.Array(Type.Object({ id: text, text, correctOptionId: text }, closed), { minItems: 3 }),
    rightOptions: Type.Array(Type.Object(alternative, closed), { minItems: 4 }) }, closed),
  Type.Object({ ...problem, type: Type.Literal('completion'), ordered: Type.Literal(true),
    spaces: Type.Array(Type.Object({ id: text, acceptedAnswers: Type.Array(text, { minItems: 1 }), measurement,
      options: Type.Optional(Type.Array(Type.Object(alternative, closed), { minItems: 1 })) }, closed), { minItems: 1 }) }, closed),
]);
export type PluginExercise = Static<typeof PluginExerciseSchema>;


const distinct = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

/** Validate JSON at the plugin boundary. Member ids are local to the plugin and the kind. */
export function isMentatPlugin(value: unknown): value is MentatPlugin {
  if (!Value.Check(MentatPluginSchema, value)) return false;
  const { tools = [], artifacts = [], exercises = [], providers = [] } = value;
  const handlers = [...tools, ...artifacts, ...exercises];
  return value.name.isWellFormed() && handlers.length + providers.length > 0 && [tools, artifacts, exercises, providers].every(distinct)
    && handlers.every((member) => member.description.isWellFormed() && member.run.isWellFormed() && distinct(member.fields)
      && member.fields.every(({ id: key, description }) => description.isWellFormed() && !['then', 'constructor', 'prototype'].includes(key))
      && utf8.encode(member.run).length <= 32_768)
    && providers.every((entry) => distinct(entry.models));
}
