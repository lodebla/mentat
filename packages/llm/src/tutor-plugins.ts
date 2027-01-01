import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { PluginArtifactSchema, type PluginHandler, type TutorPluginCall } from '@mentat/contract';
import { pluginRegistry } from './plugin-registry';
import { PluginHostError, invokePlugin, pluginName, pluginParameters } from './plugins';
import { ExplainArgsSchema, type ArtifactArgs, type ExplainArgs, type TutorToolDefinition } from './tutor-tools';

// A handler returns the display data, never an id, a second generation request, executable code or project references.
export function selfContainedArtifact(args: ArtifactArgs): boolean {
  return Value.Check(PluginArtifactSchema, args.artifact);
}

function render(handler: PluginHandler) {
  return async (wire: unknown): Promise<unknown> => {
    const { input, ...args } = wire as ExplainArgs & { input: unknown };
    return { ...args, artifact: await invokePlugin(handler, input) };
  };
}

/** Kept distinct from the guest's data, even when the data is false, null or an error-shaped object. */
export class PluginToolReply {
  constructor(readonly status: Exclude<TutorPluginCall['status'], 'plugin_unavailable'>, readonly value?: unknown) {}
}

/** Only schemas and descriptions are offered to the model. The same set is used for model verification. */
export function tutorPluginTools() {
  const definitions: TutorToolDefinition[] = [];
  const handlers: Record<string, (args: unknown) => Promise<PluginToolReply>> = {};
  for (const plugin of pluginRegistry().plugins) {
    for (const tool of plugin.tools ?? []) {
      const name = pluginName('tool', plugin.id, tool.id);
      definitions.push({ name, kind: 'internal', description: tool.description, parameters: pluginParameters(tool.fields) });
      handlers[name] = async (args) => {
        try { return new PluginToolReply('plugin_result', await invokePlugin(tool, args)); }
        catch (error) {
          if (error instanceof PluginHostError) throw error;
          if (error instanceof Error && error.message === 'plugin_timeout') return new PluginToolReply('plugin_timeout');
          if (error instanceof Error && (error.message === 'plugin_input_too_large' || error.message === 'plugin_invalid_input')) return new PluginToolReply('plugin_invalid_input');
          return new PluginToolReply('plugin_invalid_output');
        }
      };
    }
    for (const artifact of plugin.artifacts ?? []) {
      definitions.push({ name: pluginName('artifact', plugin.id, artifact.id), kind: 'pedagogical', description: artifact.description,
        // An extension supplies one block. The surrounding message must not trigger a second generation or project read.
        parameters: Type.Object({
          ...ExplainArgsSchema.properties,
          presentation: Type.Object({ message: ExplainArgsSchema.properties.presentation.properties.message }, { additionalProperties: false }),
          input: pluginParameters(artifact.fields),
        }, { additionalProperties: false }),
        render: render(artifact),
      });
    }
  }
  return { definitions, handlers };
}
