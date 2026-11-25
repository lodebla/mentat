import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AcceptedReceipt, Session } from '@mentat/contract';
import { appendProjectEvent, repositoryImportWorkType } from '@mentat/db';
import { readProjectSnapshot } from './projects';
import type { WebRuntime } from './runtime';
import { isPrivateRepositorySource } from '../../../../packages/instance/src/telemetry';

export function normalizedRepositoryUrl(value: string): { href: string; error?: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { href: '', error: 'Enter a valid HTTPS repository URL.' };
  }
  if (url.protocol !== 'https:') return { href: '', error: 'Only HTTPS repository URLs are allowed.' };
  if (url.username !== '' || url.password !== '') return { href: '', error: 'Repository URLs must not contain embedded credentials.' };
  url.hash = '';
  return { href: url.href };
}

/** The source rules every first import shares: HTTPS without credentials, or a folder under the learner's local root. */
export function normalizeRepositorySource(
  runtime: WebRuntime,
  session: Session,
  input: { readonly url: string; readonly private?: boolean },
): { href: string; error?: string } {
  if (!input.url.startsWith('local:')) return normalizedRepositoryUrl(input.url);
  const localPath = input.url.slice('local:'.length);
  if (input.private) return { href: '', error: 'Le cartelle locali non usano token Git.' };
  if (runtime.auth.deploymentMode !== 'self-hosted' || !process.env.MENTAT_REPOSITORY_ROOT || !session.username
    || !localPath || localPath.startsWith('/') || localPath.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) {
    return { href: '', error: 'Percorso locale non consentito.' };
  }
  return { href: input.url };
}

/**
 * Records an accepted import (command, work item, import row and the public fact) inside the caller's transaction. With `update` it is
 * the learner's «Aggiorna» of the existing source (G17): same work, its own command, row purpose and facts.
 */
export async function recordAcceptedRepositoryImport(
  client: PoolClient,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly payload: Record<string, unknown>;
    readonly url: string;
    readonly reference: string | null;
    readonly private: boolean;
    readonly now: Date;
    readonly update?: { readonly previousCommit: string; readonly excludedPaths: readonly string[]; readonly reapplyExclusions: boolean };
    readonly commandType?: 'update_repository' | 'set_search_exclusion' | 'follow_installed_version';
    /** G20: the version of the installed build this import aligns «Impara Mentat» to; the copy it installs carries it. */
    readonly buildVersion?: string;
    /** G20: the update the worker accepts at startup for «Impara Mentat», delivered as background work. */
    readonly automatic?: boolean;
  },
): Promise<{ receipt: AcceptedReceipt; workId: string }> {
  const repositoryImportId = randomUUID();
  const workId = randomUUID();
  const sequenceResult = await client.query<{ seq: number }>(
    'SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1',
    [input.projectId],
  );
  const seq = Number(sequenceResult.rows[0]?.seq ?? 1);
  const receipt: AcceptedReceipt = {
    status: 'accepted',
    commandId: input.commandId,
    workId,
    projectId: input.projectId,
    refs: { projectId: input.projectId, repositoryImportId },
    seq,
    acceptedAt: input.now.toISOString(),
  };
  await client.query(
    `INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9)`,
    [input.accountId, input.commandId, input.commandType ?? repositoryImportWorkType, JSON.stringify(input.payload), input.projectId, workId, seq,
      JSON.stringify(receipt), input.now],
  );
  await client.query(
    `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at)
     VALUES ($1, $2, $3, $4, $5, 'accepted', $6, $7)`,
    [workId, input.accountId, input.commandId, input.projectId, repositoryImportWorkType, seq, input.now],
  );
  // The producer classifies the source now (local folder, internal host, token); an update keeps the privacy of its source.
  await client.query(
    `INSERT INTO repository_imports
       (id, account_id, project_id, command_id, work_id, url, reference, status, accepted_at, updated_at, private, purpose, previous_commit, excluded_paths, reapply_exclusions, is_private, build_version, automatic)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'accepted', $8, $8, $9, $10, $11, $12::jsonb, $13,
             $14 OR EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id = $3 AND (s.is_private OR s.private)), $15, $16)`,
    [repositoryImportId, input.accountId, input.projectId, input.commandId, workId, input.url, input.reference, input.now, input.private,
      input.update ? 'update' : 'import', input.update?.previousCommit ?? null,
      input.update ? JSON.stringify(input.update.excludedPaths) : null, input.update?.reapplyExclusions ?? false,
      isPrivateRepositorySource({ url: input.url, private: input.private }), input.buildVersion ?? null, input.automatic ?? false],
  );
  await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [input.projectId, input.now]);
  const snapshot = await readProjectSnapshot(client, input.accountId, input.projectId);
  if (!snapshot) throw new Error('Project unavailable');
  await appendProjectEvent(client, {
    projectId: input.projectId,
    eventId: randomUUID(),
    type: input.update ? 'repository_update_accepted' : 'repository_import_accepted',
    now: input.now,
    causedBy: input.commandId,
    refs: { projectId: input.projectId, repositoryImportId, workId },
    data: { ...snapshot, asOfSeq: seq },
  });
  return { receipt, workId };
}
