import { UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import {
  cancelPendingChatGPTOAuthLogin,
  revokeChatGPTCredential,
} from '../../../../../src/lib/chatgpt-oauth';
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

  let serializedCredential: string | null = null;
  let secretReadable = true;
  let removed;
  try {
    removed = await route.runtime.vault.withPersonalOAuthLock(route.session.accountId, async () => {
      cancelPendingChatGPTOAuthLogin(route.session.accountId);
      try {
        serializedCredential = await route.runtime.vault.readSecret({
          ownerKind: 'account',
          kind: 'provider_oauth',
          accountId: route.session.accountId,
          credentialId,
        });
      } catch {
        secretReadable = false;
      }
      return route.runtime.vault.deletePersonalCredential(route.session.accountId, credentialId);
    });
    if (!removed) return errorResponse('not_found', 'Credential not found.', 404);

    if (removed.provider !== 'openai') {
      return jsonResponse({ message: 'OAuth scollegato e segreto eliminato dal vault; la revoca remota non è supportata per questo provider.' });
    }

    const revoked = secretReadable && await revokeChatGPTCredential(serializedCredential);
    return jsonResponse({
      message: revoked
        ? 'ChatGPT scollegato, segreto eliminato e revoca OpenAI confermata.'
        : 'ChatGPT scollegato e segreto eliminato; non è stato possibile confermare la revoca OpenAI. Rimuovi la sessione anche dalle impostazioni del tuo account OpenAI.',
    });
  } catch (error) {
    return credentialErrorResponse(error);
  }
}
