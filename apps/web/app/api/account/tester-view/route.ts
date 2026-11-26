import { Value } from '@sinclair/typebox/value';
import { SetTesterViewStateRequestSchema, type TesterViewState } from '@mentat/contract';
import { cancelProviderSimulations } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { listProjectSummaries } from '../../../../src/lib/projects';
import { getRuntime, type WebRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TesterViewContext {
  readonly runtime: WebRuntime;
  readonly accountId: string;
  readonly active: boolean;
  /** The account is a test account (I21): set at its creation, never changed. */
  readonly isTest: boolean;
}

async function authorizeTesterView(request: Request): Promise<TesterViewContext | Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const account = await runtimeState.database.pool.query<{
    tester_view_enabled: boolean;
    tester_view_active: boolean;
    is_test: boolean;
  }>(
    'SELECT tester_view_enabled, tester_view_active, is_test FROM accounts WHERE id = $1',
    [session.accountId],
  );
  const owner = account.rows[0];
  if (!owner) return errorResponse('not_found', 'Account not found.', 404);
  if (!owner.tester_view_enabled) {
    return errorResponse('forbidden', 'Tester view is not enabled for this account.', 403);
  }

  const requestedAccountIds = new URL(request.url).searchParams.getAll('accountId');
  if (requestedAccountIds.some((requestedAccountId) => requestedAccountId !== session.accountId)) {
    return errorResponse('not_found', 'Tester view not found.', 404);
  }

  return { runtime: runtimeState, accountId: session.accountId, active: owner.tester_view_active, isTest: owner.is_test };
}

async function testerViewResponse(context: TesterViewContext, active = context.active): Promise<Response> {
  const state: TesterViewState = active
    ? {
        enabled: true,
        active: true,
        ...(context.isTest ? { simulations: true as const } : {}),
        panel: {
          phase: 'projects',
          screen: '/',
          accountId: context.accountId,
          projects: await listProjectSummaries(context.runtime.database, context.accountId),
        },
      }
    : { enabled: true, active: false };
  return jsonResponse(state);
}

export async function GET(request: Request): Promise<Response> {
  const context = await authorizeTesterView(request);
  if (context instanceof Response) return context;
  return testerViewResponse(context);
}

export async function PATCH(request: Request): Promise<Response> {
  const context = await authorizeTesterView(request);
  if (context instanceof Response) return context;

  const input: unknown = await readJson(request);
  if (!Value.Check(SetTesterViewStateRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose whether the tester view is active.', 400);
  }

  const updated = await context.runtime.database.pool.query<{ tester_view_active: boolean }>(
    `UPDATE accounts SET tester_view_active = $2
     WHERE id = $1 AND tester_view_enabled = true
     RETURNING tester_view_active`,
    [context.accountId, input.active],
  );
  if (updated.rowCount === 0) {
    return errorResponse('forbidden', 'Tester view is not enabled for this account.', 403);
  }
  // I21: turning the view off disarms every simulation still armed by the account.
  if (!input.active) await cancelProviderSimulations(context.runtime.database.pool, { accountId: context.accountId, projectId: null, now: context.runtime.clock.now() });

  return testerViewResponse(context, input.active);
}
