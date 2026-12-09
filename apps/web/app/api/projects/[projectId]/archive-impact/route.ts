import type { ProjectArchiveImpact } from '@mentat/contract';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The single informed confirmation of «Archivia»: what is kept, what stops, and how it differs from the other removals. */
function archiveNotice(input: { readonly hasRepositoryCopy: boolean; readonly pendingWork: number }): string {
  return [
    'Archivia toglie il progetto dalle viste attive, senza cancellare nulla.',
    `Restano conservati e consultabili nell’area «Progetti archiviati»: roadmap, modifiche della roadmap, nodi archiviati, storico e risposte${input.hasRepositoryCopy ? ', insieme alla copia del repository' : ''}.`,
    'Il progetto non riceve più nuove attività ordinarie: niente generazioni, modifiche della roadmap, pretest, esercizi o sessioni di studio.',
    'Le sue fonti e il suo storico non entrano più nelle proposte, nelle letture e nelle ricerche degli altri progetti, senza altre conferme.',
    ...(input.pendingWork > 0 ? [`I lavori ancora in corso (${input.pendingWork}) non produrranno risultati.`] : []),
    'Scollegare una credenziale, escludere la fonte dalle ricerche e cancellare definitivamente sono azioni distinte.',
  ].join(' ');
}

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const result = await state.database.pool.query<{ topic: string; has_repository_copy: boolean; pending_work: number }>(
    `SELECT p.topic,
            EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id = p.id AND s.current_snapshot_id IS NOT NULL) AS has_repository_copy,
            (SELECT count(*)::int FROM work_items w WHERE w.project_id = p.id AND w.status IN ('accepted', 'blocked', 'running')) AS pending_work
     FROM projects p
     WHERE p.id = $1 AND p.account_id = $2
       AND COALESCE((SELECT transition FROM object_lifecycle_events l WHERE l.project_id = p.id AND l.object_type = 'project'
         AND l.object_id = p.id::text ORDER BY transition_order DESC LIMIT 1), 'restored') <> 'archived'`,
    [projectId, session.accountId],
  );
  const row = result.rows[0];
  if (!row) return errorResponse('not_found', 'Project not found.', 404);
  const impact: ProjectArchiveImpact = {
    projectId,
    topic: row.topic,
    action: 'Archivia',
    retained: ['roadmap', 'patches', 'archived_nodes', 'history', 'repository_copy', 'answers'],
    excludedFromOrdinaryUse: true,
    hasRepositoryCopy: row.has_repository_copy,
    pendingWork: row.pending_work,
    notice: archiveNotice({ hasRepositoryCopy: row.has_repository_copy, pendingWork: row.pending_work }),
  };
  return jsonResponse(impact);
}
