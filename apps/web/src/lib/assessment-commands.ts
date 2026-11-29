import { Value } from '@sinclair/typebox/value';
import type { Static, TSchema } from '@sinclair/typebox';
import type { CommandOutcome } from '@mentat/db';
import { scoreClosedAnswer } from '@mentat/engine';
import { learnerNow } from './account-clock';
import { authenticatedSession } from './auth';
import { errorResponse, jsonResponse, readJson } from './http';
import { enqueueWork, getRuntime, type WebRuntime } from './runtime';

const maximumOpenAnswerLength = 10_000;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface AssessmentCommandContext<S extends TSchema> {
  readonly runtime: WebRuntime;
  readonly accountId: string;
  readonly projectId: string;
  readonly input: Static<S>;
  readonly now: Date;
}

/**
 * Shared shell of the project-scoped assessment commands: authenticate, validate the body, run the
 * single-transaction command, and enqueue only after it committed. I23: `clock: 'learner'` marks a command whose time is the learner's
 * (sessions, administrations, answers, reviews, test-outs, pretests, progress): it runs at the account's time, its test clock if it has one.
 * Every other command (attachments, retirement of an item, the Tutor's turns and their stops, retries) keeps the instance's time.
 */
export async function handleAssessmentCommand<S extends TSchema>(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
  schema: S,
  execute: (command: AssessmentCommandContext<S>) => Promise<CommandOutcome>,
  options: { readonly clock: 'learner' | 'instance' } = { clock: 'instance' },
): Promise<Response> {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const body: unknown = await readJson(request);
  if (!Value.Check(schema, body)) return errorResponse('invalid_request', 'The command body does not match the public contract.', 400);

  let outcome: CommandOutcome;
  try {
    const now = options.clock === 'learner' ? await learnerNow(runtime, session.accountId) : runtime.clock.now();
    outcome = await execute({ runtime, accountId: session.accountId, projectId, input: body, now });
  } catch (error) {
    console.error('Assessment command failed:', error);
    return errorResponse('command_not_accepted', 'The command could not be accepted.', 503);
  }

  switch (outcome.kind) {
    case 'not_found':
      return errorResponse('not_found', 'The project or exercise was not found.', 404);
    case 'forbidden':
      return errorResponse('forbidden', outcome.message, 403);
    case 'account_blocked':
      return errorResponse(
        outcome.error,
        outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.',
        403,
      );
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'stale':
      return jsonResponse(
        {
          error: 'stale',
          message: 'This command was based on an older session activation.',
          currentVersion: outcome.currentVersion,
          snapshotUrl: `/api/projects/${projectId}`,
        },
        409,
      );
    case 'invalid_answer':
      return errorResponse('invalid_answer', outcome.message, 400);
    case 'invalid_request':
      return errorResponse('invalid_request', outcome.message, 400);
    case 'attachment_refused':
      return jsonResponse({ error: 'attachment_refused', message: outcome.message, file: outcome.file, reason: outcome.reason }, 422);
    case 'conflict':
      return jsonResponse(
        { error: 'conflict', message: outcome.message, conflictType: outcome.conflictType, factId: outcome.factId },
        409,
      );
    case 'provider_disclosure_required':
      return errorResponse('provider_disclosure_required', `Read and acknowledge the current ${outcome.role} provider information before continuing.`, 428);
    case 'accepted':
    case 'completed': {
      if (outcome.queueWorkId) {
        try {
          await enqueueWork(runtime, outcome.queueWorkId);
        } catch (error) {
          console.error('Could not enqueue accepted assessment work:', error);
          return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
        }
      }
      return jsonResponse(outcome.receipt, outcome.kind === 'accepted' ? 202 : 200);
    }
  }
}

/** Returns a message when the answer cannot belong to the administered item. */
export function validateAnswerForItem(
  item: unknown,
  answer: { readonly kind: 'dont_know' } | { readonly kind: 'answer'; readonly response: Record<string, unknown> },
): string | null {
  if (answer.kind === 'dont_know') return null;
  const type = typeof item === 'object' && item !== null && 'type' in item ? item.type : undefined;
  if (type === 'open_short') {
    const { response } = answer;
    const keys = Object.keys(response);
    if (response.type !== 'open_short' || keys.length !== 2 || !keys.includes('text')) {
      return 'An open answer must be { type: "open_short", text }.';
    }
    const text = response.text;
    if (typeof text !== 'string' || text.trim().length === 0) return 'An open answer cannot be empty.';
    if (text.length > maximumOpenAnswerLength) return 'The open answer is too long.';
    return null;
  }
  const response = answer.response;
  if (response.type === 'multiple_choice' && Array.isArray(response.selectedOptionIds) && response.selectedOptionIds.length === 0) {
    return 'Select at least one option.';
  }
  if (response.type === 'matching' && Array.isArray(response.pairs) && response.pairs.length === 0) {
    return 'Match at least one pair.';
  }
  const scored = scoreClosedAnswer(item, answer.response);
  return scored.status === 'scored' ? null : scored.errors.join('; ');
}
