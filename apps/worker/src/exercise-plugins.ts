import { Value } from '@sinclair/typebox/value';
import type { Tool } from '@earendil-works/pi-ai';
import type { MentatPlugin, PluginHandler } from '@mentat/contract';
import { invokePlugin, pluginName, pluginParameters } from '../../../packages/llm/src/plugins';

/** An exercise type an installed plugin declares for the requested level, offered to the generator as its own draft tool. */
export interface ExerciseExtension { readonly tool: Tool; readonly handler: PluginHandler; readonly plugin: { readonly id: string; readonly version: string } }

/** What the code keeps of the request, whatever the plugin returns. */
export interface ControlledDraft { readonly itemId: string; readonly targetId: string; readonly targetRevision: string; readonly level: number; readonly difficultyBand: string | null; readonly recallOnly: boolean }

/**
 * The parts of an item a plugin writes: the form, the problem and its solution. Identity, target, level, band, version, status and
 * memory measurement stay with the code; code references, excerpts, snapshots and artifacts are refused, so its output reads nothing.
 */
const PLUGIN_ITEM_KEYS: ReadonlySet<string> = new Set(['type', 'prompt', 'hints', 'estimatedDurationSeconds', 'referenceAnswer', 'evaluation', 'options', 'ordered', 'spaces', 'leftItems', 'rightOptions']);

/**
 * The exercise types installed for this level, one tool each. A name two plugins would share is ambiguous: neither is offered, so only
 * one plugin can ever handle a call. With no plugin installed the list is empty and the draft is asked exactly as before.
 */
export function exerciseExtensions(plugins: readonly MentatPlugin[], level: number): ExerciseExtension[] {
  const offered = plugins.flatMap((plugin) => (plugin.exercises ?? []).filter((exercise) => exercise.level === level).map((exercise) => ({
    tool: { name: pluginName('exercise', plugin.id, exercise.id), description: exercise.description, parameters: pluginParameters(exercise.fields) },
    handler: exercise,
    plugin: { id: plugin.id, version: plugin.version },
  })));
  return offered.filter((extension) => offered.filter((other) => other.tool.name === extension.tool.name).length === 1);
}

/**
 * Runs the plugin once, in its interpreter, on the arguments the model chose, and completes its output with what the code keeps.
 * Returns null for arguments outside the declared fields, a failing handler, or an output that sets a controlled or forbidden field:
 * the draft is then refused like a malformed one. The result is only a candidate: every check of an ordinary draft follows.
 */
export async function compileExtensionDraft(extension: ExerciseExtension, args: unknown, request: ControlledDraft): Promise<unknown> {
  if (!Value.Check(extension.tool.parameters, args)) return null;
  let output: unknown;
  try { output = await invokePlugin(extension.handler, args); } catch { return null; }
  if (!output || typeof output !== 'object' || Array.isArray(output) || Object.keys(output).some((key) => !PLUGIN_ITEM_KEYS.has(key))) return null;
  if ('options' in output && Array.isArray(output.options) && output.options.some((option: unknown) => option !== null && typeof option === 'object' && 'codeRef' in option)) return null;
  return {
    ...output, itemId: request.itemId, knowledgeTarget: request.targetId, targetRevision: request.targetRevision, level: request.level,
    difficultyBand: request.difficultyBand ?? 'intermediate', memoryMeasurement: request.recallOnly ? 'recall' : 'none', version: 1, status: 'draft',
  };
}
