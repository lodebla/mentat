import type { Pool, PoolClient } from 'pg';

interface ArtifactScope {
  readonly accountId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly conceptId: string;
  readonly labsEnabled: boolean;
  readonly excludePredictions?: boolean;
}

interface ArtifactReference { readonly artifactId: string; readonly version: number }
interface ReusableRow { id: string; type: string; semantic_summary: string; static: boolean; version: number }

// Tutor blocks are immutable for their identity; repository refreshes create a new identity, and «Aggiorna dati»
// a new content version of the same chart (`static_artifacts.content_version`).
export const ARTIFACT_CONTENT_VERSION = 1;

async function reusableArtifacts(client: Pick<Pool, 'query'>, scope: ArtifactScope, artifactId?: string): Promise<ReusableRow[]> {
  const result = await client.query<ReusableRow>(
    `WITH sources AS (
       -- ONECHAT: an artifact is of the node its entry was written on (a chat crosses nodes), the session's node for older rows.
       SELECT s.id, s.node_id FROM learning_sessions s JOIN projects p ON p.id=s.project_id
       WHERE p.account_id=$1 AND p.id=$2
     ), available AS (
       SELECT a.id, CASE WHEN a.fixed_fallback THEN 'chart' ELSE a.type END AS type, a.semantic_summary,
              true AS static, a.content_version AS version, e.seq
       FROM static_artifacts a JOIN sources s ON s.id=a.session_id JOIN tutor_entries e ON e.id=a.entry_id
       WHERE a.status='ready' AND a.retired_at IS NULL AND ($4::uuid IS NULL OR a.id=$4) AND COALESCE(e.node_id, s.node_id)=$3
         AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.chart_id=a.id AND x.kind IN ('report','browser_failure'))
         -- Delivered copies remain visible in history; only the library may authorize another presentation.
         AND a.copied_from_hash IS NULL
         AND NOT EXISTS (SELECT 1 FROM tutor_blocks b WHERE b.id=a.block_id AND b.type='predict'
           AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='prediction_chosen' AND x.presentation_session_id=$7))
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a.citations) c
           WHERE c#>>'{source,attachmentId}' IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM project_attachments f WHERE f.id::text=c#>>'{source,attachmentId}' AND f.status='active'))
       UNION ALL
       SELECT b.id, b.type, b.semantic_summary, false, ${ARTIFACT_CONTENT_VERSION}, e.seq
       FROM tutor_blocks b JOIN sources s ON s.id=b.session_id JOIN tutor_entries e ON e.id=b.entry_id
       WHERE ($4::uuid IS NULL OR b.id=$4) AND COALESCE(e.node_id, s.node_id)=$3
         AND (NOT $5::boolean OR b.type <> 'predict')
         AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind IN ('report','browser_failure'))
         AND b.copied_from_hash IS NULL
         AND NOT EXISTS (SELECT 1 FROM jsonb_path_query(b.content, '$.steps[*].citations[*]') c
           WHERE c#>>'{source,attachmentId}' IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM project_attachments f WHERE f.id::text=c#>>'{source,attachmentId}' AND f.status='active'))
     ) SELECT id, type, semantic_summary, static, version FROM available
       WHERE $6::boolean OR type NOT IN ('coding', 'interactive', 'animation')
       ORDER BY seq DESC, id LIMIT 30`,
    [scope.accountId, scope.projectId, scope.conceptId, artifactId ?? null, scope.excludePredictions ?? false, scope.labsEnabled, scope.sessionId]);
  return result.rows;
}

export async function listReusableTutorArtifacts(client: Pick<Pool, 'query'>, scope: ArtifactScope) {
  return (await reusableArtifacts(client, scope)).map((row) => ({ artifactId: row.id, version: row.version, type: row.type, semanticSummary: row.semantic_summary }));
}

async function reusableReference(client: Pick<Pool, 'query'>, scope: ArtifactScope, reference: ArtifactReference): Promise<ReusableRow | undefined> {
  const found = (await reusableArtifacts(client, scope, reference.artifactId))[0];
  return found?.version === reference.version ? found : undefined;
}

export async function canReuseTutorArtifact(client: Pick<Pool, 'query'>, scope: ArtifactScope, reference: ArtifactReference): Promise<boolean> {
  return (await reusableReference(client, scope, reference)) !== undefined;
}

/** Recheck under the project lock: neither reporting nor replacement can race this presentation. */
export async function reuseTutorArtifact(client: PoolClient, scope: ArtifactScope, entryId: string, reference: ArtifactReference): Promise<void> {
  const artifact = await reusableReference(client, scope, reference);
  if (!artifact) throw new Error('The requested artifact is no longer reusable.');
  await client.query('INSERT INTO tutor_artifact_reuses (entry_id, static_id, block_id) VALUES ($1,$2,$3)',
    [entryId, artifact.static ? artifact.id : null, artifact.static ? null : artifact.id]);
}

/**
 * Confirmed browser outcomes and learner reports belong to the session where the artifact appeared. Reports and missed displays
 * always reach the Tutor (at most one per artifact); the other interactions only as the latest 30, so they cannot push a report out.
 */
export async function readTutorArtifactOutcomes(client: Pick<Pool, 'query'>, projectId: string, sessionId: string) {
  const result = await client.query<{ artifact_id: string; content_version: number; kind: string; display_state: string; value: unknown; created_at: Date }>(
    `SELECT artifact_id, content_version, kind, display_state, value, created_at FROM (
       (SELECT COALESCE(chart_id, artifact_id) AS artifact_id, content_version, kind, display_state, value, created_at, version
        FROM artifact_events WHERE project_id=$1 AND presentation_session_id=$2 AND kind IN ('report','browser_failure'))
       UNION ALL
       (SELECT COALESCE(chart_id, artifact_id), content_version, kind, display_state, value, created_at, version
        FROM artifact_events WHERE project_id=$1 AND presentation_session_id=$2 AND kind NOT IN ('report','browser_failure')
        ORDER BY created_at DESC, version DESC LIMIT 30)
     ) outcomes ORDER BY created_at, version`, [projectId, sessionId]);
  return result.rows.map(({ artifact_id, content_version, kind, display_state, value, created_at }) =>
    ({ artifactId: artifact_id, version: content_version, kind, displayState: display_state, value, createdAt: created_at.toISOString() }));
}
