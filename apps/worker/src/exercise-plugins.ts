import type { Tool } from '@earendil-works/pi-ai';
import { Value } from '@sinclair/typebox/value';
import { PluginExerciseSchema, type MentatPlugin } from '@mentat/contract';
import { validateExerciseItem } from '@mentat/engine';
import { PluginHostError, invokePlugin, pluginName, pluginParameters } from '../../../packages/llm/src/plugins';

/** An exercise type an installed plugin declares for the requested level, offered to the generator as its own draft tool. */
export interface ExerciseExtension { readonly tool: Tool; readonly handler: NonNullable<MentatPlugin['exercises']>[number]; readonly plugin: { readonly id: string; readonly version: string } }

/** What the code keeps of the request, whatever the plugin returns. */
export interface ControlledDraft { readonly itemId: string; readonly targetId: string; readonly targetRevision: string; readonly level: number; readonly difficultyBand: string | null; readonly recallOnly: boolean; readonly preferRecall?: boolean }

/** Contributions use the validated registry’s plugin-scoped names; only the requested level is offered. */
export function exerciseExtensions(plugins: readonly MentatPlugin[], level: number): ExerciseExtension[] {
  return plugins.flatMap((plugin) => (plugin.exercises ?? []).filter((exercise) => exercise.level === level).map((exercise) => ({
    tool: { name: pluginName('exercise', plugin.id, exercise.id), description: exercise.description, parameters: pluginParameters(exercise.fields) },
    handler: exercise,
    plugin: { id: plugin.id, version: plugin.version },
  })));
}

/**
 * Runs the plugin once, in its interpreter, on the arguments the model chose, and completes its output with what the code keeps.
 * Returns null for invalid fields, guest failures or a forbidden result; failures of the local host propagate.
 * the draft is then refused like a malformed one. The result is only a candidate: every check of an ordinary draft follows.
 */
export async function compileExtensionDraft(extension: ExerciseExtension, args: unknown, request: ControlledDraft): Promise<unknown> {
  let output: unknown;
  try { output = await invokePlugin(extension.handler, args); }
  catch (error) {
    if (error instanceof PluginHostError) throw error;
    return null;
  }
  if (!Value.Check(PluginExerciseSchema, output)) return null;
  const draft = {
    ...output, itemId: request.itemId, knowledgeTarget: request.targetId, targetRevision: request.targetRevision, level: request.level,
    difficultyBand: request.difficultyBand ?? 'intermediate', memoryMeasurement: request.recallOnly || request.preferRecall ? 'recall' : 'none', version: 1, status: 'draft',
  };
  // A first L2 slot prefers recall. If it cannot measure it (e.g. a hint), revalidate as ordinary study, never as a review.
  if (request.preferRecall && !request.recallOnly && !validateExerciseItem(draft).valid) draft.memoryMeasurement = 'none';
  return draft;
}
