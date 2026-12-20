import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { PluginField, PluginHandler } from '@mentat/contract';
import { runPlugin } from './plugin-runner';

export function pluginName(kind: 'tool' | 'artifact' | 'exercise', plugin: string, member: string): string {
  return `${kind}_${plugin}__${member}`;
}

function fieldSchema({ type, description }: PluginField): TSchema {
  switch (type) {
    case 'number': return Type.Number({ description });
    case 'boolean': return Type.Boolean({ description });
    case 'text': return Type.String({ description, minLength: 1, maxLength: 4096 });
    case 'list': return Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { description, minItems: 1, maxItems: 12 });
  }
}

export function pluginParameters(fields: readonly PluginField[]) {
  return Type.Object(Object.fromEntries(fields.map((field) => [field.id, fieldSchema(field)])), { additionalProperties: false });
}

export async function invokePlugin(handler: PluginHandler, args: unknown): Promise<unknown> {
  if (!Value.Check(pluginParameters(handler.fields), args)) throw new Error('Argomenti del plugin non validi.');
  return runPlugin(handler.run, args);
}
