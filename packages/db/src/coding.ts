import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { codingFilesProblem, type CodeExercise, type SaveCodeWorkspaceRequest } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { withdrawAccountDataExports } from './data-exports';

type Scope = { accountId: string; projectId: string; artifactId: string; sessionId: string };

/** A nameable block is not necessarily a visible one: require an actual presentation in this owner's session. */
const presentation = `FROM tutor_blocks b
  JOIN learning_sessions s ON s.id=$2 AND s.project_id=b.project_id
  LEFT JOIN coding_workspaces w ON w.block_id=b.id AND w.session_id=s.id
  WHERE b.id=$1 AND b.type='coding' AND b.project_id=$3 AND s.account_id=$4
    AND (s.id=b.session_id OR EXISTS (SELECT 1 FROM tutor_artifact_reuses r JOIN tutor_entries e ON e.id=r.entry_id
      WHERE r.block_id=b.id AND e.session_id=s.id))
    AND NOT EXISTS (SELECT 1 FROM artifact_events a WHERE a.artifact_id=b.id AND a.kind IN ('report','browser_failure'))
    AND (SELECT transition FROM object_lifecycle_events WHERE project_id=b.project_id AND object_type='project'
      AND object_id=b.project_id::text ORDER BY transition_order DESC LIMIT 1) IS DISTINCT FROM 'archived'`;

export async function readCodeWorkspace(pool: Pool, input: Scope): Promise<CodeExercise | undefined> {
  const result = await pool.query<CodeExercise>(`SELECT b.content AS plan, COALESCE(w.version,0) AS version, w.draft ${presentation}`,
  [input.artifactId, input.sessionId, input.projectId, input.accountId]);
  return result.rows[0];
}

/** Only the current private draft is kept. The command log carries an idempotency digest, never source text. */
export async function saveCodeWorkspace(pool: Pool, input: Scope & SaveCodeWorkspaceRequest & { now: Date }): Promise<CommandOutcome> {
  const { projectId, sessionId, artifactId, accountId, commandId, expectedVersion, draft, now } = input;
  const payload = { artifactId, sessionId, expectedVersion, digest: createHash('sha256').update(canonicalJson(draft)).digest('hex') };
  return runCommand(pool, { projectId, accountId, commandId, commandType: 'save_code_workspace', payload, now }, async (scope) => {
    // runCommand holds the project row lock through both the comparison and the write (also for the first insert).
    const { client } = scope;
    const row = (await client.query<{ status: string; version: number; stages: number }>(
      `SELECT s.status, COALESCE(w.version,0) AS version, jsonb_array_length(b.content->'stages') AS stages ${presentation}`,
      [artifactId, sessionId, projectId, accountId])).rows[0];
    if (!row) return { kind: 'not_found' };
    if (row.status !== 'active') return { kind: 'conflict', conflictType: 'session_inactive', factId: sessionId, message: 'Riprendi la sessione prima di salvare.' };
    if (row.version !== expectedVersion) return { kind: 'conflict', conflictType: 'workspace_changed', factId: artifactId,
      message: 'Questa copia è cambiata altrove. Scarica le tue modifiche prima di ricaricare.' };
    if (draft) {
      if (draft.stage >= row.stages) return { kind: 'invalid_request', message: 'La tappa non esiste.' };
      const problem = codingFilesProblem(draft.files, draft.entry);
      if (problem) return { kind: 'invalid_request', message: problem };
    }
    const version = row.version + 1;
    await client.query(`INSERT INTO coding_workspaces (block_id, session_id, project_id, version, draft, updated_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (block_id, session_id) DO UPDATE
      SET version=EXCLUDED.version, draft=EXCLUDED.draft, updated_at=EXCLUDED.updated_at`,
    [artifactId, sessionId, projectId, version, draft === null ? null : JSON.stringify(draft), now]);
    if (row.version) await withdrawAccountDataExports(client, accountId, now);
    const refs = { artifactId, sessionId };
    const { seq } = await appendProjectEvent(client, { projectId, sessionId, type: 'code_workspace_changed', now, causedBy: commandId, refs, data: { version } });
    const receipt = completedReceipt(input, refs, seq);
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}
