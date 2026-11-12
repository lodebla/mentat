import type { Session } from '@mentat/contract';
import { CredentialVaultError, type CredentialVaultErrorCode } from '@mentat/secrets/vault';
import { authenticatedSession } from './auth';
import { errorResponse } from './http';
import { getRuntime, type WebRuntime } from './runtime';

export type CredentialRouteRole = 'account' | 'admin';
export interface CredentialRouteContext {
  readonly runtime: WebRuntime;
  readonly session: Session;
}

export async function credentialRouteContext(request: Request, role: CredentialRouteRole): Promise<CredentialRouteContext | Response> {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (role === 'admin' && !session.isAdmin) {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  return { runtime, session };
}

function isCredentialVaultErrorCode(value: unknown): value is CredentialVaultErrorCode {
  return value === 'credential_store_locked' || value === 'key_missing' || value === 'key_unreadable' ||
    value === 'key_wrong' || value === 'key_check_missing' || value === 'secret_corrupt' ||
    value === 'rotation_in_progress' || value === 'not_found' || value === 'invalid_origin';
}

function isCredentialVaultError(error: unknown): error is CredentialVaultError {
  if (error instanceof CredentialVaultError) return true;
  // Route and runtime bundles may hold different constructor copies of the same error class.
  return error instanceof Error && error.name === 'CredentialVaultError' &&
    'code' in error && isCredentialVaultErrorCode(error.code);
}

export function credentialErrorResponse(error: unknown): Response {
  if (isCredentialVaultError(error)) {
    if (error.code === 'invalid_origin') return errorResponse('invalid_request', 'Use the exact HTTPS origin for this Git source.', 400);
    if (error.code === 'not_found') return errorResponse('not_found', 'Credential not found.', 404);
    if (error.code === 'rotation_in_progress') return errorResponse('rotation_in_progress', 'A master-key rotation is already in progress.', 409);
    if (error.code === 'secret_corrupt') return errorResponse('secret_corrupt', 'This credential is damaged and cannot be used.', 503);
    return errorResponse('credential_store_locked', 'Credential operations are blocked because the master key is missing or invalid.', 503);
  }
  return errorResponse('credential_operation_failed', 'The credential operation could not be completed.', 500);
}
