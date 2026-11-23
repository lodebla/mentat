import type { Pool, PoolClient } from 'pg';

/** Columns of `static_artifacts s` and of its latest «Aggiorna dati» `r`, for the conversation view. */
export const ARTIFACT_DATA_COLUMNS = `s.content_version, s.data_source, s.data_retrieved_at,
            r.work_id AS refresh_work_id, r.status AS refresh_status, r.message AS refresh_message`;
// The latest refresh is the last one accepted in the project's history: the clock may give two refreshes the same instant.
export const ARTIFACT_DATA_REFRESH_JOIN = `LEFT JOIN LATERAL (SELECT r.work_id, r.status, r.message FROM artifact_data_refreshes r JOIN work_items w ON w.id = r.work_id
       WHERE r.artifact_id=s.id ORDER BY w.accepted_seq DESC, r.accepted_at DESC LIMIT 1) r ON true`;

export interface ArtifactDataColumns {
  content_version: number;
  data_source: { url: string; format: 'csv' | 'json' } | null;
  data_retrieved_at: Date | null;
  refresh_work_id: string | null;
  refresh_status: 'accepted' | 'running' | 'updated' | 'up_to_date' | 'failed' | null;
  refresh_message: string | null;
}

/** «2 gennaio 2026»: the day the copy shown was downloaded. */
export function dataDate(date: Date): string {
  return new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

/**
 * Source and date of the downloaded copy, shown under the chart, and the latest «Aggiorna dati». A refresh is `running`
 * from its acceptance until the worker publishes its outcome: the client never presents it as done before that.
 */
export function artifactDataView(row: ArtifactDataColumns, refreshable: boolean) {
  if (!row.data_source || !row.data_retrieved_at) return {};
  return {
    dataSource: { url: row.data_source.url, retrievedAt: row.data_retrieved_at.toISOString(), label: `Dati del ${dataDate(row.data_retrieved_at)} · Fonte` },
    ...(refreshable && row.refresh_work_id && row.refresh_status ? {
      refresh: {
        workId: row.refresh_work_id,
        status: row.refresh_status === 'accepted' ? 'running' as const : row.refresh_status,
        message: row.refresh_message,
      },
    } : {}),
  };
}

export interface ArtifactVersionView {
  artifactId: string;
  artifactVersion: number;
  type: 'diagram' | 'chart' | 'interactive_chart';
  source: string;
  svg: string;
  semanticSummary: string;
  controls?: unknown[];
  sampledStates?: number;
  dataSource?: { url: string; retrievedAt: string; label: string };
}

/**
 * One immutable version of a static artifact of the learner's project: the current one lives in `static_artifacts`,
 * the ones «Aggiorna dati» replaced in `static_artifact_versions`. Undefined when the project, artifact or version is not theirs.
 */
export async function readArtifactVersion(client: Pick<Pool | PoolClient, 'query'>, input: { accountId: string; projectId: string; artifactId: string; version: number }): Promise<ArtifactVersionView | undefined> {
  const found = await client.query<{ type: 'diagram' | 'chart' | 'interactive_chart'; fixed_fallback: boolean; source: string; svg: string; semantic_summary: string;
    controls: unknown[] | null; sampled_states: number | null; data_source: { url: string } | null; data_retrieved_at: Date | null }>(
    `SELECT s.type, s.fixed_fallback, COALESCE(v.source, s.source) AS source, COALESCE(v.svg, s.svg) AS svg,
            COALESCE(v.semantic_summary, s.semantic_summary) AS semantic_summary,
            CASE WHEN v.artifact_id IS NULL THEN s.controls ELSE v.controls END AS controls,
            CASE WHEN v.artifact_id IS NULL THEN s.sampled_states ELSE v.sampled_states END AS sampled_states,
            CASE WHEN v.artifact_id IS NULL THEN s.data_source ELSE v.data_source END AS data_source,
            CASE WHEN v.artifact_id IS NULL THEN s.data_retrieved_at ELSE v.data_retrieved_at END AS data_retrieved_at
     FROM static_artifacts s JOIN projects p ON p.id=s.project_id AND p.account_id=$2
     LEFT JOIN static_artifact_versions v ON v.artifact_id=s.id AND v.version=$4
     WHERE s.id=$3 AND s.project_id=$1 AND s.status='ready' AND (v.artifact_id IS NOT NULL OR s.content_version=$4)`,
    [input.projectId, input.accountId, input.artifactId, input.version]);
  const row = found.rows[0];
  if (!row) return undefined;
  const type = row.fixed_fallback ? 'chart' : row.type;
  return {
    artifactId: input.artifactId, artifactVersion: input.version, type, source: row.source, svg: row.svg, semanticSummary: row.semantic_summary,
    ...(type === 'interactive_chart' && row.controls ? { controls: row.controls, sampledStates: row.sampled_states ?? 1 } : {}),
    ...(row.data_source && row.data_retrieved_at ? { dataSource: { url: row.data_source.url, retrievedAt: row.data_retrieved_at.toISOString(), label: `Dati del ${dataDate(row.data_retrieved_at)} · Fonte` } } : {}),
  };
}
