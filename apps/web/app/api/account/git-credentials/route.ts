import { Value } from '@sinclair/typebox/value';
import { GitCredentialRequestSchema } from '@mentat/contract';
import { appendProjectEvent, isProjectArchived } from '@mentat/db';
import { credentialErrorResponse, credentialRouteContext } from '../../../../src/lib/credentials';
import { jsonResponse, projectArchivedResponse, readJson } from '../../../../src/lib/http';
import { readProjectSnapshot } from '../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  return jsonResponse(await context.runtime.vault.listGitCredentials(context.session.accountId));
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(GitCredentialRequestSchema, input)) {
    return jsonResponse({ error: 'invalid_request', message: 'Enter a source ID, HTTPS origin, and Git token.' }, 400);
  }
  let origin: URL;
  try {
    origin = new URL(input.origin);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Invalid origin');
  } catch {
    return jsonResponse({ error: 'invalid_request', message: 'Use the exact HTTPS origin for this Git source.' }, 400);
  }
  const client = await context.runtime.database.pool.connect();
  const lock = `mentat:git-credential:${context.session.accountId}:${input.sourceId}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lock]);
    // G20/FINAL: the worker reads a private import's credential by project, and a private source is keyed by its project;
    // a project that already holds a public or `local:` source (random id) still takes the credential under its own id.
    const owner = await client.query<{ project_id: string; url: string | null }>(
      `SELECT project_id, url FROM repository_sources WHERE id = $1 AND account_id = $2
       UNION ALL
       SELECT p.id AS project_id, NULL AS url FROM projects p WHERE p.id = $1 AND p.account_id = $2
         AND NOT EXISTS (SELECT 1 FROM repository_sources s WHERE s.id = p.id)
       LIMIT 1`,
      [input.sourceId, context.session.accountId],
    );
    const source = owner.rows[0];
    if (!source) return jsonResponse({ error: 'not_found', message: 'Git source not found.' }, 404);
    if (source.url && new URL(source.url).origin !== origin.origin) {
      return jsonResponse({ error: 'invalid_request', message: 'The credential origin must match the Git source.' }, 400);
    }
    await client.query('BEGIN');
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [source.project_id, context.session.accountId]);
    if (!project.rowCount) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'not_found', message: 'Git source not found.' }, 404);
    }
    if (await isProjectArchived(client, source.project_id)) {
      await client.query('ROLLBACK');
      return projectArchivedResponse(source.project_id);
    }
    const credential = await context.runtime.vault.store({
      ownerKind: 'account', kind: 'git_token', accountId: context.session.accountId,
      sourceId: input.sourceId, origin: input.origin, token: input.token,
    }, client);
    const now = context.runtime.clock.now();
    await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [source.project_id, now]);
    const snapshot = await readProjectSnapshot(client, context.session.accountId, source.project_id);
    if (!snapshot) throw new Error('Project unavailable');
    const seq = snapshot.asOfSeq + 1;
    await appendProjectEvent(client, {
      projectId: source.project_id, type: 'repository_credential_connected', now,
      refs: { projectId: source.project_id, sourceId: input.sourceId }, data: { ...snapshot, asOfSeq: seq },
    });
    await client.query('COMMIT');
    return jsonResponse(credential);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return credentialErrorResponse(error);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lock]).catch(() => undefined);
    client.release();
  }
}
