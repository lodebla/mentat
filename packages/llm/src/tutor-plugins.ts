import { Type } from '@sinclair/typebox';
import type { PluginHandler } from '@mentat/contract';
import { pluginRegistry } from './plugin-registry';
import { invokePlugin, pluginName, pluginParameters } from './plugins';
import { ExplainArgsSchema, type ArtifactArgs, type ExplainArgs, type TutorToolDefinition } from './tutor-tools';

// A handler returns the display data, never an id, a second generation request, executable code or project references.
export function selfContainedArtifact(args: ArtifactArgs): boolean {
  const { artifact } = args;
  if ('artifactId' in artifact) return false;
  switch (artifact.type) {
    case 'compare': return true;
    case 'steps': return artifact.steps.every((step) => !step.codeRefs && !step.artifacts);
    case 'predict': return !artifact.reveal.chart && !artifact.reveal.artifacts;
    default: return false;
  }
}

function render(handler: PluginHandler) {
  return async (wire: unknown): Promise<unknown> => {
    const { input, ...args } = wire as ExplainArgs & { input: unknown };
    return { ...args, artifact: await invokePlugin(handler, input) };
  };
}

/** Only schemas and descriptions are offered to the model. The same set is used for model verification. */
export function tutorPluginTools() {
  const definitions: TutorToolDefinition[] = [];
  const handlers: Record<string, (args: unknown) => Promise<unknown>> = {};
  for (const plugin of pluginRegistry().plugins) {
    for (const tool of plugin.tools ?? []) {
      const name = pluginName('tool', plugin.id, tool.id);
      definitions.push({ name, kind: 'internal', description: tool.description, parameters: pluginParameters(tool.fields) });
      handlers[name] = async (args) => {
        try { return await invokePlugin(tool, args); }
        catch { return { error: 'plugin_unavailable' }; }
      };
    }
    for (const artifact of plugin.artifacts ?? []) {
      definitions.push({ name: pluginName('artifact', plugin.id, artifact.id), kind: 'pedagogical', description: artifact.description,
        parameters: Type.Object({ ...ExplainArgsSchema.properties, input: pluginParameters(artifact.fields) }, { additionalProperties: false }),
        render: render(artifact),
      });
    }
  }
  return { definitions, handlers };
}
