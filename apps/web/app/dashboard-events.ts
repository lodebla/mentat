import type { ProjectSnapshot } from '@mentat/contract';

export type DashboardSnapshot = ProjectSnapshot & { focus: ProjectSnapshot['focus'] & { pendingContestations?: readonly string[] } };

export function refreshesSnapshot(type: string): boolean {
  if (type === 'web_search_changed') return true;
  return type.startsWith('exercise_') || type.startsWith('pretest_') || type.startsWith('test_out_') || type.startsWith('review_') || type === 'next_node_requested' || type === 'session_ended' || type === 'attachment_archived' || type === 'attachment_restored' || type === 'attachment_deleted' || type === 'costs_updated';
}
