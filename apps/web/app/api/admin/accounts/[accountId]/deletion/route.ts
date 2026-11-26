import { Value } from '@sinclair/typebox/value';
import { AdminAccountDeletionRequestSchema, UuidSchema, type AccountDeletionReceipt } from '@mentat/contract';
import { cancelAccountDeletion, requestAccountDeletion } from '@mentat/db';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';
import { releaseHeldTutorTurns } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Admission = { readonly accountId: string } | { readonly refusal: Response };

/** Self-hosted administrator acting on ANOTHER account: their own deletion is the learner's path, with the password. */
async function admit(request: Request, context: { params: Promise<{ accountId: string }> }): Promise<Admission> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return { refusal: errorResponse('unauthorized', 'Sign in to continue.', 401) };
  if (!session.isAdmin || state.auth.deploymentMode !== 'self-hosted') return { refusal: errorResponse('forbidden', 'Administrator access is required.', 403) };
  const { accountId } = await context.params;
  if (!Value.Check(UuidSchema, accountId)) return { refusal: errorResponse('not_found', 'Account not found.', 404) };
  if (accountId === session.accountId) return { refusal: errorResponse('forbidden', 'Delete your own account from «Account», with your password.', 403) };
  return { accountId };
}

/**
 * F23: the administrator requests the deletion of another account (self-hosted). The receipt names only the request: no data of the
 * account. The account is blocked at once and removed after the grace period, unless the administrator cancels.
 */
export async function POST(request: Request, context: { params: Promise<{ accountId: string }> }): Promise<Response> {
  const admission = await admit(request, context);
  if ('refusal' in admission) return admission.refusal;
  const body: unknown = await readJson(request);
  if (!Value.Check(AdminAccountDeletionRequestSchema, body)) return errorResponse('invalid_request', 'Send a UUIDv7 commandId and confirm: true.', 400);
  const state = await getRuntime();
  const outcome = await requestAccountDeletion(state.database.pool, {
    accountId: admission.accountId, requestedBy: 'administrator', commandId: body.commandId, immediate: false,
    graceDays: readLimits().accountDeletionGraceDays, now: state.clock.now(),
  });
  switch (outcome.kind) {
    case 'accepted': {
      const receipt: AccountDeletionReceipt = { status: 'accepted', requestId: outcome.requestId, deleteAfter: outcome.deleteAfter?.toISOString() ?? null, cancelCode: null };
      return jsonResponse(receipt, 202);
    }
    case 'already_requested':
      return errorResponse('account_closing', 'The deletion of this account was already requested.', 409);
    case 'not_found':
      return errorResponse('not_found', 'Account not found.', 404);
  }
}

/** F23: the administrator cancels the deletion they requested; one the learner requested is the learner's to cancel (403). */
export async function DELETE(request: Request, context: { params: Promise<{ accountId: string }> }): Promise<Response> {
  const admission = await admit(request, context);
  if ('refusal' in admission) return admission.refusal;
  const state = await getRuntime();
  const outcome = await cancelAccountDeletion(state.database.pool, { accountId: admission.accountId, by: 'administrator', now: state.clock.now() });
  switch (outcome.kind) {
    case 'cancelled':
      void releaseHeldTutorTurns(state, admission.accountId).catch((error: unknown) => {
        console.error('Held Tutor answers could not be released:', error instanceof Error ? error.message : 'unknown');
      });
      return jsonResponse({ status: 'cancelled' });
    case 'forbidden':
      return errorResponse('forbidden', 'The learner requested this deletion: only the learner can cancel it.', 403);
    case 'due':
      return errorResponse('deletion_due', 'The period to cancel this deletion is over.', 409);
    case 'not_found':
    case 'wrong_code':
      return errorResponse('not_found', 'No deletion of this account is pending.', 404);
  }
}
