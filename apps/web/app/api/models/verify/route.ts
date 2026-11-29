import { Value } from '@sinclair/typebox/value';
import { ModelVerificationReceiptSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';
import { approveProviderModelVerification, ModelRequestError } from '../../../../src/lib/model-verifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  try {
    const receipt = await approveProviderModelVerification(runtimeState, await readJson(request), session.accountId);
    return Value.Check(ModelVerificationReceiptSchema, receipt)
      ? jsonResponse(receipt, 202)
      : errorResponse('verification_receipt_invalid', 'The verification receipt is incompatible with the public contract.', 503);
  } catch (error) {
    if (error instanceof ModelRequestError) return errorResponse(error.code, error.message, error.status);
    throw error;
  }
}
