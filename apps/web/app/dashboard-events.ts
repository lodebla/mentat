import type { ProjectSnapshot, ProjectSummary } from '@mentat/contract';

export type DashboardSnapshot = ProjectSnapshot & { focus: ProjectSnapshot['focus'] & { pendingContestations?: readonly string[] } };

/**
 * The facts after which the dashboard reloads the project snapshot instead of folding the event: pretest and test-out facts carry no
 * exercise, and the way another tab follows an offer, a choice or a conclusion is the snapshot; an archived attachment changes its status
 * even when no pool item cites it, so no exercise fact follows. A review fact (V03) moves the review the snapshot shows; a costs fact (I09) moves its sequence, which is what the consumption panel reads again on.
 * An ended session (T19) leaves the project without an active session: its focus and conversation come from the snapshot.
 */
export function refreshesSnapshot(type: string): boolean {
  if (type === 'web_search_changed') return true;
  return type.startsWith('exercise_') || type.startsWith('pretest_') || type.startsWith('test_out_') || type.startsWith('review_') || type === 'next_node_requested' || type === 'session_ended' || type === 'attachment_archived' || type === 'attachment_restored' || type === 'attachment_deleted' || type === 'costs_updated';
}

/** A delayed list cannot put a withdrawn project back in the menu or restart its stream. Only a known active project can leave. */
export function projectListChanges(listed: readonly ProjectSummary[], current: readonly ProjectSummary[], archived: ReadonlySet<string>) {
  const known = new Map(current.map((project) => [project.projectId, project]));
  const active: ProjectSummary[] = [];
  const withdrawn: string[] = [];
  for (const project of listed) {
    if (archived.has(project.projectId)) continue;
    const previous = known.get(project.projectId);
    if (project.archivedAt) {
      if (previous) withdrawn.push(project.projectId);
    } else {
      active.push(previous && previous.asOfSeq > project.asOfSeq ? previous : project);
    }
  }
  return { active, withdrawn };
}
