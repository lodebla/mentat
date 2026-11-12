import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationListSchema, ModelConfigurationReceiptSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';
import { listProviderModelConfigurations, ModelRequestError, saveProviderModelConfiguration } from '../../../../src/lib/model-verifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function requireOperator(request: Request) {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return { authorized: false as const, response: errorResponse('unauthorized', 'Sign in to continue.', 401) };
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return { authorized: false as const, response: errorResponse('forbidden', 'Administrator access is required.', 403) };
  }
  return { authorized: true as const, runtimeState, session };
}

export async function GET(request: Request): Promise<Response> {
  const authorized = await requireOperator(request);
  if (!authorized.authorized) return authorized.response;
  const configurations = await listProviderModelConfigurations(authorized.runtimeState);
  return Value.Check(ModelConfigurationListSchema, configurations)
    ? jsonResponse(configurations)
    : errorResponse('configuration_snapshot_invalid', 'Stored model configuration is incompatible with the public contract.', 503);
}

export async function POST(request: Request): Promise<Response> {
  const authorized = await requireOperator(request);
  if (!authorized.authorized) return authorized.response;
  try {
    const receipt = await saveProviderModelConfiguration(
      authorized.runtimeState,
      await readJson(request),
      authorized.session.accountId,
    );
    return Value.Check(ModelConfigurationReceiptSchema, receipt)
      ? jsonResponse(receipt, 201)
      : errorResponse('configuration_receipt_invalid', 'The stored model configuration is incompatible with the public contract.', 503);
  } catch (error) {
    if (error instanceof ModelRequestError) return errorResponse(error.code, error.message, error.status);
    throw error;
  }
}
