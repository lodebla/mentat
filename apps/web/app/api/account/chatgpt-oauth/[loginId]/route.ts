import { ChatGPTOAuthCallbackRequestSchema, UuidSchema } from '@mentat/contract';
import { Value } from '@sinclair/typebox/value';
import { credentialErrorResponse, credentialRouteContext } from '../../../../../src/lib/credentials';
import {
  cancelChatGPTOAuthLogin,
  ChatGPTOAuthError,
  getChatGPTOAuthLogin,
  submitChatGPTOAuthCallback,
} from '../../../../../src/lib/chatgpt-oauth';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ loginId: string }> };

async function loginIdFromContext(context: RouteContext): Promise<string | Response> {
  const { loginId } = await context.params;
  return Value.Check(UuidSchema, loginId) ? loginId : errorResponse('not_found', 'ChatGPT sign-in was not found.', 404);
}

function routeErrorResponse(error: unknown): Response {
  if (error instanceof ChatGPTOAuthError) return errorResponse(error.code, error.message, error.status);
  return credentialErrorResponse(error);
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const loginId = await loginIdFromContext(context);
  if (loginId instanceof Response) return loginId;

  try {
    return jsonResponse(getChatGPTOAuthLogin(route.session.accountId, loginId));
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const loginId = await loginIdFromContext(context);
  if (loginId instanceof Response) return loginId;
  const input: unknown = await readJson(request);
  if (!Value.Check(ChatGPTOAuthCallbackRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter the complete ChatGPT redirect URL.', 400);
  }

  try {
    submitChatGPTOAuthCallback(route.session.accountId, loginId, input.callbackUrl);
    return jsonResponse({ message: 'URL di reindirizzamento ChatGPT ricevuto; attendi la verifica della connessione.' });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;
  const loginId = await loginIdFromContext(context);
  if (loginId instanceof Response) return loginId;

  try {
    await cancelChatGPTOAuthLogin(route.session.accountId, loginId, route.runtime.vault);
    return jsonResponse({ message: 'Connessione ChatGPT annullata.' });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
