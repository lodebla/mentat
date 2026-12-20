import type { PluginProviderChoice } from '@mentat/contract';
import { installedPlugins } from '../../../../../../packages/llm/src/plugins';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The provider presets of the plugins the operator installed on disk: only the declared fields, field by field,
 * never handler code, manifest paths or credentials. Endpoint and key stay the operator's separate choice.
 */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  let plugins: Awaited<ReturnType<typeof installedPlugins>>;
  try {
    plugins = await installedPlugins();
  } catch {
    return errorResponse('plugins_unavailable', 'Installed plugins could not be read.', 503);
  }
  const choices: PluginProviderChoice[] = plugins.flatMap((plugin) => (plugin.providers ?? []).map((provider) => ({
    pluginId: plugin.id,
    pluginName: plugin.name,
    version: plugin.version,
    id: provider.id,
    label: provider.label,
    api: provider.api,
    accessMode: provider.accessMode,
    models: provider.models.map((model) => ({ id: model.id, name: model.name })),
  })));
  return jsonResponse(choices);
}
