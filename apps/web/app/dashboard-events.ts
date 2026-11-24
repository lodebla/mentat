/**
 * The facts after which the dashboard reloads the project snapshot instead of folding the event: pretest and test-out facts carry no
 * exercise, and the way another tab follows an offer, a choice or a conclusion is the snapshot; an archived attachment changes its status
 * even when no pool item cites it, so no exercise fact follows. A review fact (V03) moves the review the snapshot shows; a costs fact (I09) moves its sequence, which is what the consumption panel reads again on.
 */
export function refreshesSnapshot(type: string): boolean {
  return type.startsWith('exercise_') || type.startsWith('pretest_') || type.startsWith('test_out_') || type.startsWith('review_') || type === 'next_node_requested' || type === 'attachment_archived' || type === 'attachment_restored' || type === 'attachment_deleted' || type === 'costs_updated';
}
