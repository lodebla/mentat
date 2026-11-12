import { UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import { disconnectPersonalChatGPTCredential } from '../../../../../src/lib/chatgpt-oauth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';

export const runtime = 'nodejs';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ credentialId: string }> },
): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const { credentialId } = await context.params;
  if (!Value.Check(UuidSchema, credentialId)) return errorResponse('not_found', 'Credential not found.', 404);

  try {
    const disconnected = await disconnectPersonalChatGPTCredential(
      route.session.accountId,
      credentialId,
      route.runtime.vault,
    );
    if (!disconnected.removed) return errorResponse('not_found', 'Credential not found.', 404);

    if (disconnected.removed.provider !== 'openai') {
      return jsonResponse({ message: 'OAuth scollegato e segreto eliminato dal vault; la revoca remota non è supportata per questo provider.' });
    }

    return jsonResponse({
      message: disconnected.revoked
        ? 'ChatGPT scollegato, segreto eliminato e revoca OpenAI confermata.'
        : 'ChatGPT scollegato e segreto eliminato; non è stato possibile confermare la revoca OpenAI. Rimuovi la sessione anche dalle impostazioni del tuo account OpenAI.',
    });
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
