import { Value } from '@sinclair/typebox/value';
import { RequestDataExportSchema } from '@mentat/contract';
import { requestDataExport } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F22 «Esporta i miei dati»: a background export of everything the account produced, one at work per account. 202 with the receipt
 * (its `cursor` resumes the account stream); 409 naming the export already at work. The completion email is due only when the instance
 * sends email and the address is verified.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(RequestDataExportSchema, body)) return errorResponse('invalid_request', 'Send a UUIDv7 commandId.', 400);
  const outcome = await requestDataExport(state.database.pool, {
    accountId: session.accountId, commandId: body.commandId, now: state.clock.now(), emailAvailable: state.auth.emailEnabled && session.emailVerified,
  });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt, 202);
    case 'export_already_active':
      return jsonResponse({ error: 'export_already_active', message: 'An export of this account is already being prepared.', exportId: outcome.exportId }, 409);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}
