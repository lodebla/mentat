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

/** A local execution fault is not an invalid answer by the provider. */
export class PluginHostError extends Error {
  constructor(code: string) { super(`Esecuzione locale del plugin non disponibile (${code}). Controlla l’installazione o riprova dopo il lavoro in corso.`); }
}

export async function invokePlugin(handler: PluginHandler, args: unknown): Promise<unknown> {
  if (!Value.Check(pluginParameters(handler.fields), args)) throw new Error('Argomenti del plugin non validi.');
  try { return await runPlugin(handler.run, args); }
  catch (error) {
    if (error instanceof Error && ['plugin_unavailable', 'plugin_process_failed', 'plugin_busy'].includes(error.message)) throw new PluginHostError(error.message);
    throw error;
  }
}
