import { Value } from '@sinclair/typebox/value';
import { ModelVerificationSnapshotSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';
import { getProviderModelVerification, ModelRequestError } from '../../../../../src/lib/model-verifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ verificationId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  const { verificationId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(verificationId)) {
    return errorResponse('invalid_request', 'A valid verification identifier is required.', 400);
  }
  try {
    const snapshot = await getProviderModelVerification(runtimeState, verificationId);
    return Value.Check(ModelVerificationSnapshotSchema, snapshot)
      ? jsonResponse(snapshot)
      : errorResponse('snapshot_invalid', 'The stored verification is incompatible with the public contract.', 503);
  } catch (error) {
    if (error instanceof ModelRequestError) return errorResponse(error.code, error.message, error.status);
    throw error;
  }
}
