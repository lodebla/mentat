import { Value } from '@sinclair/typebox/value';
import { SaveTelemetryPreferencesRequestSchema } from '@mentat/contract';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';
import { readTelemetryPreferences, saveTelemetryPreferences, TelemetryPolicyError } from '../../../../src/lib/telemetry';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const preferences = await readTelemetryPreferences(runtimeState, session.accountId, session.isAdmin);
  return preferences
    ? jsonResponse(preferences)
    : errorResponse('account_not_found', 'Account not found.', 404);
}

export async function PUT(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const input: unknown = await readJson(request);
  if (!Value.Check(SaveTelemetryPreferencesRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose each telemetry level and provide the year of birth if requested.', 400);
  }

  try {
    const preferences = await saveTelemetryPreferences(
      runtimeState,
      session.accountId,
      session.isAdmin,
      input,
    );
    return jsonResponse(preferences);
  } catch (error) {
    if (error instanceof TelemetryPolicyError) {
      return errorResponse(error.code, error.message, error.status);
    }
    throw error;
  }
}
