import { Value } from '@sinclair/typebox/value';
import { CreateLearnMentatProjectRequestSchema, type AcceptedReceipt, type CreateLearnMentatProjectRequest, type ProjectGoal, type Session } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, repositoryImportWorkType } from '@mentat/db';
import { randomUUID } from 'node:crypto';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { readProjectSnapshot } from '../../../../src/lib/projects';
import { normalizeRepositorySource, recordAcceptedRepositoryImport } from '../../../../src/lib/repository-import-command';
import { enqueueWork, getRuntime, type WebRuntime } from '../../../../src/lib/runtime';
import { BuildInfoError, learnMentatBuild } from '../../../../../../packages/instance/src/build-info';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const topic = 'Impara Mentat';
const goal: ProjectGoal = {
  expectedKnowledge: 'Come funziona Mentat e perché è stato progettato così.',
  expectedCapabilities: 'Leggere, spiegare e modificare il codice di Mentat.',
};

interface ExistingCommand {
  readonly command_type: string;
  readonly payload: Record<string, unknown>;
  readonly project_id: string;
  readonly receipt: AcceptedReceipt;
  readonly work_id: string | null;
  readonly work_status: string | null;
  readonly queued_at: Date | null;
}

/**
 * The repository and reference the installed build (or, for a build without commit, the request) designates, or the
 * response that refuses them.
 */
function resolveSource(runtimeState: WebRuntime, session: Session, input: CreateLearnMentatProjectRequest): { href: string; reference: string; buildVersion?: string } | Response {
  let build;
  try {
    build = learnMentatBuild(runtimeState.build);
  } catch (error) {
    if (error instanceof BuildInfoError) return errorResponse('configuration_error', error.message, 503);
    throw error;
  }
  let url: string;
  let reference: string;
  if (build.commit !== null) {
    if (input.url !== undefined || input.ref !== undefined) {
      return errorResponse('invalid_request', 'The installed build fixes the repository and the commit.', 400);
    }
    url = build.repositoryUrl;
    reference = build.commit;
  } else {
    if (input.url === undefined || input.ref === undefined) {
      return errorResponse('invalid_request', 'This build has no commit: provide the repository URL and the reference to study.', 400);
    }
    url = input.url;
    reference = input.ref;
  }
  const normalized = normalizeRepositorySource(runtimeState, session, { url });
  if (normalized.error) {
    return build.commit !== null
      ? errorResponse('configuration_error', `The repository URL of the build cannot be imported: ${normalized.error}`, 503)
      : errorResponse('invalid_request', normalized.error, 400);
  }
  // The copy of the build commit is the installed version (G20); a reference the learner chose is not.
  return { href: normalized.href, reference, ...(build.commit !== null ? { buildVersion: build.version } : {}) };
}

/**
 * Creates the «Impara Mentat» project: a ready project that follows the installed version and whose first import
 * is accepted in the same transaction, on the build commit or, for a build without one, on the learner's URL and reference.
 */
export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const input: unknown = await readJson(request);
  if (!Value.Check(CreateLearnMentatProjectRequestSchema, input)) {
    return errorResponse('invalid_request', 'Provide a commandId and, for a build without commit, the repository URL and reference.', 400);
  }

  const now = runtimeState.clock.now();
  // The identity of the command is the request as received; the build values it resolved to live in the import it created.
  const payload = { learnMentat: true, url: input.url ?? null, ref: input.ref ?? null, ...(input.scorePredictions && { scorePredictions: true }) };
  const projectId = randomUUID();
  const client = await runtimeState.database.pool.connect();
  let receipt: AcceptedReceipt;
  let workId: string;
  let shouldQueue: boolean;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE',
      [session.accountId],
    );
    const account = eligibility.rows[0];
    if (!account || account.deactivated_at) {
      await client.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled.', 403);
    }
    if (account.password_change_required) {
      await client.query('ROLLBACK');
      return errorResponse('password_change_required', 'Choose a new password before creating work.', 403);
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const prior = await client.query<ExistingCommand>(
      `SELECT c.command_type, c.payload, c.project_id, c.receipt, c.work_id, w.status AS work_status, w.queued_at
       FROM commands c LEFT JOIN work_items w ON w.id = c.work_id
       WHERE c.account_id = $1 AND c.command_id = $2`,
      [session.accountId, input.commandId],
    );
    const previous = prior.rows[0];
    if (previous) {
      if (previous.command_type !== repositoryImportWorkType || canonicalJson(previous.payload) !== canonicalJson(payload)) {
        await client.query('ROLLBACK');
        return errorResponse('command_id_reused', 'This commandId was already used with a different operation or payload.', 409);
      }
      receipt = previous.receipt;
      workId = previous.work_id ?? '';
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
      await client.query('COMMIT');
    } else {
      // The build is read only for a command not seen before: a replay returns the receipt of its first acceptance, whatever the build is now.
      const source = resolveSource(runtimeState, session, input);
      if (source instanceof Response) {
        await client.query('ROLLBACK');
        return source;
      }
      const { href, reference, buildVersion } = source;
      await client.query(
        `INSERT INTO projects (id, account_id, topic, goal, status, created_at, updated_at, score_predictions) VALUES ($1, $2, $3, $4::jsonb, 'ready', $5, $5, $6)`,
        [projectId, session.accountId, topic, JSON.stringify(goal), now, input.scorePredictions === true],
      );
      await client.query(
        'INSERT INTO learn_mentat_projects (project_id, account_id, created_at) VALUES ($1, $2, $3)',
        [projectId, session.accountId, now],
      );
      const created = await readProjectSnapshot(client, session.accountId, projectId);
      if (!created) throw new Error('Project unavailable');
      await appendProjectEvent(client, {
        projectId, type: 'project_created', now, causedBy: input.commandId, refs: { projectId }, data: { ...created, asOfSeq: 1 },
      });
      ({ receipt, workId } = await recordAcceptedRepositoryImport(client, {
        accountId: session.accountId, projectId, commandId: input.commandId, payload,
        url: href, reference, private: false, now, ...(buildVersion === undefined ? {} : { buildVersion }),
      }));
      await client.query('COMMIT');
      shouldQueue = true;
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Learn Mentat project could not be accepted:', error);
    return errorResponse('command_not_accepted', 'The project command could not be accepted.', 503);
  } finally {
    client.release();
  }

  if (shouldQueue && workId) {
    try {
      await enqueueWork(runtimeState, workId);
    } catch {
      console.error('Accepted Learn Mentat import could not be queued.');
      return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
    }
  }
  return jsonResponse(receipt, 202);
}
