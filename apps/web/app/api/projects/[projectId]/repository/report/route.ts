import { Value } from '@sinclair/typebox/value';
import { RepositoryImportReportReasonSchema, type RepositoryChangeReport, type RepositoryImportReport, type RepositoryImportReportView } from '@mentat/contract';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ReportRow {
  readonly snapshot_id: string;
  readonly commit_id: string;
  readonly counts: RepositoryImportReport['counts'];
  readonly import_report: RepositoryImportReport;
  readonly excluded_paths: string[];
  readonly change_report: RepositoryChangeReport | null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) {
    return errorResponse('not_found', 'Project not found.', 404);
  }
  const parameters = new URL(request.url).searchParams;
  const requestedReasons = parameters.getAll('reason');
  if (requestedReasons.length > 1 || (requestedReasons[0] !== undefined && !Value.Check(RepositoryImportReportReasonSchema, requestedReasons[0]))) {
    return errorResponse('invalid_request', 'Provide a single valid exclusion reason.', 400);
  }
  const reason = requestedReasons[0];
  const requestedSnapshots = parameters.getAll('snapshotId');
  const snapshotId = requestedSnapshots[0] ?? null;
  if (requestedSnapshots.length > 1 || (snapshotId !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(snapshotId))) {
    return errorResponse('invalid_request', 'Provide a single valid snapshot ID.', 400);
  }
  const result = await runtimeState.database.pool.query<ReportRow>(
    `SELECT snapshot.id AS snapshot_id, snapshot.commit_id, snapshot.counts, snapshot.import_report, snapshot.excluded_paths, snapshot.change_report
     FROM repository_sources source
     JOIN repository_snapshots snapshot ON snapshot.id = COALESCE($3::uuid, source.current_snapshot_id)
       AND snapshot.source_id = source.id AND snapshot.account_id = source.account_id
     LEFT JOIN LATERAL (
       SELECT transition FROM object_lifecycle_events
       WHERE project_id = source.project_id AND object_type = 'project' AND object_id = source.project_id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE source.project_id = $1 AND source.account_id = $2
       AND lifecycle.transition IS DISTINCT FROM 'archived'`,
    [projectId, session.accountId, snapshotId],
  );
  const snapshot = result.rows[0];
  if (!snapshot) return errorResponse('not_found', 'Repository import report not found.', 404);

  const report: RepositoryImportReportView = {
    snapshotId: snapshot.snapshot_id,
    commit: snapshot.commit_id,
    excludedPaths: snapshot.excluded_paths,
    ...(snapshot.change_report ? { changeReport: snapshot.change_report } : {}),
    counts: snapshot.counts,
    excludedByReason: snapshot.import_report.excludedByReason,
    entries: reason === undefined
      ? snapshot.import_report.excluded
      : snapshot.import_report.excluded.filter((entry) => entry.reason === reason),
  };
  return jsonResponse(report);
}
