import { credentialErrorResponse, credentialRouteContext } from '../../../../src/lib/credentials';
import { ChatGPTOAuthError, startChatGPTOAuthLogin } from '../../../../src/lib/chatgpt-oauth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const route = await credentialRouteContext(request, 'account');
  if (route instanceof Response) return route;

  try {
    return jsonResponse(await startChatGPTOAuthLogin(route.runtime, route.session.accountId), 201);
  } catch (error) {
    if (error instanceof ChatGPTOAuthError) return errorResponse(error.code, error.message, error.status);
    return credentialErrorResponse(error);
  }
}
